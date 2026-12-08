/**
 * Business profile, objectives, departments, competitors and sources
 * (brief sections 8, 9, 12, 13). Everything is versioned; nothing is
 * invented. Unset profile fields stay `missing`.
 */
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { CompetitorInput, DepartmentSyncInput, ObjectiveInput, ProfileUpdateInput, SettingsInput, SourceUpdateInput } from '../../contracts/src/api.js';
import type { BusinessObjective, BusinessProfile, CompetitorRegistryEntry, DepartmentRegistryEntry, KpiObservation, SourceRegistryEntry } from '../../contracts/src/entities.js';
import { Errors } from '../shared/errors.js';
import { hashOf } from '../shared/hash.js';
import { writeRevision } from '../shared/records.js';
import { STATE } from '../shared/store/types.js';
import { writeCtx, type Platform } from './platform.js';

type T<S extends z.ZodTypeAny> = z.infer<S>;
type Stored<X> = X & { tenantId: string };

// ── Profile ────────────────────────────────────────────────────────────────

const PROFILE_FIELDS = [
  'businessName', 'industry', 'sector', 'productsAndServices', 'businessModel', 'maturity', 'geographicMarkets', 'targetCustomerProfiles',
  'financialConstraints', 'operationalConstraints', 'brand', 'regulatoryEnvironment', 'availableResources', 'riskTolerance', 'strategicPriorities',
] as const;

const missingField = () => ({ status: 'missing' as const, value: null, source: 'unset' as const, updatedAt: null, updatedBy: null });

/** The profile as stored, or an all-missing profile when nobody has configured it yet. */
export async function getProfile(p: Platform, tenantId: string): Promise<{ profile: Omit<BusinessProfile, 'tenantId'> & { tenantId: string }; configured: boolean }> {
  const stored = await p.stores.records.latest<Stored<BusinessProfile>>('business_profiles', tenantId, tenantId);
  if (stored) return { profile: stored, configured: true };
  const empty: Record<string, unknown> = {
    entity: 'business_profile', businessId: tenantId, tenantId, id: tenantId, revision: 0, schemaVersion: '1.0.0', dataOrigin: p.dataOrigin,
    recordedAt: p.now().toISOString(), recordedBy: 'none', supersedesRevision: null, changeReason: null,
  };
  for (const f of [...PROFILE_FIELDS, 'shortTermObjectiveIds', 'longTermObjectiveIds', 'competitorWatchlistIds']) empty[f] = missingField();
  return { profile: empty as unknown as Stored<BusinessProfile>, configured: false };
}

export async function updateProfile(p: Platform, tenantId: string, actor: string, input: T<typeof ProfileUpdateInput>) {
  const { profile } = await getProfile(p, tenantId);
  if ((profile.revision ?? 0) !== input.expectedRevision) throw Errors.conflict('The profile changed since you opened it');
  const next: Record<string, unknown> = { ...profile };
  const now = p.now().toISOString();
  for (const f of PROFILE_FIELDS) {
    const change = input[f];
    if (!change) continue;
    if (change.status === 'configured' && (change.value === null || change.value === undefined)) throw Errors.invalid(`${f}: a configured field needs a value`);
    if (change.status !== 'configured' && change.value !== null) throw Errors.invalid(`${f}: a ${change.status} field has no value`);
    next[f] = { status: change.status, value: change.value, source: change.status === 'configured' ? 'authorised_user' : 'unset', updatedAt: now, updatedBy: actor };
  }
  Object.assign(next, await derivedProfileLinks(p, tenantId));
  const { tenantId: _t, id: _i, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = next;
  return writeRevision(p.stores.records, 'business_profiles', writeCtx(p, tenantId, actor), tenantId, body, { expectedLatestRevision: input.expectedRevision || null, changeReason: input.changeReason });
}

/** Objective and competitor lists on the profile come from their registries. */
export async function derivedProfileLinks(p: Platform, tenantId: string) {
  const objectives = (await p.stores.records.list<Stored<BusinessObjective>>('business_objectives', tenantId, { limit: 500 })).items.filter((o) => o.approval.approved && o.status === 'active');
  const competitors = (await p.stores.records.list<Stored<CompetitorRegistryEntry>>('competitor_registry', tenantId, { where: { status: 'watching' }, limit: 500 })).items;
  const now = p.now().toISOString();
  const linked = (ids: string[]) => (ids.length ? { status: 'configured', value: ids, source: 'ailliumos_record', updatedAt: now, updatedBy: 'abmd' } : missingField());
  return {
    shortTermObjectiveIds: linked(objectives.filter((o) => o.horizon === 'short_term').map((o) => o.id)),
    longTermObjectiveIds: linked(objectives.filter((o) => o.horizon === 'long_term').map((o) => o.id)),
    competitorWatchlistIds: linked(competitors.map((c) => c.id)),
  };
}

// ── Objectives ─────────────────────────────────────────────────────────────

export async function saveObjective(p: Platform, tenantId: string, actor: string, id: string | null, input: T<typeof ObjectiveInput>) {
  const objectiveId = id ?? `obj_${randomUUID()}`;
  const current = id ? await p.stores.records.latest<Stored<BusinessObjective>>('business_objectives', tenantId, id) : null;
  if (id && !current) throw Errors.notFound('Objective');
  for (const dep of input.dependencies) {
    if (dep === objectiveId) throw Errors.invalid('An objective cannot depend on itself');
    if (!(await p.stores.records.latest('business_objectives', tenantId, dep))) throw Errors.invalid(`Unknown dependency ${dep}`);
  }
  if (input.startDate && input.targetDate && input.targetDate < input.startDate) throw Errors.invalid('Target date is before start date');
  const now = p.now().toISOString();
  const approval = input.approve
    ? { approved: true, approvedBy: current?.approval.approved ? current.approval.approvedBy : actor, approvedAt: current?.approval.approved ? current.approval.approvedAt : now }
    : { approved: false, approvedBy: null, approvedAt: null };
  const { expectedRevision, changeReason, approve: _a, ...fields } = input;
  const progress = await measuredProgress(p, tenantId, fields.kpiTargets);
  const written = await writeRevision(p.stores.records, 'business_objectives', writeCtx(p, tenantId, actor), objectiveId, { entity: 'business_objective', ...fields, progress, approval }, {
    expectedLatestRevision: expectedRevision || null,
    changeReason: changeReason ?? (current ? 'updated' : 'created'),
  });
  await refreshProfileLinks(p, tenantId, actor);
  return written;
}

/** Progress from the latest verified monthly observation of the first KPI target, or not measured. */
async function measuredProgress(p: Platform, tenantId: string, targets: Array<{ kpiId: string; targetValue: number }>) {
  const first = targets[0];
  if (!first || first.targetValue === 0) return { percent: null, basis: 'not_measured' as const, asOf: null };
  const obs = (await p.stores.records.list<Stored<KpiObservation>>('kpi_observations', tenantId, { where: { kpiId: first.kpiId, 'period.granularity': 'month', departmentId: null }, limit: 1, orderBy: { field: 'period.startUtc', direction: 'desc' } })).items[0];
  if (!obs || obs.value === null || (obs.dataQualityStatus !== 'verified' && obs.dataQualityStatus !== 'zero')) return { percent: null, basis: 'not_measured' as const, asOf: null };
  return { percent: Math.max(0, Math.min(100, (obs.value / first.targetValue) * 100)), basis: 'kpi_observation' as const, asOf: obs.ingestionTimestamp };
}

async function refreshProfileLinks(p: Platform, tenantId: string, actor: string) {
  const stored = await p.stores.records.latest<Stored<BusinessProfile>>('business_profiles', tenantId, tenantId);
  if (!stored) return; // Links appear when the profile is first configured.
  const links = await derivedProfileLinks(p, tenantId);
  if (hashOf(links) === hashOf({ shortTermObjectiveIds: stored.shortTermObjectiveIds, longTermObjectiveIds: stored.longTermObjectiveIds, competitorWatchlistIds: stored.competitorWatchlistIds })) return;
  const { tenantId: _t, id: _i, revision, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = stored;
  await writeRevision(p.stores.records, 'business_profiles', writeCtx(p, tenantId, actor), tenantId, { ...body, ...links }, { expectedLatestRevision: revision, changeReason: 'objective or competitor list changed' });
}

// ── Departments ────────────────────────────────────────────────────────────

export async function syncDepartments(p: Platform, tenantId: string, actor: string, input: T<typeof DepartmentSyncInput>) {
  const existing = (await p.stores.records.list<Stored<DepartmentRegistryEntry>>('department_registry', tenantId, { limit: 500 })).items;
  const byId = new Map(existing.map((d) => [d.departmentId, d]));
  const seen = new Set<string>();
  const now = p.now().toISOString();
  let changed = 0;
  for (const d of input.departments) {
    seen.add(d.departmentId);
    const prev = byId.get(d.departmentId);
    const participation = prev?.participation ?? { enabled: d.status === 'active', submissionRequired: d.status === 'active' };
    const body = { entity: 'department' as const, ...d, participation, syncedAt: now };
    if (prev && hashOf({ ...prev, syncedAt: now, participation }) === hashOf({ ...prev, ...body })) continue;
    await writeRevision(p.stores.records, 'department_registry', writeCtx(p, tenantId, actor), d.departmentId, body, { changeReason: prev ? 'synced from AilliumOS' : 'registered from AilliumOS' });
    changed++;
  }
  // A department missing from a full sync no longer exists in AilliumOS.
  for (const prev of existing) {
    if (seen.has(prev.departmentId) || prev.status === 'archived') continue;
    const { tenantId: _t, id: _i, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = prev;
    await writeRevision(p.stores.records, 'department_registry', writeCtx(p, tenantId, actor), prev.departmentId, { ...body, status: 'archived', syncedAt: now }, { changeReason: 'no longer in AilliumOS' });
    changed++;
  }
  return { departments: input.departments.length, changed };
}

export async function listDepartments(p: Platform, tenantId: string) {
  return (await p.stores.records.list<Stored<DepartmentRegistryEntry>>('department_registry', tenantId, { limit: 500, orderBy: { field: 'id', direction: 'asc' } })).items;
}

// ── Settings (participation, notifications, schedule) ──────────────────────

export interface TenantSettings {
  notificationPreferences: { reportReady: boolean; materialChanges: boolean; submissionReminders: boolean };
  reportingSchedule: { deadlineDaysAfterMonthEnd: number; graceDays: number };
}

export async function getSettings(p: Platform, tenantId: string): Promise<TenantSettings> {
  const stored = await p.stores.state.get<TenantSettings>(STATE.settings, tenantId);
  return stored?.value ?? {
    notificationPreferences: { reportReady: true, materialChanges: true, submissionReminders: true },
    reportingSchedule: { deadlineDaysAfterMonthEnd: p.config.schedule.deadlineDaysAfterMonthEnd, graceDays: p.config.schedule.graceDays },
  };
}

export async function updateSettings(p: Platform, tenantId: string, actor: string, input: T<typeof SettingsInput>) {
  const current = await getSettings(p, tenantId);
  const next: TenantSettings = {
    notificationPreferences: input.notificationPreferences ?? current.notificationPreferences,
    reportingSchedule: input.reportingSchedule ?? current.reportingSchedule,
  };
  await p.stores.state.runTransaction((tx) => tx.set(STATE.settings, tenantId, next));
  for (const change of input.departmentParticipation ?? []) {
    const dept = await p.stores.records.latest<Stored<DepartmentRegistryEntry>>('department_registry', tenantId, change.departmentId);
    if (!dept) throw Errors.invalid(`Unknown department ${change.departmentId}`);
    const { tenantId: _t, id: _i, revision, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = dept;
    await writeRevision(p.stores.records, 'department_registry', writeCtx(p, tenantId, actor), dept.departmentId, { ...body, participation: { enabled: change.enabled, submissionRequired: change.submissionRequired } }, { expectedLatestRevision: revision, changeReason: 'participation changed' });
  }
  return next;
}

// ── Competitors ────────────────────────────────────────────────────────────

export async function saveCompetitor(p: Platform, tenantId: string, actor: string, id: string | null, input: T<typeof CompetitorInput>) {
  const competitorId = id ?? `comp_${randomUUID()}`;
  if (id && !(await p.stores.records.latest('competitor_registry', tenantId, id))) throw Errors.notFound('Competitor');
  const { expectedRevision, ...fields } = input;
  const written = await writeRevision(p.stores.records, 'competitor_registry', writeCtx(p, tenantId, actor), competitorId, { entity: 'competitor', competitorId, ...fields, addedBy: actor }, {
    expectedLatestRevision: expectedRevision || null,
    changeReason: id ? 'updated' : 'added to watchlist',
  });
  await refreshProfileLinks(p, tenantId, actor);
  return written;
}

// ── External source registry ───────────────────────────────────────────────

type SourceSeed = Omit<SourceRegistryEntry, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'>;

const seed = (s: Partial<SourceSeed> & Pick<SourceSeed, 'sourceId' | 'category' | 'publisher' | 'lifecycle'>): SourceSeed => ({
  entity: 'source',
  endpoint: null,
  authSecretRef: null,
  collectionFrequency: 'daily',
  expectedPublicationFrequency: 'varies',
  geographicCoverage: ['GB'],
  industryRelevance: [],
  licensing: { terms: 'To be reviewed before activation', restrictions: [], approvedForUse: false },
  retention: { days: 400, snapshotAllowed: false },
  rateLimit: { requestsPerMinute: 10, dailyQuota: 500 },
  status: 'not_connected',
  lastSuccessfulRefreshAt: null,
  lastAttemptAt: null,
  lastError: null,
  ...s,
});

/** Source configurations prepared for Gemini's adapters. None is active until authorised. */
export const INITIAL_SOURCES: SourceSeed[] = [
  seed({ sourceId: 'google_search_console', category: 'search_console', publisher: 'Google', lifecycle: 'initial', endpoint: 'https://searchconsole.googleapis.com/', authSecretRef: 'abmd-gsc-oauth-client', expectedPublicationFrequency: 'daily, about 2 days behind', licensing: { terms: 'Google APIs Terms of Service; IntAillium-owned properties only', restrictions: ['Authorised IntAillium websites only'], approvedForUse: false }, rateLimit: { requestsPerMinute: 60, dailyQuota: 2000 }, status: 'awaiting_authorisation' }),
  seed({ sourceId: 'ons', category: 'official_statistics', publisher: 'Office for National Statistics', lifecycle: 'initial', endpoint: 'https://api.beta.ons.gov.uk/v1', expectedPublicationFrequency: 'release calendar', licensing: { terms: 'Open Government Licence v3.0', restrictions: ['Attribution required'], approvedForUse: false }, retention: { days: 1095, snapshotAllowed: true } }),
  seed({ sourceId: 'competitor_public', category: 'competitor_public', publisher: 'Approved competitor public pages', lifecycle: 'initial', collectionFrequency: 'weekly', licensing: { terms: 'Public pages only; robots.txt and site terms respected; URLs approved per competitor', restrictions: ['No login-protected or restricted content', 'No scraping where terms forbid it'], approvedForUse: false }, status: 'awaiting_authorisation' }),
  seed({ sourceId: 'gov_uk_publications', category: 'government_publication', publisher: 'GOV.UK', lifecycle: 'initial', endpoint: 'https://www.gov.uk/api/search.json', licensing: { terms: 'Open Government Licence v3.0', restrictions: ['Attribution required'], approvedForUse: false }, retention: { days: 1095, snapshotAllowed: true } }),
  seed({ sourceId: 'bank_of_england', category: 'central_bank', publisher: 'Bank of England', lifecycle: 'future', collectionFrequency: 'weekly' }),
  seed({ sourceId: 'economic_datasets', category: 'economic_dataset', publisher: 'To be chosen', lifecycle: 'future', geographicCoverage: ['GB', 'EU'] }),
  seed({ sourceId: 'legislation_feeds', category: 'legislation_feed', publisher: 'legislation.gov.uk and regulators', lifecycle: 'future' }),
  seed({ sourceId: 'public_news', category: 'news', publisher: 'To be chosen (licensed feed)', lifecycle: 'future' }),
  seed({ sourceId: 'brand_mentions', category: 'brand_mentions', publisher: 'To be chosen', lifecycle: 'future' }),
  seed({ sourceId: 'social_listening', category: 'social_listening', publisher: 'To be chosen', lifecycle: 'future' }),
  seed({ sourceId: 'consumer_trends', category: 'consumer_trends', publisher: 'To be chosen', lifecycle: 'future' }),
  seed({ sourceId: 'industry_reports', category: 'industry_reports', publisher: 'To be chosen', lifecycle: 'future', collectionFrequency: 'monthly' }),
  seed({ sourceId: 'market_data', category: 'market_data', publisher: 'To be chosen (authorised data only)', lifecycle: 'future' }),
];

/** Fixture mode only: one active, offline source so the mock pipeline can run end to end. */
export const FIXTURE_SOURCE: SourceSeed = seed({
  sourceId: 'fixture_source', category: 'news', publisher: 'FIXTURE source (no network, test data only)', lifecycle: 'initial', status: 'active',
  licensing: { terms: 'Synthetic fixture data', restrictions: ['Never used outside local, test and gcp-dev'], approvedForUse: true }, retention: { days: 30, snapshotAllowed: true },
});

export async function seedSources(p: Platform, tenantId: string) {
  for (const s of p.config.fixtureMode ? [...INITIAL_SOURCES, FIXTURE_SOURCE] : INITIAL_SOURCES) {
    if (await p.stores.records.latest('source_registry', tenantId, s.sourceId)) continue;
    await writeRevision(p.stores.records, 'source_registry', writeCtx(p, tenantId, 'abmd-seed'), s.sourceId, s, { changeReason: 'Prepared source configuration (not connected)' });
  }
}

export async function updateSource(p: Platform, tenantId: string, actor: string, sourceId: string, input: T<typeof SourceUpdateInput>) {
  const current = await p.stores.records.latest<Stored<SourceRegistryEntry>>('source_registry', tenantId, sourceId);
  if (!current) throw Errors.notFound('Source');
  if (input.status === 'active' && !input.licensingApproved) throw Errors.invalid('A source can be activated only after its licence is approved');
  if (input.status === 'active' && current.authSecretRef === null && current.category === 'search_console') throw Errors.invalid('This source needs a credential first');
  const { tenantId: _t, id: _i, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = current;
  return writeRevision(p.stores.records, 'source_registry', writeCtx(p, tenantId, actor), sourceId, {
    ...body,
    status: input.status,
    endpoint: input.endpoint,
    collectionFrequency: input.collectionFrequency,
    licensing: { ...current.licensing, approvedForUse: input.licensingApproved },
  }, { expectedLatestRevision: input.expectedRevision, changeReason: input.changeReason });
}

const FREQUENCY_HOURS: Record<SourceRegistryEntry['collectionFrequency'], number | null> = { hourly: 1, daily: 24, weekly: 168, monthly: 744, on_demand: null };

/** Source health and freshness for the dashboard and for Gemini's scheduler. */
export function sourceHealth(s: SourceRegistryEntry, now: Date) {
  if (s.status !== 'active') return { sourceId: s.sourceId, state: s.status, stale: false, lastSuccessfulRefreshAt: s.lastSuccessfulRefreshAt };
  const hours = FREQUENCY_HOURS[s.collectionFrequency];
  const last = s.lastSuccessfulRefreshAt ? new Date(s.lastSuccessfulRefreshAt).getTime() : null;
  const stale = hours !== null && (last === null || now.getTime() - last > hours * 2 * 3_600_000);
  return { sourceId: s.sourceId, state: stale ? 'stale' : 'healthy', stale, lastSuccessfulRefreshAt: s.lastSuccessfulRefreshAt };
}

/** Which active sources are due for collection now. */
export function dueSources(sources: SourceRegistryEntry[], now: Date) {
  return sources.filter((s) => {
    if (s.status !== 'active' || !s.licensing.approvedForUse) return false;
    const hours = FREQUENCY_HOURS[s.collectionFrequency];
    if (hours === null) return false;
    const last = s.lastAttemptAt ? new Date(s.lastAttemptAt).getTime() : 0;
    return now.getTime() - last >= hours * 3_600_000;
  });
}

export async function recordSourceHealth(p: Platform, tenantId: string, health: { sourceId: string; ok: boolean; error: string | null; refreshedAt: string }) {
  const current = await p.stores.records.latest<Stored<SourceRegistryEntry>>('source_registry', tenantId, health.sourceId);
  if (!current) return;
  const { tenantId: _t, id: _i, revision, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = current;
  await writeRevision(p.stores.records, 'source_registry', writeCtx(p, tenantId, 'abmd-worker'), health.sourceId, {
    ...body,
    lastAttemptAt: health.refreshedAt,
    lastSuccessfulRefreshAt: health.ok ? health.refreshedAt : current.lastSuccessfulRefreshAt,
    lastError: health.ok ? null : health.error,
    status: health.ok ? current.status : current.status === 'active' ? 'failing' : current.status,
  }, { expectedLatestRevision: revision, changeReason: health.ok ? 'refresh succeeded' : 'refresh failed' });
}
