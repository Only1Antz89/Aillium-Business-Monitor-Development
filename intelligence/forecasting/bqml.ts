/**
 * BigQuery ML SQL builders (ARIMA_PLUS in abmd_intelligence_<env>, europe-west2)
 * and deterministic statistical time-series models (Holt linear, damped trend,
 * naive drift) for local/offline forecasting and rolling-origin backtesting.
 *
 * OWNER: Gemini
 */
import type { KpiObservation, KpiUnit } from '../../contracts/src/entities.js';
import { nextMonthKey } from '../../services/shared/time.js';

export const MIN_MONTHLY_POINTS = 6;
export const DEFAULT_INTERVAL_LEVEL = 0.8;
const Z_80 = 1.2815515655446004;

export interface MonthlyPoint {
  periodKey: string;
  startUtc: string;
  endUtc: string;
  value: number;
  unit: KpiUnit;
  observationId: string;
}

export interface ForecastPoint {
  periodKey: string;
  pointEstimate: number;
  lower: number;
  upper: number;
}

export type LocalModelType = 'damped_trend_ets' | 'ets_holt_linear' | 'naive_drift';

export interface BqmlForecastPoint {
  forecastTimestamp: string;
  pointEstimate: number;
  lower: number;
  upper: number;
}

export interface BqmlExecutor {
  forecastArimaPlus(input: {
    dataset: string;
    location: 'europe-west2';
    maximumBytesBilled: number;
    tenantId: string;
    kpiId: string;
    dataCutoffAt: string;
    horizonPeriods: number;
    confidenceLevel: number;
    series: MonthlyPoint[];
    signal: AbortSignal;
  }): Promise<{
    bqmlModel: string;
    predictions: BqmlForecastPoint[];
    bytesBilled: number;
  }>;
}

/**
 * Extract monthly reported KPI series up to `dataCutoffAt`, keeping the latest
 * revision per period, ordered ascending by `period.startUtc`.
 * Missing periods stay absent (never zero-filled).
 */
export function extractMonthlyKpiSeries(
  observations: KpiObservation[],
  dataCutoffAt: string,
): Map<string, MonthlyPoint[]> {
  const cutoffMs = new Date(dataCutoffAt).getTime();
  const perKpiPeriod = new Map<string, Map<string, KpiObservation>>();

  for (const obs of observations) {
    if (obs.period.granularity !== 'month' || obs.departmentId !== null) continue;
    if (new Date(obs.availabilityTimestamp).getTime() > cutoffMs) continue;
    if (new Date(obs.recordedAt).getTime() > cutoffMs) continue;

    let byPeriod = perKpiPeriod.get(obs.kpiId);
    if (!byPeriod) {
      byPeriod = new Map();
      perKpiPeriod.set(obs.kpiId, byPeriod);
    }
    const prev = byPeriod.get(obs.period.key);
    if (!prev || obs.revision > prev.revision) {
      byPeriod.set(obs.period.key, obs);
    }
  }

  const out = new Map<string, MonthlyPoint[]>();
  for (const [kpiId, byPeriod] of perKpiPeriod.entries()) {
    const pts = [...byPeriod.values()]
      .filter((o) => o.valueStatus === 'reported' && o.value !== null)
      .sort((a, b) => a.period.startUtc.localeCompare(b.period.startUtc))
      .map((o) => ({
        periodKey: o.period.key,
        startUtc: o.period.startUtc,
        endUtc: o.period.endUtc,
        value: o.value!,
        unit: o.unit,
        observationId: o.observationId,
      }));
    if (pts.length) out.set(kpiId, pts);
  }
  return out;
}

/** Build BigQuery ML ARIMA_PLUS CREATE MODEL SQL scoped to tenant, KPI and cutoff. */
export function buildArimaPlusCreateModelSql(params: {
  dataset: string;
  modelName: string;
  sourceTable: string;
}): string {
  return [
    `CREATE OR REPLACE MODEL \`${params.dataset}.${params.modelName}\``,
    `OPTIONS(`,
    `  model_type = 'ARIMA_PLUS',`,
    `  time_series_timestamp_col = 'period_start_utc',`,
    `  time_series_data_col = 'value',`,
    `  auto_arima = TRUE,`,
    `  data_frequency = 'MONTHLY',`,
    `  holiday_region = 'GB',`,
    `  clean_spikes_and_dips = TRUE`,
    `) AS`,
    `SELECT`,
    `  TIMESTAMP(period_start_utc) AS period_start_utc,`,
    `  value`,
    `FROM \`${params.sourceTable}\``,
    `WHERE tenant_id = @tenantId`,
    `  AND kpi_id = @kpiId`,
    `  AND department_id IS NULL`,
    `  AND granularity = 'month'`,
    `  AND value_status = 'reported'`,
    `  AND value IS NOT NULL`,
    `  AND availability_timestamp <= @dataCutoffAt`,
    `QUALIFY ROW_NUMBER() OVER (PARTITION BY period_key ORDER BY revision DESC) = 1`,
    `ORDER BY period_start_utc ASC;`,
  ].join('\n');
}

export function buildArimaPlusForecastSql(params: {
  dataset: string;
  modelName: string;
  horizonPeriods: number;
  confidenceLevel: number;
}): string {
  return [
    `SELECT`,
    `  forecast_timestamp,`,
    `  forecast_value AS point_estimate,`,
    `  prediction_interval_lower_bound AS lower_bound,`,
    `  prediction_interval_upper_bound AS upper_bound`,
    `FROM ML.FORECAST(`,
    `  MODEL \`${params.dataset}.${params.modelName}\`,`,
    `  STRUCT(${params.horizonPeriods} AS horizon, ${params.confidenceLevel} AS confidence_level)`,
    `);`,
  ].join('\n');
}

export function buildArimaPlusEvaluateSql(params: {
  dataset: string;
  modelName: string;
}): string {
  return [
    `SELECT`,
    `  *`,
    `FROM ML.ARIMA_EVALUATE(`,
    `  MODEL \`${params.dataset}.${params.modelName}\``,
    `);`,
  ].join('\n');
}

function clampToUnitDomain(val: number, unit: KpiUnit): number {
  if (unit === 'ratio') return Math.min(1, Math.max(0, val));
  if (unit === 'percent') return Math.min(100, Math.max(0, val));
  return Math.max(0, val);
}

function runEts(
  values: number[],
  horizon: number,
  unit: KpiUnit,
  lastPeriodKey: string,
  damped: boolean,
): { forecasts: ForecastPoint[]; params: Record<string, number> } {
  const n = values.length;
  const alphaGrid = [0.2, 0.35, 0.5, 0.7];
  const betaGrid = [0.05, 0.15, 0.3];
  const phiGrid = damped ? [0.8, 0.9] : [1.0];

  let bestSse = Number.POSITIVE_INFINITY;
  let bestAlpha = 0.35;
  let bestBeta = 0.15;
  let bestPhi = damped ? 0.85 : 1.0;
  let bestLevel = values[0]!;
  let bestTrend = n >= 2 ? values[1]! - values[0]! : 0;
  let bestResiduals: number[] = [];

  for (const alpha of alphaGrid) {
    for (const beta of betaGrid) {
      for (const phi of phiGrid) {
        let level = values[0]!;
        let trend = n >= 2 ? values[1]! - values[0]! : 0;
        let sse = 0;
        const residuals: number[] = [];

        for (let t = 1; t < n; t++) {
          const pred = level + phi * trend;
          const err = values[t]! - pred;
          sse += err * err;
          residuals.push(err);
          const nextLevel = alpha * values[t]! + (1 - alpha) * (level + phi * trend);
          const nextTrend = beta * (nextLevel - level) + (1 - beta) * phi * trend;
          level = nextLevel;
          trend = nextTrend;
        }

        if (sse < bestSse) {
          bestSse = sse;
          bestAlpha = alpha;
          bestBeta = beta;
          bestPhi = phi;
          bestLevel = level;
          bestTrend = trend;
          bestResiduals = residuals;
        }
      }
    }
  }

  const df = Math.max(1, bestResiduals.length - 2);
  const sigma = Math.sqrt(bestResiduals.reduce((s, r) => s + r * r, 0) / df);
  const minScale = Math.max(Math.abs(bestLevel) * 0.02, 1e-6);
  const std = Math.max(sigma, minScale);

  const forecasts: ForecastPoint[] = [];
  let key = lastPeriodKey;
  let dampedSum = 0;

  for (let h = 1; h <= horizon; h++) {
    key = nextMonthKey(key);
    dampedSum += Math.pow(bestPhi, h);
    const rawPoint = bestLevel + dampedSum * bestTrend;
    const width = Z_80 * std * Math.sqrt(h);
    const point = clampToUnitDomain(rawPoint, unit);
    const lower = clampToUnitDomain(rawPoint - width, unit);
    const upper = clampToUnitDomain(rawPoint + width, unit);
    forecasts.push({
      periodKey: key,
      pointEstimate: Number(point.toFixed(6)),
      lower: Number(Math.min(point, lower).toFixed(6)),
      upper: Number(Math.max(point, upper).toFixed(6)),
    });
  }

  return {
    forecasts,
    params: { alpha: bestAlpha, beta: bestBeta, phi: bestPhi },
  };
}

function runNaiveDrift(
  values: number[],
  horizon: number,
  unit: KpiUnit,
  lastPeriodKey: string,
): { forecasts: ForecastPoint[]; params: Record<string, number> } {
  const n = values.length;
  const drift = n > 1 ? (values[n - 1]! - values[0]!) / (n - 1) : 0;
  const residuals: number[] = [];
  for (let t = 1; t < n; t++) {
    residuals.push(values[t]! - (values[t - 1]! + drift));
  }
  const df = Math.max(1, residuals.length - 1);
  const sigma = Math.sqrt(residuals.reduce((s, r) => s + r * r, 0) / df);
  const std = Math.max(sigma, Math.max(Math.abs(values[n - 1]!) * 0.02, 1e-6));

  const forecasts: ForecastPoint[] = [];
  let key = lastPeriodKey;
  for (let h = 1; h <= horizon; h++) {
    key = nextMonthKey(key);
    const rawPoint = values[n - 1]! + h * drift;
    const width = Z_80 * std * Math.sqrt(h * (1 + h / Math.max(1, n - 1)));
    const point = clampToUnitDomain(rawPoint, unit);
    const lower = clampToUnitDomain(rawPoint - width, unit);
    const upper = clampToUnitDomain(rawPoint + width, unit);
    forecasts.push({
      periodKey: key,
      pointEstimate: Number(point.toFixed(6)),
      lower: Number(Math.min(point, lower).toFixed(6)),
      upper: Number(Math.max(point, upper).toFixed(6)),
    });
  }

  return { forecasts, params: { drift: Number(drift.toFixed(6)) } };
}

export function forecastSeriesWithModel(
  series: MonthlyPoint[],
  horizon: number,
  modelType: LocalModelType,
): { forecasts: ForecastPoint[]; params: Record<string, number> } {
  const values = series.map((p) => p.value);
  const unit = series[series.length - 1]!.unit;
  const lastPeriodKey = series[series.length - 1]!.periodKey;
  if (modelType === 'naive_drift') return runNaiveDrift(values, horizon, unit, lastPeriodKey);
  if (modelType === 'ets_holt_linear') return runEts(values, horizon, unit, lastPeriodKey, false);
  return runEts(values, horizon, unit, lastPeriodKey, true);
}
