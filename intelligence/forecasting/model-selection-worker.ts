/**
 * Production forecast model selection worker (`forecast_model_selection`).
 * Compares historical backtest evaluations across candidate models and
 * promotes the lowest-error model to `champion`, recording `ForecastModelVersion`
 * roles (`champion`, `challenger`, `baseline`).
 *
 * OWNER: Gemini
 */
import type { ImplementationRef } from '../../contracts/src/common.js';
import type { ForecastEvaluation } from '../../contracts/src/entities.js';
import type { IntelligenceWorker, JobOutput, WorkerContext } from '../interfaces/index.js';
import { DEFAULT_INTERVAL_LEVEL } from './bqml.js';

export const FORECAST_MODEL_SELECTION_IMPL: ImplementationRef = {
  kind: 'production',
  id: 'abmd.gemini.forecast_model_selection',
  version: '1.0.0',
};

const MODEL_META: Record<string, { modelType: string; bqmlModel: string | null; params: Record<string, unknown>; isBaseline: boolean }> = {
  'damped_trend_ets-v1': { modelType: 'damped_trend_ets', bqmlModel: null, params: { phiRange: [0.8, 0.9], intervalLevel: DEFAULT_INTERVAL_LEVEL }, isBaseline: false },
  'ets_holt_linear-v1': { modelType: 'ets_holt_linear', bqmlModel: null, params: { intervalLevel: DEFAULT_INTERVAL_LEVEL }, isBaseline: false },
  'naive_drift-v1': { modelType: 'naive_drift', bqmlModel: null, params: { intervalLevel: DEFAULT_INTERVAL_LEVEL }, isBaseline: true },
};

export const forecastModelSelectionWorker: IntelligenceWorker<'forecast_model_selection'> = {
  jobType: 'forecast_model_selection',
  implementation: FORECAST_MODEL_SELECTION_IMPL,

  async run(ctx: WorkerContext) {
    const evaluations = (await ctx.records.list<ForecastEvaluation>('forecast_evaluations', { limit: 2000 })).items;
    if (!evaluations.length) {
      return {
        status: 'insufficient_data',
        output: { modelVersions: [] },
        reason: 'No historical backtest evaluations available for model selection',
      };
    }

    const byModel = new Map<string, { mase: number[]; smape: number[]; rmse: number[]; coverage: number[] }>();
    for (const ev of evaluations) {
      let bucket = byModel.get(ev.modelVersionId);
      if (!bucket) {
        bucket = { mase: [], smape: [], rmse: [], coverage: [] };
        byModel.set(ev.modelVersionId, bucket);
      }
      if (ev.metric === 'mase') bucket.mase.push(ev.value);
      else if (ev.metric === 'smape') bucket.smape.push(ev.value);
      else if (ev.metric === 'rmse') bucket.rmse.push(ev.value);
      else if (ev.metric === 'interval_coverage') bucket.coverage.push(ev.value);
    }

    const mean = (arr: number[]) => (arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : Number.POSITIVE_INFINITY);

    const ranked = [...byModel.entries()]
      .map(([modelVersionId, scores]) => ({
        modelVersionId,
        meanMase: mean(scores.mase),
        meanSmape: mean(scores.smape),
        meanRmse: mean(scores.rmse),
        meanCoverage: scores.coverage.length ? scores.coverage.reduce((s, x) => s + x, 0) / scores.coverage.length : null,
      }))
      .sort((a, b) => {
        if (a.meanMase !== b.meanMase) return a.meanMase - b.meanMase;
        if (a.meanSmape !== b.meanSmape) return a.meanSmape - b.meanSmape;
        if (a.meanRmse !== b.meanRmse) return a.meanRmse - b.meanRmse;
        const covA = a.meanCoverage === null ? 1 : Math.abs(a.meanCoverage - DEFAULT_INTERVAL_LEVEL);
        const covB = b.meanCoverage === null ? 1 : Math.abs(b.meanCoverage - DEFAULT_INTERVAL_LEVEL);
        return covA - covB;
      });

    const trainedAt = ctx.now().toISOString();
    const modelVersions: JobOutput<'forecast_model_selection'>['modelVersions'] = ranked.map((item, idx) => {
      const meta = MODEL_META[item.modelVersionId] ?? {
        modelType: item.modelVersionId.replace(/-v\d+$/, ''),
        bqmlModel: null,
        params: {},
        isBaseline: false,
      };
      const role: 'champion' | 'challenger' | 'baseline' = idx === 0 ? 'champion' : meta.isBaseline ? 'baseline' : 'challenger';
      return {
        entity: 'forecast_model_version',
        id: item.modelVersionId,
        modelVersionId: item.modelVersionId,
        modelType: meta.modelType,
        bqmlModel: meta.bqmlModel,
        params: {
          ...meta.params,
          backtestMeanMase: Number.isFinite(item.meanMase) ? Number(item.meanMase.toFixed(4)) : null,
          backtestMeanSmape: Number.isFinite(item.meanSmape) ? Number(item.meanSmape.toFixed(4)) : null,
          backtestMeanRmse: Number.isFinite(item.meanRmse) ? Number(item.meanRmse.toFixed(4)) : null,
          backtestIntervalCoverage: item.meanCoverage === null ? null : Number(item.meanCoverage.toFixed(4)),
        },
        trainedAt,
        dataCutoffAt: ctx.job.dataCutoffAt,
        role,
        implementation: FORECAST_MODEL_SELECTION_IMPL,
      };
    });

    return {
      status: 'succeeded',
      output: { modelVersions: modelVersions.slice(0, 200) },
    };
  },
};
