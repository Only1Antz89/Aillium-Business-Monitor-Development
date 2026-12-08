/**
 * THE INTERFACES GEMINI IMPLEMENTS.
 *
 * OWNER: Claude (shared contract). Gemini implements `IntelligenceWorker`
 * for each job type in its own directories (intelligence/adapters,
 * analysis, forecasting, learning, reasoning, verification) and registers
 * them in intelligence/registry.ts.
 *
 * A worker receives a `WorkerContext`. It can read this tenant's records up
 * to the data cutoff, store evidence objects, reserve budget for model
 * calls, read approved secrets and log. It cannot write records directly:
 * it returns drafts, which the platform validates and stores. It cannot see
 * other tenants, change configuration, or call anything that executes
 * business actions.
 */
import type { ImplementationRef } from '../../contracts/src/common.js';
import type { ModelProfile } from '../../contracts/src/config.js';
import type { EntityTable } from '../../contracts/src/entities.js';
import type { JOB_OUTPUTS, JobType, WorkerJob } from '../../contracts/src/intelligence.js';
import type { z } from 'zod';

export type JobOutput<J extends JobType> = z.infer<(typeof JOB_OUTPUTS)[J]>;

/** Read-only, tenant-scoped, cutoff-bounded view of stored records. */
export interface ReadOnlyRecords {
  latest<T = Record<string, unknown>>(table: EntityTable, id: string): Promise<T | null>;
  list<T = Record<string, unknown>>(table: EntityTable, query?: { where?: Record<string, string | number | boolean | null | Array<string | number | boolean | null>>; limit?: number; cursor?: string | null; allRevisions?: boolean; orderBy?: { field: string; direction: 'asc' | 'desc' } }): Promise<{ items: T[]; nextCursor: string | null }>;
  history<T = Record<string, unknown>>(table: EntityTable, id: string): Promise<T[]>;
}

export interface EvidenceObjects {
  /** Stores bytes under this tenant's prefix; returns the URI and sha256. Write-once. */
  put(kind: 'evidence' | 'reports' | 'snapshots', name: string, body: string | Buffer, contentType: string): Promise<{ uri: string; sha256: string }>;
  get(uri: string): Promise<Buffer | null>;
}

/**
 * Budget for paid model calls. Reserve before every call with a stable
 * idempotency key (for example `${job.jobId}:strategy:attempt1`). If a
 * reservation already exists, `existing` is returned: do NOT call the model
 * again unless its status is `released`.
 */
export interface WorkerBudget {
  reserve(profileId: string, idempotencyKey: string, estimatedCostMinor: number): Promise<{ outcome: 'reserved' | 'existing'; status: string; reservationId: string }>;
  commit(idempotencyKey: string, usage: { actualCostMinor: number; inputTokens?: number; outputTokens?: number }): Promise<void>;
  /** Only when the provider certainly did not run the request. */
  release(idempotencyKey: string): Promise<void>;
  /** Timeout or unknown result: treated as billed until reconciled. */
  markAmbiguous(idempotencyKey: string): Promise<void>;
  estimate(profileId: string, inputTokens: number, outputTokens: number): number;
}

export interface WorkerModels {
  /** The configured profile for a purpose. Throws if none is enabled. */
  profileFor(purpose: ModelProfile['purpose']): ModelProfile;
  /**
   * Throws unless the profile may be called now: enabled, budget approved,
   * endpoint location equals the required location, effort verified.
   * Call this immediately before each provider request.
   */
  assertCallable(profileId: string): ModelProfile;
}

export interface WorkerSecrets {
  /** Only secret names listed on active sources or model profiles. */
  get(secretRef: string): Promise<string>;
}

export interface WorkerLog {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface WorkerContext {
  job: WorkerJob;
  records: ReadOnlyRecords;
  objects: EvidenceObjects;
  budget: WorkerBudget;
  models: WorkerModels;
  secrets: WorkerSecrets;
  log: WorkerLog;
  /** Aborted at the job deadline or on cancellation. Check it between steps. */
  signal: AbortSignal;
  /** Throws if a global, tenant, job or source pause is on. */
  assertNotPaused(sourceId?: string): Promise<void>;
  now(): Date;
}

export type WorkerOutcome<J extends JobType> =
  | { status: 'succeeded'; output: JobOutput<J> }
  | { status: 'insufficient_data'; output: JobOutput<J> | null; reason: string }
  | { status: 'failed'; error: { code: string; message: string; retryable: boolean } };

export interface IntelligenceWorker<J extends JobType = JobType> {
  jobType: J;
  /** `mock` workers are refused wherever mocks are not allowed (production). */
  implementation: ImplementationRef;
  run(ctx: WorkerContext): Promise<WorkerOutcome<J>>;
}

export type WorkerRegistry = Partial<{ [J in JobType]: IntelligenceWorker<J> }>;
