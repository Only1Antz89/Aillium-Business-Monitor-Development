/**
 * Production statistical forecasting worker (`statistical_forecasting`).
 * Uses BigQuery ML `ARIMA_PLUS` in `europe-west2` when live cloud execution
 * is enabled and budget-approved, or the champion local statistical ETS
 * model in offline/fixture environments. Never invents data for fewer than
 * 6 monthly points.
 *
 * OWNER: Gemini
 */
import type { ImplementationRef } from '../../contracts/src/common.js';
import type { ForecastModelVersion, KpiObservation } from '../../contracts/src/entities.js';
import { deterministicId } from '../../services/shared/hash.js';
import { nextMonthKey, periodBounds } from '../../services/shared/time.js';
import type { IntelligenceWorker, JobOutput, WorkerContext } from '../interfaces/index.js';
import {
  DEFAULT_INTERVAL_LEVEL,
  extractMonthlyKpiSeries,
  forecastSeriesWithModel,
  MIN_MONTHLY_POINTS,
  type BqmlExecutor,
  type LocalModelType,
} from './bqml.js';

export const STATISTICAL_FORECASTING_IMPL: ImplementationRef = {
  kind: 'production',
  id: 'abmd.gemini.statistical_forecasting',
  version: '1.0.0',
};

export interface ForecastingDeps {
  bqml?: BqmlExecutor;
  dataset?: string;
}

function asLocalModelType(modelType: string | undefined): LocalModelType {
  if (modelType === 'ets_holt_linear' || modelType === 'naive_drift' || modelType === 'damped_trend_ets') {
    return modelType;
  }
  return 'damped_trend_ets';
}

export function createStatisticalForecastingWorker(
  deps: ForecastingDeps = {},
): IntelligenceWorker<'statistical_forecasting'> {
  return {
    jobType: 'statistical_forecasting',
    implementation: STATISTICAL_FORECASTING_IMPL,

    async run(ctx: WorkerContext) {
      const startedAt = ctx.now().toISOString();
      const horizonPeriods = typeof ctx.job.params.horizonPeriods === 'number'
        ? Math.min(24, Math.max(1, Math.floor(ctx.job.params.horizonPeriods)))
        : 3;
      const runId = deterministicId('fc', ctx.job.tenantId, ctx.job.jobId);

      const [observations, modelVersions] = await Promise.all([
        ctx.records.list<KpiObservation>('kpi_observations', {
          where: { 'period.granularity': 'month', departmentId: null },
          limit: 1000,
          orderBy: { field: 'period.startUtc', direction: 'asc' },
        }).then((r) => r.items),
        ctx.records.list<ForecastModelVersion>('forecast_model_versions', { limit: 100 }).then((r) => r.items),
      ]);

      const byKpi = extractMonthlyKpiSeries(observations, ctx.job.dataCutoffAt);
      const eligible = [...byKpi.entries()].filter(([, pts]) => pts.length >= MIN_MONTHLY_POINTS);

      if (!eligible.length) {
        const now = ctx.now().toISOString();
        return {
          status: 'insufficient_data',
          output: {
            runs: [
              {
                entity: 'forecast_run',
                id: runId,
                runId,
                pipelineRunId: ctx.job.pipelineRunId,
                kpiIds: [],
                horizonPeriods,
                granularity: 'month',
                dataCutoffAt: ctx.job.dataCutoffAt,
                modelVersionId: null,
                status: 'insufficient_data',
                dataSufficiency: 'insufficient',
                startedAt,
                completedAt: now,
                implementation: STATISTICAL_FORECASTING_IMPL,
              },
            ],
            predictions: [],
          },
          reason: `Fewer than ${MIN_MONTHLY_POINTS} monthly reported observations available for every KPI up to ${ctx.job.dataCutoffAt}`,
        };
      }

      const champion = modelVersions.find((m) => m.role === 'champion') ?? null;
      const maxPoints = Math.max(...eligible.map(([, pts]) => pts.length));
      const dataSufficiency = maxPoints >= 12 ? 'sufficient' : 'limited';

      let canUseBqml = false;
      if (deps.bqml && ctx.job.paidModelsAllowed) {
        try {
          ctx.models.assertCallable('bqml-forecast');
          canUseBqml = true;
        } catch {
          canUseBqml = false;
        }
      }

      const predictions: JobOutput<'statistical_forecasting'>['predictions'] = [];
      let chosenModelVersionId = champion?.modelVersionId ?? 'damped_trend_ets-v1';

      for (const [kpiId, series] of eligible) {
        if (ctx.signal.aborted) {
          return { status: 'failed', error: { code: 'aborted', message: 'Forecasting aborted at deadline', retryable: true } };
        }

        if (canUseBqml && deps.bqml) {
          const key = `${ctx.job.jobId}:bqml:${kpiId}`;
          const est = ctx.budget.estimate('bqml-forecast', 1, 1);
          const resv = await ctx.budget.reserve('bqml-forecast', key, est);
          if (resv.outcome === 'reserved' || resv.status === 'released') {
            let certainlyDidNotRun = true;
            try {
              certainlyDidNotRun = false;
              const bqOut = await deps.bqml.forecastArimaPlus({
                dataset: deps.dataset ?? 'abmd_intelligence_dev',
                location: 'europe-west2',
                maximumBytesBilled: 1_073_741_824,
                tenantId: ctx.job.tenantId,
                kpiId,
                dataCutoffAt: ctx.job.dataCutoffAt,
                horizonPeriods,
                confidenceLevel: DEFAULT_INTERVAL_LEVEL,
                series,
                signal: ctx.signal,
              });
              await ctx.budget.commit(key, { actualCostMinor: est });
              chosenModelVersionId = bqOut.bqmlModel;
              let nextKey = series[series.length - 1]!.periodKey;
              for (let i = 0; i < bqOut.predictions.length; i++) {
                const p = bqOut.predictions[i]!;
                nextKey = nextMonthKey(nextKey);
                predictions.push({
                  entity: 'forecast_prediction',
                  id: deterministicId('fp', runId, kpiId, i + 1),
                  runId,
                  kpiId,
                  period: periodBounds(nextKey),
                  pointEstimate: p.pointEstimate,
                  lower: p.lower,
                  upper: p.upper,
                  intervalLevel: DEFAULT_INTERVAL_LEVEL,
                  modelType: 'bqml_arima_plus',
                  implementation: STATISTICAL_FORECASTING_IMPL,
                });
              }
              continue;
            } catch (err) {
              if (certainlyDidNotRun) await ctx.budget.release(key);
              else await ctx.budget.markAmbiguous(key);
              return {
                status: 'failed',
                error: {
                  code: 'bqml_failed',
                  message: err instanceof Error ? err.message : 'BigQuery ML forecasting failed',
                  retryable: true,
                },
              };
            }
          }
        }

        const localModel = asLocalModelType(champion?.modelType);
        chosenModelVersionId = champion?.modelVersionId ?? `${localModel}-v1`;
        const { forecasts } = forecastSeriesWithModel(series, horizonPeriods, localModel);
        for (let i = 0; i < forecasts.length; i++) {
          const f = forecasts[i]!;
          predictions.push({
            entity: 'forecast_prediction',
            id: deterministicId('fp', runId, kpiId, i + 1),
            runId,
            kpiId,
            period: periodBounds(f.periodKey),
            pointEstimate: f.pointEstimate,
            lower: f.lower,
            upper: f.upper,
            intervalLevel: DEFAULT_INTERVAL_LEVEL,
            modelType: localModel,
            implementation: STATISTICAL_FORECASTING_IMPL,
          });
        }
      }

      const completedAt = ctx.now().toISOString();
      return {
        status: 'succeeded',
        output: {
          runs: [
            {
              entity: 'forecast_run',
              id: runId,
              runId,
              pipelineRunId: ctx.job.pipelineRunId,
              kpiIds: eligible.map(([k]) => k),
              horizonPeriods,
              granularity: 'month',
              dataCutoffAt: ctx.job.dataCutoffAt,
              modelVersionId: chosenModelVersionId,
              status: 'completed',
              dataSufficiency,
              startedAt,
              completedAt,
              implementation: STATISTICAL_FORECASTING_IMPL,
            },
          ],
          predictions: predictions.slice(0, 5000),
        },
      };
    },
  };
}

export const statisticalForecastingWorker = createStatisticalForecastingWorker();
