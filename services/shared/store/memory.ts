/** In-memory stores for local development and tests. Never used in gcp-* environments. */
import { AppError, Errors } from '../errors.js';
import type { EntityTable } from '../../../contracts/src/entities.js';
import type { EventBus, ListQuery, ListResult, ObjectStore, RecordStore, StateStore, StateTx, StoredRecord, Stores, Versioned } from './types.js';
import { sha256 } from '../hash.js';

function readPath(record: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined), record);
}

function compare(a: unknown, b: unknown) {
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  return String(a) < String(b) ? -1 : 1;
}

export class MemoryRecordStore implements RecordStore {
  private readonly tables = new Map<string, StoredRecord[]>();

  private rows(table: EntityTable) {
    let rows = this.tables.get(table);
    if (!rows) this.tables.set(table, (rows = []));
    return rows;
  }

  async append<T extends StoredRecord>(table: EntityTable, record: T, opts: { expectedLatestRevision?: number | null } = {}): Promise<T> {
    const rows = this.rows(table);
    const existing = rows.filter((r) => r.tenantId === record.tenantId && r.id === record.id);
    const latest = existing.reduce((max, r) => Math.max(max, r.revision ?? 0), 0);
    if (opts.expectedLatestRevision !== undefined && (opts.expectedLatestRevision ?? 0) !== latest) {
      throw Errors.conflict(`Record changed since it was read (latest revision ${latest})`);
    }
    if (record.revision !== undefined && existing.some((r) => r.revision === record.revision)) {
      throw Errors.conflict(`Revision ${record.revision} already exists`);
    }
    const copy = structuredClone(record);
    rows.push(copy);
    return structuredClone(copy);
  }

  private visible(table: EntityTable, tenantId: string, asOf?: string) {
    return this.rows(table).filter((r) => r.tenantId === tenantId && (!asOf || String(r.recordedAt ?? r.occurredAt) <= asOf));
  }

  private latestOf(rows: StoredRecord[]) {
    const byId = new Map<string, StoredRecord>();
    for (const r of rows) {
      const current = byId.get(r.id);
      if (!current || (r.revision ?? 0) > (current.revision ?? 0)) byId.set(r.id, r);
    }
    return [...byId.values()];
  }

  async latest<T extends StoredRecord>(table: EntityTable, tenantId: string, id: string, opts: { asOf?: string } = {}): Promise<T | null> {
    const found = this.latestOf(this.visible(table, tenantId, opts.asOf).filter((r) => r.id === id))[0];
    return found ? (structuredClone(found) as T) : null;
  }

  async revision<T extends StoredRecord>(table: EntityTable, tenantId: string, id: string, revision: number): Promise<T | null> {
    const found = this.visible(table, tenantId).find((r) => r.id === id && r.revision === revision);
    return found ? (structuredClone(found) as T) : null;
  }

  async history<T extends StoredRecord>(table: EntityTable, tenantId: string, id: string): Promise<T[]> {
    return this.visible(table, tenantId)
      .filter((r) => r.id === id)
      .sort((a, b) => (a.revision ?? 0) - (b.revision ?? 0))
      .map((r) => structuredClone(r) as T);
  }

  async list<T extends StoredRecord>(table: EntityTable, tenantId: string, query: ListQuery = {}): Promise<ListResult<T>> {
    let rows = this.visible(table, tenantId, query.asOf);
    if (!query.allRevisions) rows = this.latestOf(rows);
    for (const [path, expected] of Object.entries(query.where ?? {})) {
      rows = rows.filter((r) => {
        const v = readPath(r, path);
        return Array.isArray(expected) ? expected.includes(v as never) : v === expected;
      });
    }
    const order = query.orderBy ?? { field: 'recordedAt', direction: 'desc' as const };
    rows.sort((a, b) => {
      const c = compare(readPath(a, order.field), readPath(b, order.field)) || compare(a.id, b.id);
      return order.direction === 'asc' ? c : -c;
    });
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
    const offset = query.cursor ? Number(Buffer.from(query.cursor, 'base64url').toString()) || 0 : 0;
    const page = rows.slice(offset, offset + limit);
    const nextCursor = offset + limit < rows.length ? Buffer.from(String(offset + limit)).toString('base64url') : null;
    return { items: page.map((r) => structuredClone(r) as T), nextCursor };
  }
}

export class MemoryStateStore implements StateStore {
  private data = new Map<string, Versioned<unknown>>();
  private queue: Promise<unknown> = Promise.resolve();

  private k(collection: string, key: string) {
    return `${collection}\u0000${key}`;
  }

  async get<T>(collection: string, key: string): Promise<Versioned<T> | null> {
    const v = this.data.get(this.k(collection, key));
    return v ? (structuredClone(v) as Versioned<T>) : null;
  }

  async list<T>(collection: string, prefix = ''): Promise<Array<{ key: string; value: T }>> {
    const out: Array<{ key: string; value: T }> = [];
    for (const [k, v] of this.data) {
      const [c, key] = k.split('\u0000');
      if (c === collection && key.startsWith(prefix)) out.push({ key, value: structuredClone(v.value) as T });
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  /** Transactions run one at a time; a throw discards every write in it. */
  runTransaction<R>(fn: (tx: StateTx) => Promise<R>): Promise<R> {
    const run = async () => {
      const writes = new Map<string, Versioned<unknown> | null>();
      const read = (k: string) => (writes.has(k) ? writes.get(k)! : this.data.get(k) ?? null);
      const tx: StateTx = {
        get: async <T>(c: string, key: string) => {
          const v = read(this.k(c, key));
          return v ? (structuredClone(v) as Versioned<T>) : null;
        },
        create: async (c, key, value) => {
          const k = this.k(c, key);
          if (read(k)) throw Errors.conflict(`${c}/${key} already exists`);
          writes.set(k, { value: structuredClone(value), version: 1 });
        },
        set: async (c, key, value) => {
          const k = this.k(c, key);
          const prev = read(k);
          writes.set(k, { value: structuredClone(value), version: (prev?.version ?? 0) + 1 });
        },
        delete: async (c, key) => {
          writes.set(this.k(c, key), null);
        },
      };
      const result = await fn(tx);
      for (const [k, v] of writes) {
        if (v === null) this.data.delete(k);
        else this.data.set(k, v);
      }
      return result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

export class MemoryObjectStore implements ObjectStore {
  private readonly objects = new Map<string, { body: Buffer; tenantId: string }>();
  async put(bucket: string, path: string, body: string | Buffer, meta: { contentType: string; tenantId: string; sha256: string }) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    if (sha256(buf) !== meta.sha256) throw new AppError('hash_mismatch', 400, 'Object hash does not match its content');
    if (!path.startsWith(`${meta.tenantId}/`)) throw Errors.forbidden('Objects live under their tenant prefix');
    const uri = `memory://${bucket}/${path}`;
    // Write-once, like the GCS store: same bytes are an idempotent retry.
    const existing = this.objects.get(uri);
    if (existing && !existing.body.equals(buf)) throw Errors.conflict(`Object ${path} already exists with different content`);
    this.objects.set(uri, { body: buf, tenantId: meta.tenantId });
    return uri;
  }
  async get(uri: string, tenantId: string) {
    const found = this.objects.get(uri);
    if (!found || found.tenantId !== tenantId) return null;
    return Buffer.from(found.body);
  }
}

export class MemoryEventBus implements EventBus {
  readonly published: Array<{ topic: string; event: { id: string; [key: string]: unknown } }> = [];
  async publish(topic: string, event: { id: string; [key: string]: unknown }) {
    this.published.push({ topic, event: structuredClone(event) });
  }
}

export function createMemoryStores(): Stores & { events: MemoryEventBus } {
  return {
    records: new MemoryRecordStore(),
    state: new MemoryStateStore(),
    objects: new MemoryObjectStore(),
    events: new MemoryEventBus(),
  };
}
