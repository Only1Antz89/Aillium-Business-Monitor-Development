/**
 * Storage interfaces. Two backends implement them:
 * - memory (local development, tests, fixture previews)
 * - gcp (BigQuery for revision history and analytics, Firestore for
 *   transactional state: locks, idempotency, budgets, pauses, publication)
 *
 * Every read and write is scoped by tenantId. There is no cross-tenant query.
 */
import type { EntityTable } from '../../../contracts/src/entities.js';

export type Scalar = string | number | boolean | null;

export interface StoredRecord {
  tenantId: string | null;
  id: string;
  revision?: number;
  recordedAt?: string;
  occurredAt?: string | null;
  dataOrigin: 'live' | 'fixture' | 'mock';
  [key: string]: unknown;
}

export interface ListQuery {
  /** Dotted paths to promoted fields, e.g. `kpiId` or `period.key`. Arrays mean IN. */
  where?: Record<string, Scalar | Scalar[]>;
  /** Data cutoff: ignore revisions recorded after this instant. */
  asOf?: string;
  /** Include every revision rather than the latest of each id. */
  allRevisions?: boolean;
  limit?: number;
  cursor?: string | null;
  /** Sort field (dotted path) and direction. Default: recordedAt desc. */
  orderBy?: { field: string; direction: 'asc' | 'desc' };
}

export interface ListResult<T> {
  items: T[];
  nextCursor: string | null;
}

export interface RecordStore {
  /**
   * Append a revision. When `expectedLatestRevision` is given the append
   * fails with a conflict unless it matches (optimistic concurrency).
   */
  append<T extends StoredRecord>(table: EntityTable, record: T, opts?: { expectedLatestRevision?: number | null }): Promise<T>;
  latest<T extends StoredRecord>(table: EntityTable, tenantId: string, id: string, opts?: { asOf?: string }): Promise<T | null>;
  revision<T extends StoredRecord>(table: EntityTable, tenantId: string, id: string, revision: number): Promise<T | null>;
  history<T extends StoredRecord>(table: EntityTable, tenantId: string, id: string): Promise<T[]>;
  list<T extends StoredRecord>(table: EntityTable, tenantId: string, query?: ListQuery): Promise<ListResult<T>>;
}

export interface Versioned<T> {
  value: T;
  version: number;
}

export interface StateTx {
  get<T>(collection: string, key: string): Promise<Versioned<T> | null>;
  /** Fails with a conflict if the key exists. */
  create<T>(collection: string, key: string, value: T): Promise<void>;
  set<T>(collection: string, key: string, value: T): Promise<void>;
  delete(collection: string, key: string): Promise<void>;
}

export interface StateStore {
  get<T>(collection: string, key: string): Promise<Versioned<T> | null>;
  list<T>(collection: string, prefix?: string): Promise<Array<{ key: string; value: T }>>;
  /** Serializable read-modify-write. Retries on contention in the gcp backend. */
  runTransaction<R>(fn: (tx: StateTx) => Promise<R>): Promise<R>;
}

/** Evidence packs, report artifacts and approved source snapshots. */
export interface ObjectStore {
  put(bucket: 'evidence' | 'reports' | 'snapshots', path: string, body: string | Buffer, meta: { contentType: string; tenantId: string; sha256: string }): Promise<string>;
  get(uri: string, tenantId: string): Promise<Buffer | null>;
}

export interface EventBus {
  publish(topic: string, event: { id: string; [key: string]: unknown }): Promise<void>;
}

export interface Stores {
  records: RecordStore;
  state: StateStore;
  objects: ObjectStore;
  events: EventBus;
}

/** State collections. Keys always start with the tenant id where tenant-scoped. */
export const STATE = {
  locks: 'locks',
  idempotency: 'idempotency',
  budgets: 'budget_months',
  reservations: 'budget_reservations',
  pauses: 'pause_controls',
  runs: 'pipeline_run_state',
  publication: 'report_publication',
  outbox: 'event_outbox',
  rateLimits: 'rate_limits',
  settings: 'tenant_settings',
  workerResults: 'worker_results',
  amieAlerts: 'amie_alerts',
} as const;
