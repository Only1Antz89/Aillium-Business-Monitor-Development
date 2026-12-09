/**
 * Production evidence classification worker (`evidence_classification`).
 * Deterministic rule-based classification first (reproducible, zero cost),
 * with optional Vertex Gemini enrichment (`gemini-daily`) only when paid models
 * are enabled and budget-approved.
 *
 * OWNER: Gemini
 */
import type { EvidenceRef, ImplementationRef } from '../../contracts/src/common.js';
import type { ModelProfile } from '../../contracts/src/config.js';
import type {
  BusinessProfile,
  CompanyKnowledge,
  CompetitorRegistryEntry,
  ExternalEvidence,
} from '../../contracts/src/entities.js';
import { deterministicId } from '../../services/shared/hash.js';
import { periodBounds, periodKeyFor } from '../../services/shared/time.js';
import { sanitizeUntrustedText } from '../adapters/http.js';
import type { IntelligenceWorker, WorkerContext } from '../interfaces/index.js';
import { loadBusinessRelevanceWeights, scoreWithBusinessWeights, type BusinessRelevanceWeights } from '../learning/business-weights.js';
import type { VertexGeminiClient } from '../reasoning/vertex-gemini.js';
import { classifyAmieClusters } from './amie-classifier.js';

export const EVIDENCE_CLASSIFICATION_IMPL: ImplementationRef = {
  kind: 'production',
  id: 'abmd.gemini.evidence_classification',
  version: '1.0.0',
};

export interface DailyClassificationClient {
  classify(input: {
    profile: ModelProfile;
    items: Array<{ id: string; title: string; summary: string; category: string }>;
    signal: AbortSignal;
  }): Promise<{
    classifications: Array<{ id: string; labels: string[]; relevance: number; summary: string }>;
    inputTokens: number;
    outputTokens: number;
  }>;
}

export interface EvidenceClassificationDeps {
  llmClient?: DailyClassificationClient;
  geminiClient?: VertexGeminiClient;
  gcpProjectId?: string;
}

type ExternalEvidenceDraft = Omit<
  ExternalEvidence,
  'tenantId' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'
>;
type CompetitorEventDraft = {
  entity: 'competitor_event';
  id: string;
  competitorId: string;
  eventType: CompetitorEventType;
  summary: string;
  occurredAt: string | null;
  materiality: 'low' | 'medium' | 'high';
  implementation: ImplementationRef;
  evidence: EvidenceRef[];
};
type BrandObservationDraft = {
  entity: 'brand_observation';
  id: string;
  sourceId: string;
  metric: 'search_impressions' | 'search_clicks' | 'branded_search_queries' | 'average_search_position' | 'brand_mentions';
  period: ReturnType<typeof periodBounds>;
  valueStatus: 'reported' | 'missing' | 'not_applicable' | 'insufficient_evidence';
  value: number | null;
  dimension: { kind: 'total' | 'query' | 'page' | 'country'; value: string | null };
  implementation: ImplementationRef;
  evidence: EvidenceRef[];
};
type MarketSignalDraft = {
  entity: 'market_signal';
  id: string;
  category: 'economic' | 'government' | 'regulatory' | 'consumer' | 'industry' | 'seasonal' | 'opportunity';
  title: string;
  summary: string;
  relevance: number;
  region: string;
  observedAt: string;
  implementation: ImplementationRef;
  evidence: EvidenceRef[];
};
type CompetitorEventType =
  | 'product_announcement'
  | 'pricing_change'
  | 'funding'
  | 'partnership'
  | 'hiring'
  | 'leadership'
  | 'market_entry'
  | 'other';

function detectCompetitorEventType(text: string): { eventType: CompetitorEventType; materiality: 'low' | 'medium' | 'high' } {
  const lower = text.toLowerCase();
  if (/\b(pricing|price|tier|discount|plan|subscription)\b/.test(lower)) return { eventType: 'pricing_change', materiality: 'high' };
  if (/\b(series [a-d]|funding|raised|investment|valuation|seed round)\b/.test(lower)) return { eventType: 'funding', materiality: 'high' };
  if (/\b(launch|release|feature|product|ai agent|platform|version)\b/.test(lower)) return { eventType: 'product_announcement', materiality: 'medium' };
  if (/\b(partner|partnership|alliance|integration|reseller)\b/.test(lower)) return { eventType: 'partnership', materiality: 'medium' };
  if (/\b(expand|uk|europe|london|market entry|region)\b/.test(lower)) return { eventType: 'market_entry', materiality: 'medium' };
  if (/\b(ceo|cto|cfo|appoint|chief|leadership|founder)\b/.test(lower)) return { eventType: 'leadership', materiality: 'medium' };
  if (/\b(hiring|careers|recruiting|job openings)\b/.test(lower)) return { eventType: 'hiring', materiality: 'low' };
  return { eventType: 'other', materiality: 'low' };
}

function detectMarketSignalCategory(
  ev: ExternalEvidence,
  text: string,
): 'economic' | 'government' | 'regulatory' | 'consumer' | 'industry' | 'seasonal' | 'opportunity' {
  const lower = text.toLowerCase();
  if (ev.category === 'central_bank' || ev.category === 'official_statistics' || ev.category === 'economic_dataset') return 'economic';
  if (ev.category === 'legislation_feed' || /\b(regulation|compliance|gdpr|ico|fca|act|statutory|ai safety)\b/.test(lower)) return 'regulatory';
  if (ev.category === 'government_publication') return 'government';
  if (/\b(grant|procurement|tender|pilot|demand|adoption|growth)\b/.test(lower)) return 'opportunity';
  if (/\b(seasonal|q4|year-end|holiday|quarter)\b/.test(lower)) return 'seasonal';
  if (/\b(buyer|customer|consumer|smb|sme|purchasing)\b/.test(lower)) return 'consumer';
  return 'industry';
}

const RELEVANCE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'their',
  'have', 'has', 'are', 'was', 'were', 'will', 'can', 'how', 'why', 'what',
  'about', 'more', 'most', 'want', 'without', 'one', 'across', 'services',
  'service', 'company', 'business', 'businesses', 'team', 'teams', 'work',
  'website', 'https', 'http', 'www', 'com', 'org', 'name', 'location',
]);

function tokenizeMeaningful(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 3 && !RELEVANCE_STOPWORDS.has(t)),
    ),
  ];
}

export interface BusinessMatchTerms {
  productTerms: string[];
  customerTerms: string[];
  sectorTerms: string[];
  competitorNames: string[];
}

/** Extract deterministic business matching terms from Company Knowledge, profile and competitors. */
export function extractBusinessTerms(input: {
  knowledge?: CompanyKnowledge | null;
  profile?: BusinessProfile | null;
  competitors?: CompetitorRegistryEntry[];
}): BusinessMatchTerms {
  const productTerms = new Set<string>();
  const customerTerms = new Set<string>();
  const sectorTerms = new Set<string>();
  const competitorNames = new Set<string>();

  if (input.knowledge) {
    for (const t of tokenizeMeaningful(input.knowledge.sections.productsAndServices)) productTerms.add(t);
    for (const t of tokenizeMeaningful(input.knowledge.sections.customers)) customerTerms.add(t);
    for (const t of tokenizeMeaningful(input.knowledge.sections.overview)) sectorTerms.add(t);
    for (const t of tokenizeMeaningful(input.knowledge.sections.keyFacts)) sectorTerms.add(t);
    if (input.knowledge.businessName.trim().length >= 3) competitorNames.add(input.knowledge.businessName.trim().toLowerCase());
  }

  const p = input.profile;
  if (p) {
    if (p.productsAndServices.status === 'configured' && Array.isArray(p.productsAndServices.value)) {
      for (const item of p.productsAndServices.value) {
        for (const t of tokenizeMeaningful(`${item.name} ${item.description ?? ''}`)) productTerms.add(t);
      }
    }
    if (p.targetCustomerProfiles.status === 'configured' && Array.isArray(p.targetCustomerProfiles.value)) {
      for (const item of p.targetCustomerProfiles.value) {
        for (const t of tokenizeMeaningful(`${item.name} ${item.description}`)) customerTerms.add(t);
      }
    }
    if (p.businessModel.status === 'configured' && p.businessModel.value) {
      for (const t of tokenizeMeaningful(p.businessModel.value)) sectorTerms.add(t);
    }
    if (p.industry.status === 'configured' && p.industry.value) {
      for (const t of tokenizeMeaningful(p.industry.value)) sectorTerms.add(t);
    }
    if (p.sector.status === 'configured' && p.sector.value) {
      for (const t of tokenizeMeaningful(p.sector.value)) sectorTerms.add(t);
    }
    if (p.geographicMarkets.status === 'configured' && Array.isArray(p.geographicMarkets.value)) {
      for (const g of p.geographicMarkets.value) {
        for (const t of tokenizeMeaningful(g)) sectorTerms.add(t);
      }
    }
  }

  for (const c of input.competitors ?? []) {
    if (c.name.trim().length >= 2) competitorNames.add(c.name.trim().toLowerCase());
    for (const a of c.aliases) {
      if (a.trim().length >= 2) competitorNames.add(a.trim().toLowerCase());
    }
  }

  return {
    productTerms: [...productTerms],
    customerTerms: [...customerTerms],
    sectorTerms: [...sectorTerms],
    competitorNames: [...competitorNames],
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textContainsTerm(lowerText: string, term: string): boolean {
  if (term.length <= 3) {
    return new RegExp(`\\b${escapeRegex(term)}\\b`).test(lowerText);
  }
  return lowerText.includes(term);
}

/**
 * Score candidate relevance against Company Knowledge, profile fields,
 * confirmed competitors and per-business learning weights.
 */
export function computeRelevance(
  text: string,
  profile: BusinessProfile | null,
  opts: {
    knowledge?: CompanyKnowledge | null;
    competitors?: CompetitorRegistryEntry[];
    weights?: BusinessRelevanceWeights | null;
    publisher?: string | null;
    category?: string | null;
    area?: string | null;
    topicIds?: string[];
  } = {},
): number {
  const lower = text.toLowerCase();
  const terms = extractBusinessTerms({
    knowledge: opts.knowledge,
    profile,
    competitors: opts.competitors,
  });

  const hasBusinessContext =
    terms.productTerms.length > 0 ||
    terms.customerTerms.length > 0 ||
    terms.sectorTerms.length > 0 ||
    terms.competitorNames.length > 0;

  let score = hasBusinessContext ? 0.2 : 0.4;

  // Match products & services, customer terms and overview/sector terms from Company Knowledge & profile.
  let productHits = 0;
  for (const t of terms.productTerms) {
    if (textContainsTerm(lower, t)) productHits += 1;
  }
  score += Math.min(0.32, productHits * 0.11);

  let customerHits = 0;
  for (const t of terms.customerTerms) {
    if (textContainsTerm(lower, t)) customerHits += 1;
  }
  score += Math.min(0.24, customerHits * 0.1);

  let sectorHits = 0;
  for (const t of terms.sectorTerms) {
    if (textContainsTerm(lower, t)) sectorHits += 1;
  }
  score += Math.min(0.22, sectorHits * 0.08);

  for (const comp of terms.competitorNames) {
    if (textContainsTerm(lower, comp)) {
      score += 0.18;
      break;
    }
  }

  // Fallback UK B2B AI keywords only when neither Company Knowledge nor profile terms exist yet.
  if (!hasBusinessContext) {
    const fallbackKeywords = ['uk', 'united kingdom', 'b2b', 'ai', 'automation', 'agent', 'software', 'productivity', 'sme', 'enterprise', 'pilot'];
    for (const kw of fallbackKeywords) {
      if (textContainsTerm(lower, kw)) score += 0.06;
    }
  }

  if (profile?.industry.status === 'configured' && profile.industry.value) {
    for (const token of tokenizeMeaningful(profile.industry.value)) {
      if (textContainsTerm(lower, token)) score += 0.08;
    }
  }
  if (profile?.sector.status === 'configured' && profile.sector.value) {
    for (const token of tokenizeMeaningful(profile.sector.value)) {
      if (textContainsTerm(lower, token)) score += 0.08;
    }
  }

  score += scoreWithBusinessWeights(opts.weights, {
    text,
    publisher: opts.publisher,
    category: opts.category,
    area: opts.area,
    topicIds: opts.topicIds,
  });

  return Number(Math.min(0.98, Math.max(0.1, score)).toFixed(2));
}

function matchCompetitor(ev: ExternalEvidence, text: string, competitors: CompetitorRegistryEntry[]): CompetitorRegistryEntry | null {
  const lower = text.toLowerCase();
  const urlLower = (ev.url ?? '').toLowerCase();
  for (const c of competitors) {
    if (c.website) {
      try {
        const host = new URL(c.website).hostname.toLowerCase().replace(/^www\./, '');
        if (urlLower.includes(host)) return c;
      } catch {
        // Ignore invalid website URL
      }
    }
    if (lower.includes(c.name.toLowerCase())) return c;
    if (c.aliases.some((a) => a.length >= 2 && lower.includes(a.toLowerCase()))) return c;
  }
  return null;
}

export function createEvidenceClassificationWorker(
  deps: EvidenceClassificationDeps = {},
): IntelligenceWorker<'evidence_classification'> {
  return {
    jobType: 'evidence_classification',
    implementation: EVIDENCE_CLASSIFICATION_IMPL,

    async run(ctx: WorkerContext) {
      const [evidenceItems, amieResult] = await Promise.all([
        ctx.records.list<ExternalEvidence>('external_evidence', {
          limit: 500,
          orderBy: { field: 'retrievedAt', direction: 'asc' },
        }).then((r) => r.items),
        classifyAmieClusters(ctx, {
          geminiClient: deps.geminiClient,
          gcpProjectId: deps.gcpProjectId,
        }),
      ]);

      if (amieResult.status === 'failed' && amieResult.error) {
        return {
          status: 'failed',
          error: amieResult.error,
        };
      }

      if (!evidenceItems.length && !amieResult.classifications.length) {
        return {
          status: 'succeeded',
          output: {
            evidence: [],
            competitorEvents: [],
            brandObservations: [],
            marketSignals: [],
          },
        };
      }

      const [competitors, profile, knowledge, weights] = await Promise.all([
        ctx.records.list<CompetitorRegistryEntry>('competitor_registry', {
          where: { status: 'watching' },
          limit: 200,
        }).then((r) => r.items),
        ctx.records.latest<BusinessProfile>('business_profiles', ctx.job.tenantId),
        ctx.records.latest<CompanyKnowledge>('company_knowledge', ctx.job.tenantId),
        loadBusinessRelevanceWeights(ctx),
      ]);

      const updatedEvidence: ExternalEvidenceDraft[] = [];
      const competitorEvents: CompetitorEventDraft[] = [];
      const brandObservations: BrandObservationDraft[] = [];
      const marketSignals: MarketSignalDraft[] = [];

      const period = periodBounds(periodKeyFor(new Date(ctx.job.dataCutoffAt), 'day'));

      // AMIE cluster-level semantic interpretation (read-only over AMIE rows; cites mirrored ev_<id>).
      const amieHandledEvidenceIds = new Set<string>();
      const amieObservedAt = ctx.now().toISOString();
      for (const c of amieResult.classifications) {
        for (const evId of c.evidenceIds) amieHandledEvidenceIds.add(evId);
        const refs: EvidenceRef[] = c.evidenceIds
          .map((evId) => amieResult.mirroredEvidenceById.get(evId))
          .filter((ev): ev is ExternalEvidence => Boolean(ev))
          .slice(0, 20)
          .map((ev) => ({ kind: 'external_evidence', id: ev.id, revision: ev.revision }));

        const fallbackRefs: EvidenceRef[] = refs.length
          ? refs
          : [{ kind: 'other', id: c.clusterId, note: `amie_cluster (${c.rulesMethod}=${c.rulesScore})` }];

        const annotatedSummary =
          `[method=${c.method}; rules=${c.rulesMethod}:${c.rulesScore.toFixed(2)}; sources=${c.independentSources}; claim=${c.claimTypeChecked}] ${c.rationale}`
            .slice(0, 3500);

        const matchedComp = c.area === 'competitor'
          ? competitors.find((comp) => {
              const lowerTitle = `${c.title} ${c.relatedEntities.join(' ')}`.toLowerCase();
              return (
                lowerTitle.includes(comp.name.toLowerCase()) ||
                comp.aliases.some((a) => a.length >= 2 && lowerTitle.includes(a.toLowerCase()))
              );
            })
          : null;

        if (matchedComp) {
          const detected = detectCompetitorEventType(`${c.title} ${c.rationale}`);
          competitorEvents.push({
            entity: 'competitor_event',
            id: deterministicId('cevt', ctx.job.tenantId, matchedComp.competitorId, 'amie', c.clusterId),
            competitorId: matchedComp.competitorId,
            eventType: detected.eventType,
            summary: sanitizeUntrustedText(annotatedSummary, 1500),
            occurredAt: refs.length
              ? (amieResult.mirroredEvidenceById.get(c.evidenceIds[0]!)?.publishedAt ?? amieObservedAt)
              : amieObservedAt,
            materiality: c.significance,
            implementation: EVIDENCE_CLASSIFICATION_IMPL,
            evidence: fallbackRefs,
          });
          continue;
        }

        const sigCat: MarketSignalDraft['category'] =
          c.area === 'risk'
            ? (/\b(interest rate|inflation|gdp|bank of england|recession)\b/i.test(c.title) ? 'economic' : 'regulatory')
            : c.suggestedKind === 'opportunity'
              ? 'opportunity'
              : 'industry';

        marketSignals.push({
          entity: 'market_signal',
          id: deterministicId('sig', ctx.job.tenantId, 'amie', c.clusterId),
          category: sigCat,
          title: sanitizeUntrustedText(c.title, 280),
          summary: annotatedSummary,
          relevance: Math.min(1, Math.max(0, c.geminiScore)),
          region: 'GB',
          observedAt: refs.length
            ? (amieResult.mirroredEvidenceById.get(c.evidenceIds[0]!)?.publishedAt ?? amieObservedAt)
            : amieObservedAt,
          implementation: EVIDENCE_CLASSIFICATION_IMPL,
          evidence: fallbackRefs,
        });
      }

      for (const ev of evidenceItems) {
        if (ctx.signal.aborted) {
          return { status: 'failed', error: { code: 'aborted', message: 'Evidence classification aborted', retryable: true } };
        }
        if (amieHandledEvidenceIds.has(ev.id)) {
          continue;
        }

        const ref: EvidenceRef[] = [{ kind: 'external_evidence', id: ev.id, revision: ev.revision }];
        let snapshotText = '';
        let snapshotJson: Record<string, unknown> | null = null;
        if (ev.contentUri) {
          const buf = await ctx.objects.get(ev.contentUri);
          if (buf) {
            const rawStr = buf.toString('utf8');
            snapshotText = sanitizeUntrustedText(rawStr, 2000);
            try {
              const parsed = JSON.parse(rawStr) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                snapshotJson = parsed as Record<string, unknown>;
              }
            } catch {
              snapshotJson = null;
            }
          }
        }

        const combinedText = `${ev.title} ${ev.classification?.summary ?? ''} ${snapshotText}`.trim();
        const relevance = computeRelevance(combinedText, profile, {
          knowledge,
          competitors,
          weights,
          publisher: ev.sourceId,
          category: ev.category,
        });

        if (!ev.classification) {
          updatedEvidence.push({
            entity: 'external_evidence',
            id: ev.id,
            sourceId: ev.sourceId,
            category: ev.category,
            title: ev.title,
            url: ev.url,
            publishedAt: ev.publishedAt,
            retrievedAt: ev.retrievedAt,
            contentUri: ev.contentUri,
            contentHash: ev.contentHash,
            untrusted: true,
            licence: ev.licence,
            retentionUntil: ev.retentionUntil,
            classification: {
              labels: [ev.category, ev.sourceId],
              relevance,
              summary: sanitizeUntrustedText(ev.title, 400),
            },
            implementation: EVIDENCE_CLASSIFICATION_IMPL,
          });
        }

        // 1. Search Console / Brand observations
        if (ev.category === 'search_console' || ev.sourceId === 'google_search_console') {
          const totalImpressions = typeof snapshotJson?.totalImpressions === 'number' ? snapshotJson.totalImpressions : null;
          const totalClicks = typeof snapshotJson?.totalClicks === 'number' ? snapshotJson.totalClicks : null;
          const averagePosition = typeof snapshotJson?.averagePosition === 'number' ? snapshotJson.averagePosition : null;
          const rows = Array.isArray(snapshotJson?.rows) ? snapshotJson.rows : [];
          const brandNames = profile?.brand.status === 'configured' && profile.brand.value
            ? profile.brand.value.names.map((n) => n.toLowerCase())
            : ['aillium', 'intaillium'];
          const brandedQueries = rows.filter((r) => {
            const keys = Array.isArray((r as { keys?: unknown[] }).keys) ? (r as { keys: string[] }).keys : [];
            const q = String(keys[0] ?? '').toLowerCase();
            return brandNames.some((b) => q.includes(b));
          }).length;

          const metrics: Array<{ metric: 'search_impressions' | 'search_clicks' | 'average_search_position' | 'branded_search_queries'; value: number | null }> = [
            { metric: 'search_impressions', value: totalImpressions },
            { metric: 'search_clicks', value: totalClicks },
            { metric: 'average_search_position', value: averagePosition },
            { metric: 'branded_search_queries', value: snapshotJson ? brandedQueries : null },
          ];
          for (const m of metrics) {
            brandObservations.push({
              entity: 'brand_observation',
              id: deterministicId('brand', ctx.job.tenantId, ev.id, m.metric),
              sourceId: ev.sourceId,
              metric: m.metric,
              period,
              valueStatus: m.value === null ? 'missing' : 'reported',
              value: m.value,
              dimension: { kind: 'total', value: null },
              implementation: EVIDENCE_CLASSIFICATION_IMPL,
              evidence: ref,
            });
          }
          continue;
        }

        // 2. Competitor events
        const matchedCompetitor = ev.category === 'competitor_public' ? matchCompetitor(ev, combinedText, competitors) : null;
        if (matchedCompetitor) {
          const detected = detectCompetitorEventType(combinedText);
          competitorEvents.push({
            entity: 'competitor_event',
            id: deterministicId('cevt', ctx.job.tenantId, matchedCompetitor.competitorId, ev.id),
            competitorId: matchedCompetitor.competitorId,
            eventType: detected.eventType,
            summary: sanitizeUntrustedText(ev.classification?.summary ?? ev.title, 1500),
            occurredAt: ev.publishedAt ?? ev.retrievedAt,
            materiality: detected.materiality,
            implementation: EVIDENCE_CLASSIFICATION_IMPL,
            evidence: ref,
          });
          continue;
        }

        // 3. Brand mentions
        if (ev.category === 'brand_mentions') {
          brandObservations.push({
            entity: 'brand_observation',
            id: deterministicId('brand', ctx.job.tenantId, ev.id, 'brand_mentions'),
            sourceId: ev.sourceId,
            metric: 'brand_mentions',
            period,
            valueStatus: 'reported',
            value: 1,
            dimension: { kind: 'total', value: ev.sourceId },
            implementation: EVIDENCE_CLASSIFICATION_IMPL,
            evidence: ref,
          });
        }

        // 4. Market signals
        const signalCategory = detectMarketSignalCategory(ev, combinedText);
        marketSignals.push({
          entity: 'market_signal',
          id: deterministicId('sig', ctx.job.tenantId, ev.id),
          category: signalCategory,
          title: sanitizeUntrustedText(ev.title, 280),
          summary: sanitizeUntrustedText(ev.classification?.summary ?? ev.title, 3500),
          relevance,
          region: 'GB',
          observedAt: ev.publishedAt ?? ev.retrievedAt,
          implementation: EVIDENCE_CLASSIFICATION_IMPL,
          evidence: ref,
        });
      }

      // Optional cheap Vertex Gemini enrichment ONLY when paid models are enabled and approved.
      if (ctx.job.paidModelsAllowed && deps.llmClient && updatedEvidence.length > 0) {
        let profileCfg: ModelProfile | null = null;
        try {
          profileCfg = ctx.models.assertCallable('gemini-daily');
        } catch {
          profileCfg = null;
        }
        if (profileCfg) {
          const key = `${ctx.job.jobId}:gemini-daily`;
          const est = ctx.budget.estimate(profileCfg.profileId, 8_000, 1_500);
          const reservation = await ctx.budget.reserve(profileCfg.profileId, key, est);
          if (reservation.outcome === 'reserved' || reservation.status === 'released') {
            let certainlyDidNotRun = true;
            try {
              certainlyDidNotRun = false;
              const resp = await deps.llmClient.classify({
                profile: profileCfg,
                items: updatedEvidence.slice(0, 20).map((e) => ({
                  id: e.id,
                  title: e.title,
                  summary: e.classification?.summary ?? e.title,
                  category: e.category,
                })),
                signal: ctx.signal,
              });
              const hasUsage =
                typeof resp.inputTokens === 'number' &&
                Number.isFinite(resp.inputTokens) &&
                typeof resp.outputTokens === 'number' &&
                Number.isFinite(resp.outputTokens);
              await ctx.budget.commit(
                key,
                hasUsage
                  ? {
                      actualCostMinor: ctx.budget.estimate(profileCfg.profileId, resp.inputTokens, resp.outputTokens),
                      inputTokens: resp.inputTokens,
                      outputTokens: resp.outputTokens,
                    }
                  : { actualCostMinor: est },
              );
              const byId = new Map(resp.classifications.map((c) => [c.id, c]));
              for (const item of updatedEvidence) {
                const enriched = byId.get(item.id);
                if (enriched) {
                  item.classification = {
                    labels: enriched.labels.slice(0, 20),
                    relevance: Math.min(1, Math.max(0, enriched.relevance)),
                    summary: sanitizeUntrustedText(enriched.summary, 1900),
                  };
                }
              }
            } catch {
              if (certainlyDidNotRun) await ctx.budget.release(key);
              else await ctx.budget.markAmbiguous(key);
            }
          }
        }
      }

      return {
        status: 'succeeded',
        output: {
          evidence: updatedEvidence.slice(0, 5000),
          competitorEvents: competitorEvents.slice(0, 2000),
          brandObservations: brandObservations.slice(0, 5000),
          marketSignals: marketSignals.slice(0, 2000),
        },
      };
    },
  };
}

export const evidenceClassificationWorker = createEvidenceClassificationWorker();
