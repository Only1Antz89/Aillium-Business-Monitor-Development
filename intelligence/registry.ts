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

/** GEMINI: register production workers here, e.g. `statistical_forecasting: bqmlForecaster`. */
export const PRODUCTION_WORKERS: WorkerRegistry = {};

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
