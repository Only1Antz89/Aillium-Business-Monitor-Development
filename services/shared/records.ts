/** Helpers that add the record envelope so every write is consistent. */
import { SCHEMA_VERSION, type DataOrigin } from '../../contracts/src/common.js';
import { ENTITY_SCHEMAS, type EntityTable } from '../../contracts/src/entities.js';
import { Errors, zodDetails } from './errors.js';
import type { RecordStore, StoredRecord } from './store/types.js';

export interface WriteContext {
  tenantId: string;
  actor: string;
  dataOrigin: DataOrigin;
  now: () => Date;
}

/**
 * Append the next revision of a record, validated against its contract.
 * `expectedLatestRevision` gives optimistic concurrency for edits.
 */
export async function writeRevision<T extends Record<string, unknown>>(
  store: RecordStore,
  table: EntityTable,
  ctx: WriteContext,
  id: string,
  body: T,
  opts: { changeReason?: string | null; expectedLatestRevision?: number | null } = {},
) {
  const current = await store.latest(table, ctx.tenantId, id);
  if (opts.expectedLatestRevision !== undefined && (current?.revision ?? 0) !== (opts.expectedLatestRevision ?? 0)) {
    throw Errors.conflict(`Record changed since it was read (latest revision ${current?.revision ?? 0})`);
  }
  // A fixture or mock record can never become live by being edited.
  const dataOrigin = current && current.dataOrigin !== 'live' ? current.dataOrigin : ctx.dataOrigin;
  const record = {
    ...body,
    tenantId: ctx.tenantId,
    id,
    revision: (current?.revision ?? 0) + 1,
    schemaVersion: SCHEMA_VERSION,
    dataOrigin,
    recordedAt: ctx.now().toISOString(),
    recordedBy: ctx.actor,
    supersedesRevision: current?.revision ?? null,
    changeReason: opts.changeReason ?? (current ? 'updated' : null),
  };
  const schema = ENTITY_SCHEMAS[table];
  const parsed = schema.safeParse(record);
  if (!parsed.success) throw Errors.invalid(`Invalid ${table} record`, zodDetails(parsed.error));
  return store.append(table, parsed.data as unknown as StoredRecord, { expectedLatestRevision: current?.revision ?? null });
}
