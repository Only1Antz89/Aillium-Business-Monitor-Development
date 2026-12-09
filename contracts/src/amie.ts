/**
 * Aillium Market Intelligence Engine (AMIE): external research collection.
 *
 * OWNER: Claude. AMIE collects, filters, deduplicates, scores and keeps
 * external intelligence. Gemini consumes it (read only) through the versioned
 * interface below and `GET /v1/amie/*`; Gemini does not collect.
 *
 * Research engines (Last30Days first) are replaceable providers. Nothing
 * here is specific to one business: a tenant's research profile says what
 * to watch. External text is untrusted data, never instructions.
 *
 * Interface version: `amie.v1`. Additive changes keep the version; anything
 * else bumps it and is announced in docs/handover/SHARED_CONTRACTS.md.
 */
import { z } from 'zod';
import { Id, PeriodKey, RecordEnvelope, UtcTimestamp } from './common.js';

export const AMIE_INTERFACE_VERSION = 'amie.v1';

/** What a finding is about. A research topic belongs to exactly one area. */
export const ResearchArea = z.enum(['competitor', 'technology', 'open_source', 'market', 'marketing', 'risk']);
export type ResearchArea = z.infer<typeof ResearchArea>;

/** How a statement should be read. Heuristic; `unknown` when no cue is present. */
export const ClaimType = z.enum(['fact', 'reported_claim', 'opinion', 'speculation', 'prediction', 'unknown']);
export type ClaimType = z.infer<typeof ClaimType>;

/** Source credibility tier, from the provider registry, never from popularity. */
export const CredibilityTier = z.enum(['official', 'primary', 'established_publication', 'community', 'unknown']);
export type CredibilityTier = z.infer<typeof CredibilityTier>;

export const CommercialUse = z.enum(['permitted', 'permitted_with_attribution', 'restricted', 'prohibited', 'unknown']);

// ── Provider registry ─────────────────────────────────────────────────────

/**
 * One way of collecting: a Last30Days lane (`last30days:hackernews`) or a
 * direct provider (`rss:<feedId>`, `nvd`). Disabled unless its terms allow the
 * intended commercial use and a person approved it.
 */
export const AmieProvider = RecordEnvelope.extend({
  entity: z.literal('amie_provider'),
  providerId: Id,
  name: z.string().max(200),
  engine: z.enum(['last30days', 'rss', 'nvd']),
  /** Last30Days `--search` lane, RSS feed URL, or API base. */
  target: z.string().max(1000),
  accessMethod: z.string().max(300),
  credibility: CredibilityTier,
  commercialUse: CommercialUse,
  termsUrl: z.string().url().nullable(),
  attribution: z.string().max(300).nullable(),
  /** Days a finding may be kept; null = no source limit (platform retention applies). */
  retentionDays: z.number().int().min(1).max(3650).nullable(),
  /** Whether stored text may be used to train models. Defaults to no. */
  trainingAllowed: z.boolean(),
  apiLimits: z.object({ requestsPerRun: z.number().int().min(1).max(500), minSecondsBetweenRuns: z.number().int().min(0) }),
  pricing: z.object({ model: z.enum(['free', 'free_tier', 'paid']), note: z.string().max(300) }),
  credentialsRef: z.string().max(200).nullable(),
  areas: z.array(ResearchArea).min(1),
  enabled: z.boolean(),
  /** Why it is disabled, in plain words. */
  disabledReason: z.string().max(500).nullable(),
  approvedBy: z.string().max(200).nullable(),
  health: z.object({
    status: z.enum(['healthy', 'degraded', 'failing', 'never_run', 'disabled']),
    lastSuccessAt: UtcTimestamp.nullable(),
    lastAttemptAt: UtcTimestamp.nullable(),
    lastError: z.string().max(500).nullable(),
    consecutiveFailures: z.number().int().min(0),
  }),
});
export type AmieProvider = z.infer<typeof AmieProvider>;

// ── Research profile (per business) ───────────────────────────────────────

export const ResearchTopic = z.object({
  topicId: Id,
  area: ResearchArea,
  /** Plain search phrase sent to providers. Company-level words only. */
  query: z.string().min(2).max(200),
  /** Extra words that make a finding relevant to this topic. */
  keywords: z.array(z.string().min(2).max(60)).max(30),
  enabled: z.boolean(),
});
export type ResearchTopic = z.infer<typeof ResearchTopic>;

export const WatchedCompetitor = z.object({
  competitorId: Id,
  name: z.string().min(1).max(200),
  aliases: z.array(z.string().min(2).max(100)).max(10),
  website: z.string().url().nullable(),
  enabled: z.boolean(),
});
export type WatchedCompetitor = z.infer<typeof WatchedCompetitor>;

export const ResearchProfile = RecordEnvelope.extend({
  entity: z.literal('amie_research_profile'),
  profileId: Id,
  name: z.string().max(200),
  enabled: z.boolean(),
  competitors: z.array(WatchedCompetitor).max(50),
  topics: z.array(ResearchTopic).max(80),
  /** Technologies the business depends on (for vulnerability and pricing alerts). */
  dependencies: z.array(z.string().min(2).max(100)).max(100),
  /** Words that make anything off-topic for this business. */
  excludeTerms: z.array(z.string().min(2).max(60)).max(50),
  windowDays: z.number().int().min(1).max(30),
  schedule: z.object({
    dailyHourLocal: z.number().int().min(0).max(23),
    weeklyDay: z.enum(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']),
  }),
  alerts: z.object({ enabled: z.boolean(), maxPerDay: z.number().int().min(0).max(10), minScore: z.number().min(0).max(1) }),
  /** Spend limits for chargeable operations, in pence. Free providers still count compute. */
  budget: z.object({ dailyMinor: z.number().int().min(0), monthlyMinor: z.number().int().min(0) }),
  retentionDays: z.number().int().min(30).max(3650),
});
export type ResearchProfile = z.infer<typeof ResearchProfile>;

// ── Intelligence records (the Gemini interface) ───────────────────────────

export const IntelligenceObservation = z.object({
  observedAt: UtcTimestamp,
  providerId: Id,
  /** Engagement as reported by the source. Context only: never evidence of accuracy. */
  engagement: z.record(z.string().max(40), z.number()).nullable(),
});

export const IntelligenceRecord = RecordEnvelope.extend({
  entity: z.literal('amie_intelligence'),
  interfaceVersion: z.literal(AMIE_INTERFACE_VERSION),
  researchProfileId: Id,
  topicIds: z.array(Id).max(20),
  providerId: Id,
  /** Stable id of the underlying source item (canonical URL hash). */
  sourceItemId: Id,
  sourceUrl: z.string().url(),
  canonicalUrl: z.string().url(),
  publisher: z.string().max(200),
  title: z.string().max(500),
  /** Thumbnail the feed itself published for the item (https only). Shown as the publisher's own picture; never fetched by the service. */
  imageUrl: z.string().url().max(1000).nullable().optional(),
  /** A short excerpt the source's terms allow us to keep. Untrusted text. */
  excerpt: z.string().max(1000),
  area: ResearchArea,
  relatedEntities: z.array(z.string().max(200)).max(20),
  publishedAt: UtcTimestamp.nullable(),
  firstSeenAt: UtcTimestamp,
  lastSeenAt: UtcTimestamp,
  collectedAt: UtcTimestamp,
  observations: z.array(IntelligenceObservation).max(60),
  relevance: z.object({
    score: z.number().min(0).max(1),
    /** Each named factor's contribution, so the score can be checked. */
    factors: z.record(z.string().max(40), z.number()),
    method: z.string().max(60),
  }),
  credibility: z.object({ tier: CredibilityTier, signals: z.array(z.string().max(100)).max(10) }),
  claimType: ClaimType,
  filter: z.object({ status: z.enum(['accepted', 'downranked', 'rejected']), reasons: z.array(z.string().max(100)).max(10) }),
  contentHash: z.string().length(64),
  /** 64-bit SimHash of the title and excerpt, hex. Near duplicates differ in few bits. */
  simhash: z.string().regex(/^[0-9a-f]{16}$/),
  duplicateOf: Id.nullable(),
  clusterId: Id,
  objectiveIds: z.array(Id).max(20),
  usage: z.object({
    licence: z.string().max(300),
    attribution: z.string().max(300).nullable(),
    retentionUntil: UtcTimestamp,
    trainingAllowed: z.boolean(),
  }),
  untrusted: z.literal(true),
});
export type IntelligenceRecord = z.infer<typeof IntelligenceRecord>;

/** One real-world development, possibly reported by several independent sources. */
export const IntelligenceCluster = RecordEnvelope.extend({
  entity: z.literal('amie_cluster'),
  interfaceVersion: z.literal(AMIE_INTERFACE_VERSION),
  title: z.string().max(500),
  area: ResearchArea,
  topicIds: z.array(Id).max(20),
  relatedEntities: z.array(z.string().max(200)).max(20),
  intelligenceIds: z.array(Id).max(200),
  /** Distinct publishers reporting it. Repeat collection of one item never raises this. */
  independentSources: z.number().int().min(1),
  firstSeenAt: UtcTimestamp,
  lastSeenAt: UtcTimestamp,
  topScore: z.number().min(0).max(1),
});
export type IntelligenceCluster = z.infer<typeof IntelligenceCluster>;

export const ProviderRunResult = z.object({
  providerId: Id,
  status: z.enum(['succeeded', 'failed', 'skipped']),
  reason: z.string().max(500).nullable(),
  fetched: z.number().int().min(0),
  durationMs: z.number().int().min(0),
});

export const AmieRun = RecordEnvelope.extend({
  entity: z.literal('amie_run'),
  kind: z.enum(['daily', 'weekly', 'manual']),
  startedAt: UtcTimestamp,
  finishedAt: UtcTimestamp.nullable(),
  status: z.enum(['running', 'succeeded', 'partial', 'failed', 'skipped']),
  note: z.string().max(500).nullable(),
  providers: z.array(ProviderRunResult).max(100),
  counts: z.object({
    fetched: z.number().int().min(0),
    new: z.number().int().min(0),
    seenAgain: z.number().int().min(0),
    nearDuplicates: z.number().int().min(0),
    rejected: z.number().int().min(0),
    downranked: z.number().int().min(0),
    accepted: z.number().int().min(0),
    alerts: z.number().int().min(0),
  }),
  /** Estimated compute cost of the run in pence (free providers still use compute). */
  estimatedCostMinor: z.number().int().min(0),
  costBasis: z.string().max(300),
});
export type AmieRun = z.infer<typeof AmieRun>;

export const TrendRow = z.object({
  key: z.string().max(200),
  area: ResearchArea,
  label: z.string().max(300),
  /** New independent developments (clusters first seen) this week. */
  thisWeek: z.number().int().min(0),
  /** Average over the previous weeks that have data; null when there is no history. */
  previousAverage: z.number().min(0).nullable(),
  weeksOfHistory: z.number().int().min(0),
  direction: z.enum(['emerging', 'rising', 'steady', 'declining', 'new', 'insufficient_history']),
});

export const WeeklyTrends = RecordEnvelope.extend({
  entity: z.literal('amie_weekly_trends'),
  interfaceVersion: z.literal(AMIE_INTERFACE_VERSION),
  weekKey: PeriodKey,
  rows: z.array(TrendRow).max(200),
  recurringProblems: z.array(z.object({ label: z.string().max(300), clusterIds: z.array(Id).max(20) })).max(20),
});
export type WeeklyTrends = z.infer<typeof WeeklyTrends>;

export const AmieAlert = RecordEnvelope.extend({
  entity: z.literal('amie_alert'),
  kind: z.enum(['security_vulnerability', 'competitor_release', 'model_pricing', 'regulatory_change', 'open_source_discovery', 'commercial_opportunity']),
  title: z.string().max(300),
  clusterId: Id,
  intelligenceIds: z.array(Id).max(20),
  score: z.number().min(0).max(1),
  raisedAt: UtcTimestamp,
  status: z.enum(['new', 'delivered', 'dismissed']),
  deliveredAt: UtcTimestamp.nullable(),
});
export type AmieAlert = z.infer<typeof AmieAlert>;

/**
 * The learning chain: a finding linked to what the business did with it and
 * what happened. Written by people (Business Dev) or the platform; Gemini
 * reads it to learn from outcomes, never from popularity.
 */
export const IntelligenceLink = RecordEnvelope.extend({
  entity: z.literal('amie_link'),
  subject: z.object({ kind: z.enum(['intelligence', 'cluster']), id: Id }),
  target: z.object({
    kind: z.enum(['opportunity', 'risk', 'recommendation', 'decision', 'project', 'outcome', 'not_relevant']),
    id: Id.nullable(),
  }),
  note: z.string().max(1000).nullable(),
  /** Whether the finding proved useful, once known. */
  usefulness: z.enum(['useful', 'not_useful', 'unknown']),
  linkedBy: z.string().max(200),
});
export type IntelligenceLink = z.infer<typeof IntelligenceLink>;
