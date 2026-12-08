/**
 * Tests for `statistical_forecasting`, `historical_backtesting`, and
 * `forecast_model_selection`: short-history insufficient_data, cutoff leakage
 * protection, rolling-origin metrics, champion selection and BQML SQL + budget.
 *
 * OWNER: Gemini
 */
import { describe, expect, it } from 'vitest';
import type { ModelProfile } from '../../contracts/src/config.js';
import type { EntityTable, KpiObservation } from '../../contracts/src/entities.js';
import type { JobType, WorkerJob } from '../../contracts/src/intelligence.js';
import { sha256 } from '../../services/shared/hash.js';
import { nextMonthKey, periodBounds } from '../../services/shared/time.js';
import {
  buildArimaPlusCreateModelSql,
  buildArimaPlusForecastSql,
  createStatisticalForecastingWorker,
  extractMonthlyKpiSeries,
  forecastModelSelectionWorker,
  historicalBacktestingWorker,
  type BqmlExecutor,
} from '../forecasting/index.js';
import type { WorkerContext } from '../interfaces/index.js';

const TENANT = '00000000-0000-4000-8000-00000000a1b1';

function buildMonthlySeries(kpiId: string, values: Array<number | null>, startMonth = 'M:2026-01'): KpiObservation[] {
  const out: KpiObservation[] = [];
  let key = startMonth;
  for (let i = 0; i < values.length; i++) {
    const bounds = periodBounds(key);
    const availableAt = new Date(new Date(bounds.endUtc).getTime() + 3600_000).toISOString();
    const v = values[i]!;
    out.push({
      tenantId: TENANT,
      id: `obs_${kpiId}_${key}`,
      revision: 1,
      schemaVersion: '1.0.0',
      dataOrigin: 'fixture',
      recordedAt: availableAt,
      recordedBy: 'test',
      supersedesRevision: null,
      changeReason: null,
      entity: 'kpi_observation',
      observationId: `obs_${kpiId}_${key}`,
      departmentId: null,
      kpiId,
      definitionVersion: 1,
      period: bounds,
      valueStatus: v === null ? 'missing' : 'reported',
      value: v,
      unit: 'count',
      numerator: null,
      denominator: null,
      target: null,
      sourceSystem: 'fixture',
      sourceReference: `ref:${kpiId}:${key}`,
      coverage: { ratio: v === null ? null : 1, note: null },
      cohort: null,
      verificationStatus: 'verified',
      eventTimestamp: bounds.endUtc,
      availabilityTimestamp: availableAt,
      ingestionTimestamp: availableAt,
      freshness: 'fresh',
      dataQualityStatus: v === null ? 'missing' : v === 0 ? 'zero' : 'verified',
      idempotencyKey: `idem_${kpiId}_${key}`,
      payloadHash: sha256(`${kpiId}:${key}:${v}`),
    });
    key = nextMonthKey(key);
  }
  return out;
}

function makeContext(opts: {
  jobType: JobType;
  cutoffAt: string;
  paidModelsAllowed?: boolean;
  records?: Partial<Record<EntityTable, Array<Record<string, unknown>>>>;
  bqmlProfileEnabled?: boolean;
}): { ctx: WorkerContext; budgetCalls: string[] } {
  const budgetCalls: string[] = [];
  const store = opts.records ?? {};
  const bqmlProfile: ModelProfile = {
    profileId: 'bqml-forecast',
    purpose: 'statistical_forecasting',
    provider: 'bigquery-ml',
    modelId: 'ARIMA_PLUS',
    endpointLocation: 'europe-west2',
    requiredLocation: 'europe-west2',
    reasoningEffort: null,
    effortSupport: 'not_applicable',
    maxInputTokens: 1,
    maxOutputTokens: 1,
    perExecutionBudgetMinor: 100,
    monthlyBudgetMinor: 500,
    retry: { maxAttempts: 1, backoffSeconds: 60 },
    enabled: Boolean(opts.bqmlProfileEnabled),
    paid: true,
    budgetApprovedBy: opts.bqmlProfileEnabled ? 'Antz' : null,
    allowMaxEffort: false,
    fallback: { policy: 'none', profileIds: [] },
    pricing: { inputPerMillionMinor: 0, outputPerMillionMinor: 0, verifiedAt: '2026-12-08T00:00:00Z' },
  };
  const job: WorkerJob = {
    jobId: `job_${opts.jobType}_1`,
    jobType: opts.jobType,
    tenantId: TENANT,
    pipelineRunId: 'run_fc_1',
    periodKey: 'M:2026-11',
    dataCutoffAt: opts.cutoffAt,
    attempt: 1,
    deadlineAt: new Date(new Date(opts.cutoffAt).getTime() + 60_000).toISOString(),
    paidModelsAllowed: Boolean(opts.paidModelsAllowed),
    params: {},
  };
  const ctx: WorkerContext = {
    job,
    signal: new AbortController().signal,
    now: () => new Date(opts.cutoffAt),
    assertNotPaused: async () => {},
    records: {
      async latest(table, id) {
        return ((store[table] ?? []).filter((r) => r.id === id).at(-1) as never) ?? null;
      },
      async list(table, query = {}) {
        let items = [...(store[table] ?? [])];
        if (query.where) {
          items = items.filter((item) =>
            Object.entries(query.where!).every(([k, v]) => {
              if (k === 'period.granularity') return (item.period as { granularity: string })?.granularity === v;
              return item[k] === v;
            }),
          );
        }
        return { items: items.slice(0, query.limit ?? 500) as never, nextCursor: null };
      },
      async history(table, id) {
        return (store[table] ?? []).filter((r) => r.id === id) as never;
      },
    },
    objects: {
      put: async () => ({ uri: 'mem://x', sha256: sha256('x') }),
      get: async () => null,
    },
    budget: {
      async reserve(_p, key) {
        budgetCalls.push(`reserve:${key}`);
        return { outcome: 'reserved', status: 'reserved', reservationId: 'res_1' };
      },
      async commit(key) {
        budgetCalls.push(`commit:${key}`);
      },
      async release(key) {
        budgetCalls.push(`release:${key}`);
      },
      async markAmbiguous(key) {
        budgetCalls.push(`ambiguous:${key}`);
      },
      estimate: () => 5,
    },
    models: {
      profileFor: () => bqmlProfile,
      assertCallable(id) {
        if (id !== 'bqml-forecast' || !bqmlProfile.enabled) throw new Error('Profile disabled');
        return bqmlProfile;
      },
    },
    secrets: { get: async () => '' },
    log: { info() {}, warn() {}, error() {} },
  };
  return { ctx, budgetCalls };
}

describe('statistical_forecasting, backtesting & model selection', () => {
  it('returns insufficient_data when every KPI has fewer than 6 monthly reported points', async () => {
    const obs = buildMonthlySeries('qualified_enquiries', [10, 12, 14, 16, 18], 'M:2026-07');
    const worker = createStatisticalForecastingWorker();
    const { ctx } = makeContext({
      jobType: 'statistical_forecasting',
      cutoffAt: '2026-12-07T07:00:00.000Z',
      records: { kpi_observations: obs },
    });
    const res = await worker.run(ctx);
    expect(res.status).toBe('insufficient_data');
    if (res.status !== 'insufficient_data') return;
    expect(res.output?.predictions).toHaveLength(0);
    expect(res.output?.runs[0]?.dataSufficiency).toBe('insufficient');
  });

  it('excludes observations after dataCutoffAt and preserves missing periods without zero-filling', async () => {
    const obs = buildMonthlySeries('qualified_enquiries', [10, 12, null, 16, 18, 20, 22, 999], 'M:2026-05');
    // Cutoff before M:2026-12 availability (2027-01-01T01:00:00Z), so 999 must be excluded and null stays excluded
    const extracted = extractMonthlyKpiSeries(obs, '2026-12-07T07:00:00.000Z');
    const pts = extracted.get('qualified_enquiries')!;
    expect(pts.map((p) => p.value)).toEqual([10, 12, 16, 18, 20, 22]);

    const worker = createStatisticalForecastingWorker();
    const { ctx } = makeContext({
      jobType: 'statistical_forecasting',
      cutoffAt: '2026-12-07T07:00:00.000Z',
      records: { kpi_observations: obs },
    });
    const res = await worker.run(ctx);
    expect(res.status).toBe('succeeded');
    if (res.status !== 'succeeded') return;
    expect(res.output.predictions).toHaveLength(3);
    for (const p of res.output.predictions) {
      expect(Number(p.lower)).toBeLessThanOrEqual(Number(p.pointEstimate));
      expect(Number(p.pointEstimate)).toBeLessThanOrEqual(Number(p.upper));
      expect(Number(p.pointEstimate)).toBeLessThan(100); // Proves 999 post-cutoff value was never seen
    }
  });

  it('runs rolling-origin backtesting and selects the lowest-error champion model', async () => {
    const obs = buildMonthlySeries('qualified_enquiries', [10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32], 'M:2025-12');
    const { ctx: btCtx } = makeContext({
      jobType: 'historical_backtesting',
      cutoffAt: '2026-12-07T07:00:00.000Z',
      records: { kpi_observations: obs },
    });
    const btRes = await historicalBacktestingWorker.run(btCtx);
    expect(btRes.status).toBe('succeeded');
    if (btRes.status !== 'succeeded') return;
    expect(btRes.output.evaluations.length).toBeGreaterThanOrEqual(12);

    const { ctx: selCtx } = makeContext({
      jobType: 'forecast_model_selection',
      cutoffAt: '2026-12-07T07:00:00.000Z',
      records: { forecast_evaluations: btRes.output.evaluations },
    });
    const selRes = await forecastModelSelectionWorker.run(selCtx);
    expect(selRes.status).toBe('succeeded');
    if (selRes.status !== 'succeeded') return;
    expect(selRes.output.modelVersions.filter((m) => m.role === 'champion')).toHaveLength(1);
    expect(selRes.output.modelVersions).toHaveLength(3);
  });

  it('builds europe-west2 BigQuery ML ARIMA_PLUS SQL and follows budget lifecycle with mock executor', async () => {
    const createSql = buildArimaPlusCreateModelSql({
      dataset: 'abmd_intelligence_dev',
      modelName: 'arima_qe',
      sourceTable: 'abmd_dev.kpi_observations',
    });
    const fcSql = buildArimaPlusForecastSql({
      dataset: 'abmd_intelligence_dev',
      modelName: 'arima_qe',
      horizonPeriods: 3,
      confidenceLevel: 0.8,
    });
    expect(createSql).toContain("model_type = 'ARIMA_PLUS'");
    expect(createSql).toContain('availability_timestamp <= @dataCutoffAt');
    expect(fcSql).toContain('ML.FORECAST');

    const bqmlMock: BqmlExecutor = {
      async forecastArimaPlus(input) {
        expect(input.location).toBe('europe-west2');
        expect(input.dataset).toBe('abmd_intelligence_dev');
        return {
          bqmlModel: 'abmd_intelligence_dev.arima_qe',
          bytesBilled: 10_485_760,
          predictions: [
            { forecastTimestamp: '2026-12-01T00:00:00Z', pointEstimate: 24, lower: 20, upper: 28 },
            { forecastTimestamp: '2027-01-01T00:00:00Z', pointEstimate: 26, lower: 21, upper: 31 },
            { forecastTimestamp: '2027-02-01T00:00:00Z', pointEstimate: 28, lower: 22, upper: 34 },
          ],
        };
      },
    };

    const obs = buildMonthlySeries('qualified_enquiries', [10, 12, 14, 16, 18, 20, 22], 'M:2026-05');
    const { ctx, budgetCalls } = makeContext({
      jobType: 'statistical_forecasting',
      cutoffAt: '2026-12-07T07:00:00.000Z',
      paidModelsAllowed: true,
      bqmlProfileEnabled: true,
      records: { kpi_observations: obs },
    });
    const worker = createStatisticalForecastingWorker({ bqml: bqmlMock, dataset: 'abmd_intelligence_dev' });
    const res = await worker.run(ctx);
    expect(res.status).toBe('succeeded');
    if (res.status !== 'succeeded') return;
    expect(res.output.predictions[0]!.modelType).toBe('bqml_arima_plus');
    expect(budgetCalls).toEqual([
      'reserve:job_statistical_forecasting_1:bqml:qualified_enquiries',
      'commit:job_statistical_forecasting_1:bqml:qualified_enquiries',
    ]);
  });
});
