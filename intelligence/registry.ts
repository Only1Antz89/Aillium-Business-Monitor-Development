/**
 * Worker registry. COORDINATION FILE: Gemini edits `PRODUCTION_WORKERS`
 * to register real implementations; Claude owns the resolution rules.
 *
 * A production worker always wins over a mock. A mock is used only where
 * the environment allows mocks (never in production). A job type with no
 * worker is reported as "not configured" and its pipeline step is blocked.
 */
import type { EnvironmentConfig } from '../contracts/src/config.js';
import { JOB_TYPES, type JobType } from '../contracts/src/intelligence.js';
import type { IntelligenceWorker, WorkerRegistry } from './interfaces/index.js';
import { MOCK_WORKERS } from './mocks/index.js';
import { evidenceNormalizationWorker, externalCollectionWorker } from './adapters/index.js';
import { evidenceClassificationWorker, performanceAnalysisWorker } from './analysis/index.js';
import {
  forecastModelSelectionWorker,
  historicalBacktestingWorker,
  statisticalForecastingWorker,
} from './forecasting/index.js';
import { adaptiveLearningWorker } from './learning/index.js';
import { evidencePackGenerationWorker, newsCurationWorker, strategicReasoningWorker } from './reasoning/index.js';
import { reportVerificationWorker } from './verification/index.js';

/** GEMINI: register production workers here, e.g. `statistical_forecasting: bqmlForecaster`. */
export const PRODUCTION_WORKERS: WorkerRegistry = {
  external_collection: externalCollectionWorker,
  evidence_normalization: evidenceNormalizationWorker,
  evidence_classification: evidenceClassificationWorker,
  performance_analysis: performanceAnalysisWorker,
  statistical_forecasting: statisticalForecastingWorker,
  historical_backtesting: historicalBacktestingWorker,
  forecast_model_selection: forecastModelSelectionWorker,
  adaptive_learning: adaptiveLearningWorker,
  evidence_pack_generation: evidencePackGenerationWorker,
  strategic_reasoning: strategicReasoningWorker,
  report_verification: reportVerificationWorker,
  news_curation: newsCurationWorker,
};

export function resolveWorkers(cfg: Pick<EnvironmentConfig, 'mockWorkersAllowed'>, overrides: WorkerRegistry = {}): WorkerRegistry {
  const out: WorkerRegistry = {};
  for (const job of JOB_TYPES) {
    const chosen = (overrides[job] ?? PRODUCTION_WORKERS[job] ?? (cfg.mockWorkersAllowed ? MOCK_WORKERS[job] : undefined)) as IntelligenceWorker<JobType> | undefined;
    if (!chosen) continue;
    if (chosen.implementation.kind === 'mock' && !cfg.mockWorkersAllowed) continue;
    (out as Record<string, unknown>)[job] = chosen;
  }
  return out;
}

export function workerKinds(registry: WorkerRegistry): Record<string, 'production' | 'mock' | 'fixture' | 'missing'> {
  return Object.fromEntries(JOB_TYPES.map((j) => [j, registry[j]?.implementation.kind ?? 'missing']));
}
