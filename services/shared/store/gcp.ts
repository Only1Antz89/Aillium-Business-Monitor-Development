/**
 * Google Cloud backends: BigQuery (revisions, analytics), Firestore
 * (transactional state), Cloud Storage (artifacts), Pub/Sub (events).
 *
 * Status: compiled and unit-tested against fakes for query building only.
 * Not yet run against a real Google Cloud project (none is provisioned).
 * See docs/handover/KNOWN_LIMITATIONS.md.
 */
import { BigQuery } from '@google-cloud/bigquery';
import { Firestore } from '@google-cloud/firestore';
import { Storage } from '@google-cloud/storage';
import { PubSub } from '@google-cloud/pubsub';
import type { EntityTable } from '../../../contracts/src/entities.js';
import { tableSpec, type TableSpec } from '../../../contracts/src/bigquery.js';
import { Errors } from '../errors.js';
import { sha256 } from '../hash.js';
import type { EventBus, ListQuery, ListResult, ObjectStore, RecordStore, StateStore, StateTx, StoredRecord, Stores, Versioned } from './types.js';

export interface GcpStoreConfig {
  projectId: string;
  bigQueryDataset: string;
  bigQueryLocation: string;
  firestoreDatabase: string;
  evidenceBucket: string;
  reportsBucket: string;
  snapshotsBucket?: string;
  pubsubTopicPrefix: string;
  maxBytesBilled: number;
}

function readPath(record: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined), record);
}

/** Row written to BigQuery for one record revision. */
export function toBigQueryRow(spec: TableSpec, record: StoredRecord): Record<string, unknown> {
  const row: Record<string, unknown> = {
    tenant_id: record.tenantId,
    record_id: record.id,
    revision: record.revision ?? 1,
    schema_version: record.schemaVersion ?? 'unknown',
    data_origin: record.dataOrigin,
    recorded_at: record.recordedAt ?? record.occurredAt,
    recorded_by: record.recordedBy ?? (record as { actor?: { id?: string } }).actor?.id ?? 'unknown',
    supersedes_revision: record.supersedesRevision ?? null,
    change_reason: record.changeReason ?? null,
    payload: JSON.stringify(record),
  };
  for (const col of spec.promoted) {
    const value = readPath(record, col.path);
    row[col.name] = value === undefined ? null : value;
  }
  return row;
}

/** Parameterised SQL for a tenant-scoped list. Unknown filter fields are rejected. */
export function buildListQuery(dataset: string, spec: TableSpec, tenantId: string, query: ListQuery) {
  const params: Record<string, unknown> = { tenantId };
  // Inner scope: tenant and data cutoff only. Filters apply to the latest
  // revision of each record (as the memory store does), never to history,
  // so a record whose latest revision no longer matches is not returned.
  const inner = ['tenant_id = @tenantId'];
  const outer: string[] = [];
  const byPath = new Map(spec.promoted.map((p) => [p.path, p.name]));
  byPath.set('id', 'record_id');
  byPath.set('recordedAt', 'recorded_at');
  byPath.set('dataOrigin', 'data_origin');
  let i = 0;
  for (const [path, value] of Object.entries(query.where ?? {})) {
    const column = byPath.get(path);
    if (!column) throw Errors.invalid(`Cannot filter ${spec.table} on ${path}`);
    const name = `p${i++}`;
    if (Array.isArray(value)) {
      outer.push(`${column} IN UNNEST(@${name})`);
    } else if (value === null) {
      outer.push(`${column} IS NULL`);
      continue;
    } else {
      outer.push(`${column} = @${name}`);
    }
    params[name] = value;
  }
  if (query.asOf) {
    inner.push('recorded_at <= TIMESTAMP(@asOf)');
    params.asOf = query.asOf;
  }
  const orderField = query.orderBy?.field ?? 'recordedAt';
  const orderColumn = byPath.get(orderField);
  if (!orderColumn) throw Errors.invalid(`Cannot sort ${spec.table} on ${orderField}`);
  const direction = query.orderBy?.direction === 'asc' ? 'ASC' : 'DESC';
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
  const offset = query.cursor ? Number(Buffer.from(query.cursor, 'base64url').toString()) || 0 : 0;
  const latestOnly = query.allRevisions ? '' : 'QUALIFY ROW_NUMBER() OVER (PARTITION BY record_id ORDER BY revision DESC) = 1';
  const where = outer.length ? `WHERE ${outer.join(' AND ')}` : '';
  const sql = `SELECT TO_JSON_STRING(payload) AS payload FROM (SELECT * FROM \`${dataset}.${spec.table}\` WHERE ${inner.join(' AND ')} ${latestOnly}) ${where} ORDER BY ${orderColumn} ${direction}, record_id LIMIT ${limit + 1} OFFSET ${offset}`;
  return { sql, params, limit, offset };
}

export class BigQueryRecordStore implements RecordStore {
  constructor(
    private readonly bq: BigQuery,
    private readonly firestore: Firestore,
    private readonly cfg: GcpStoreConfig,
  ) {}

  private headRef(table: string, tenantId: string, id: string) {
    return this.firestore.collection('record_heads').doc(sha256(`${table}|${tenantId}|${id}`));
  }

  async append<T extends StoredRecord>(table: EntityTable, record: T, opts: { expectedLatestRevision?: number | null } = {}): Promise<T> {
    const ref = this.headRef(table, record.tenantId ?? '-', record.id);
    // Reserve the revision transactionally so concurrent writers cannot both win.
    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const latest = (snap.exists ? (snap.data()?.latest as number) : 0) ?? 0;
      if (opts.expectedLatestRevision !== undefined && (opts.expectedLatestRevision ?? 0) !== latest) {
        throw Errors.conflict(`Record changed since it was read (latest revision ${latest})`);
      }
      const revision = record.revision ?? latest + 1;
      if (revision !== latest + 1 && table !== 'audit_events') throw Errors.conflict(`Revision ${revision} is not next after ${latest}`);
      tx.set(ref, { latest: revision, table, updatedAt: new Date().toISOString() });
    });
    const spec = tableSpec(table);
    await this.bq
      .dataset(this.cfg.bigQueryDataset)
      .table(table)
      .insert([{ insertId: `${record.tenantId}:${record.id}:${record.revision ?? 1}`, json: toBigQueryRow(spec, record) }], { raw: true });
    return record;
  }

  private async query<T>(sql: string, params: Record<string, unknown>): Promise<T[]> {
    const [rows] = await this.bq.query({ query: sql, params, location: this.cfg.bigQueryLocation, maximumBytesBilled: String(this.cfg.maxBytesBilled) });
    return (rows as Array<{ payload: string }>).map((r) => JSON.parse(r.payload) as T);
  }

  async latest<T extends StoredRecord>(table: EntityTable, tenantId: string, id: string, opts: { asOf?: string } = {}): Promise<T | null> {
    const asOf = opts.asOf ? 'AND recorded_at <= TIMESTAMP(@asOf)' : '';
    const rows = await this.query<T>(
      `SELECT TO_JSON_STRING(payload) AS payload FROM \`${this.cfg.bigQueryDataset}.${table}\` WHERE tenant_id = @tenantId AND record_id = @id ${asOf} ORDER BY revision DESC LIMIT 1`,
      { tenantId, id, ...(opts.asOf ? { asOf: opts.asOf } : {}) },
    );
    return rows[0] ?? null;
  }

  async revision<T extends StoredRecord>(table: EntityTable, tenantId: string, id: string, revision: number): Promise<T | null> {
    const rows = await this.query<T>(
      `SELECT TO_JSON_STRING(payload) AS payload FROM \`${this.cfg.bigQueryDataset}.${table}\` WHERE tenant_id = @tenantId AND record_id = @id AND revision = @revision LIMIT 1`,
      { tenantId, id, revision },
    );
    return rows[0] ?? null;
  }

  async history<T extends StoredRecord>(table: EntityTable, tenantId: string, id: string) {
    return this.query<T>(
      `SELECT TO_JSON_STRING(payload) AS payload FROM \`${this.cfg.bigQueryDataset}.${table}\` WHERE tenant_id = @tenantId AND record_id = @id ORDER BY revision ASC LIMIT 1000`,
      { tenantId, id },
    );
  }

  async list<T extends StoredRecord>(table: EntityTable, tenantId: string, query: ListQuery = {}): Promise<ListResult<T>> {
    const built = buildListQuery(this.cfg.bigQueryDataset, tableSpec(table), tenantId, query);
    const rows = await this.query<T>(built.sql, built.params);
    const hasMore = rows.length > built.limit;
    return {
      items: rows.slice(0, built.limit),
      nextCursor: hasMore ? Buffer.from(String(built.offset + built.limit)).toString('base64url') : null,
    };
  }
}

const docId = (key: string) => encodeURIComponent(key).replace(/\./g, '%2E');

export class FirestoreStateStore implements StateStore {
  constructor(private readonly db: Firestore) {}

  async get<T>(collection: string, key: string): Promise<Versioned<T> | null> {
    const snap = await this.db.collection(collection).doc(docId(key)).get();
    return snap.exists ? (snap.data() as Versioned<T>) : null;
  }

  async list<T>(collection: string, prefix = ''): Promise<Array<{ key: string; value: T }>> {
    const snaps = await this.db.collection(collection).where('key', '>=', prefix).where('key', '<', prefix + '').limit(1000).get();
    return snaps.docs.map((d) => ({ key: d.get('key') as string, value: d.get('value') as T }));
  }

  runTransaction<R>(fn: (tx: StateTx) => Promise<R>): Promise<R> {
    return this.db.runTransaction(async (t) => {
      const reads = new Map<string, Versioned<unknown> | null>();
      const writes: Array<() => void> = [];
      const ref = (c: string, key: string) => this.db.collection(c).doc(docId(key));
      const tx: StateTx = {
        get: async <T>(c: string, key: string) => {
          const snap = await t.get(ref(c, key));
          const v = snap.exists ? ({ value: snap.get('value'), version: snap.get('version') } as Versioned<T>) : null;
          reads.set(`${c}/${key}`, v);
          return v;
        },
        create: async (c, key, value) => {
          writes.push(() => t.create(ref(c, key), { key, value, version: 1 }));
        },
        set: async (c, key, value) => {
          const prev = reads.get(`${c}/${key}`);
          writes.push(() => t.set(ref(c, key), { key, value, version: (prev?.version ?? 0) + 1 }));
        },
        delete: async (c, key) => {
          writes.push(() => t.delete(ref(c, key)));
        },
      };
      const result = await fn(tx);
      // Firestore requires every read before any write in a transaction.
      for (const w of writes) w();
      return result;
    });
  }
}

export class GcsObjectStore implements ObjectStore {
  constructor(
    private readonly storage: Storage,
    private readonly buckets: Record<'evidence' | 'reports' | 'snapshots', string>,
  ) {}

  async put(bucket: 'evidence' | 'reports' | 'snapshots', path: string, body: string | Buffer, meta: { contentType: string; tenantId: string; sha256: string }) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    if (sha256(buf) !== meta.sha256) throw Errors.invalid('Object hash does not match its content');
    if (!path.startsWith(`${meta.tenantId}/`)) throw Errors.forbidden('Objects live under their tenant prefix');
    const name = this.buckets[bucket];
    const file = this.storage.bucket(name).file(path);
    // ifGenerationMatch: 0 makes artifacts write-once. A retry with the same
    // bytes is accepted; different bytes at the same path are refused.
    try {
      await file.save(buf, { contentType: meta.contentType, resumable: false, preconditionOpts: { ifGenerationMatch: 0 }, metadata: { metadata: { tenantId: meta.tenantId, sha256: meta.sha256 } } });
    } catch (error) {
      if ((error as { code?: number }).code !== 412) throw error;
      const [existing] = await file.getMetadata();
      if (existing.metadata?.sha256 !== meta.sha256) throw Errors.conflict(`Object ${path} already exists with different content`);
    }
    return `gs://${name}/${path}`;
  }

  async get(uri: string, tenantId: string) {
    const m = /^gs:\/\/([^/]+)\/(.+)$/.exec(uri);
    if (!m || !Object.values(this.buckets).includes(m[1]) || !m[2].startsWith(`${tenantId}/`)) return null;
    try {
      const [buf] = await this.storage.bucket(m[1]).file(m[2]).download();
      return buf;
    } catch (error) {
      if ((error as { code?: number }).code === 404) return null;
      throw error;
    }
  }
}

export class PubSubEventBus implements EventBus {
  constructor(
    private readonly pubsub: PubSub,
    private readonly prefix: string,
  ) {}
  async publish(topic: string, event: { id: string; [key: string]: unknown }) {
    await this.pubsub.topic(`${this.prefix}${topic}`).publishMessage({
      json: event,
      attributes: { eventId: event.id, type: String(event.type ?? ''), tenantId: String(event.tenantid ?? '') },
    });
  }
}

export function createGcpStores(cfg: GcpStoreConfig): Stores {
  const firestore = new Firestore({ projectId: cfg.projectId, databaseId: cfg.firestoreDatabase });
  const bq = new BigQuery({ projectId: cfg.projectId, location: cfg.bigQueryLocation });
  const storage = new Storage({ projectId: cfg.projectId });
  return {
    records: new BigQueryRecordStore(bq, firestore, cfg),
    state: new FirestoreStateStore(firestore),
    objects: new GcsObjectStore(storage, { evidence: cfg.evidenceBucket, reports: cfg.reportsBucket, snapshots: cfg.snapshotsBucket ?? cfg.evidenceBucket }),
    events: new PubSubEventBus(new PubSub({ projectId: cfg.projectId }), cfg.pubsubTopicPrefix),
  };
}
