/** KPI rules, data-quality states, revisions, submissions and recommendation rules. */
import { describe, expect, it } from 'vitest';
import { FIXTURE_TENANT_ID as T, departments, monthlyObservations, submission, DEPARTMENTS } from '../../fixtures/intaillium/index.js';
import { syncDepartments, updateSource, getProfile, updateProfile } from '../../services/domain/business.js';
import { deriveDataQuality, getDefinition, ingestObservations, kpiSeries, percentChange, seedInitialKpis, upsertDefinition, validateObservation } from '../../services/domain/kpis.js';
import { createPlatform } from '../../services/domain/platform.js';
import { TRANSITIONS } from '../../services/domain/recommendations.js';
import { openSubmissionMonth, refreshSubmissionStatuses, submitDepartmentSummary, listSubmissions } from '../../services/domain/submissions.js';
import { loadConfig } from '../../services/shared/config.js';
import { createMemoryStores } from '../../services/shared/store/memory.js';
import { seedSources } from '../../services/domain/business.js';
import { paginate } from '../../services/api/routes.js';

process.env.ABMD_LOG_LEVEL = 'silent';

async function platform(at = '2026-12-08T09:00:00Z') {
  const { config } = loadConfig('test', {});
  let now = new Date(at);
  const p = createPlatform(config, createMemoryStores(), { now: () => new Date(now) });
  await seedInitialKpis(p, T);
  await seedSources(p, T);
  return { p, set: (iso: string) => (now = new Date(iso)) };
}

describe('data quality states', () => {
  it('distinguishes missing, zero, stale, provisional, verified, n/a and insufficient evidence', () => {
    expect(deriveDataQuality({ valueStatus: 'missing', value: null, verificationStatus: 'verified', freshness: 'fresh' })).toBe('missing');
    expect(deriveDataQuality({ valueStatus: 'reported', value: 0, verificationStatus: 'verified', freshness: 'fresh' })).toBe('zero');
    expect(deriveDataQuality({ valueStatus: 'reported', value: 4, verificationStatus: 'verified', freshness: 'stale' })).toBe('stale');
    expect(deriveDataQuality({ valueStatus: 'reported', value: 4, verificationStatus: 'provisional', freshness: 'fresh' })).toBe('provisional');
    expect(deriveDataQuality({ valueStatus: 'reported', value: 4, verificationStatus: 'verified', freshness: 'fresh' })).toBe('verified');
    expect(deriveDataQuality({ valueStatus: 'not_applicable', value: null, verificationStatus: 'verified', freshness: 'fresh' })).toBe('not_applicable');
    expect(deriveDataQuality({ valueStatus: 'insufficient_evidence', value: null, verificationStatus: 'verified', freshness: 'fresh' })).toBe('insufficient_evidence');
  });

  it('only shows percent change where it means something', () => {
    const a = { value: 0 } as never;
    const b = { value: 5 } as never;
    expect(percentChange({ percentChangeMeaningful: false }, a, b)).toBeNull();
    expect(percentChange({ percentChangeMeaningful: true }, a, b)).toBeNull();
  });
});

describe('KPI validation', () => {
  it('needs numerator and denominator for ratios and refuses empty cohorts as reported', async () => {
    const { p } = await platform();
    const def = await getDefinition(p, T, 'agent_workflow_success');
    const o = monthlyObservations('M:2026-10', 0, p.now()).find((x) => x.kpiId === 'agent_workflow_success')!;
    expect(validateObservation({ ...o, numerator: null }, def, p.now(), new Set())).toContain('Ratios need numerator and denominator');
    expect(validateObservation({ ...o, numerator: 0, denominator: 0, value: 0 }, def, p.now(), new Set()).join()).toMatch(/insufficient_evidence/);
    expect(validateObservation({ ...o, value: 0.5 }, def, p.now(), new Set())).toContain('Value must equal numerator / denominator');
  });

  it('checks cohort maturity against maturesAt', async () => {
    const { p } = await platform('2026-12-08T09:00:00Z');
    const def = await getDefinition(p, T, 'demo_to_pilot_conversion');
    const o = monthlyObservations('M:2026-11', 0, p.now()).find((x) => x.kpiId === 'demo_to_pilot_conversion')!;
    expect(o.cohort!.matured).toBe(false);
    expect(validateObservation({ ...o, cohort: { ...o.cohort!, matured: true } }, def, p.now(), new Set())).toContain('Cohort maturity does not match maturesAt');
  });

  it('refuses a granularity the KPI is not reported in', async () => {
    const { p } = await platform();
    const def = await getDefinition(p, T, 'paid_commitments');
    const o = { ...monthlyObservations('M:2026-10', 0, p.now()).find((x) => x.kpiId === 'paid_commitments')!, periodKey: 'D:2026-10-01' };
    expect(validateObservation(o, def, p.now(), new Set()).join()).toMatch(/not reported per day/);
  });

  it('fills series gaps with missing, never zero, and flags immature cohorts', async () => {
    const { p } = await platform();
    await ingestObservations(p, T, 't', { batchId: 'b1', granularity: 'aggregate', observations: monthlyObservations('M:2026-11', 0, p.now()) });
    const s = await kpiSeries(p, T, 'demo_to_pilot_conversion', { granularity: 'month', fromKey: 'M:2026-09', toKey: 'M:2026-11' });
    expect(s.points.map((x) => [x.state, x.value])).toEqual([['missing', null], ['missing', null], ['provisional', 0.4]]);
    expect(s.points[2]!.cohort?.matured).toBe(false);
  });

  it('bumps the definition version only on semantic changes', async () => {
    const { p } = await platform();
    const def = (await getDefinition(p, T, 'qualified_enquiries'))!;
    const { tenantId, id, revision, schemaVersion, dataOrigin, recordedAt, recordedBy, supersedesRevision, changeReason, entity, kpiId, definitionVersion, effectiveFrom, approvedBy, ...input } = def as typeof def & { entity: string };
    const cosmetic = await upsertDefinition(p, T, 'qualified_enquiries', { ...input, name: 'Qualified enquiries (renamed)' }, 'owner', { expectedRevision: revision, changeReason: 'rename' });
    expect((cosmetic as unknown as { definitionVersion: number }).definitionVersion).toBe(1);
    const semantic = await upsertDefinition(p, T, 'qualified_enquiries', { ...input, calculation: { ...input.calculation, params: { ...input.calculation.params, minScore: 2 } } }, 'owner', { expectedRevision: cosmetic.revision!, changeReason: 'rule change' });
    expect((semantic as unknown as { definitionVersion: number }).definitionVersion).toBe(2);
    expect((await getDefinition(p, T, 'qualified_enquiries', 1))?.definitionVersion).toBe(1);
  });

  it('refuses a stale write (optimistic concurrency)', async () => {
    const { p } = await platform();
    await updateProfile(p, T, 'a', { expectedRevision: 0, changeReason: 'first', businessName: { status: 'configured', value: 'X' } });
    await expect(updateProfile(p, T, 'b', { expectedRevision: 0, changeReason: 'second', businessName: { status: 'configured', value: 'Y' } })).rejects.toMatchObject({ code: 'conflict' });
    expect((await getProfile(p, T)).profile.businessName).toMatchObject({ status: 'configured', value: 'X' });
  });
});

describe('department submissions', () => {
  it('moves awaiting to late after the deadline and unavailable after grace', async () => {
    const { p, set } = await platform('2026-12-01T09:00:00Z');
    await syncDepartments(p, T, 't', departments());
    await openSubmissionMonth(p, T, 'M:2026-11');
    set('2026-12-05T09:00:00Z');
    expect((await refreshSubmissionStatuses(p, T, 'M:2026-11')).every((c) => c.status === 'late')).toBe(true);
    set('2026-12-07T09:00:00Z');
    expect((await refreshSubmissionStatuses(p, T, 'M:2026-11')).every((c) => c.status === 'unavailable')).toBe(true);
  });

  it('marks a submission after the deadline late, and one with no KPI statements incomplete', async () => {
    const { p, set } = await platform('2026-12-01T09:00:00Z');
    await syncDepartments(p, T, 't', departments());
    expect((await submitDepartmentSummary(p, T, 'a', submission(DEPARTMENTS.marketing, 'M:2026-11'))).status).toBe('incomplete');
    set('2026-12-05T09:00:00Z');
    const r = await ingestObservations(p, T, 't', { batchId: 'b1', granularity: 'aggregate', observations: monthlyObservations('M:2026-11', 0, new Date('2026-12-02T00:00:00Z')).slice(0, 1) });
    expect((await submitDepartmentSummary(p, T, 'a', submission(DEPARTMENTS.finance, 'M:2026-11', 'agent', r.results[0]!.observationId))).status).toBe('late');
  });

  it('refuses verified facts without evidence', async () => {
    const { p } = await platform('2026-12-01T09:00:00Z');
    await syncDepartments(p, T, 't', departments());
    const s = submission(DEPARTMENTS.marketing, 'M:2026-11');
    s.achievements = [{ text: 'We doubled revenue', kind: 'verified_fact', evidence: [] }];
    await expect(submitDepartmentSummary(p, T, 'a', s)).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('archives departments that disappear from AilliumOS, and new ones join without code changes', async () => {
    const { p } = await platform('2026-12-01T09:00:00Z');
    await syncDepartments(p, T, 't', departments());
    const next = departments();
    next.departments = next.departments.filter((d) => d.departmentId !== DEPARTMENTS.product);
    next.departments.push({ departmentId: 'dept_new_rd', displayName: 'Research & Development', status: 'active', canonicalKey: null, supervision: 'autonomous', activeAgentIds: [] });
    await syncDepartments(p, T, 't', next);
    const opened = await openSubmissionMonth(p, T, 'M:2026-11');
    expect(opened.participating).toContain('dept_new_rd');
    expect(opened.participating).not.toContain(DEPARTMENTS.product);
    expect((await listSubmissions(p, T, 'M:2026-11')).length).toBe(4);
  });
});

describe('sources and recommendations', () => {
  it('cannot activate a source without licence approval', async () => {
    const { p } = await platform();
    await expect(updateSource(p, T, 'a', 'ons', { expectedRevision: 1, changeReason: 'try', status: 'active', endpoint: null, collectionFrequency: 'daily', licensingApproved: false })).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('recommendation lifecycle never executes and ends in terminal states', () => {
    expect(TRANSITIONS.rejected).toEqual([]);
    expect(TRANSITIONS.successful).toEqual([]);
    expect(TRANSITIONS.proposed).not.toContain('implemented');
  });
});

describe('pagination', () => {
  it('pages with opaque cursors', () => {
    const items = Array.from({ length: 5 }, (_, i) => i);
    const a = paginate(items, { limit: 2 });
    expect(a.items).toEqual([0, 1]);
    const b = paginate(items, { limit: 2, cursor: a.page.nextCursor! });
    expect(b.items).toEqual([2, 3]);
    expect(paginate(items, { limit: 2, cursor: b.page.nextCursor! }).page.nextCursor).toBeNull();
    expect(() => paginate(items, { limit: 2, cursor: Buffer.from('-4').toString('base64url') })).toThrow();
  });
});
