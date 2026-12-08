/** Storage: append-only revisions, as-of reads, tenant scoping, BigQuery query building, write-once objects. */
import { describe, expect, it } from 'vitest';
import { tableSpec } from '../../contracts/src/bigquery.js';
import { buildListQuery, toBigQueryRow } from '../../services/shared/store/gcp.js';
import { createMemoryStores } from '../../services/shared/store/memory.js';
import { writeRevision } from '../../services/shared/records.js';
import { canonicalJson, deterministicId, hashOf, sha256 } from '../../services/shared/hash.js';

const A = '00000000-0000-4000-8000-00000000a1b1';
const B = '00000000-0000-4000-8000-00000000b2c2';

describe('memory record store', () => {
  it('keeps every revision and reads as of a cutoff', async () => {
    const s = createMemoryStores();
    let t = new Date('2026-12-01T00:00:00Z');
    const ctx = { tenantId: A, actor: 't', dataOrigin: 'fixture' as const, now: () => t };
    const base = { entity: 'business_risk', riskId: 'r1', title: 'x', description: 'd', impact: 'low', likelihood: 'low', horizon: 'month', status: 'open', category: 'market', evidence: [{ kind: 'other', id: 'x' }], implementation: { kind: 'mock', id: 'm', version: '1' } };
    await writeRevision(s.records, 'business_risks', ctx, 'risk_1', base, { changeReason: null }).catch(() => undefined);
    await s.records.append('audit_events', { tenantId: A, id: 'a1', revision: 1, recordedAt: t.toISOString(), dataOrigin: 'live' });
    t = new Date('2026-12-05T00:00:00Z');
    await s.records.append('audit_events', { tenantId: A, id: 'a1', revision: 2, recordedAt: t.toISOString(), dataOrigin: 'live' });
    expect((await s.records.latest('audit_events', A, 'a1'))?.revision).toBe(2);
    expect((await s.records.latest('audit_events', A, 'a1', { asOf: '2026-12-02T00:00:00Z' }))?.revision).toBe(1);
    expect(await s.records.history('audit_events', A, 'a1')).toHaveLength(2);
  });

  it('never returns another tenant’s records', async () => {
    const s = createMemoryStores();
    await s.records.append('audit_events', { tenantId: A, id: 'same', revision: 1, recordedAt: '2026-12-01T00:00:00Z', dataOrigin: 'live' });
    expect(await s.records.latest('audit_events', B, 'same')).toBeNull();
    expect((await s.records.list('audit_events', B)).items).toHaveLength(0);
  });

  it('refuses a duplicate revision and a stale expected revision', async () => {
    const s = createMemoryStores();
    await s.records.append('audit_events', { tenantId: A, id: 'x', revision: 1, recordedAt: '2026-12-01T00:00:00Z', dataOrigin: 'live' });
    await expect(s.records.append('audit_events', { tenantId: A, id: 'x', revision: 1, recordedAt: '2026-12-01T00:00:00Z', dataOrigin: 'live' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(s.records.append('audit_events', { tenantId: A, id: 'x', revision: 2, recordedAt: '2026-12-01T00:00:00Z', dataOrigin: 'live' }, { expectedLatestRevision: 0 })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('filters on the latest revision only', async () => {
    const s = createMemoryStores();
    await s.records.append('business_risks', { tenantId: A, id: 'r', revision: 1, recordedAt: '2026-12-01T00:00:00Z', dataOrigin: 'live', status: 'open' });
    await s.records.append('business_risks', { tenantId: A, id: 'r', revision: 2, recordedAt: '2026-12-02T00:00:00Z', dataOrigin: 'live', status: 'closed' });
    expect((await s.records.list('business_risks', A, { where: { status: 'open' } })).items).toHaveLength(0);
  });

  it('rolls back a failed state transaction', async () => {
    const s = createMemoryStores();
    await expect(s.state.runTransaction(async (tx) => {
      await tx.set('locks', 'k', { v: 1 });
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await s.state.get('locks', 'k')).toBeNull();
  });

  it('stores objects write-once, under the tenant prefix, with matching hashes', async () => {
    const s = createMemoryStores();
    const body = '{"a":1}';
    const meta = { contentType: 'application/json', tenantId: A, sha256: sha256(body) };
    const uri = await s.objects.put('reports', `${A}/x.json`, body, meta);
    expect(await s.objects.put('reports', `${A}/x.json`, body, meta)).toBe(uri);
    await expect(s.objects.put('reports', `${A}/x.json`, '{"a":2}', { ...meta, sha256: sha256('{"a":2}') })).rejects.toMatchObject({ code: 'conflict' });
    await expect(s.objects.put('reports', `${A}/y.json`, body, { ...meta, sha256: 'f'.repeat(64) })).rejects.toBeTruthy();
    await expect(s.objects.put('reports', `${B}/z.json`, body, meta)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await s.objects.get(uri, B)).toBeNull();
  });
});

describe('BigQuery query building', () => {
  it('scopes by tenant, parameterises values and filters after picking the latest revision', () => {
    const q = buildListQuery('abmd_prod', tableSpec('kpi_observations'), A, { where: { kpiId: "x'; DROP TABLE y; --" }, asOf: '2026-12-01T00:00:00Z' });
    expect(q.sql).toContain('tenant_id = @tenantId');
    expect(q.sql).not.toContain('DROP TABLE');
    expect(q.params).toMatchObject({ tenantId: A, p0: "x'; DROP TABLE y; --", asOf: '2026-12-01T00:00:00Z' });
    expect(q.sql.indexOf('QUALIFY')).toBeLessThan(q.sql.indexOf('kpi_id = @p0'));
  });

  it('rejects filters on fields that are not promoted columns', () => {
    expect(() => buildListQuery('d', tableSpec('kpi_observations'), A, { where: { 'payload.secret': 'x' } })).toThrow();
    expect(() => buildListQuery('d', tableSpec('kpi_observations'), A, { orderBy: { field: 'nope', direction: 'asc' } })).toThrow();
  });

  it('maps records to envelope + promoted columns + payload', () => {
    const row = toBigQueryRow(tableSpec('kpi_observations'), { tenantId: A, id: 'o1', revision: 3, recordedAt: '2026-12-01T00:00:00Z', dataOrigin: 'fixture', kpiId: 'k', period: { key: 'M:2026-11', startUtc: '2026-11-01T00:00:00.000Z', granularity: 'month' } });
    expect(row).toMatchObject({ tenant_id: A, record_id: 'o1', revision: 3, data_origin: 'fixture', kpi_id: 'k' });
    expect(JSON.parse(row.payload as string).kpiId).toBe('k');
  });
});

describe('hashing', () => {
  it('is canonical regardless of key order', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
    expect(hashOf({ a: 1, b: 2 })).toBe(hashOf({ b: 2, a: 1 }));
    expect(deterministicId('x', 'a', 1)).toBe(deterministicId('x', 'a', 1));
    expect(deterministicId('x', 'a', 1)).not.toBe(deterministicId('x', 'a', 2));
  });
});
