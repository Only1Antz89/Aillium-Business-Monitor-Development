/**
 * AMIE reads and admin changes for the Business Dev API and the MCP server.
 * Every external string is returned with `untrusted: true`; anything that is
 * not live data is labelled test data. Comparisons beyond the history that
 * exists are reported as insufficient, never estimated.
 */
import type { IntelligenceArea, IntelligenceLink, IntelligenceTrend, MarketIntelligence, ResearchProfile, ResearchProvider, ResearchRun } from '../../contracts/src/amie.js';
import type { Platform } from '../domain/platform.js';
import { writeCtx } from '../domain/platform.js';
import { Errors } from '../shared/errors.js';
import { writeRevision } from '../shared/records.js';
import { getProfile, listProviders, runnable } from './engine.js';
import { canonicalUrl, normaliseText } from './text.js';

type Stored<X> = X & { tenantId: string; id: string; revision: number; recordedAt: string; dataOrigin: 'live' | 'fixture' | 'mock' };
const ENVELOPE = ['tenantId', 'id', 'revision', 'schemaVersion', 'dataOrigin', 'recordedAt', 'recordedBy', 'supersedesRevision', 'changeReason'] as const;
function body<T extends Record<string, unknown>>(r: T) {
  const out: Record<string, unknown> = { ...r };
  for (const k of ENVELOPE) delete out[k];
  return out as Omit<T, (typeof ENVELOPE)[number]>;
}

async function allItems(p: Platform, tenantId: string) {
  return (await p.stores.records.list<Stored<MarketIntelligence>>('market_intelligence', tenantId, { limit: 5000 })).items;
}

export function view(i: Stored<MarketIntelligence>) {
  return {
    id: i.id,
    title: i.title,
    summary: i.summary,
    url: i.canonicalUrl,
    publisher: i.publisher,
    area: i.area,
    topics: i.topics,
    relatedEntities: i.relatedEntities,
    publishedAt: i.publishedAt,
    firstSeenAt: i.firstSeenAt,
    lastSeenAt: i.lastSeenAt,
    clusterId: i.clusterId,
    corroboration: i.corroboration,
    novelty: i.novelty,
    credibility: i.credibility.tier,
    claimType: i.claimType,
    relevance: i.relevance.score,
    status: i.status,
    materiality: i.materiality,
    alert: i.alert,
    objectiveIds: i.objectiveIds,
    openSource: i.openSource,
    attribution: i.usage.attribution,
    evidenceId: i.evidenceId,
    untrusted: true as const,
    isTestData: i.dataOrigin !== 'live',
  };
}

export interface ListFilter {
  area?: IntelligenceArea;
  status?: 'accepted' | 'downranked' | 'rejected' | 'all';
  q?: string;
  competitor?: string;
  days?: number;
  sort?: 'relevance' | 'recent';
  alertsOnly?: boolean;
}

export async function listIntelligence(p: Platform, tenantId: string, f: ListFilter) {
  const since = f.days ? new Date(p.now().getTime() - f.days * 86400_000).toISOString() : null;
  const q = f.q ? normaliseText(f.q) : null;
  let items = (await allItems(p, tenantId)).filter(
    (i) =>
      (!f.area || i.area === f.area) &&
      ((f.status ?? 'accepted') === 'all' || i.status === (f.status ?? 'accepted')) &&
      (!since || i.lastSeenAt >= since) &&
      (!f.alertsOnly || i.alert.raised) &&
      (!f.competitor || i.relatedEntities.some((e) => e.kind === 'competitor' && e.name.toLowerCase() === f.competitor!.toLowerCase())) &&
      (!q || normaliseText(`${i.title} ${i.summary} ${i.topics.join(' ')}`).includes(q)),
  );
  items = items.sort((a, b) => (f.sort === 'recent' ? (b.publishedAt ?? b.firstSeenAt).localeCompare(a.publishedAt ?? a.firstSeenAt) : b.relevance.score - a.relevance.score));
  return items.map(view);
}

export async function intelligenceItem(p: Platform, tenantId: string, id: string) {
  const i = await p.stores.records.latest<Stored<MarketIntelligence>>('market_intelligence', tenantId, id);
  if (!i) throw Errors.notFound('Intelligence item');
  const history = await p.stores.records.history<Stored<MarketIntelligence>>('market_intelligence', tenantId, id);
  const links = (await p.stores.records.list<Stored<IntelligenceLink>>('intelligence_links', tenantId, { where: { intelligenceId: id }, limit: 200 })).items;
  const cluster = (await allItems(p, tenantId)).filter((x) => x.clusterId === i.clusterId && x.id !== i.id).map(view).slice(0, 20);
  return {
    item: view(i),
    scoring: { components: i.relevance.components, method: i.relevance.method, quality: i.quality, credibilitySignals: i.credibility.signals },
    engagementHistory: i.observations,
    versions: history.map((h) => ({ revision: h.revision, recordedAt: h.recordedAt, changeReason: (h as { changeReason?: string | null }).changeReason ?? null, contentHash: h.contentHash, status: h.status, relevance: h.relevance.score })),
    relatedCoverage: cluster,
    links: links.map((l) => ({ kind: l.kind, refId: l.refId, note: l.note, useful: l.useful, linkedBy: l.linkedBy, linkedOn: l.linkedOn })),
    usage: i.usage,
  };
}

const WINDOWS = [30, 60, 90, 180, 365] as const;

/** Window comparisons: this window against the one before it, only where history covers both. */
export async function comparisons(p: Platform, tenantId: string) {
  const items = (await allItems(p, tenantId)).filter((i) => i.status === 'accepted');
  const now = p.now().getTime();
  const earliest = items.reduce<number | null>((m, i) => {
    const t = new Date(i.firstSeenAt).getTime();
    return m === null || t < m ? t : m;
  }, null);
  const historyDays = earliest === null ? 0 : Math.floor((now - earliest) / 86400_000);
  const count = (from: number, to: number, pred: (i: Stored<MarketIntelligence>) => boolean = () => true) =>
    new Set(items.filter((i) => {
      const t = new Date(i.firstSeenAt).getTime();
      return t >= from && t < to && pred(i);
    }).map((i) => i.clusterId)).size;
  const profile = await getProfile(p, tenantId);
  return {
    historyDays,
    windows: WINDOWS.map((days) => {
      const end = now;
      const start = now - days * 86400_000;
      const prevStart = start - days * 86400_000;
      const covered = historyDays >= days;
      const previousCovered = historyDays >= days * 2;
      const areas: IntelligenceArea[] = ['competitor', 'technology', 'open_source', 'market', 'marketing', 'risk'];
      return {
        days,
        state: covered ? 'available' : 'insufficient_history',
        byArea: areas.map((area) => ({ area, current: covered ? count(start, end, (i) => i.area === area) : null, previous: previousCovered ? count(prevStart, start, (i) => i.area === area) : null })),
        competitors: (profile?.competitors ?? []).map((c) => ({
          name: c.name,
          current: covered ? count(start, end, (i) => i.relatedEntities.some((e) => e.kind === 'competitor' && e.name === c.name)) : null,
          previous: previousCovered ? count(prevStart, start, (i) => i.relatedEntities.some((e) => e.kind === 'competitor' && e.name === c.name)) : null,
        })),
      };
    }),
  };
}

export async function latestTrends(p: Platform, tenantId: string) {
  const t = (await p.stores.records.list<Stored<IntelligenceTrend>>('intelligence_trends', tenantId, { limit: 60 })).items.sort((a, b) => b.weekKey.localeCompare(a.weekKey));
  if (!t[0]) return { state: 'awaiting_first_week', trend: null };
  return { state: 'available', trend: { ...body(t[0]), isTestData: t[0].dataOrigin !== 'live' }, previousWeeks: t.slice(1, 12).map((x) => x.weekKey) };
}

export async function listRuns(p: Platform, tenantId: string, limit = 30) {
  const runs = (await p.stores.records.list<Stored<ResearchRun>>('research_runs', tenantId, { limit: 400 })).items.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return runs.slice(0, limit).map((r) => ({ ...body(r), isTestData: r.dataOrigin !== 'live' }));
}

export async function providersView(p: Platform, tenantId: string) {
  return (await listProviders(p, tenantId)).map((pr) => ({ ...body(pr), runnable: runnable(pr) }));
}

export async function overview(p: Platform, tenantId: string) {
  const items = await allItems(p, tenantId);
  const runs = await listRuns(p, tenantId, 1);
  const weekAgo = new Date(p.now().getTime() - 7 * 86400_000).toISOString();
  const accepted = items.filter((i) => i.status === 'accepted');
  const thisWeek = accepted.filter((i) => i.firstSeenAt >= weekAgo);
  const areas: IntelligenceArea[] = ['competitor', 'technology', 'open_source', 'market', 'marketing', 'risk'];
  const providers = await providersView(p, tenantId);
  return {
    state: !runs.length ? 'awaiting_first_run' : 'available',
    lastRun: runs[0] ?? null,
    totals: { items: items.length, accepted: accepted.length, newThisWeek: thisWeek.length },
    byArea: areas.map((area) => ({ area, newThisWeek: thisWeek.filter((i) => i.area === area).length })),
    alerts: accepted.filter((i) => i.alert.raised && i.alert.raisedAt && i.alert.raisedAt >= weekAgo).map(view).slice(0, 10),
    top: thisWeek.sort((a, b) => b.relevance.score - a.relevance.score).slice(0, 10).map(view),
    providers: { enabled: providers.filter((x) => x.runnable.ok).length, failing: providers.filter((x) => x.health === 'failing').map((x) => x.providerId) },
    spend: { externalThisMonthMinor: 0, note: 'AMIE uses free sources only. Google Cloud compute is billed separately and appears in the GCP budget.' },
    isTestData: items.some((i) => i.dataOrigin !== 'live') || p.config.fixtureMode,
  };
}

// ── Admin changes ───────────────────────────────────────────────────────────

export async function setProviderEnabled(p: Platform, tenantId: string, actor: string, providerId: string, enabled: boolean, reason: string | null) {
  const pr = (await listProviders(p, tenantId)).find((x) => x.providerId === providerId);
  if (!pr) throw Errors.notFound('Research provider');
  const next = { ...body(pr), enabled, disabledReason: enabled ? null : reason ?? 'Disabled by an administrator', health: enabled ? 'unknown' : 'disabled' } as Omit<ResearchProvider, (typeof ENVELOPE)[number]>;
  if (enabled) {
    const r = runnable({ ...(next as ResearchProvider) });
    // Paid, credentialed or prohibited providers need Antz's written approval and a budget first.
    if (!r.ok) throw Errors.forbidden(`This provider cannot be enabled here: ${r.reason}`);
  }
  await writeRevision(p.stores.records, 'research_providers', writeCtx(p, tenantId, actor), pr.id, next, { changeReason: enabled ? 'enabled' : 'disabled' });
  await p.audit.record({ tenantId, actor: { type: 'user', id: actor }, action: 'amie.provider.update', resource: { type: 'research_provider', id: providerId }, outcome: 'succeeded', detail: { enabled } });
  return { providerId, enabled };
}

export interface ProfileChange {
  expectedRevision: number;
  enabled?: boolean;
  topics?: ResearchProfile['topics'];
  competitors?: ResearchProfile['competitors'];
  feeds?: ResearchProfile['feeds'];
  existingCapabilities?: string[];
  dependencies?: string[];
  thresholds?: ResearchProfile['thresholds'];
  notifications?: ResearchProfile['notifications'];
}

export async function updateResearchProfile(p: Platform, tenantId: string, actor: string, change: ProfileChange) {
  const cur = await getProfile(p, tenantId);
  if (!cur) throw Errors.notFound('Research profile');
  for (const f of [...(change.feeds ?? []).map((x) => x.url), ...(change.competitors ?? []).flatMap((c) => c.feeds)]) {
    const u = canonicalUrl(f);
    if (!u || !f.startsWith('https://')) throw Errors.invalid(`Feeds must be public https URLs: ${f.slice(0, 120)}`);
  }
  if (change.thresholds && !(change.thresholds.downrank <= change.thresholds.accept && change.thresholds.accept <= change.thresholds.alert)) throw Errors.invalid('Thresholds must satisfy downrank ≤ accept ≤ alert');
  const { expectedRevision, ...fields } = change;
  const next = { ...body(cur), ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) } as Omit<ResearchProfile, (typeof ENVELOPE)[number]>;
  const out = await writeRevision(p.stores.records, 'research_profiles', writeCtx(p, tenantId, actor), cur.id, next, { expectedLatestRevision: expectedRevision, changeReason: 'edited in Business Dev' });
  await p.audit.record({ tenantId, actor: { type: 'user', id: actor }, action: 'amie.profile.update', resource: { type: 'research_profile', id: cur.profileId }, outcome: 'succeeded', detail: { fields: Object.keys(fields) } });
  return { revision: out.revision };
}

export async function addLink(p: Platform, tenantId: string, actor: string, intelligenceId: string, input: { kind: IntelligenceLink['kind']; refId: string | null; note: string | null; useful: boolean | null }) {
  const i = await p.stores.records.latest('market_intelligence', tenantId, intelligenceId);
  if (!i) throw Errors.notFound('Intelligence item');
  const id = `il_${intelligenceId.slice(3, 23)}_${p.now().getTime()}`;
  await writeRevision(p.stores.records, 'intelligence_links', writeCtx(p, tenantId, actor), id, { entity: 'intelligence_link', intelligenceId, ...input, linkedBy: actor, linkedOn: p.now().toISOString().slice(0, 10) });
  return { id };
}

/** Research profile view (for the Settings tab). */
export async function profileView(p: Platform, tenantId: string) {
  const r = await getProfile(p, tenantId);
  if (!r) return { state: 'not_set_up', profile: null };
  return { state: 'available', revision: r.revision, profile: body(r) };
}
