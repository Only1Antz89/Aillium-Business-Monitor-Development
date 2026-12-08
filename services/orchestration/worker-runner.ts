/**
 * Runs one intelligence job: pause checks, single execution per job id,
 * deadline, budget wiring, output validation and storage.
 *
 * Workers never write records themselves. Their drafts are validated
 * against the job's output contract, stamped with the tenant from the job
 * (never from the worker) and stored as revisions.
 */
import type { EntityTable } from '../../contracts/src/entities.js';
import { JOB_OUTPUTS, type JobType, type WorkerJob, type WorkerResult } from '../../contracts/src/intelligence.js';
import type { ModelProfile } from '../../contracts/src/config.js';
import type { IntelligenceWorker, WorkerContext, WorkerRegistry } from '../../intelligence/interfaces/index.js';
import { recordSourceHealth } from '../domain/business.js';
import { writeCtx, type Platform } from '../domain/platform.js';
import { modelProfileViolations } from '../shared/config.js';
import { AppError, Errors, zodDetails } from '../shared/errors.js';
import { sha256 } from '../shared/hash.js';
import { writeRevision } from '../shared/records.js';
import { STATE } from '../shared/store/types.js';
import type { SecretAccessor } from './secrets.js';

/** Where each output key is stored. */
export const OUTPUT_TABLES: Record<string, EntityTable> = {
  evidence: 'external_evidence',
  competitorEvents: 'competitor_events',
  brandObservations: 'brand_observations',
  marketSignals: 'market_signals',
  risks: 'business_risks',
  opportunities: 'business_opportunities',
  runs: 'forecast_runs',
  predictions: 'forecast_predictions',
  evaluations: 'forecast_evaluations',
  modelVersions: 'forecast_model_versions',
  learningRecords: 'business_learning_records',
  evidencePack: 'monthly_evidence_packs',
  report: 'monthly_reports',
  recommendations: 'strategic_recommendations',
  verification: 'report_verifications',
  briefing: 'news_briefings',
};

export interface JobState {
  status: 'running' | 'succeeded' | 'failed' | 'insufficient_data';
  attempts: number;
  leaseUntil: string | null;
  result: WorkerResult | null;
}

export class WorkerRunner {
  constructor(
    private readonly p: Platform,
    private readonly workers: WorkerRegistry,
    private readonly secrets: SecretAccessor,
  ) {}

  hasWorker(jobType: JobType) {
    return Boolean(this.workers[jobType]);
  }

  implementationOf(jobType: JobType) {
    return this.workers[jobType]?.implementation ?? null;
  }

  async state(tenantId: string, jobId: string) {
    return (await this.p.stores.state.get<JobState>(STATE.workerResults, `${tenantId}:${jobId}`))?.value ?? null;
  }

  /**
   * Run a job once. A succeeded job returns its stored result without
   * running again. A job still inside its lease is refused (another
   * execution owns it).
   */
  async run(job: WorkerJob): Promise<WorkerResult> {
    const worker = this.workers[job.jobType] as IntelligenceWorker | undefined;
    if (!worker) throw Errors.unavailable(`No worker installed for ${job.jobType}`);
    if (worker.implementation.kind === 'mock' && !this.p.config.mockWorkersAllowed) throw Errors.forbidden('Mock workers are not allowed in this environment');
    await this.p.pauses.assertRunnable({ tenantId: job.tenantId, jobType: job.jobType });

    const key = `${job.tenantId}:${job.jobId}`;
    const now = this.p.now();
    const claim = await this.p.stores.state.runTransaction(async (tx) => {
      const existing = (await tx.get<JobState>(STATE.workerResults, key))?.value;
      if (existing?.status === 'succeeded' || existing?.status === 'insufficient_data') return { replay: existing.result as WorkerResult };
      if (existing?.status === 'running' && existing.leaseUntil && existing.leaseUntil > now.toISOString()) throw Errors.conflict(`Job ${job.jobId} is already running`);
      const attempts = (existing?.attempts ?? 0) + 1;
      if (attempts > this.p.config.limits.maxRetryAttempts + 1) throw Errors.conflict(`Job ${job.jobId} has used all its attempts`);
      await tx.set(STATE.workerResults, key, { status: 'running', attempts, leaseUntil: job.deadlineAt, result: null } satisfies JobState);
      return { attempts };
    });
    if ('replay' in claim && claim.replay) return claim.replay;
    if (!('attempts' in claim) || claim.attempts === undefined) throw Errors.conflict(`Job ${job.jobId} has no claim`);

    const started = Date.now();
    const controller = new AbortController();
    const deadlineMs = Math.max(0, new Date(job.deadlineAt).getTime() - this.p.now().getTime());
    const openReservations = new Set<string>();
    const ctx = this.context({ ...job, attempt: claim.attempts }, controller.signal, openReservations);
    let result: WorkerResult;
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        worker.run(ctx),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new AppError('worker_timeout', 504, `Worker ${job.jobType} timed out`));
          }, deadlineMs);
        }),
      ]);
      if (outcome.status === 'failed') {
        result = this.result(job, worker, 'failed', null, { ...outcome.error }, started);
      } else {
        const schema = JOB_OUTPUTS[job.jobType];
        const parsed = outcome.output === null ? null : schema.safeParse(outcome.output);
        if (parsed && !parsed.success) {
          result = this.result(job, worker, 'failed', null, { code: 'invalid_output', message: `Output failed the ${job.jobType} contract: ${zodDetails(parsed.error).slice(0, 5).map((d) => `${d.path} ${d.message}`).join('; ')}`, retryable: false }, started);
        } else {
          if (parsed) await this.store(job, worker, parsed.data as Record<string, unknown>);
          result = this.result(job, worker, outcome.status, parsed?.data ?? null, null, started);
        }
      }
    } catch (error) {
      const timedOut = error instanceof AppError && error.code === 'worker_timeout';
      // Platform refusals (budget, pause, disabled profile) keep their code so the pipeline can block rather than fail.
      const code = timedOut ? 'timeout' : error instanceof AppError ? error.code : 'worker_error';
      result = this.result(job, worker, 'failed', null, { code, message: error instanceof Error ? error.message : 'Worker failed', retryable: timedOut }, started);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
    // Any reservation left open may have reached the provider: ambiguous until reconciled.
    for (const idem of openReservations) {
      const r = await this.p.budget.get(job.tenantId, idem);
      if (r?.status === 'reserved') await this.p.budget.markAmbiguous(job.tenantId, idem);
    }
    await this.p.stores.state.runTransaction((tx) => tx.set(STATE.workerResults, key, { status: result.status, attempts: claim.attempts, leaseUntil: null, result } satisfies JobState));
    await this.p.audit.record({ tenantId: job.tenantId, actor: { type: 'worker', id: worker.implementation.id }, action: `job.${job.jobType}`, resource: { type: 'job', id: job.jobId }, outcome: result.status === 'failed' ? 'failed' : 'succeeded', detail: { attempt: claim.attempts, status: result.status, error: result.error?.code ?? null }, dataOrigin: worker.implementation.kind === 'production' ? this.p.dataOrigin : 'mock' });
    return result;
  }

  private result(job: WorkerJob, worker: IntelligenceWorker, status: WorkerResult['status'], output: unknown, error: WorkerResult['error'], started: number): WorkerResult {
    return { jobId: job.jobId, jobType: job.jobType, tenantId: job.tenantId, status, implementation: worker.implementation, output: output ?? null, error, metrics: { durationMs: Date.now() - started, modelCalls: 0, costMinor: 0 } };
  }

  private async store(job: WorkerJob, worker: IntelligenceWorker, output: Record<string, unknown>) {
    const origin = worker.implementation.kind === 'production' ? this.p.dataOrigin : 'mock';
    const ctx = writeCtx(this.p, job.tenantId, `worker:${worker.implementation.id}`, origin);
    for (const [key, value] of Object.entries(output)) {
      if (key === 'sourceHealth') {
        for (const h of value as Array<{ sourceId: string; ok: boolean; error: string | null; refreshedAt: string }>) await recordSourceHealth(this.p, job.tenantId, h);
        continue;
      }
      if (key === 'materialChanges') continue; // Published by the pipeline as events.
      const table = OUTPUT_TABLES[key];
      if (!table) throw Errors.invalid(`Unknown output ${key}`);
      const drafts = Array.isArray(value) ? value : [value];
      for (const draft of drafts as Array<Record<string, unknown>>) {
        const { id, ...body } = draft;
        // Drafts never carry a tenant; the job's tenant is the only one.
        delete (body as Record<string, unknown>).tenantId;
        await writeRevision(this.p.stores.records, table, ctx, String(id), body, { changeReason: `job ${job.jobId}` });
      }
    }
  }

  private context(job: WorkerJob, signal: AbortSignal, openReservations: Set<string>): WorkerContext {
    const p = this.p;
    const tenantId = job.tenantId;
    const asOf = job.dataCutoffAt;
    const profiles = p.config.modelProfiles;
    const assertCallable = (profileId: string): ModelProfile => {
      const prof = profiles.find((x) => x.profileId === profileId);
      if (!prof) throw Errors.invalid(`Unknown model profile ${profileId}`);
      if (!prof.enabled) throw Errors.forbidden(`Model profile ${profileId} is disabled`);
      if (prof.paid && !job.paidModelsAllowed) throw Errors.forbidden('Paid model calls are not allowed for this job');
      const problems = modelProfileViolations(prof);
      if (problems.length) throw Errors.forbidden(problems.join('; '));
      if (prof.provider === 'mock' && !p.config.mockWorkersAllowed) throw Errors.forbidden('Mock models are not allowed here');
      return prof;
    };
    const allowedSecrets = new Set(profiles.flatMap((x) => (x.enabled ? [`abmd-model-${x.profileId}`] : [])));
    return {
      job,
      signal,
      now: p.now,
      records: {
        latest: (table, id) => p.stores.records.latest(table, tenantId, id, { asOf }) as never,
        list: (table, query = {}) => p.stores.records.list(table, tenantId, { ...query, asOf }) as never,
        history: async (table, id) => (await p.stores.records.history(table, tenantId, id)).filter((r) => String(r.recordedAt ?? '') <= asOf) as never,
      },
      objects: {
        put: async (kind, name, body, contentType) => {
          const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
          const hash = sha256(buf);
          const uri = await p.stores.objects.put(kind, `${tenantId}/${name.replace(/^\/+/, '')}`, buf, { contentType, tenantId, sha256: hash });
          return { uri, sha256: hash };
        },
        get: (uri) => p.stores.objects.get(uri, tenantId),
      },
      budget: {
        reserve: async (profileId, idempotencyKey, estimatedCostMinor) => {
          assertCallable(profileId);
          const r = await p.budget.reserve({ tenantId, profileId, idempotencyKey, purpose: job.jobType, estimatedCostMinor });
          if (r.outcome === 'reserved') openReservations.add(idempotencyKey);
          return { outcome: r.outcome, status: r.reservation.status, reservationId: r.reservation.reservationId };
        },
        commit: async (idempotencyKey, usage) => {
          await p.budget.commit(tenantId, idempotencyKey, usage);
          openReservations.delete(idempotencyKey);
        },
        release: async (idempotencyKey) => {
          await p.budget.release(tenantId, idempotencyKey);
          openReservations.delete(idempotencyKey);
        },
        markAmbiguous: async (idempotencyKey) => {
          await p.budget.markAmbiguous(tenantId, idempotencyKey);
          openReservations.delete(idempotencyKey);
        },
        estimate: (profileId, i, o) => p.budget.estimate(profileId, i, o),
      },
      models: {
        profileFor: (purpose) => {
          const enabled = profiles.filter((x) => x.purpose === purpose && x.enabled && (x.provider !== 'mock' || p.config.mockWorkersAllowed));
          const real = enabled.find((x) => x.provider !== 'mock');
          const chosen = real ?? enabled[0];
          if (!chosen) throw Errors.unavailable(`No enabled model profile for ${purpose}`);
          return chosen;
        },
        assertCallable,
      },
      secrets: {
        get: async (ref) => {
          const sources = (await p.stores.records.list<{ authSecretRef: string | null; status: string; tenantId: string; id: string; dataOrigin: 'live' }>('source_registry', tenantId, { where: { status: 'active' }, limit: 200 })).items;
          const allowed = new Set([...allowedSecrets, ...sources.map((s) => s.authSecretRef).filter((x): x is string => Boolean(x))]);
          if (!allowed.has(ref)) throw Errors.forbidden(`Secret ${ref} is not approved for workers`);
          return this.secrets.access(ref);
        },
      },
      log: p.log.child({ jobId: job.jobId, jobType: job.jobType, tenantId }),
      assertNotPaused: (sourceId) => p.pauses.assertRunnable({ tenantId, jobType: job.jobType, sourceId }),
    };
  }
}
