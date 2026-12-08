/** REST, ingestion and MCP: authentication, tenant isolation, roles, validation, read-only MCP. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { FIXTURE_TENANT_ID as T, OTHER_TENANT_ID, departments, monthlyObservations } from '../../fixtures/intaillium/index.js';
import { ROUTES } from '../../services/api/routes.js';
import { TOOLS } from '../../services/mcp/server.js';
import { startHarness, type Harness } from '../helpers.js';
import { mcp } from '../e2e/scenario.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ start: '2026-12-08T09:00:00Z' });
  await h.call('POST', '/v1/ingest/departments', { scopes: ['abmd.ingest'], kind: 'service', body: departments() });
});
afterAll(() => h.close());

const batch = (observations: unknown[]) => ({ batchId: `b_${Math.random().toString(36).slice(2)}`, granularity: 'aggregate', observations });

describe('authentication', () => {
  it('rejects a missing assertion', async () => {
    const r = await fetch(`${h.url}/v1/overview`);
    expect(r.status).toBe(401);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('unauthenticated');
  });

  it('rejects an assertion signed by another key', async () => {
    const { privateKey } = await generateKeyPair('ES256');
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ tenant_id: T, abmd_scopes: ['abmd.read'], client: 'core' }).setProtectedHeader({ alg: 'ES256', kid: 'test-key' }).setIssuer(h.cfg.auth.coreIssuer).setAudience(h.cfg.auth.audience).setSubject('u').setIssuedAt(now).setExpirationTime(now + 60).setJti('x1').sign(privateKey);
    expect((await h.call('GET', '/v1/overview', { token })).status).toBe(401);
  });

  it('rejects wrong issuer, wrong audience, expired and over-long assertions', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const token of [
      await h.signer.sign({ issuer: 'someone-else' }),
      await h.signer.sign({ audience: 'other-service' }),
      await h.signer.sign({ iat: now - 3600, lifetime: 300 }),
      await h.signer.sign({ lifetime: 3600 }),
    ]) {
      expect((await h.call('GET', '/v1/overview', { token })).status).toBe(401);
    }
  });

  it('rejects an assertion with no scopes', async () => {
    const token = await h.signer.sign({ scopes: [] });
    expect((await h.call('GET', '/v1/overview', { token })).status).toBe(401);
  });

  it('does not expose a stack trace or internals on errors', async () => {
    const r = await fetch(`${h.url}/v1/ingest/observations`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await h.signer.sign({ scopes: ['abmd.ingest'] })}` }, body: '{not json' });
    expect(r.status).toBe(400);
    const body = await r.json();
    expect(JSON.stringify(body)).not.toMatch(/at .*\.ts|node_modules/);
  });
});

describe('tenant isolation', () => {
  it('refuses a business that is not enabled', async () => {
    const r = await h.call('GET', '/v1/overview', { tenantId: OTHER_TENANT_ID });
    expect(r.status).toBe(403);
  });

  it('never trusts a caller-supplied tenant id', async () => {
    const header = await h.call('GET', '/v1/overview', { headers: { 'x-abmd-tenant-id': OTHER_TENANT_ID } });
    expect(header.status).toBe(403);
    const query = await h.call('GET', `/v1/overview?tenantId=${OTHER_TENANT_ID}`);
    expect(query.status).toBe(403);
  });

  it('rejects tenant ids smuggled into bodies (strict schemas)', async () => {
    const r = await h.call('PUT', '/v1/profile', { scopes: ['abmd.admin'], body: { tenantId: OTHER_TENANT_ID, expectedRevision: 0, changeReason: 'test change' } });
    expect(r.status).toBe(400);
  });

  it('keeps another business’s run invisible', async () => {
    const r = await h.call('GET', `/v1/ops/runs/${encodeURIComponent(`month-close:${OTHER_TENANT_ID}:M:2026-11`)}`, { scopes: ['abmd.operate'] });
    expect(r.status).toBe(404);
  });

  it('refuses MCP calls for a business that is not enabled', async () => {
    const r = await mcp(h, 'tools/list', {}, OTHER_TENANT_ID);
    expect(r.status).toBe(403);
  });
});

describe('roles and scopes', () => {
  it('a reader cannot write, ingest or operate', async () => {
    expect((await h.call('PUT', '/v1/profile', { scopes: ['abmd.read'], body: { expectedRevision: 0, changeReason: 'nope' } })).status).toBe(403);
    expect((await h.call('POST', '/v1/ingest/observations', { scopes: ['abmd.read'], body: batch([]) })).status).toBe(403);
    expect((await h.call('POST', '/v1/ops/pauses', { scopes: ['abmd.read'], body: { target: { scope: 'global' }, paused: true, reason: null } })).status).toBe(403);
  });

  it('the ingestion identity cannot read Business Dev data', async () => {
    expect((await h.call('GET', '/v1/overview', { scopes: ['abmd.ingest'] })).status).toBe(403);
  });

  it('an MCP client cannot use REST', async () => {
    expect((await h.call('GET', '/v1/overview', { scopes: ['abmd.mcp'] })).status).toBe(403);
  });

  it('settings are admin-only', async () => {
    expect((await h.call('GET', '/v1/settings')).status).toBe(403);
    expect((await h.call('GET', '/v1/settings', { scopes: ['abmd.admin'] })).status).toBe(200);
  });

  it('every write route requires admin, ingest or operate', () => {
    for (const r of ROUTES.filter((x) => x.write)) expect(['abmd.admin', 'abmd.ingest', 'abmd.operate']).toContain(r.scope);
    for (const r of ROUTES.filter((x) => x.method === 'get')) expect(r.write).toBeFalsy();
  });
});

describe('replay protection and rate limits', () => {
  it('a write assertion can be used once', async () => {
    const token = await h.signer.sign({ scopes: ['abmd.admin'] });
    const body = { notificationPreferences: { reportReady: true, materialChanges: false, submissionReminders: true } };
    expect((await h.call('PUT', '/v1/settings', { token, body })).status).toBe(200);
    expect((await h.call('PUT', '/v1/settings', { token, body })).status).toBe(401);
  });

  it('reads may reuse an assertion within its lifetime', async () => {
    const token = await h.signer.sign();
    expect((await h.call('GET', '/v1/status', { token })).status).toBe(200);
    expect((await h.call('GET', '/v1/status', { token })).status).toBe(200);
  });
});

describe('ingestion validation (aggregate only)', () => {
  const obs = () => monthlyObservations('M:2026-10', 0, new Date('2026-12-08T09:00:00Z'))[0]!;

  it('rejects anything but aggregate batches', async () => {
    const r = await h.call('POST', '/v1/ingest/observations', { scopes: ['abmd.ingest'], body: { ...batch([obs()]), granularity: 'record' } });
    expect(r.status).toBe(400);
  });

  it('rejects unknown fields such as personal data', async () => {
    const r = await h.call('POST', '/v1/ingest/observations', { scopes: ['abmd.ingest'], body: batch([{ ...obs(), customerEmail: 'someone@example.com' }]) });
    expect(r.status).toBe(400);
  });

  it('rejects email addresses in source references', async () => {
    const r = await h.call('POST', '/v1/ingest/observations', { scopes: ['abmd.ingest'], body: batch([{ ...obs(), sourceReference: 'crm:someone@example.com' }]) });
    expect(r.status).toBe(400);
  });

  it('rejects a whole batch when one item is invalid', async () => {
    const good = obs();
    const bad = { ...monthlyObservations('M:2026-09', 0, new Date('2026-12-08T09:00:00Z'))[0]!, value: null };
    const r = await h.call('POST', '/v1/ingest/observations', { scopes: ['abmd.ingest'], body: batch([good, bad]) });
    expect(r.status).toBe(400);
    expect(r.body.error.details[0].path).toBe('observations.1');
    const s = await h.call('GET', '/v1/kpis/qualified_enquiries/series?granularity=month&from=M:2026-10&to=M:2026-10');
    expect(s.body.points[0].state).toBe('missing');
  });

  it('rejects a value on a missing observation (no zero for missing)', async () => {
    const r = await h.call('POST', '/v1/ingest/observations', { scopes: ['abmd.ingest'], body: batch([{ ...obs(), valueStatus: 'missing', value: 0 }]) });
    expect(r.status).toBe(400);
  });

  it('rejects the same idempotency key with different data', async () => {
    const o = { ...obs(), periodKey: 'M:2026-08', sourceReference: 'fixture:idem', idempotencyKey: 'fixture-idem-conflict' };
    expect((await h.call('POST', '/v1/ingest/observations', { scopes: ['abmd.ingest'], body: batch([o]) })).status).toBe(200);
    expect((await h.call('POST', '/v1/ingest/observations', { scopes: ['abmd.ingest'], body: batch([{ ...o, value: 99 }]) })).status).toBe(409);
  });

  it('rejects an oversized batch', async () => {
    const many = Array.from({ length: 2001 }, () => obs());
    expect((await h.call('POST', '/v1/ingest/observations', { scopes: ['abmd.ingest'], body: batch(many) })).status).toBe(400);
  });
});

describe('MCP server is read-only', () => {
  it('lists exactly the 16 brief tools plus 5 AMIE tools, all read-only', async () => {
    const r = await mcp(h, 'tools/list');
    const names = r.body.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(
      ['get_brand_intelligence', 'get_business_goals', 'get_business_opportunities', 'get_business_overview', 'get_business_profile', 'get_business_risks', 'get_competitor_updates', 'get_department_intelligence', 'get_evidence_record', 'get_forecast', 'get_kpi_performance', 'get_latest_monthly_report', 'get_market_finding', 'get_market_findings', 'get_market_history', 'get_market_intelligence', 'get_market_intelligence_summary', 'get_market_trends', 'get_recommendation_outcomes', 'get_report_history', 'get_strategic_recommendations'],
    );
    for (const t of r.body.result.tools) {
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.inputSchema.type).toBe('object');
    }
    expect(TOOLS.every((t) => t.name.startsWith('get_'))).toBe(true);
  });

  it('refuses unknown tools, unknown methods and free-form arguments', async () => {
    expect((await mcp(h, 'tools/call', { name: 'run_query', arguments: { sql: 'select 1' } })).body.error.code).toBe(-32602);
    expect((await mcp(h, 'resources/list')).body.error.code).toBe(-32601);
    expect((await mcp(h, 'tools/call', { name: 'get_business_overview', arguments: { sql: 'select 1' } })).body.error.code).toBe(-32602);
  });

  it('needs the MCP scope', async () => {
    const token = await h.signer.sign({ scopes: ['abmd.read'] });
    const r = await fetch(`${h.url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(r.status).toBe(403);
  });

  it('answers notifications with 202 and no body', async () => {
    const token = await h.signer.sign({ scopes: ['abmd.mcp'], client: 'mcp-client' });
    const r = await fetch(`${h.url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    expect(r.status).toBe(202);
  });

  it('negotiates the protocol version', async () => {
    const r = await mcp(h, 'initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(r.body.result.protocolVersion).toBe('2025-11-25');
    expect(r.body.result.capabilities).toEqual({ tools: { listChanged: false } });
  });

  it('returns tool errors in the result', async () => {
    const r = await mcp(h, 'tools/call', { name: 'get_evidence_record', arguments: { evidenceId: 'ev_does_not_exist' } });
    expect(r.body.result.isError).toBe(true);
  });
});

describe('internal scheduler endpoints', () => {
  it('refuse callers without the internal credential', async () => {
    const r = await fetch(`${h.url}/internal/daily`, { method: 'POST', headers: { authorization: `Bearer ${await h.signer.sign({ scopes: ['abmd.operate'] })}` } });
    expect(r.status).toBe(401);
  });
});

describe('roles mount only their own surface', () => {
  it('the MCP service does not serve REST and the API does not serve ingestion', async () => {
    const mcpOnly = await startHarness({ roles: ['mcp'] });
    expect((await mcpOnly.call('GET', '/v1/overview')).status).toBe(404);
    await mcpOnly.close();
    const apiOnly = await startHarness({ roles: ['api'] });
    expect((await apiOnly.call('POST', '/v1/ingest/departments', { scopes: ['abmd.ingest'], body: departments() })).status).toBe(404);
    expect((await apiOnly.internal('/internal/daily')).status).toBe(404);
    await apiOnly.close();
  });
});

describe('local JWK sanity', () => {
  it('the harness key is an ES256 public key only', async () => {
    expect(h.signer.jwk.kty).toBe('EC');
    expect((h.signer.jwk as { d?: string }).d).toBeUndefined();
    expect(exportJWK).toBeTypeOf('function');
  });
});
