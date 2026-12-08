/**
 * AMIE engine: research profile → providers → normalise → dedupe → score →
 * store (market_intelligence + external_evidence) → alerts → weekly trends.
 *
 * Runs as the `amie-daily` / `amie-weekly` Cloud Run Job (or on demand from
 * the API for an admin). Never calls a model, never uses a paid provider,
 * never runs code it discovers.
 */
import type { CompanyKnowledge, BusinessObjective, CompetitorRegistryEntry, ExternalEvidence } from '../../contracts/src/entities.js';
import { AMIE_SCHEMA_VERSION, type IntelligenceArea, type IntelligenceTrend, type MarketIntelligence, type ResearchProfile, type ResearchProvider, type ResearchRun } from '../../contracts/src/amie.js';
import type { Platform } from '../domain/platform.js';
import { writeCtx } from '../domain/platform.js';
import { writeRevision } from '../shared/records.js';
import { STATE } from '../shared/store/types.js';
import { isoWeek, londonParts, periodKeyFor } from '../shared/time.js';
import { collectArxiv, collectFeeds, collectGithubRepos, collectLast30Days, type CollectContext, type CollectResult, type RawItem } from './collectors.js';
import { DEFAULT_PROVIDERS, INTAILLIUM_PROFILE } from './defaults.js';
import { assessOpenSource, claimType, credibility, materiality, MIN_TOPICAL, quality, relatedEntities, relevance, SCORING_METHOD, toCandidate, type Candidate, type ScoringContext } from './process.js';
import { clusterTokens, hamming, jaccard, sha256Hex, siteOf, tokens } from './text.js';

type Stored<X> = X & { tenantId: string; id: string; revision: number; recordedAt: string };

export const AMIE_ACTOR = 'amie';
export const AMIE_IMPLEMENTATION = { kind: 'production' as const, id: 'amie', version: AMIE_SCHEMA_VERSION };
const MAX_OBSERVATIONS = 60;

export interface AmieDeps {
  /** Network collection is allowed. Off unless AMIE_ENABLED=true (or a test injects fetch). */
  enabled: boolean;
  collect?: Partial<Pick<CollectContext, 'fetchImpl' | 'resolve' | 'runLast30Days' | 'sleep'>>;
}

export function amieDepsFromEnv(): AmieDeps {
  return { enabled: process.env.AMIE_ENABLED === 'true' };
}

// ── Profiles and providers ──────────────────────────────────────────────────

export async function ensureSeeds(p: Platform, tenantId: string): Promise<void> {
  const ctx = writeCtx(p, tenantId, AMIE_ACTOR);
  for (const seed of DEFAULT_PROVIDERS) {
    const id = `prov_${seed.providerId}`;
    if (await p.stores.records.latest('research_providers', tenantId, id)) continue;
    await writeRevision(p.stores.records, 'research_providers', ctx, id, { entity: 'research_provider', ...seed, health: seed.enabled ? 'unknown' : 'disabled', lastAttemptAt: null, lastSuccessAt: null, lastError: null }, { changeReason: 'seeded' });
  }
  const pid = `rp_${tenantId}`;
  if (!(await p.stores.records.latest('research_profiles', tenantId, pid))) {
    await writeRevision(p.stores.records, 'research_profiles', ctx, pid, { entity: 'research_profile', ...INTAILLIUM_PROFILE }, { changeReason: 'seeded' });
  }
}

export async function getProfile(p: Platform, tenantId: string): Promise<Stored<ResearchProfile> | null> {
  return p.stores.records.latest<Stored<ResearchProfile>>('research_profiles', tenantId, `rp_${tenantId}`);
}

export async function listProviders(p: Platform, tenantId: string): Promise<Array<Stored<ResearchProvider>>> {
  const r = await p.stores.records.list<Stored<ResearchProvider>>('research_providers', tenantId, { limit: 200 });
  return r.items.sort((a, b) => a.providerId.localeCompare(b.providerId));
}

/** A provider may run only if enabled, free, needing no credentials and not prohibited. */
export function runnable(pr: ResearchProvider): { ok: boolean; reason: string | null } {
  if (!pr.enabled) return { ok: false, reason: pr.disabledReason ?? 'disabled' };
  if (pr.pricing.model === 'paid') return { ok: false, reason: 'Paid provider: needs explicit approval and a budget' };
  if (pr.credentials.required) return { ok: false, reason: 'Needs credentials that are not approved' };
  if (pr.commercialUse === 'prohibited') return { ok: false, reason: 'Terms prohibit this use' };
  if (pr.availability !== 'available') return { ok: false, reason: `Availability: ${pr.availability}` };
  return { ok: true, reason: null };
}

// ── Scoring context ─────────────────────────────────────────────────────────

async function scoringContext(p: Platform, tenantId: string, profile: ResearchProfile): Promise<ScoringContext> {
  const k = await p.stores.records.latest<Stored<CompanyKnowledge>>('company_knowledge', tenantId, tenantId);
  const knowledgeText = k ? Object.values(k.sections).join(' ') : '';
  const businessTerms = new Set([...tokens(knowledgeText), ...profile.topics.flatMap((t) => tokens(t.query)), ...profile.competitors.flatMap((c) => tokens(c.name))]);
  // Very common words in the knowledge base say little about relevance.
  for (const w of ['business', 'businesses', 'company', 'team', 'teams', 'customers', 'use', 'help', 'work', 'time', 'service', 'services']) businessTerms.delete(w);
  const objs = (await p.stores.records.list<Stored<BusinessObjective>>('business_objectives', tenantId, { limit: 500 })).items.filter((o) => o.approval.approved && o.status === 'active');
  const comps = (await p.stores.records.list<Stored<CompetitorRegistryEntry>>('competitor_registry', tenantId, { limit: 200 })).items;
  return {
    profile,
    now: p.now(),
    businessTerms,
    objectives: objs.map((o) => ({ id: o.id, terms: new Set(tokens(`${o.title} ${o.description ?? ''}`)) })),
    competitorIds: new Map(comps.map((c) => [c.name.toLowerCase(), c.competitorId])),
  };
}

/**
 * Competitors approved in Business Dev (competitor_registry) join the profile's
 * list, and archived ones leave it, so admins manage one list.
 */
export async function withRegistryCompetitors<T extends ResearchProfile>(p: Platform, tenantId: string, profile: T): Promise<T> {
  const reg = (await p.stores.records.list<Stored<CompetitorRegistryEntry>>('competitor_registry', tenantId, { limit: 200 })).items;
  const archived = new Set(reg.filter((r) => r.status === 'archived').map((r) => r.name.toLowerCase()));
  const competitors = profile.competitors.filter((c) => !archived.has(c.name.toLowerCase()));
  const topics = profile.topics.filter((t) => !(t.area === 'competitor' && archived.has(t.label.toLowerCase())));
  for (const r of reg.filter((x) => x.status === 'watching')) {
    if (competitors.some((c) => c.name.toLowerCase() === r.name.toLowerCase())) continue;
    competitors.push({ name: r.name, aliases: r.aliases.slice(0, 10), website: r.website, feeds: [] });
    topics.unshift({ topicId: `cmp_reg_${r.competitorId}`.slice(0, 200), area: 'competitor', query: r.name, label: r.name });
  }
  return { ...profile, competitors: competitors.slice(0, 50), topics };
}

// ── Collection ──────────────────────────────────────────────────────────────

async function collect(profile: ResearchProfile, providers: Array<Stored<ResearchProvider>>, cctx: CollectContext): Promise<CollectResult[]> {
  const on = new Map(providers.filter((pr) => runnable(pr).ok).map((pr) => [pr.providerId, pr]));
  const topics = profile.topics.slice(0, profile.limits.maxTopicsPerRun);
  const out: CollectResult[] = [];
  const l30 = [...on.values()].filter((pr) => pr.engine === 'last30days').map((pr) => pr.providerId);
  // Last30Days: competitor, technology, market and risk queries (open-source discovery uses repository search).
  if (l30.length) out.push(...(await collectLast30Days(l30, topics.filter((t) => t.area !== 'open_source'), cctx)));
  if (on.has('github_repos')) out.push(await collectGithubRepos('github_repos', topics.filter((t) => t.area === 'open_source'), cctx));
  if (on.has('arxiv')) out.push(await collectArxiv('arxiv', topics.filter((t) => t.area === 'technology').slice(0, 4), cctx));
  const companyFeeds = profile.competitors.flatMap((c) => c.feeds.map((url) => ({ url, publisher: c.name, area: 'competitor' as IntelligenceArea, topic: c.name, credibility: 'primary' as const })));
  const officialFeeds = profile.feeds.filter((f) => f.credibility === 'official');
  const primaryFeeds = profile.feeds.filter((f) => f.credibility === 'primary');
  const mediaFeeds = profile.feeds.filter((f) => f.credibility !== 'official' && f.credibility !== 'primary');
  if (on.has('rss_official') && officialFeeds.length) out.push(await collectFeeds('rss_official', officialFeeds, cctx));
  if (on.has('rss_company') && (companyFeeds.length || primaryFeeds.length)) out.push(await collectFeeds('rss_company', [...companyFeeds, ...primaryFeeds], cctx));
  if (on.has('rss_media') && mediaFeeds.length) out.push(await collectFeeds('rss_media', mediaFeeds, cctx));
  return out;
}

// ── Run ─────────────────────────────────────────────────────────────────────

export interface RunSummary {
  runId: string;
  status: ResearchRun['status'];
  totals: ResearchRun['totals'];
  notes: string[];
}

function addDays(iso: string, days: number) {
  return new Date(new Date(iso).getTime() + days * 86400_000).toISOString();
}

export async function runCollection(p: Platform, tenantId: string, mode: 'daily' | 'manual', deps: AmieDeps, actor = AMIE_ACTOR): Promise<RunSummary> {
  const now = p.now();
  const day = periodKeyFor(now, 'day').slice(2);
  const runId = mode === 'daily' ? `amie_daily_${day}` : `amie_manual_${now.getTime()}`;
  const rid = `rr_${runId}`;
  const ctx = writeCtx(p, tenantId, actor);
  const notes: string[] = [];
  const blank = { returned: 0, newItems: 0, updatedItems: 0, alerts: 0 };

  if (!deps.enabled) return { runId, status: 'skipped', totals: blank, notes: ['AMIE network collection is not enabled in this environment'] };
  if (await p.pauses.blocking({ tenantId, jobType: 'amie' })) return { runId, status: 'skipped', totals: blank, notes: ['Paused'] };
  const prior = await p.stores.records.latest<Stored<ResearchRun>>('research_runs', tenantId, rid);
  if (prior && prior.status !== 'running' && prior.status !== 'failed') return { runId, status: prior.status, totals: prior.totals, notes: ['Already ran today'] };

  await ensureSeeds(p, tenantId);
  const stored = await getProfile(p, tenantId);
  if (!stored || !stored.enabled) return { runId, status: 'skipped', totals: blank, notes: ['No enabled research profile'] };
  const profile = await withRegistryCompetitors(p, tenantId, stored);
  const providers = await listProviders(p, tenantId);

  const startedAt = now.toISOString();
  const base = { entity: 'research_run' as const, runId, profileId: profile.profileId, mode, startedAt, externalSpendMinor: 0 };
  await writeRevision(p.stores.records, 'research_runs', ctx, rid, { ...base, status: 'running', finishedAt: null, providers: [], totals: blank, notes: [] });

  const cctx: CollectContext = { now, days: mode === 'daily' ? 7 : 30, maxItemsPerQuery: profile.limits.maxItemsPerQuery, perQueryTimeoutSeconds: profile.limits.perQueryTimeoutSeconds, ...(deps.collect ?? {}) };
  let results: CollectResult[];
  try {
    results = await collect(profile, providers, cctx);
  } catch (e) {
    const msg = e instanceof Error ? e.message.slice(0, 280) : String(e);
    await writeRevision(p.stores.records, 'research_runs', ctx, rid, { ...base, status: 'failed', finishedAt: p.now().toISOString(), providers: [], totals: blank, notes: [msg] });
    return { runId, status: 'failed', totals: blank, notes: [msg] };
  }

  const sctx = await scoringContext(p, tenantId, profile);
  const recent = (await p.stores.records.list<Stored<MarketIntelligence>>('market_intelligence', tenantId, { limit: 5000 })).items;
  const byId = new Map(recent.map((r) => [r.id, r]));
  const recentForClusters = recent.filter((r) => r.lastSeenAt >= addDays(startedAt, -21)).map((r) => ({ id: r.id, clusterId: r.clusterId, simhash: r.simhash, titleTokens: clusterTokens(r.title), publisher: r.publisher }));
  const competitorSites = new Set(profile.competitors.map((c) => (c.website ? siteOf(c.website) : '')).filter(Boolean));
  const providerById = new Map(providers.map((pr) => [pr.providerId, pr]));

  const stats = results.map((r) => ({ providerId: r.providerId, queries: r.queries, returned: r.items.length, accepted: 0, downranked: 0, rejected: 0, duplicates: 0, nearDuplicates: 0, errors: r.errors.slice(0, 20), durationMs: r.durationMs }));
  const statOf = new Map(stats.map((s) => [s.providerId, s]));
  const seenThisRun = new Map<string, Candidate>();
  const totals = { returned: 0, newItems: 0, updatedItems: 0, alerts: 0 };
  const alertsToday = await alertCount(p, tenantId, day);
  let alertBudget = profile.notifications.alerts ? Math.max(0, profile.notifications.maxAlertsPerDay - alertsToday) : 0;

  for (const r of results) {
    for (const raw of r.items) {
      totals.returned++;
      const st = statOf.get(r.providerId)!;
      const c = toCandidate(raw);
      if (!c) {
        st.rejected++;
        continue;
      }
      const id = `mi_${c.urlHash.slice(0, 40)}`;
      const dup = seenThisRun.get(id);
      if (dup) {
        st.duplicates++;
        if (!dup.raw.providerId.includes(r.providerId)) dup.raw = { ...dup.raw, counters: { ...c.raw.counters, ...dup.raw.counters } };
        continue;
      }
      seenThisRun.set(id, c);
      const existing = byId.get(id) ?? null;

      // Near-duplicate: same story elsewhere in the last 21 days.
      const titleTokens = clusterTokens(c.raw.title);
      const near = existing ? null : recentForClusters.find((x) => hamming(x.simhash, c.simhash) <= 3 || jaccard(x.titleTokens, titleTokens) >= 0.55);
      if (near) st.nearDuplicates++;
      const clusterId = existing?.clusterId ?? near?.clusterId ?? `cl_${c.urlHash.slice(0, 24)}`;
      const clusterPublishers = new Set(recentForClusters.filter((x) => x.clusterId === clusterId).map((x) => x.publisher));
      clusterPublishers.add(c.raw.publisher);

      const changed = existing ? existing.contentHash !== c.contentHash : false;
      const novelty: MarketIntelligence['novelty'] = !existing ? (near ? (clusterPublishers.size > 1 ? 'update' : 'repeat') : 'new') : changed ? 'update' : 'repeat';
      const q = quality(c);
      const cred = credibility(c, competitorSites);
      const entities = relatedEntities(c, profile, sctx.competitorIds);
      const rel = relevance(c, sctx, cred.tier, novelty, clusterPublishers.size, entities);
      const competitor = entities.some((e) => e.kind === 'competitor');
      let status: MarketIntelligence['status'] = rel.score >= profile.thresholds.accept ? 'accepted' : rel.score >= profile.thresholds.downrank ? 'downranked' : 'rejected';
      if (rel.topical < MIN_TOPICAL && status === 'accepted') status = 'downranked';
      if (q.spamScore >= 0.6 || (q.injection && q.spamScore >= 0.5)) status = 'rejected';
      else if (q.spamScore >= 0.3 && status === 'accepted') status = 'downranked';
      const mat = materiality(raw.area, rel.score, rel.components.impact, competitor);

      const nowIso = p.now().toISOString();
      const provider = providerById.get(r.providerId);
      const retentionDays = Math.min(profile.retentionDays, provider?.retention.days ?? profile.retentionDays);
      const observations = [...(existing?.observations ?? [])];
      if (Object.keys(raw.counters).length) observations.push({ at: nowIso, providerId: r.providerId, counters: raw.counters });

      // Alert once per cluster, only for new, material, relevant items.
      let alert = existing?.alert ?? { raised: false, reason: null, raisedAt: null };
      if (!alert.raised && status === 'accepted' && novelty === 'new' && mat === 'high' && rel.score >= profile.thresholds.alert && alertBudget > 0) {
        if (await claimAlert(p, tenantId, clusterId, day)) {
          alertBudget--;
          totals.alerts++;
          alert = { raised: true, reason: `${competitor ? 'Competitor' : raw.area === 'risk' ? 'Risk' : 'Market'} development with high impact cues (score ${rel.score})`, raisedAt: nowIso };
        }
      }

      const body: Omit<MarketIntelligence, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'> = {
        entity: 'market_intelligence',
        amieSchemaVersion: AMIE_SCHEMA_VERSION,
        profileId: profile.profileId,
        sourceId: raw.originId,
        providerIds: [...new Set([...(existing?.providerIds ?? []), r.providerId])].slice(0, 20),
        sourceUrl: raw.url,
        canonicalUrl: c.canonicalUrl,
        urlHash: c.urlHash,
        publisher: raw.publisher.slice(0, 200) || siteOf(c.canonicalUrl),
        title: raw.title,
        summary: raw.summary,
        untrusted: true,
        area: raw.area,
        topics: [...new Set([...(existing?.topics ?? []), ...(raw.topicLabel ? [raw.topicLabel] : [])])].slice(0, 20),
        relatedEntities: entities,
        publishedAt: raw.publishedAt ?? existing?.publishedAt ?? null,
        collectedAt: nowIso,
        firstSeenAt: existing?.firstSeenAt ?? nowIso,
        lastSeenAt: nowIso,
        contentHash: c.contentHash,
        simhash: c.simhash,
        clusterId,
        corroboration: { independentPublishers: clusterPublishers.size, publishers: [...clusterPublishers].slice(0, 20) },
        novelty,
        credibility: cred,
        claimType: claimType(c, cred.tier),
        quality: { spamScore: q.spamScore, flags: q.flags },
        relevance: { score: rel.score, components: rel.components, method: SCORING_METHOD },
        status,
        materiality: mat,
        alert,
        objectiveIds: rel.objectiveIds,
        observations: observations.slice(-MAX_OBSERVATIONS),
        openSource: assessOpenSource(raw, profile, p.now()),
        usage: {
          licence: (provider?.usageNote ?? 'See publisher terms').slice(0, 300),
          attribution: (provider?.attribution ?? raw.publisher).slice(0, 300),
          retentionUntil: addDays(existing?.firstSeenAt ?? nowIso, retentionDays),
          commercialUse: provider?.commercialUse ?? 'unclear',
          trainingAllowed: false,
        },
        evidenceId: existing?.evidenceId ?? null,
        implementation: AMIE_IMPLEMENTATION,
      };

      if (status === 'accepted' && !body.evidenceId) body.evidenceId = await writeEvidence(p, tenantId, body, actor);
      await writeRevision(p.stores.records, 'market_intelligence', ctx, id, body, { changeReason: existing ? (changed ? 'content changed' : 'seen again') : null });
      if (existing) totals.updatedItems++;
      else totals.newItems++;
      recentForClusters.push({ id, clusterId, simhash: c.simhash, titleTokens, publisher: body.publisher });
      st[status === 'accepted' ? 'accepted' : status === 'downranked' ? 'downranked' : 'rejected']++;
    }
  }

  // Provider health.
  for (const s of stats) {
    const pr = providerById.get(s.providerId);
    if (!pr) continue;
    const failed = s.queries > 0 && s.errors.length >= s.queries;
    await writeRevision(p.stores.records, 'research_providers', ctx, pr.id, {
      ...stripEnvelope(pr),
      health: failed ? 'failing' : 'ok',
      lastAttemptAt: startedAt,
      lastSuccessAt: failed ? pr.lastSuccessAt : p.now().toISOString(),
      lastError: s.errors[0] ?? null,
    }, { changeReason: 'run health' });
  }

  const anyFailed = stats.some((s) => s.errors.length > 0);
  const allFailed = stats.length > 0 && stats.every((s) => s.queries > 0 && s.errors.length >= s.queries);
  const status: ResearchRun['status'] = allFailed ? 'failed' : anyFailed ? 'partial' : 'succeeded';
  if (!stats.length) notes.push('No runnable providers');
  await writeRevision(p.stores.records, 'research_runs', ctx, rid, { ...base, status, finishedAt: p.now().toISOString(), providers: stats, totals, notes });
  await p.audit.record({ tenantId, actor: { type: 'scheduler', id: actor }, action: 'amie.collect', resource: { type: 'research_run', id: runId }, outcome: allFailed ? 'failed' : 'succeeded', detail: { totals, mode }, dataOrigin: p.dataOrigin });
  return { runId, status, totals, notes };
}

function stripEnvelope<T extends Record<string, unknown>>(r: T): Omit<T, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'> {
  const { tenantId: _t, id: _i, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...rest } = r;
  return rest;
}

async function writeEvidence(p: Platform, tenantId: string, mi: Pick<MarketIntelligence, 'urlHash' | 'providerIds' | 'title' | 'canonicalUrl' | 'publishedAt' | 'collectedAt' | 'contentHash' | 'usage' | 'area' | 'claimType' | 'topics' | 'relevance' | 'summary' | 'credibility'>, actor: string): Promise<string> {
  const id = `ev_amie_${mi.urlHash.slice(0, 40)}`;
  if (await p.stores.records.latest('external_evidence', tenantId, id)) return id;
  const ev: Omit<ExternalEvidence, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'> = {
    entity: 'external_evidence',
    sourceId: `amie_${mi.providerIds[0]}`,
    category: 'market_intelligence',
    title: mi.title,
    url: mi.canonicalUrl,
    publishedAt: mi.publishedAt,
    retrievedAt: mi.collectedAt,
    contentUri: null,
    contentHash: mi.contentHash,
    untrusted: true,
    licence: mi.usage.licence,
    retentionUntil: mi.usage.retentionUntil,
    classification: { labels: [mi.area, mi.claimType, mi.credibility.tier, ...mi.topics].slice(0, 20).map((l) => l.slice(0, 100)), relevance: mi.relevance.score, summary: mi.summary.slice(0, 2000) },
    implementation: AMIE_IMPLEMENTATION,
  };
  await writeRevision(p.stores.records, 'external_evidence', writeCtx(p, tenantId, actor), id, ev);
  return id;
}

async function alertCount(p: Platform, tenantId: string, day: string): Promise<number> {
  const v = await p.stores.state.get<{ count: number }>(STATE.amieAlerts, `${tenantId}:day:${day}`);
  return v?.value.count ?? 0;
}

/** Atomically claim the alert for a cluster; false if it was already raised. */
async function claimAlert(p: Platform, tenantId: string, clusterId: string, day: string): Promise<boolean> {
  return p.stores.state.runTransaction(async (tx) => {
    const key = `${tenantId}:cluster:${clusterId}`;
    if (await tx.get(STATE.amieAlerts, key)) return false;
    await tx.set(STATE.amieAlerts, key, { at: p.now().toISOString() });
    const dk = `${tenantId}:day:${day}`;
    const d = await tx.get<{ count: number }>(STATE.amieAlerts, dk);
    await tx.set(STATE.amieAlerts, dk, { count: (d?.value.count ?? 0) + 1 });
    return true;
  });
}

// ── Weekly trends ───────────────────────────────────────────────────────────

const GENERIC = new Set(['ai', 'new', 'update', 'updates', 'release', 'released', 'announces', 'launch', 'launches', 'using', 'use', 'now', 'available', 'data', 'help', 'world', 'year', 'week', 'today', 'first', 'best', 'top', 'github', 'blog', 'news', 'via', 'show', 'hn', 'ask', 'll', 've', 're']);
const PROBLEM = /\b(frustrat|problem|issue|complain|struggl|pain|hate|broken|confus|expensive|too many tools|overwhelm|slow)\w*/i;

function weekOf(iso: string): string {
  const lp = londonParts(new Date(iso));
  const w = isoWeek(lp.year, lp.month, lp.day);
  return `W:${w.weekYear}-W${String(w.week).padStart(2, '0')}`;
}

export async function runWeeklyTrends(p: Platform, tenantId: string, deps: AmieDeps): Promise<RunSummary> {
  const now = p.now();
  // The finished week: the one that contains yesterday.
  const weekKey = weekOf(new Date(now.getTime() - 86400_000).toISOString());
  const runId = `amie_weekly_${weekKey.slice(2)}`;
  const blank = { returned: 0, newItems: 0, updatedItems: 0, alerts: 0 };
  if (!deps.enabled) return { runId, status: 'skipped', totals: blank, notes: ['AMIE is not enabled in this environment'] };
  if (await p.pauses.blocking({ tenantId, jobType: 'amie' })) return { runId, status: 'skipped', totals: blank, notes: ['Paused'] };
  const profile = await getProfile(p, tenantId);
  if (!profile) return { runId, status: 'skipped', totals: blank, notes: ['No research profile'] };

  const items = (await p.stores.records.list<Stored<MarketIntelligence>>('market_intelligence', tenantId, { limit: 5000 })).items.filter((i) => i.status === 'accepted');
  const weekKeys: string[] = [weekKey];
  for (let i = 1; i <= 4; i++) weekKeys.push(weekOf(new Date(now.getTime() - (1 + 7 * i) * 86400_000).toISOString()));
  const byWeek = new Map<string, Array<Stored<MarketIntelligence>>>(weekKeys.map((k) => [k, []]));
  for (const it of items) byWeek.get(weekOf(it.firstSeenAt))?.push(it);
  const earliest = items.reduce<string | null>((m, i) => (!m || i.firstSeenAt < m ? i.firstSeenAt : m), null);
  const historyWeeksAvailable = earliest ? Math.min(52, Math.floor((now.getTime() - new Date(earliest).getTime()) / (7 * 86400_000))) : 0;

  // Terms counted once per cluster.
  const termCounts = (list: Array<Stored<MarketIntelligence>>) => {
    const m = new Map<string, { n: number; area: IntelligenceArea; clusters: Set<string> }>();
    const seen = new Set<string>();
    for (const it of list) {
      for (const t of new Set(tokens(it.title))) {
        if (GENERIC.has(t) || t.length < 3 || /^\d+$/.test(t)) continue;
        const k = `${t}|${it.clusterId}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const e = m.get(t) ?? { n: 0, area: it.area, clusters: new Set<string>() };
        e.n++;
        e.clusters.add(it.clusterId);
        m.set(t, e);
      }
    }
    return m;
  };
  const counts = weekKeys.map((k) => termCounts(byWeek.get(k) ?? []));
  const [cur, prev] = [counts[0]!, counts[1]!];
  const terms = [...cur.entries()]
    .filter(([, v]) => v.n >= 2)
    .map(([term, v]) => {
      const previousWeek = prev.get(term)?.n ?? 0;
      const hist = counts.slice(1).map((c) => c.get(term)?.n ?? 0);
      const fourWeekAverage = Math.round((hist.reduce((a, b) => a + b, 0) / 4) * 100) / 100;
      const direction: IntelligenceTrend['terms'][number]['direction'] = historyWeeksAvailable < 1 ? 'steady' : fourWeekAverage === 0 ? 'emerging' : v.n >= 1.5 * Math.max(previousWeek, fourWeekAverage) ? 'rising' : v.n <= 0.5 * fourWeekAverage ? 'declining' : 'steady';
      return { term, area: v.area, thisWeek: v.n, previousWeek, fourWeekAverage, direction, clusterIds: [...v.clusters].slice(0, 10) };
    })
    .sort((a, b) => b.thisWeek - a.thisWeek)
    .slice(0, 40);

  const compCount = (list: Array<Stored<MarketIntelligence>>, name: string) => new Set(list.filter((i) => i.relatedEntities.some((e) => e.kind === 'competitor' && e.name === name)).map((i) => i.clusterId)).size;
  const competitorActivity = profile.competitors.map((c) => ({ name: c.name, thisWeek: compCount(byWeek.get(weekKeys[0]!) ?? [], c.name), previousWeek: compCount(byWeek.get(weekKeys[1]!) ?? [], c.name) }));

  const problemTerms = new Map<string, { mentions: number; weeks: Set<string>; clusters: Set<string> }>();
  for (const k of weekKeys) {
    for (const it of byWeek.get(k) ?? []) {
      if (!PROBLEM.test(`${it.title} ${it.summary.slice(0, 300)}`)) continue;
      for (const t of new Set(tokens(it.title))) {
        if (GENERIC.has(t) || t.length < 4) continue;
        const e = problemTerms.get(t) ?? { mentions: 0, weeks: new Set<string>(), clusters: new Set<string>() };
        e.mentions++;
        e.weeks.add(k);
        e.clusters.add(it.clusterId);
        problemTerms.set(t, e);
      }
    }
  }
  const recurringProblems = [...problemTerms.entries()].filter(([, v]) => v.weeks.size >= 2).sort((a, b) => b[1].mentions - a[1].mentions).slice(0, 30).map(([term, v]) => ({ term, mentions: v.mentions, weeksSeen: v.weeks.size, clusterIds: [...v.clusters].slice(0, 10) }));
  const areas: IntelligenceArea[] = ['competitor', 'technology', 'open_source', 'market', 'marketing', 'risk'];
  const byArea = areas.map((area) => ({ area, accepted: (byWeek.get(weekKeys[0]!) ?? []).filter((i) => i.area === area).length, previousWeek: (byWeek.get(weekKeys[1]!) ?? []).filter((i) => i.area === area).length }));

  const ctx = writeCtx(p, tenantId, AMIE_ACTOR);
  await writeRevision(p.stores.records, 'intelligence_trends', ctx, `it_${weekKey.slice(2)}`, { entity: 'intelligence_trend', weekKey, profileId: profile.profileId, terms, competitorActivity, recurringProblems, byArea, historyWeeksAvailable });
  const totals = { returned: byWeek.get(weekKey)?.length ?? 0, newItems: 0, updatedItems: 0, alerts: 0 };
  await writeRevision(p.stores.records, 'research_runs', ctx, `rr_${runId}`, { entity: 'research_run', runId, profileId: profile.profileId, mode: 'weekly', status: 'succeeded', startedAt: now.toISOString(), finishedAt: p.now().toISOString(), providers: [], totals, externalSpendMinor: 0, notes: [`Week ${weekKey}; ${historyWeeksAvailable} weeks of history`] });
  return { runId, status: 'succeeded', totals, notes: [] };
}

export function contentId(s: string) {
  return sha256Hex(s).slice(0, 24);
}
