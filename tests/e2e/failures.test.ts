/**
 * Failure paths of the month close (brief section 29): failed verification
 * with one correction, verification that never passes, exhausted budget,
 * missing workers, pauses, worker timeouts, and the non-live publication
 * guard. Nothing is published and no report-ready event leaves in any
 * failure case.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkerContext, WorkerRegistry } from '../../intelligence/interfaces/index.js';
import { MOCK_WORKERS } from '../../intelligence/mocks/index.js';
import { FIXTURE_TENANT_ID as T, departments, monthlyObservations } from '../../fixtures/intaillium/index.js';
import { syncDepartments } from '../../services/domain/business.js';
import { ingestObservations } from '../../services/domain/kpis.js';
import { WorkerRunner } from '../../services/orchestration/worker-runner.js';
import { EnvSecretAccessor } from '../../services/orchestration/secrets.js';
import { previousMonthKey } from '../../services/shared/time.js';
import { startHarness, type Harness } from '../helpers.js';

const MONTH = 'M:2026-11';
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** Data for six months, departments registered, clock after the grace period. */
async function closable(opts: Parameters<typeof startHarness>[0] = {}) {
  h = await startHarness({ start: '2026-12-07T07:00:00Z', ...opts });
  await syncDepartments(h.rt.p, T, 'test', departments());
  let m = MONTH;
  for (let i = 0; i < 6; i++) {
    await ingestObservations(h.rt.p, T, 'test', { batchId: `b_${i}`, granularity: 'aggregate', observations: monthlyObservations(m, i, h.clock.now()) });
    m = previousMonthKey(m);
  }
  const { run } = await h.rt.orchestrator.startMonthClose(T, MONTH);
  return { h, runId: run.runId };
}

const withParams = (job: keyof typeof MOCK_WORKERS, extra: Record<string, unknown>): WorkerRegistry => {
  const base = MOCK_WORKERS[job]!;
  return { [job]: { ...base, run: (ctx: WorkerContext) => base.run({ ...ctx, job: { ...ctx.job, params: { ...ctx.job.params, ...extra } } } as never) } } as WorkerRegistry;
};

async function nothingPublished(h: Harness) {
  const latest = await h.call('GET', '/v1/reports/latest');
  expect(latest.body.state).toBe('awaiting_first_report');
  expect(h.delivered).toHaveLength(0);
}

describe('month close failure paths', () => {
  it('corrects an unsupported claim once and publishes only the corrected version', async () => {
    const { h, runId } = await closable({ workers: withParams('strategic_reasoning', { simulate: 'unsupported_claim' }) });
    const run = await h.rt.orchestrator.tick(runId);
    expect(run.status).toBe('succeeded');
    expect(run.context.reportVersion).toBe(2);
    expect(run.context.correctionAttempt).toBe(1);
    const latest = await h.call('GET', '/v1/reports/latest');
    expect(latest.body.report.reportVersion).toBe(2);
    expect(latest.body.versions).toEqual([{ version: 2, publishedAt: expect.any(String) }]);
    expect(h.delivered).toHaveLength(1);
    // Version 1 is never readable.
    const v1 = await h.call('GET', `/v1/reports/${latest.body.report.reportId}?version=1`);
    expect(v1.status).toBe(404);
  });

  it('blocks and publishes nothing when verification keeps failing', async () => {
    const { h, runId } = await closable({ workers: withParams('report_verification', { forceOutcome: 'needs_correction' }) });
    const run = await h.rt.orchestrator.tick(runId);
    expect(run.status).toBe('blocked');
    expect(run.steps.find((s) => s.name === 'verification')?.status).toBe('blocked');
    expect(run.context.correctionAttempt).toBe(1);
    await nothingPublished(h);
    // Ticking again does not try a second correction or publish.
    const again = await h.rt.orchestrator.tick(runId);
    expect(again.context.reportVersion).toBe(2);
    await nothingPublished(h);
  });

  it('blocks on cannot_verify', async () => {
    const { h, runId } = await closable({ workers: withParams('report_verification', { forceOutcome: 'cannot_verify' }) });
    const run = await h.rt.orchestrator.tick(runId);
    expect(run.status).toBe('blocked');
    await nothingPublished(h);
  });

  it('blocks on an exhausted budget without overspending', async () => {
    const { h, runId } = await closable({
      mutate: (cfg) => {
        const m = cfg.modelProfiles.find((x) => x.profileId === 'mock-strategy')!;
        m.monthlyBudgetMinor = 10;
      },
    });
    const run = await h.rt.orchestrator.tick(runId);
    expect(run.status).toBe('blocked');
    const s = run.steps.find((x) => x.name === 'strategic_report')!;
    expect(s.status).toBe('blocked');
    expect(s.error).toMatch(/budget/i);
    const totals = await h.rt.p.budget.totals(T, 'mock-strategy', '2026-12');
    expect(totals.committedMinor).toBe(0);
    expect(totals.reservedMinor).toBe(0);
    await nothingPublished(h);
  });

  it('blocks when a required worker is not installed (production without Gemini workers)', async () => {
    const { h, runId } = await closable({ workers: MOCK_WORKERS, mutate: (cfg) => void (cfg.mockWorkersAllowed = false) });
    const run = await h.rt.orchestrator.tick(runId);
    expect(run.status).toBe('blocked');
    expect(run.steps.find((x) => x.name === 'forecasting')?.status).toBe('skipped');
    expect(run.steps.find((x) => x.name === 'evidence_pack')?.error).toMatch(/not configured/);
    await nothingPublished(h);
  });

  it('refuses to publish mock output where non-live publication is not allowed', async () => {
    const { h, runId } = await closable({ mutate: (cfg) => void (cfg.allowNonLiveReportPublication = false) });
    const run = await h.rt.orchestrator.tick(runId);
    expect(run.status).toBe('blocked');
    expect(run.steps.find((x) => x.name === 'verification')?.error).toMatch(/live|mock|fixture/i);
    await nothingPublished(h);
  });

  it('pauses: a paused business does not run, and resumes when unpaused', async () => {
    const { h, runId } = await closable();
    const pause = await h.call('POST', '/v1/ops/pauses', { scopes: ['abmd.operate'], body: { target: { scope: 'tenant', tenantId: T }, paused: true, reason: 'test' } });
    expect(pause.status).toBe(200);
    expect((await h.rt.orchestrator.tick(runId)).status).toBe('paused');
    expect((await h.rt.orchestrator.getRun(runId))!.steps.every((s) => s.status === 'pending')).toBe(true);
    await h.call('POST', '/v1/ops/pauses', { scopes: ['abmd.operate'], body: { target: { scope: 'tenant', tenantId: T }, paused: false, reason: null } });
    expect((await h.rt.orchestrator.tick(runId)).status).toBe('succeeded');
  });

  it('operator rerun starts a new run id; a plain repeat does not', async () => {
    const { h, runId } = await closable({ workers: withParams('report_verification', { forceOutcome: 'cannot_verify' }) });
    await h.rt.orchestrator.tick(runId);
    const repeat = await h.call('POST', '/v1/ops/month-close', { scopes: ['abmd.operate'], body: { periodKey: MONTH, operatorRerun: false } });
    expect(repeat.body).toMatchObject({ runId, created: false });
    const rerun = await h.call('POST', '/v1/ops/month-close', { scopes: ['abmd.operate'], body: { periodKey: MONTH, operatorRerun: true } });
    expect(rerun.body).toMatchObject({ runId: `${runId}:r1`, created: true });
  });

  it('refuses a month that has not ended', async () => {
    h = await startHarness({ start: '2026-12-07T07:00:00Z' });
    const r = await h.call('POST', '/v1/ops/month-close', { scopes: ['abmd.operate'], body: { periodKey: 'M:2026-12', operatorRerun: false } });
    expect(r.status).toBe(400);
  });
});

describe('worker runner', () => {
  it('times out a hung worker, aborts it, and marks its open reservation ambiguous', async () => {
    h = await startHarness();
    let aborted = false;
    const hung: WorkerRegistry = {
      strategic_reasoning: {
        jobType: 'strategic_reasoning',
        implementation: { kind: 'mock', id: 'test.hung', version: '1' },
        async run(ctx) {
          await ctx.budget.reserve('mock-strategy', 'hung-call', 30);
          await new Promise((resolve) => ctx.signal.addEventListener('abort', () => ((aborted = true), resolve(null)), { once: true }));
          return { status: 'failed', error: { code: 'aborted', message: 'aborted', retryable: true } };
        },
      },
    };
    const runner = new WorkerRunner(h.rt.p, hung, new EnvSecretAccessor({}));
    const job = { jobId: 'job_timeout_1', jobType: 'strategic_reasoning' as const, tenantId: T, pipelineRunId: 'run_test', periodKey: MONTH, dataCutoffAt: h.clock.now().toISOString(), attempt: 1, deadlineAt: new Date(h.clock.t.getTime() + 50).toISOString(), paidModelsAllowed: false, params: {} };
    const result = await runner.run(job);
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('timeout');
    expect(aborted).toBe(true);
    const totals = await h.rt.p.budget.totals(T, 'mock-strategy', '2026-12');
    expect(totals.ambiguousMinor).toBe(30);
    expect(totals.reservedMinor).toBe(0);
    // An ambiguous call is not silently retried by the same job.
    const again = await runner.run({ ...job, deadlineAt: new Date(h.clock.t.getTime() + 50).toISOString() });
    expect(again.status).toBe('failed');
  });

  it('rejects worker output that breaks the contract and stores nothing', async () => {
    h = await startHarness();
    const bad: WorkerRegistry = {
      statistical_forecasting: { jobType: 'statistical_forecasting', implementation: { kind: 'mock', id: 'test.bad', version: '1' }, run: async () => ({ status: 'succeeded', output: { runs: [{ nonsense: true }], predictions: [] } as never }) },
    };
    const runner = new WorkerRunner(h.rt.p, bad, new EnvSecretAccessor({}));
    const r = await runner.run({ jobId: 'job_bad_1', jobType: 'statistical_forecasting', tenantId: T, pipelineRunId: 'run_test', periodKey: MONTH, dataCutoffAt: h.clock.now().toISOString(), attempt: 1, deadlineAt: new Date(h.clock.t.getTime() + 60_000).toISOString(), paidModelsAllowed: false, params: {} });
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('invalid_output');
    expect((await h.rt.p.stores.records.list('forecast_runs', T, {})).items).toHaveLength(0);
  });
});
