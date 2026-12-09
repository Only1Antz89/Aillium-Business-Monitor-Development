/**
 * AMIE run: collect from enabled providers, filter, deduplicate, cluster,
 * score, keep history, raise alerts and record what happened.
 *
 * Every provider and topic fails independently. Nothing here executes,
 * installs or follows instructions found in collected content.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AMIE_INTERFACE_VERSION,
  type AmieAlert,
  type AmieProvider,
  type AmieRun,
  type IntelligenceCluster,
  type IntelligenceRecord,
  type ResearchArea,
  type ResearchProfile,
} from '../../contracts/src/amie.js';
import type { BusinessObjective, BusinessProfile, CompanyKnowledge, CompetitorRegistryEntry, ExternalEvidence } from '../../contracts/src/entities.js';
import { writeRevision } from '../shared/records.js';
import { configDir } from '../shared/config.js';
import { canonicalJson, deterministicId } from '../shared/hash.js';
import { writeCtx, type Platform } from '../domain/platform.js';
import { ENGINES, type EngineDeps, type RawFinding } from './engines.js';
import { claimType, finalStatus, knowledgeTermsFrom, prefilter, score, SCORING_METHOD } from './quality.js';
import { DEFAULT_PROVIDERS } from './registry.js';
import { canonicalUrl, contentHash, excerpt, hamming, publisherFromUrl, simhash, sourceItemId, titleSimilarity } from './text.js';

type Stored<T> = T & { tenantId: string; revision: number };
const ACTOR = 'service:amie';
/** Pausing source `amie` (or the business, or everything) stops collection. */
export const AMIE_PAUSE_SOURCE = 'amie';
/** Cloud Run job compute: 1 vCPU + 2 GiB in europe-west2 ≈ £0.0000176 a second (list price, USD→GBP 0.80). */
const PENCE_PER_SECOND = 0.00176;

const toIso = (d: Date) => d.toISOString();
const dayOf = (iso: string) => iso.slice(0, 10);

// ── Profile and registry ──────────────────────────────────────────────────

type ProfileBody = Omit<ResearchProfile, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'>;

export function profileSeed(tenantId: string): ProfileBody {
  const file = join(configDir(process.env), 'amie', 'tenants', `${tenantId}.json`);
  if (existsSync(file)) {
    const { _note: _n, ...seed } = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    return { entity: 'amie_research_profile', ...(seed as Omit<ProfileBody, 'entity'>) };
  }
  // A business with no seed starts with an empty, disabled profile: nothing is guessed.
  return {
    entity: 'amie_research_profile', profileId: 'rp_default', name: 'Market research', enabled: false, competitors: [], topics: [], dependencies: [], excludeTerms: [],
    windowDays: 7, schedule: { dailyHourLocal: 5, weeklyDay: 'sunday' }, alerts: { enabled: false, maxPerDay: 3, minScore: 0.55 }, budget: { dailyMinor: 50, monthlyMinor: 500 }, retentionDays: 400,
  };
}

export async function getResearchProfile(p: Platform, tenantId: string): Promise<Stored<ResearchProfile>> {
  const existing = await p.stores.records.latest<Stored<ResearchProfile>>('amie_research_profiles', tenantId, 'rp_default');
  if (existing) return existing;
  return (await writeRevision(p.stores.records, 'amie_research_profiles', writeCtx(p, tenantId, ACTOR), 'rp_default', profileSeed(tenantId), { changeReason: 'Initial research profile' })) as unknown as Stored<ResearchProfile>;
}

const REGISTRY_FIELDS = ['name', 'engine', 'target', 'accessMethod', 'credibility', 'commercialUse', 'termsUrl', 'attribution', 'retentionDays', 'trainingAllowed', 'apiLimits', 'pricing', 'credentialsRef', 'areas'] as const;

/**
 * Keep stored providers in step with the code's registry (feed addresses,
 * terms, limits). On/off follows the registry only while nobody has
 * changed it in Business Dev; a person's choice is kept, except that a
 * provider the registry now marks as not allowed is always switched off.
 */
export function registryUpdate(cur: Stored<AmieProvider>, seed: (typeof DEFAULT_PROVIDERS)[number], changedByPerson: boolean): Record<string, unknown> | null {
  const { tenantId: _t, id: _i, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = cur;
  const next: Record<string, unknown> = { ...body };
  for (const k of REGISTRY_FIELDS) next[k] = seed[k];
  const forcedOff = !seed.enabled && (seed.commercialUse === 'prohibited' || seed.commercialUse === 'restricted' || seed.commercialUse === 'unknown' || seed.pricing.model === 'paid');
  if (!changedByPerson || forcedOff) {
    next.enabled = seed.enabled;
    next.disabledReason = seed.disabledReason;
    next.approvedBy = seed.approvedBy;
    if (!seed.enabled) next.health = { ...cur.health, status: 'disabled' };
    else if (cur.health.status === 'disabled') next.health = { ...cur.health, status: 'never_run' };
  }
  // The store may return nested keys in a different order, so compare canonically (sorted keys).
  return canonicalJson(next) === canonicalJson(body) ? null : next;
}

export async function listProviders(p: Platform, tenantId: string): Promise<Array<Stored<AmieProvider>>> {
  const existing = (await p.stores.records.list<Stored<AmieProvider>>('amie_providers', tenantId, { limit: 200 })).items;
  const have = new Set(existing.map((x) => x.providerId));
  const out: Array<Stored<AmieProvider>> = [];
  const seeds = new Map(DEFAULT_PROVIDERS.map((x) => [x.providerId, x]));
  for (const cur of existing) {
    const seed = seeds.get(cur.providerId);
    // Health updates are written by the service too, so look for any revision a person made.
    const differs = seed && (registryUpdate(cur, seed, true) || registryUpdate(cur, seed, false));
    const changedByPerson = differs ? (await p.stores.records.history<Stored<AmieProvider>>('amie_providers', tenantId, cur.providerId)).some((r) => r.recordedBy !== ACTOR) : false;
    const next = differs ? registryUpdate(cur, seed, changedByPerson) : null;
    out.push(next ? ((await writeRevision(p.stores.records, 'amie_providers', writeCtx(p, tenantId, ACTOR), cur.providerId, next, { changeReason: 'Provider registry updated', expectedLatestRevision: cur.revision })) as unknown as Stored<AmieProvider>) : cur);
  }
  for (const seed of DEFAULT_PROVIDERS) {
    if (have.has(seed.providerId)) continue;
    out.push((await writeRevision(p.stores.records, 'amie_providers', writeCtx(p, tenantId, ACTOR), seed.providerId, { entity: 'amie_provider', ...seed }, { changeReason: 'Default provider registry' })) as unknown as Stored<AmieProvider>);
  }
  return out.sort((a, b) => a.providerId.localeCompare(b.providerId));
}

// ── Budget ────────────────────────────────────────────────────────────────

export async function spend(p: Platform, tenantId: string) {
  const runs = (await p.stores.records.list<Stored<AmieRun>>('amie_runs', tenantId, { limit: 500 })).items;
  const now = p.now();
  const today = dayOf(toIso(now));
  const month = today.slice(0, 7);
  const sum = (f: (r: AmieRun) => boolean) => runs.filter(f).reduce((s, r) => s + r.estimatedCostMinor, 0);
  return { todayMinor: sum((r) => dayOf(r.startedAt) === today), monthMinor: sum((r) => r.startedAt.slice(0, 7) === month), runs: runs.length };
}

// ── Run ───────────────────────────────────────────────────────────────────

export interface RunOptions {
  kind: 'daily' | 'weekly' | 'manual';
  deps?: Partial<EngineDeps>;
  /** Ignore each provider's minimum gap between runs (manual runs by an operator). */
  ignoreMinGap?: boolean;
}

interface Working {
  record: IntelligenceRecord;
  isNew: boolean;
  changed: boolean;
}

/** Competitors on the Business Dev watchlist (one list for people to manage). */
async function registryCompetitors(p: Platform, tenantId: string) {
  const rows = (await p.stores.records.list<Stored<CompetitorRegistryEntry>>('competitor_registry', tenantId, { limit: 200 })).items;
  return rows.filter((c) => c.status === 'watching');
}

/**
 * The research profile plus every watched competitor it does not already
 * name, each with a competitor topic. Nothing is written back: the
 * watchlist stays the one place people add competitors.
 */
export function withRegistryCompetitors<T extends ResearchProfile>(profile: T, registry: Array<Pick<CompetitorRegistryEntry, 'competitorId' | 'name' | 'aliases' | 'website'>>): T {
  const known = new Set(profile.competitors.flatMap((c) => [c.name, ...c.aliases]).map((n) => n.toLowerCase()));
  const extra = registry.filter((c) => !known.has(c.name.toLowerCase())).slice(0, 50 - profile.competitors.length);
  if (!extra.length) return profile;
  const safeId = (id: string) => id.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 180);
  return {
    ...profile,
    competitors: [...profile.competitors, ...extra.map((c) => ({ competitorId: `reg_${safeId(c.competitorId)}`, name: c.name, aliases: c.aliases.slice(0, 10), website: c.website, enabled: true }))],
    topics: [...profile.topics, ...extra.map((c) => ({ topicId: `t_reg_${safeId(c.competitorId)}`, area: 'competitor' as const, query: `${c.name} new features pricing`, keywords: [c.name.toLowerCase()], enabled: true }))].slice(0, 80),
  };
}

export async function runAmie(p: Platform, tenantId: string, opts: RunOptions): Promise<Stored<AmieRun>> {
  const startedAt = p.now();
  const runId = deterministicId('amie_run', tenantId, toIso(startedAt), opts.kind);
  const ctx = writeCtx(p, tenantId, ACTOR);
  const counts = { fetched: 0, new: 0, seenAgain: 0, nearDuplicates: 0, rejected: 0, downranked: 0, accepted: 0, alerts: 0 };
  const finish = async (status: AmieRun['status'], note: string | null, providers: AmieRun['providers'] = []) => {
    const seconds = Math.max(1, Math.round((p.now().getTime() - startedAt.getTime()) / 1000));
    const run: Omit<AmieRun, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'> = {
      entity: 'amie_run', kind: opts.kind, startedAt: toIso(startedAt), finishedAt: toIso(p.now()), status, note, providers, counts,
      estimatedCostMinor: Math.ceil(seconds * PENCE_PER_SECOND), costBasis: `${seconds}s of Cloud Run job time (1 vCPU, 2 GiB) at list price; providers used are free`,
    };
    await p.audit.record({ tenantId, actor: { type: 'scheduler', id: ACTOR }, action: 'amie.run', resource: { type: 'amie_run', id: runId }, outcome: status === 'failed' ? 'failed' : 'succeeded', detail: { status, counts } });
    return (await writeRevision(p.stores.records, 'amie_runs', ctx, runId, run)) as unknown as Stored<AmieRun>;
  };

  if (!p.config.enabledTenants.some((t) => t.tenantId === tenantId)) return finish('skipped', 'Business not enabled');
  const paused = await p.pauses.blocking({ tenantId, sourceId: AMIE_PAUSE_SOURCE });
  if (paused) return finish('skipped', `Paused: ${paused.reason ?? 'by an operator'}`);
  const profile = withRegistryCompetitors(await getResearchProfile(p, tenantId), await registryCompetitors(p, tenantId));
  if (!profile.enabled) return finish('skipped', 'Research profile is switched off');
  const s = await spend(p, tenantId);
  if (s.todayMinor >= profile.budget.dailyMinor || s.monthMinor >= profile.budget.monthlyMinor) {
    return finish('skipped', `Spending limit reached (today ${s.todayMinor}p of ${profile.budget.dailyMinor}p, month ${s.monthMinor}p of ${profile.budget.monthlyMinor}p)`);
  }

  // ── Collect ──
  const providers = await listProviders(p, tenantId);
  const due: Array<Stored<AmieProvider>> = [];
  const runResults: AmieRun['providers'] = [];
  for (const pr of providers.filter((x) => x.enabled)) {
    if (await p.pauses.blocking({ tenantId, sourceId: pr.providerId })) {
      runResults.push({ providerId: pr.providerId, status: 'skipped', reason: 'Paused by an operator', fetched: 0, durationMs: 0 });
      continue;
    }
    const last = pr.health.lastAttemptAt ? new Date(pr.health.lastAttemptAt).getTime() : 0;
    if (!opts.ignoreMinGap && startedAt.getTime() - last < pr.apiLimits.minSecondsBetweenRuns * 1000) {
      runResults.push({ providerId: pr.providerId, status: 'skipped', reason: 'Ran too recently', fetched: 0, durationMs: 0 });
      continue;
    }
    due.push(pr);
  }
  const deps: EngineDeps = { now: p.now, ...opts.deps };
  const findings: RawFinding[] = [];
  for (const engine of Object.keys(ENGINES) as Array<keyof typeof ENGINES>) {
    const group = due.filter((x) => x.engine === engine);
    if (!group.length) continue;
    try {
      const r = await ENGINES[engine](group, profile, deps);
      findings.push(...r.findings);
      runResults.push(...r.results);
    } catch (e) {
      for (const g of group) runResults.push({ providerId: g.providerId, status: 'failed', reason: (e as Error).message.slice(0, 300), fetched: 0, durationMs: 0 });
    }
  }
  counts.fetched = findings.length;

  // ── Context for scoring ──
  const knowledge = await p.stores.records.latest<Stored<CompanyKnowledge>>('company_knowledge', tenantId, tenantId);
  const bp = (await p.stores.records.list<Stored<BusinessProfile>>('business_profiles', tenantId, { limit: 1 })).items[0];
  const knowledgeTerms = knowledgeTermsFrom([
    ...(knowledge ? [knowledge.sections.overview, knowledge.sections.productsAndServices, knowledge.sections.customers] : []),
    ...(bp?.productsAndServices.value ?? []).map((x) => `${x.name} ${x.name} ${x.description ?? ''}`),
  ]);
  const objectives = (await p.stores.records.list<Stored<BusinessObjective>>('business_objectives', tenantId, { limit: 100 })).items
    .filter((o) => (o as unknown as { approval?: { approved?: boolean } }).approval?.approved)
    .map((o) => ({ id: o.id, terms: knowledgeTermsFrom([`${o.title} ${o.title} ${o.description ?? ''}`]).slice(0, 8) }));

  // ── History in memory (one read each) ──
  const recent = (await p.stores.records.list<Stored<IntelligenceRecord>>('amie_intelligence', tenantId, { limit: 500, orderBy: { field: 'lastSeenAt', direction: 'desc' } })).items;
  const byId = new Map<string, Working>(recent.map((r) => [r.id, { record: r, isNew: false, changed: false }]));
  const byHash = new Map(recent.map((r) => [r.contentHash, r.id]));
  const clusters = new Map<string, IntelligenceCluster & { changed?: boolean; isNew?: boolean }>(
    (await p.stores.records.list<Stored<IntelligenceCluster>>('amie_clusters', tenantId, { limit: 500, orderBy: { field: 'firstSeenAt', direction: 'desc' } })).items.map((c) => [c.id, c]),
  );
  const providerById = new Map(providers.map((x) => [x.providerId, x]));
  const nowIso = toIso(startedAt);

  for (const f of findings) {
    const pr = providerById.get(f.providerId)!;
    const canonical = canonicalUrl(f.url);
    if (!canonical) {
      counts.rejected += 1;
      continue;
    }
    const id = sourceItemId(canonical);
    let w = byId.get(id);
    if (!w && !recent.some((r) => r.id === id)) {
      // Older than the in-memory window? One direct read keeps first-seen honest.
      const old = await p.stores.records.latest<Stored<IntelligenceRecord>>('amie_intelligence', tenantId, id);
      if (old) {
        w = { record: old, isNew: false, changed: false };
        byId.set(id, w);
      }
    }
    if (w) {
      // Seen again: history grows, significance does not.
      const r = w.record;
      if (f.topicId && !r.topicIds.includes(f.topicId)) {
        r.topicIds = [...r.topicIds, f.topicId].slice(0, 20);
        w.changed = true;
      }
      if (f.imageUrl && !r.imageUrl) {
        r.imageUrl = f.imageUrl;
        w.changed = true;
      }
      if (!w.isNew && dayOf(r.lastSeenAt) !== dayOf(nowIso)) {
        r.lastSeenAt = nowIso;
        r.observations = [...r.observations, { observedAt: nowIso, providerId: f.providerId, engagement: f.engagement }].slice(-60);
        w.changed = true;
        counts.seenAgain += 1;
      }
      continue;
    }

    const title = excerpt(f.title, 480);
    const text = excerpt(f.text, 900);
    const hash = contentHash(title, text);
    const sh = simhash(`${title} ${text}`);
    let duplicateOf: string | null = byHash.get(hash) ?? null;
    if (!duplicateOf) {
      for (const [otherId, ow] of byId) {
        if (hamming(sh, ow.record.simhash) <= 5 && titleSimilarity(title, ow.record.title) >= 0.4) {
          duplicateOf = otherId;
          break;
        }
      }
    }
    if (duplicateOf) counts.nearDuplicates += 1;
    const publisher = f.publisher ?? publisherFromUrl(canonical);

    // Cluster: the duplicate's cluster, else a similar recent development in the same area, else a new one.
    const pre = prefilter({ ...f, title, text }, profile);
    const firstPass = score({ finding: { ...f, title, text }, provider: pr, profile, knowledgeTerms, objectives, now: startedAt, isNewDevelopment: false, independentSources: 1 });
    let cluster = duplicateOf ? clusters.get(byId.get(duplicateOf)!.record.clusterId) : undefined;
    if (!cluster) {
      const cutoff = startedAt.getTime() - 14 * 86400_000;
      cluster = [...clusters.values()].find((c) => c.area === firstPass.area && new Date(c.lastSeenAt).getTime() >= cutoff && titleSimilarity(c.title, title) >= 0.5);
    }
    const isNewDevelopment = !cluster;
    if (!cluster) {
      cluster = {
        tenantId, id: deterministicId('cl', tenantId, id), revision: 0, schemaVersion: '', dataOrigin: 'live', recordedAt: nowIso, recordedBy: ACTOR, supersedesRevision: null, changeReason: null,
        entity: 'amie_cluster', interfaceVersion: AMIE_INTERFACE_VERSION, title, area: firstPass.area, topicIds: [], relatedEntities: [], intelligenceIds: [], independentSources: 1, firstSeenAt: nowIso, lastSeenAt: nowIso, topScore: 0, isNew: true,
      };
      clusters.set(cluster.id, cluster);
    }
    const memberPublishers = new Set([...cluster.intelligenceIds.map((x) => byId.get(x)?.record.publisher).filter(Boolean), publisher]);
    const independent = memberPublishers.size;
    const sc = score({ finding: { ...f, title, text }, provider: pr, profile, knowledgeTerms, objectives, now: startedAt, isNewDevelopment, independentSources: independent });
    const status = finalStatus(duplicateOf ? { status: pre.status === 'rejected' ? 'rejected' : 'downranked', reasons: [...pre.reasons, 'duplicate'] } : pre, sc.score);
    counts.new += 1;
    counts[status.status === 'accepted' ? 'accepted' : status.status === 'downranked' ? 'downranked' : 'rejected'] += 1;

    const retentionDays = Math.min(pr.retentionDays ?? profile.retentionDays, profile.retentionDays);
    const record: IntelligenceRecord = {
      tenantId, id, revision: 0, schemaVersion: '', dataOrigin: 'live', recordedAt: nowIso, recordedBy: ACTOR, supersedesRevision: null, changeReason: null,
      entity: 'amie_intelligence', interfaceVersion: AMIE_INTERFACE_VERSION, researchProfileId: profile.profileId,
      topicIds: [...new Set([...(f.topicId ? [f.topicId] : []), ...sc.topicIds])].slice(0, 20),
      providerId: f.providerId, sourceItemId: id, sourceUrl: f.url, canonicalUrl: canonical, publisher: publisher.slice(0, 200), title, excerpt: text, imageUrl: f.imageUrl ?? null, area: sc.area, relatedEntities: sc.entities,
      publishedAt: f.publishedAt, firstSeenAt: nowIso, lastSeenAt: nowIso, collectedAt: nowIso,
      observations: [{ observedAt: nowIso, providerId: f.providerId, engagement: f.engagement }],
      relevance: { score: sc.score, factors: sc.factors, method: SCORING_METHOD },
      credibility: { tier: pr.credibility, signals: [`provider:${pr.providerId}`, ...(f.facts.cvss !== undefined ? [`cvss:${f.facts.cvss}`] : [])] },
      claimType: claimType(f, pr.credibility), filter: status, contentHash: hash, simhash: sh, duplicateOf, clusterId: cluster.id, objectiveIds: sc.objectiveIds,
      usage: { licence: pr.commercialUse, attribution: pr.attribution, retentionUntil: toIso(new Date(startedAt.getTime() + retentionDays * 86400_000)), trainingAllowed: pr.trainingAllowed },
      untrusted: true,
    };
    byId.set(id, { record, isNew: true, changed: true });
    byHash.set(hash, id);
    if (status.status !== 'rejected') {
      cluster.intelligenceIds = [...cluster.intelligenceIds, id].slice(-200);
      cluster.independentSources = independent;
      cluster.lastSeenAt = nowIso;
      cluster.topScore = Math.max(cluster.topScore, sc.score);
      cluster.topicIds = [...new Set([...cluster.topicIds, ...record.topicIds])].slice(0, 20);
      cluster.relatedEntities = [...new Set([...cluster.relatedEntities, ...sc.entities])].slice(0, 20);
      cluster.changed = true;
    }
  }

  // ── Persist ──
  const strip = <T extends Record<string, unknown>>(r: T) => {
    const { tenantId: _t, id: _i, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, changed: _ch, isNew: _n, ...body } = r as Record<string, unknown>;
    return body;
  };
  for (const [id, w] of byId) {
    if (!w.changed) continue;
    await writeRevision(p.stores.records, 'amie_intelligence', ctx, id, strip(w.record as unknown as Record<string, unknown>), { changeReason: w.isNew ? null : 'Seen again' });
    if (w.isNew && w.record.filter.status === 'accepted') await mirrorEvidence(p, tenantId, w.record, providerById.get(w.record.providerId)!);
  }
  const newAccepted = new Set([...byId.values()].filter((w) => w.isNew && w.record.filter.status === 'accepted').map((w) => w.record.clusterId));
  for (const c of clusters.values()) {
    if (!c.changed || !c.intelligenceIds.length) continue;
    await writeRevision(p.stores.records, 'amie_clusters', ctx, c.id, strip(c as unknown as Record<string, unknown>), { changeReason: c.isNew ? null : 'New report of the same development' });
  }

  // ── Alerts ──
  if (profile.alerts.enabled) counts.alerts = await raiseAlerts(p, tenantId, profile, [...newAccepted].map((id) => clusters.get(id)!).filter(Boolean), byId);

  // ── Provider health ──
  for (const r of runResults) {
    const pr = providerById.get(r.providerId);
    if (!pr || r.status === 'skipped') continue;
    const ok = r.status === 'succeeded';
    const failures = ok ? 0 : pr.health.consecutiveFailures + 1;
    await writeRevision(p.stores.records, 'amie_providers', ctx, pr.providerId, strip({
      ...pr,
      health: {
        status: ok ? (r.reason ? 'degraded' : 'healthy') : failures >= 3 ? 'failing' : 'degraded',
        lastSuccessAt: ok ? nowIso : pr.health.lastSuccessAt,
        lastAttemptAt: nowIso,
        lastError: ok ? r.reason : r.reason ?? 'Failed',
        consecutiveFailures: failures,
      },
    } as unknown as Record<string, unknown>), { changeReason: 'Run result' });
  }

  const attempted = runResults.filter((r) => r.status !== 'skipped');
  const failed = attempted.filter((r) => r.status === 'failed').length;
  const status: AmieRun['status'] = !attempted.length ? 'skipped' : failed === 0 ? 'succeeded' : failed === attempted.length ? 'failed' : 'partial';
  return finish(status, !attempted.length ? 'No provider was due' : null, runResults.slice(0, 100));
}

/** Accepted findings also reach Gemini's existing evidence pipeline, labelled untrusted. */
async function mirrorEvidence(p: Platform, tenantId: string, r: IntelligenceRecord, pr: AmieProvider) {
  const category: ExternalEvidence['category'] =
    r.area === 'competitor' ? 'competitor_public' : pr.credibility === 'official' ? 'government_publication' : 'news';
  await writeRevision(p.stores.records, 'external_evidence', writeCtx(p, tenantId, ACTOR), `ev_${r.id}`, {
    entity: 'external_evidence', sourceId: r.providerId, category, title: r.title, url: r.canonicalUrl, publishedAt: r.publishedAt, retrievedAt: r.collectedAt,
    contentUri: null, contentHash: r.contentHash, untrusted: true, licence: `${r.usage.licence}${r.usage.attribution ? `; ${r.usage.attribution}` : ''}`.slice(0, 300),
    retentionUntil: r.usage.retentionUntil, classification: { labels: [r.area, r.claimType, ...r.relatedEntities].slice(0, 20), relevance: r.relevance.score, summary: r.excerpt.slice(0, 2000) },
    implementation: { kind: 'production', id: 'amie', version: AMIE_INTERFACE_VERSION },
  });
}

const RELEASE = /\b(launch(es|ed)?|releases?d?|announc(es|ed)|now available|introduc(es|ing)|rolls? out|general availability|new feature)\b/i;
const PRICING = /\b(pric(e|es|ing)|per (million|1m) tokens|cost[s]? (cut|drop|increase)|price (cut|rise|increase))\b/i;
const MODEL = /\b(model|api|tokens|llm|gpt|gemini|claude|llama|mistral)\b/i;
const REG = /\b(regulation|legislation|bill|act|guidance|consultation|code of practice|enforcement|fine)\b/i;
const DEMAND = /\b(looking for|need a tool|willing to pay|would pay|frustrat|switching from|alternative to|too expensive)\b/i;

function alertKind(c: IntelligenceCluster, members: IntelligenceRecord[], minScore: number): AmieAlert['kind'] | null {
  const text = members.map((m) => `${m.title} ${m.excerpt}`).join(' ');
  const best = Math.max(...members.map((m) => m.relevance.score));
  const tiers = new Set(members.map((m) => m.credibility.tier));
  const cvss = Math.max(0, ...members.flatMap((m) => m.credibility.signals.filter((s) => s.startsWith('cvss:')).map((s) => Number(s.slice(5)))));
  if (cvss >= 9 && members.some((m) => m.relatedEntities.length)) return 'security_vulnerability';
  if (best < minScore) return null;
  if (c.area === 'competitor' && RELEASE.test(text) && (tiers.has('primary') || tiers.has('established_publication'))) return 'competitor_release';
  if (c.area === 'technology' && PRICING.test(text) && MODEL.test(text) && (tiers.has('primary') || tiers.has('established_publication'))) return 'model_pricing';
  if (c.area === 'risk' && REG.test(text) && tiers.has('official')) return 'regulatory_change';
  if (c.area === 'open_source' && best >= Math.max(minScore, 0.6) && members.some((m) => m.providerId === 'l30-github')) return 'open_source_discovery';
  if (c.area === 'market' && DEMAND.test(text) && best >= 0.7 && c.independentSources >= 2) return 'commercial_opportunity';
  return null;
}

async function raiseAlerts(p: Platform, tenantId: string, profile: ResearchProfile, newClusters: IntelligenceCluster[], byId: Map<string, Working>) {
  const today = dayOf(toIso(p.now()));
  const existing = (await p.stores.records.list<Stored<AmieAlert>>('amie_alerts', tenantId, { limit: 200 })).items;
  let raisedToday = existing.filter((a) => dayOf(a.raisedAt) === today).length;
  let raised = 0;
  const ranked = newClusters
    .map((c) => ({ c, members: c.intelligenceIds.map((id) => byId.get(id)?.record).filter((x): x is IntelligenceRecord => Boolean(x && x.filter.status === 'accepted')) }))
    .filter((x) => x.members.length)
    .sort((a, b) => b.c.topScore - a.c.topScore);
  for (const { c, members } of ranked) {
    if (raisedToday >= profile.alerts.maxPerDay) break;
    const kind = alertKind(c, members, profile.alerts.minScore);
    if (!kind) continue;
    const id = `al_${c.id}`;
    if (existing.some((a) => a.id === id)) continue; // one alert per development
    await writeRevision(p.stores.records, 'amie_alerts', writeCtx(p, tenantId, ACTOR), id, {
      entity: 'amie_alert', kind, title: c.title.slice(0, 300), clusterId: c.id, intelligenceIds: members.map((m) => m.id).slice(0, 20), score: c.topScore, raisedAt: toIso(p.now()), status: 'new', deliveredAt: null,
    });
    raisedToday += 1;
    raised += 1;
  }
  return raised;
}

export const AREAS: ResearchArea[] = ['competitor', 'technology', 'open_source', 'market', 'marketing', 'risk'];
