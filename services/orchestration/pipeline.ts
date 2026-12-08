/**
 * Durable daily and month-close orchestration (brief section 17).
 *
 * Runs are identified deterministically (`month-close:<tenant>:M:2026-12`),
 * so a second trigger finds the existing run instead of starting another.
 * Each tick resumes from the first unfinished step, under a lease lock, and
 * stops at a wait (for example the submission grace period). Workers are
 * Gemini's; this file only sequences them, checks their outputs and gates
 * publication.
 */
import type { JobType, WorkerJob } from '../../contracts/src/intelligence.js';
import type { MonthlyEvidencePack, PipelineRun } from '../../contracts/src/entities.js';
import { EVENT_TYPES } from '../../contracts/src/events.js';
import { dueSources, listDepartments } from '../domain/business.js';
import { overview } from '../domain/insights.js';
import { writeCtx, type Platform } from '../domain/platform.js';
import { openSubmissionMonth, refreshSubmissionStatuses, listSubmissions } from '../domain/submissions.js';
import { publishReport, publicationDecision, structuralCheck, reportVersion } from '../publication/gate.js';
import { dispatchOutbox, type Deliver } from '../publication/delivery.js';
import { AppError, Errors } from '../shared/errors.js';
import { deterministicId, sha256 } from '../shared/hash.js';
import { writeRevision } from '../shared/records.js';
import { STATE } from '../shared/store/types.js';
import { monthCloseSchedule, periodBounds, periodKeyFor } from '../shared/time.js';
import { getSettings } from '../domain/business.js';
import type { WorkerRunner } from './worker-runner.js';

type StepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'blocked' | 'cancelled';

export interface StepState {
  name: string;
  status: StepStatus;
  attempts: number;
  startedAt: string | null;
  finishedAt: string | null;
  outputRef: string | null;
  error: string | null;
  implementation: { kind: 'mock' | 'fixture' | 'production'; id: string; version: string } | null;
}

export interface RunState {
  runId: string;
  kind: 'daily_cycle' | 'month_close';
  tenantId: string;
  period: string;
  status: 'running' | 'waiting' | 'succeeded' | 'failed' | 'blocked' | 'cancelled' | 'paused';
  steps: StepState[];
  dataCutoffAt: string | null;
  startedAt: string;
  finishedAt: string | null;
  context: { reportId?: string; reportVersion?: number; correctionAttempt?: number; evidencePackId?: string; evidencePackHash?: string; waitingFor?: string; graceEndsAt?: string };
}

export const MONTH_CLOSE_STEPS = ['month_end_notification', 'department_submissions', 'data_cutoff', 'forecasting', 'adaptive_learning', 'evidence_pack', 'strategic_report', 'verification', 'publication', 'report_ready_event'] as const;
export const DAILY_STEPS = ['observations', 'external_collection', 'intelligence_processing', 'weekly_news', 'dashboard_summary', 'source_freshness', 'material_changes'] as const;

const step = (name: string): StepState => ({ name, status: 'pending', attempts: 0, startedAt: null, finishedAt: null, outputRef: null, error: null, implementation: null });

export const monthCloseRunId = (tenantId: string, periodKey: string, rerun = 0) => `month-close:${tenantId}:${periodKey}${rerun ? `:r${rerun}` : ''}`;
export const dailyRunId = (tenantId: string, dayKey: string) => `daily:${tenantId}:${dayKey}`;

class Wait extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
class Block extends Error {}

export class Orchestrator {
  constructor(
    private readonly p: Platform,
    private readonly runner: WorkerRunner,
    private readonly deliver?: Deliver,
  ) {}

  async getRun(runId: string) {
    return (await this.p.stores.state.get<RunState>(STATE.runs, runId))?.value ?? null;
  }

  /** Start (or find) the month-close run for a month. Duplicate triggers return the same run. */
  async startMonthClose(tenantId: string, periodKey: string, opts: { operatorRerun?: boolean; actor?: string } = {}) {
    if (periodBounds(periodKey).granularity !== 'month') throw Errors.invalid('Month key required');
    if (new Date(periodBounds(periodKey).endUtc) > this.p.now()) throw Errors.invalid('The month has not ended yet');
    return this.p.stores.state.runTransaction(async (tx) => {
      let rerun = 0;
      let existing = (await tx.get<RunState>(STATE.runs, monthCloseRunId(tenantId, periodKey)))?.value ?? null;
      while (existing && opts.operatorRerun && ['failed', 'blocked', 'succeeded', 'cancelled'].includes(existing.status)) {
        rerun += 1;
        existing = (await tx.get<RunState>(STATE.runs, monthCloseRunId(tenantId, periodKey, rerun)))?.value ?? null;
      }
      if (existing) return { run: existing, created: false };
      const run: RunState = {
        runId: monthCloseRunId(tenantId, periodKey, rerun), kind: 'month_close', tenantId, period: periodKey, status: 'running',
        steps: MONTH_CLOSE_STEPS.map(step), dataCutoffAt: null, startedAt: this.p.now().toISOString(), finishedAt: null, context: { correctionAttempt: 0 },
      };
      await tx.create(STATE.runs, run.runId, run);
      return { run, created: true };
    });
  }

  async startDaily(tenantId: string, dayKey: string) {
    return this.p.stores.state.runTransaction(async (tx) => {
      const id = dailyRunId(tenantId, dayKey);
      const existing = (await tx.get<RunState>(STATE.runs, id))?.value;
      if (existing) return { run: existing, created: false };
      const run: RunState = { runId: id, kind: 'daily_cycle', tenantId, period: dayKey, status: 'running', steps: DAILY_STEPS.map(step), dataCutoffAt: null, startedAt: this.p.now().toISOString(), finishedAt: null, context: {} };
      await tx.create(STATE.runs, id, run);
      return { run, created: true };
    });
  }

  async cancel(runId: string, actor: string) {
    return this.p.stores.state.runTransaction(async (tx) => {
      const run = (await tx.get<RunState>(STATE.runs, runId))?.value;
      if (!run) throw Errors.notFound('Run');
      if (['succeeded', 'cancelled'].includes(run.status)) return run;
      const next = { ...run, status: 'cancelled' as const, finishedAt: this.p.now().toISOString(), steps: run.steps.map((s) => (['pending', 'running'].includes(s.status) ? { ...s, status: 'cancelled' as const } : s)) };
      await tx.set(STATE.runs, runId, next);
      await this.p.audit.record({ tenantId: run.tenantId, actor: { type: 'user', id: actor }, action: 'run.cancelled', resource: { type: 'pipeline_run', id: runId }, outcome: 'succeeded' });
      return next;
    });
  }

  private async lock(runId: string) {
    const now = this.p.now();
    const until = new Date(now.getTime() + 15 * 60_000).toISOString();
    return this.p.stores.state.runTransaction(async (tx) => {
      const held = (await tx.get<{ until: string }>(STATE.locks, runId))?.value;
      if (held && held.until > now.toISOString()) return false;
      await tx.set(STATE.locks, runId, { until });
      return true;
    });
  }

  private async unlock(runId: string) {
    await this.p.stores.state.runTransaction((tx) => tx.delete(STATE.locks, runId));
  }

  private async save(run: RunState) {
    await this.p.stores.state.runTransaction((tx) => tx.set(STATE.runs, run.runId, run));
    const { tenantId, runId, kind, period, status, steps, dataCutoffAt, startedAt, finishedAt } = run;
    await writeRevision(this.p.stores.records, 'pipeline_runs', writeCtx(this.p, tenantId, 'abmd-orchestrator'), runId, { entity: 'pipeline_run', runId, kind, period, status, steps, dataCutoffAt, startedAt, finishedAt } satisfies Omit<PipelineRun, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'>, { changeReason: `status ${status}` });
    await this.p.stores.events.publish('pipeline-status', {
      specversion: '1.0', id: deterministicId('evt', runId, status, run.steps.filter((s) => s.status === 'succeeded').length), type: EVENT_TYPES.pipelineStatus, source: `abmd/${this.p.config.name}`,
      time: this.p.now().toISOString(), tenantid: tenantId, dataorigin: this.p.dataOrigin, datacontenttype: 'application/json',
      data: { pipelineRunId: runId, kind, status, step: run.steps.find((s) => s.status !== 'succeeded' && s.status !== 'skipped')?.name ?? null },
    });
  }

  /** Advance a run as far as it can go now. */
  async tick(runId: string): Promise<RunState> {
    const initial = await this.getRun(runId);
    if (!initial) throw Errors.notFound('Run');
    if (['succeeded', 'cancelled'].includes(initial.status)) return initial;
    if (!(await this.lock(runId))) return initial;
    const run = structuredClone(initial);
    try {
      const pause = await this.p.pauses.blocking({ tenantId: run.tenantId });
      if (pause) {
        run.status = 'paused';
        await this.save(run);
        return run;
      }
      run.status = 'running';
      for (const s of run.steps) {
        if (s.status === 'succeeded' || s.status === 'skipped') continue;
        if (s.status === 'failed' && s.attempts > this.p.config.limits.maxRetryAttempts) {
          run.status = 'failed';
          break;
        }
        s.status = 'running';
        s.attempts += 1;
        s.startedAt ??= this.p.now().toISOString();
        try {
          const result = run.kind === 'month_close' ? await this.monthStep(run, s) : await this.dailyStep(run, s);
          s.status = result.skipped ? 'skipped' : 'succeeded';
          s.outputRef = result.ref ?? null;
          s.implementation = result.implementation ?? null;
          s.error = result.note ?? null;
          s.finishedAt = this.p.now().toISOString();
        } catch (error) {
          if (error instanceof Wait) {
            s.status = 'pending';
            s.attempts -= 1;
            run.status = 'waiting';
            run.context.waitingFor = error.reason;
            break;
          }
          s.error = error instanceof Error ? error.message.slice(0, 2000) : 'step failed';
          s.finishedAt = this.p.now().toISOString();
          if (error instanceof Block || (error instanceof AppError && ['unavailable', 'paused', 'budget_exhausted'].includes(error.code))) {
            s.status = 'blocked';
            run.status = error instanceof AppError && error.code === 'paused' ? 'paused' : 'blocked';
          } else {
            s.status = 'failed';
            run.status = 'failed';
          }
          break;
        }
      }
      if (run.steps.every((s) => s.status === 'succeeded' || s.status === 'skipped')) {
        run.status = 'succeeded';
        run.finishedAt = this.p.now().toISOString();
        delete run.context.waitingFor;
      }
      await this.save(run);
      return run;
    } finally {
      await this.unlock(runId);
    }
  }

  private job(run: RunState, stepName: string, jobType: JobType, params: Record<string, unknown> = {}, suffix = ''): WorkerJob {
    const now = this.p.now();
    return {
      jobId: `${run.runId}:${stepName}:${jobType}${suffix}`.replace(/[^A-Za-z0-9_.:\-]/g, '_'),
      jobType,
      tenantId: run.tenantId,
      pipelineRunId: run.runId,
      periodKey: run.period,
      dataCutoffAt: run.dataCutoffAt ?? now.toISOString(),
      attempt: 1,
      deadlineAt: new Date(now.getTime() + this.p.config.limits.jobTimeoutSeconds * 1000).toISOString(),
      paidModelsAllowed: this.p.config.modelProfiles.some((m) => m.paid && m.enabled),
      params,
    };
  }

  /** Run a job; a missing worker blocks required steps and skips optional ones. */
  private async runJob(run: RunState, stepName: string, jobType: JobType, params: Record<string, unknown>, opts: { optional: boolean; suffix?: string }) {
    if (!this.runner.hasWorker(jobType)) {
      if (opts.optional) return { skipped: true, note: `${jobType} not configured`, result: null };
      throw new Block(`${jobType} worker is not configured`);
    }
    const result = await this.runner.run(this.job(run, stepName, jobType, params, opts.suffix));
    if (result.status === 'failed') {
      const code = result.error?.code ?? '';
      if (['budget_exhausted', 'paused', 'unavailable', 'forbidden'].includes(code)) {
        throw new AppError(code === 'forbidden' ? 'unavailable' : code, 503, `${jobType}: ${result.error?.message ?? code}`);
      }
      throw new AppError(result.error?.retryable ? 'worker_failed' : 'worker_failed_final', 500, `${jobType}: ${result.error?.code} ${result.error?.message ?? ''}`.trim());
    }
    if (result.status === 'insufficient_data' && !opts.optional) throw new Block(`${jobType}: insufficient data`);
    return { skipped: result.status === 'insufficient_data', note: result.status === 'insufficient_data' ? `${jobType}: insufficient data` : null, result };
  }

  private async monthStep(run: RunState, s: StepState): Promise<{ skipped?: boolean; ref?: string; note?: string | null; implementation?: StepState['implementation'] }> {
    const t = run.tenantId;
    switch (s.name) {
      case 'month_end_notification': {
        const opened = await openSubmissionMonth(this.p, t, run.period);
        run.context.graceEndsAt = opened.graceEndsAt;
        return { ref: `departments:${opened.participating.length}` };
      }
      case 'department_submissions': {
        await refreshSubmissionStatuses(this.p, t, run.period);
        const subs = await listSubmissions(this.p, t, run.period);
        const settings = await getSettings(this.p, t);
        const { graceEndsAt } = monthCloseSchedule(run.period, settings.reportingSchedule.deadlineDaysAfterMonthEnd, settings.reportingSchedule.graceDays, this.p.config.schedule.monthCloseHourLocal);
        const outstanding = subs.filter((x) => x.status === 'awaiting_submission' || x.status === 'late' || x.status === 'requires_clarification');
        if (outstanding.length && this.p.now().toISOString() <= graceEndsAt) throw new Wait(`Waiting for ${outstanding.length} department submission(s) until ${graceEndsAt}`);
        return { ref: `submissions:${subs.length}`, note: outstanding.length ? `${outstanding.length} department(s) did not submit` : null };
      }
      case 'data_cutoff': {
        run.dataCutoffAt = this.p.now().toISOString();
        return { ref: run.dataCutoffAt };
      }
      case 'forecasting': {
        const r = await this.runJob(run, s.name, 'statistical_forecasting', {}, { optional: true });
        if (r.result && this.runner.hasWorker('historical_backtesting')) await this.runJob(run, s.name, 'historical_backtesting', {}, { optional: true });
        if (r.result && this.runner.hasWorker('forecast_model_selection')) await this.runJob(run, s.name, 'forecast_model_selection', {}, { optional: true });
        return { skipped: r.skipped, note: r.note, implementation: r.result?.implementation ?? null };
      }
      case 'adaptive_learning': {
        const r = await this.runJob(run, s.name, 'adaptive_learning', {}, { optional: true });
        return { skipped: r.skipped, note: r.note, implementation: r.result?.implementation ?? null };
      }
      case 'evidence_pack': {
        const r = await this.runJob(run, s.name, 'evidence_pack_generation', {}, { optional: false });
        const draft = (r.result!.output as { evidencePack: { id: string } }).evidencePack;
        const pack = await this.p.stores.records.latest<MonthlyEvidencePack & { tenantId: string }>('monthly_evidence_packs', t, draft.id);
        if (!pack || pack.pipelineRunId !== run.runId || pack.period !== run.period) throw new Block('Evidence pack does not match this run');
        if (pack.dataCutoffAt !== run.dataCutoffAt) throw new Block('Evidence pack was built with a different data cutoff');
        const body = await this.p.stores.objects.get(pack.contentUri, t);
        if (!body || sha256(body) !== pack.contentHash) throw new Block('Evidence pack content hash check failed');
        run.context.evidencePackId = pack.evidencePackId;
        run.context.evidencePackHash = pack.contentHash;
        return { ref: pack.evidencePackId, implementation: r.result!.implementation };
      }
      case 'strategic_report': {
        const version = run.context.reportVersion ?? 1;
        const r = await this.runJob(run, s.name, 'strategic_reasoning', { evidencePackId: run.context.evidencePackId, evidencePackHash: run.context.evidencePackHash, reportVersion: version, correctionAttempt: 0 }, { optional: false, suffix: `:v${version}` });
        const report = (r.result!.output as { report: { id: string; reportVersion: number } }).report;
        run.context.reportId = report.id;
        run.context.reportVersion = report.reportVersion;
        return { ref: `${report.id}:v${report.reportVersion}`, implementation: r.result!.implementation };
      }
      case 'verification': {
        let version = run.context.reportVersion!;
        const reportId = run.context.reportId!;
        for (;;) {
          const structural = await structuralCheck(this.p, t, reportId, version);
          let analyticalOutcome: string = 'not_run';
          let requirements = structural.correctionRequirements;
          let impl: StepState['implementation'] = null;
          if (structural.outcome === 'ready') {
            const r = await this.runJob(run, s.name, 'report_verification', { reportId, reportVersion: version }, { optional: false, suffix: `:v${version}` });
            const v = (r.result!.output as { verification: { outcome: string; correctionRequirements: string[] } }).verification;
            analyticalOutcome = v.outcome;
            requirements = v.correctionRequirements;
            impl = r.result!.implementation;
          }
          const decision = await publicationDecision(this.p, t, reportId, version);
          if (decision.publishable) return { ref: `${reportId}:v${version}`, implementation: impl };
          const needsCorrection = structural.outcome === 'needs_correction' || analyticalOutcome === 'needs_correction';
          if (needsCorrection && (run.context.correctionAttempt ?? 0) < 1) {
            // One correction attempt: a new report version, verified from scratch.
            run.context.correctionAttempt = 1;
            const r = await this.runJob(run, 'strategic_report', 'strategic_reasoning', { evidencePackId: run.context.evidencePackId, evidencePackHash: run.context.evidencePackHash, reportVersion: version + 1, correctionAttempt: 1, correctionRequirements: requirements }, { optional: false, suffix: `:v${version + 1}` });
            version = (r.result!.output as { report: { reportVersion: number } }).report.reportVersion;
            run.context.reportVersion = version;
            continue;
          }
          await this.rejectReport(t, reportId, version, decision.reasons.join('; '));
          throw new Block(`Report not verified: ${decision.reasons.join('; ')}`);
        }
      }
      case 'publication': {
        const r = await publishReport(this.p, t, run.context.reportId!, run.context.reportVersion!);
        return { ref: r.eventId, note: r.published ? null : 'already published' };
      }
      case 'report_ready_event': {
        await dispatchOutbox(this.p, this.deliver);
        return { ref: `report-ready:${run.context.reportId}:v${run.context.reportVersion}` };
      }
    }
    throw new Error(`Unknown step ${s.name}`);
  }

  private async rejectReport(tenantId: string, reportId: string, version: number, reason: string) {
    const report = await reportVersion(this.p, tenantId, reportId, version);
    if (!report || report.status === 'rejected') return;
    const { tenantId: _t, id: _i, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = report;
    await writeRevision(this.p.stores.records, 'monthly_reports', writeCtx(this.p, tenantId, 'abmd-publication-gate', report.dataOrigin), reportId, { ...body, status: 'rejected' }, { changeReason: `rejected: ${reason}`.slice(0, 1000) });
  }

  private async dailyStep(run: RunState, s: StepState): Promise<{ skipped?: boolean; ref?: string; note?: string | null; implementation?: StepState['implementation'] }> {
    const t = run.tenantId;
    run.dataCutoffAt ??= this.p.now().toISOString();
    switch (s.name) {
      case 'observations': {
        const obs = await this.p.stores.records.list('kpi_observations', t, { where: { 'period.key': run.period }, limit: 500 });
        return { ref: `observations:${obs.items.length}`, note: obs.items.length ? null : 'No observations received for this day yet' };
      }
      case 'external_collection': {
        const sources = (await this.p.stores.records.list<any>('source_registry', t, { limit: 200 })).items;
        const due = dueSources(sources, this.p.now());
        if (!due.length) return { skipped: true, note: 'No active sources due' };
        const r = await this.runJob(run, s.name, 'external_collection', { sourceIds: due.map((x: { sourceId: string }) => x.sourceId) }, { optional: true });
        return { skipped: r.skipped, note: r.note, implementation: r.result?.implementation ?? null };
      }
      case 'intelligence_processing': {
        // Normalisation first (dedupe, canonical fields), then classification and analysis.
        const n = this.runner.hasWorker('evidence_normalization') ? await this.runJob(run, s.name, 'evidence_normalization', {}, { optional: true }) : null;
        const c = await this.runJob(run, s.name, 'evidence_classification', {}, { optional: true });
        const a = await this.runJob(run, s.name, 'performance_analysis', {}, { optional: true });
        run.context.waitingFor = undefined;
        if (a.result?.output) (run.context as Record<string, unknown>).materialChanges = (a.result.output as { materialChanges: unknown[] }).materialChanges;
        return { skipped: c.skipped && a.skipped, note: [n?.note, c.note, a.note].filter(Boolean).join('; ') || null, implementation: a.result?.implementation ?? c.result?.implementation ?? n?.result?.implementation ?? null };
      }
      case 'weekly_news': {
        // Once a week: the daily cycle for the last day of an ISO week curates
        // that week's briefing from what was collected.
        const bounds = periodBounds(run.period);
        const weekKey = periodKeyFor(new Date(bounds.startUtc), 'week');
        if (periodKeyFor(new Date(bounds.endUtc), 'week') === weekKey) return { skipped: true, note: 'Not the end of a week' };
        if (!this.runner.hasWorker('news_curation')) return { skipped: true, note: 'News curation is not set up yet' };
        const r = await this.runJob(run, s.name, 'news_curation', { weekKey }, { optional: true });
        return { skipped: r.skipped, note: r.note, ref: `news:${weekKey}`, implementation: r.result?.implementation ?? null };
      }
      case 'dashboard_summary': {
        const snapshot = await overview(this.p, t);
        await this.p.stores.state.runTransaction((tx) => tx.set(STATE.settings, `${t}:dashboard`, { generatedAt: snapshot.generatedAt, states: snapshot.states }));
        return { ref: `dashboard:${snapshot.generatedAt}` };
      }
      case 'source_freshness': {
        const departments = await listDepartments(this.p, t);
        return { ref: `departments:${departments.length}` };
      }
      case 'material_changes': {
        const changes = ((run.context as Record<string, unknown>).materialChanges as Array<{ kind: string; recordIds: string[]; headline: string }> | undefined) ?? [];
        for (const [i, c] of changes.entries()) {
          await this.p.stores.events.publish('material-change', {
            specversion: '1.0', id: deterministicId('mc', run.runId, i), type: EVENT_TYPES.materialChange, source: `abmd/${this.p.config.name}`, time: this.p.now().toISOString(),
            tenantid: t, dataorigin: this.p.dataOrigin, datacontenttype: 'application/json', data: c,
          });
        }
        return { ref: `material-changes:${changes.length}`, skipped: !changes.length };
      }
    }
    throw new Error(`Unknown step ${s.name}`);
  }
}
