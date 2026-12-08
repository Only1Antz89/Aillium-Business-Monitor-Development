/**
 * Production historical backtesting worker (`historical_backtesting`).
 * Runs rolling-origin expanding-window evaluation over monthly KPI history
 * up to `dataCutoffAt`, computing honest accuracy and interval-coverage
 * metrics (`mape`, `smape`, `mase`, `rmse`, `interval_coverage`).
 *
 * OWNER: Gemini
 */
import type { ImplementationRef } from '../../contracts/src/common.js';
import type { KpiObservation } from '../../contracts/src/entities.js';
import { deterministicId } from '../../services/shared/hash.js';
import type { IntelligenceWorker, JobOutput, WorkerContext } from '../interfaces/index.js';
import {
  extractMonthlyKpiSeries,
  forecastSeriesWithModel,
  MIN_MONTHLY_POINTS,
  type LocalModelType,
  type MonthlyPoint,
} from './bqml.js';

export const HISTORICAL_BACKTESTING_IMPL: ImplementationRef = {
  kind: 'production',
  id: 'abmd.gemini.historical_backtesting',
  version: '1.0.0',
};

const CANDIDATE_MODELS: Array<{ versionId: string; modelType: LocalModelType }> = [
  { versionId: 'damped_trend_ets-v1', modelType: 'damped_trend_ets' },
  { versionId: 'ets_holt_linear-v1', modelType: 'ets_holt_linear' },
  { versionId: 'naive_drift-v1', modelType: 'naive_drift' },
];

export interface BacktestMetrics {
  folds: number;
  from: string;
  to: string;
  rmse: number;
  smape: number;
  mape: number | null;
  mase: number | null;
  intervalCoverage: number;
}

export function evaluateRollingOrigin(series: MonthlyPoint[], modelType: LocalModelType): BacktestMetrics | null {
  const n = series.length;
  if (n < MIN_MONTHLY_POINTS) return null;

  const initialWindow = Math.max(4, n - Math.min(4, Math.floor(n / 2)));
  const errors: number[] = [];
  const absPctErrors: number[] = [];
  const symPctErrors: number[] = [];
  let zeroActualSeen = false;
  let insideInterval = 0;

  for (let trainEnd = initialWindow; trainEnd < n; trainEnd++) {
    const train = series.slice(0, trainEnd);
    const actual = series[trainEnd]!.value;
    const pred = forecastSeriesWithModel(train, 1, modelType).forecasts[0]!;
    const err = actual - pred.pointEstimate;
    errors.push(err);
    if (actual === 0) zeroActualSeen = true;
    else absPctErrors.push(Math.abs(err) / Math.abs(actual));

    const denom = Math.abs(actual) + Math.abs(pred.pointEstimate);
    symPctErrors.push(denom === 0 ? 0 : (2 * Math.abs(err)) / denom);

    if (actual >= pred.lower && actual <= pred.upper) insideInterval += 1;
  }

  const folds = errors.length;
  if (!folds) return null;

  const rmse = Math.sqrt(errors.reduce((s, e) => s + e * e, 0) / folds);
  const mae = errors.reduce((s, e) => s + Math.abs(e), 0) / folds;
  const smape = symPctErrors.reduce((s, v) => s + v, 0) / folds;
  const mape = zeroActualSeen ? null : absPctErrors.reduce((s, v) => s + v, 0) / folds;

  // In-sample naive 1-step MAE over full series for MASE denominator.
  let naiveMae = 0;
  for (let i = 1; i < n; i++) {
    naiveMae += Math.abs(series[i]!.value - series[i - 1]!.value);
  }
  naiveMae /= Math.max(1, n - 1);
  const mase = naiveMae > 0 ? mae / naiveMae : null;

  return {
    folds,
    from: series[initialWindow]!.startUtc,
    to: series[n - 1]!.endUtc,
    rmse: Number(rmse.toFixed(6)),
    smape: Number(smape.toFixed(6)),
    mape: mape === null ? null : Number(mape.toFixed(6)),
    mase: mase === null ? null : Number(mase.toFixed(6)),
    intervalCoverage: Number((insideInterval / folds).toFixed(4)),
  };
}

export const historicalBacktestingWorker: IntelligenceWorker<'historical_backtesting'> = {
  jobType: 'historical_backtesting',
  implementation: HISTORICAL_BACKTESTING_IMPL,

  async run(ctx: WorkerContext) {
    const observations = (await ctx.records.list<KpiObservation>('kpi_observations', {
      where: { 'period.granularity': 'month', departmentId: null },
      limit: 1000,
      orderBy: { field: 'period.startUtc', direction: 'asc' },
    })).items;

    const byKpi = extractMonthlyKpiSeries(observations, ctx.job.dataCutoffAt);
    const eligible = [...byKpi.entries()].filter(([, pts]) => pts.length >= MIN_MONTHLY_POINTS);

    if (!eligible.length) {
      return {
        status: 'insufficient_data',
        output: { evaluations: [] },
        reason: `Fewer than ${MIN_MONTHLY_POINTS} monthly reported points for every KPI`,
      };
    }

    const evaluations: JobOutput<'historical_backtesting'>['evaluations'] = [];

    for (const [kpiId, series] of eligible) {
      if (ctx.signal.aborted) {
        return { status: 'failed', error: { code: 'aborted', message: 'Backtesting aborted at deadline', retryable: true } };
      }

      for (const candidate of CANDIDATE_MODELS) {
        const metrics = evaluateRollingOrigin(series, candidate.modelType);
        if (!metrics) continue;

        const backtestWindow = { from: metrics.from, to: metrics.to, folds: metrics.folds };
        const pushMetric = (metric: 'rmse' | 'smape' | 'mape' | 'mase' | 'interval_coverage', value: number) => {
          evaluations.push({
            entity: 'forecast_evaluation',
            id: deterministicId('fev', ctx.job.tenantId, ctx.job.jobId, candidate.versionId, kpiId, metric),
            modelVersionId: candidate.versionId,
            kpiId,
            metric,
            value,
            backtestWindow,
            implementation: HISTORICAL_BACKTESTING_IMPL,
          });
        };

        pushMetric('rmse', metrics.rmse);
        pushMetric('smape', metrics.smape);
        if (metrics.mape !== null) pushMetric('mape', metrics.mape);
        if (metrics.mase !== null) pushMetric('mase', metrics.mase);
        pushMetric('interval_coverage', metrics.intervalCoverage);
      }
    }

    if (!evaluations.length) {
      return {
        status: 'insufficient_data',
        output: { evaluations: [] },
        reason: 'Unable to form rolling-origin backtest folds',
      };
    }

    return {
      status: 'succeeded',
      output: { evaluations: evaluations.slice(0, 5000) },
    };
  },
};
