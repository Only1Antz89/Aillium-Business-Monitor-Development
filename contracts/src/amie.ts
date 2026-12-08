/**
 * Aillium Market Intelligence Engine (AMIE): external research records.
 *
 * OWNER: Claude (shared contract). Gemini consumes these through
 * `ctx.records` (read only) and must not write them. Changes go through
 * docs/handover/SHARED_CONTRACTS.md.
 *
 * AMIE collects public intelligence through replaceable research providers
 * (Last30Days is the first), normalises it, removes duplicates, scores it
 * deterministically and keeps permitted history beyond any provider's own
 * window. It never reasons strategically: that is Gemini's job.
 */
import { z } from 'zod';
import { Id, ImplementationRef, IsoDate, PeriodKey, RecordEnvelope, UtcTimestamp } from './common.js';

/** Version of the AMIE intelligence interface (bump on breaking change). */
export const AMIE_SCHEMA_VERSION = '1.0.0';

export const IntelligenceArea = z.enum(['competitor', 'technology', 'open_source', 'market', 'marketing', 'risk']);
export type IntelligenceArea = z.infer<typeof IntelligenceArea>;

/** What kind of statement the item makes. Assigned by deterministic cues; `unknown` when unclear. */
export const ClaimType = z.enum(['fact', 'reported_claim', 'opinion', 'speculation', 'prediction', 'unknown']);
export type ClaimType = z.infer<typeof ClaimType>;

export const CredibilityTier = z.enum(['official', 'primary', 'established_media', 'research', 'community', 'unknown']);
export type CredibilityTier = z.infer<typeof CredibilityTier>;

export const CommercialUse = z.enum(['permitted', 'permitted_with_attribution', 'restricted', 'prohibited', 'unclear']);
export type CommercialUse = z.infer<typeof CommercialUse>;

/** Relevance components, each 0..1. Popularity is deliberately not one of them. */
export const RelevanceComponents = z.object({
  business: z.number().min(0).max(1),
  objectives: z.number().min(0).max(1),
  industry: z.number().min(0).max(1),
  credibility: z.number().min(0).max(1),
  evidenceQuality: z.number().min(0).max(1),
  recency: z.number().min(0).max(1),
  novelty: z.number().min(0).max(1),
  impact: z.number().min(0).max(1),
  corroboration: z.number().min(0).max(1),
});
export type RelevanceComponents = z.infer<typeof RelevanceComponents>;

export const EngagementObservation = z.object({
  at: UtcTimestamp,
  providerId: Id,
  /** Raw counters as the provider reported them (points, comments, stars...). Display only. */
  counters: z.record(z.string().max(40), z.number()),
});

export const OpenSourceAssessment = z.object({
  repository: z.string().max(300),
  licence: z.string().max(100).nullable(),
  licenceCompatibility: z.enum(['compatible', 'review_required', 'incompatible', 'unknown']),
  lastPushedAt: UtcTimestamp.nullable(),
  maintenance: z.enum(['active', 'slowing', 'stale', 'unknown']),
  documentation: z.enum(['present', 'minimal', 'unknown']),
  securityPolicy: z.enum(['present', 'absent', 'unknown']),
  archived: z.boolean().nullable(),
  /** Existing Aillium capabilities this might duplicate (from the research profile). */
  possibleOverlap: z.array(z.string().max(200)).max(10),
  /** Needs a person: integration complexity, infrastructure and savings are never guessed. */
  humanReviewNotes: z.array(z.string().max(300)).max(10),
});
export type OpenSourceAssessment = z.infer<typeof OpenSourceAssessment>;

/** One deduplicated piece of external intelligence, versioned on change. */
export const MarketIntelligence = RecordEnvelope.extend({
  entity: z.literal('market_intelligence'),
  amieSchemaVersion: z.string().max(20),
  profileId: Id,
  /** Stable id of the item at its origin (e.g. `hackernews:4567`, or `url:<sha256 prefix>`). */
  sourceId: z.string().max(300),
  providerIds: z.array(Id).min(1).max(20),
  sourceUrl: z.string().url(),
  canonicalUrl: z.string().url(),
  urlHash: z.string().length(64),
  publisher: z.string().max(200),
  title: z.string().max(500),
  /** Short permitted excerpt (never full article text). Untrusted. */
  summary: z.string().max(1500),
  untrusted: z.literal(true),
  area: IntelligenceArea,
  topics: z.array(z.string().max(120)).max(20),
  relatedEntities: z
    .array(z.object({ kind: z.enum(['competitor', 'product', 'technology', 'organisation']), name: z.string().max(200), competitorId: Id.nullable() }))
    .max(20),
  publishedAt: UtcTimestamp.nullable(),
  collectedAt: UtcTimestamp,
  firstSeenAt: UtcTimestamp,
  lastSeenAt: UtcTimestamp,
  contentHash: z.string().length(64),
  /** 64-bit SimHash (hex) of the normalised title and excerpt, for near-duplicate detection. */
  simhash: z.string().regex(/^[0-9a-f]{16}$/),
  clusterId: Id,
  corroboration: z.object({ independentPublishers: z.number().int().min(1), publishers: z.array(z.string().max(200)).max(20) }),
  novelty: z.enum(['new', 'update', 'repeat']),
  credibility: z.object({ tier: CredibilityTier, signals: z.array(z.string().max(120)).max(10) }),
  claimType: ClaimType,
  quality: z.object({ spamScore: z.number().min(0).max(1), flags: z.array(z.string().max(80)).max(20) }),
  relevance: z.object({ score: z.number().min(0).max(1), components: RelevanceComponents, method: z.string().max(60) }),
  status: z.enum(['accepted', 'downranked', 'rejected']),
  materiality: z.enum(['low', 'medium', 'high']),
  alert: z.object({ raised: z.boolean(), reason: z.string().max(300).nullable(), raisedAt: UtcTimestamp.nullable() }),
  objectiveIds: z.array(Id).max(20),
  observations: z.array(EngagementObservation).max(60),
  openSource: OpenSourceAssessment.nullable(),
  usage: z.object({
    licence: z.string().max(300),
    attribution: z.string().max(300),
    retentionUntil: UtcTimestamp,
    commercialUse: CommercialUse,
    /** Third-party content is never used to train models. */
    trainingAllowed: z.literal(false),
  }),
  /** The external_evidence record that carries this item into the existing pipeline. */
  evidenceId: Id.nullable(),
  implementation: ImplementationRef,
});
export type MarketIntelligence = z.infer<typeof MarketIntelligence>;

/** A research provider (engine + source) and the rights to use what it returns. */
export const ResearchProvider = RecordEnvelope.extend({
  entity: z.literal('research_provider'),
  providerId: Id,
  engine: z.enum(['last30days', 'rss', 'arxiv', 'github_repos']),
  name: z.string().max(200),
  areas: z.array(IntelligenceArea).max(6),
  availability: z.enum(['available', 'requires_credentials', 'requires_tooling', 'not_relevant']),
  accessMethod: z.string().max(300),
  commercialUse: CommercialUse,
  usageNote: z.string().max(600),
  attribution: z.string().max(300),
  retention: z.object({ days: z.number().int().min(1).max(3650), excerptOnly: z.boolean() }),
  apiLimits: z.string().max(300),
  pricing: z.object({ model: z.enum(['free', 'free_tier', 'paid']), note: z.string().max(300) }),
  credentials: z.object({ required: z.boolean(), secretRef: z.string().regex(/^[a-z][a-z0-9-]{2,62}$/).nullable() }),
  enabled: z.boolean(),
  disabledReason: z.string().max(400).nullable(),
  health: z.enum(['ok', 'failing', 'unknown', 'disabled']),
  lastAttemptAt: UtcTimestamp.nullable(),
  lastSuccessAt: UtcTimestamp.nullable(),
  lastError: z.string().max(500).nullable(),
  pinned: z.object({ repository: z.string().max(200), commit: z.string().max(64) }).nullable(),
});
export type ResearchProvider = z.infer<typeof ResearchProvider>;

export const ResearchTopic = z.object({
  topicId: Id,
  area: IntelligenceArea,
  query: z.string().min(2).max(200),
  label: z.string().max(120),
});
export type ResearchTopic = z.infer<typeof ResearchTopic>;

export const ResearchFeed = z.object({
  url: z.string().url(),
  publisher: z.string().max(200),
  area: IntelligenceArea,
  topic: z.string().max(120),
  credibility: CredibilityTier,
});
export type ResearchFeed = z.infer<typeof ResearchFeed>;

/** What to research for one business. Nothing here is IntAillium-specific in the engine. */
export const ResearchProfile = RecordEnvelope.extend({
  entity: z.literal('research_profile'),
  profileId: Id,
  name: z.string().max(200),
  enabled: z.boolean(),
  topics: z.array(ResearchTopic).max(80),
  competitors: z
    .array(z.object({ name: z.string().max(200), aliases: z.array(z.string().max(200)).max(10), website: z.string().url().nullable(), feeds: z.array(z.string().url()).max(5) }))
    .max(50),
  feeds: z.array(ResearchFeed).max(80),
  /** Aillium capabilities already in place, used to spot duplicate open-source suggestions. */
  existingCapabilities: z.array(z.string().max(200)).max(100),
  /** Software Aillium depends on, used to spot material vulnerabilities and pricing changes. */
  dependencies: z.array(z.string().max(120)).max(100),
  limits: z.object({
    maxTopicsPerRun: z.number().int().min(1).max(80),
    maxItemsPerQuery: z.number().int().min(1).max(100),
    perQueryTimeoutSeconds: z.number().int().min(10).max(600),
    dailyBudgetMinor: z.number().int().min(0),
    monthlyBudgetMinor: z.number().int().min(0),
  }),
  retentionDays: z.number().int().min(30).max(3650),
  thresholds: z.object({ accept: z.number().min(0).max(1), downrank: z.number().min(0).max(1), alert: z.number().min(0).max(1) }),
  notifications: z.object({ alerts: z.boolean(), maxAlertsPerDay: z.number().int().min(0).max(20) }),
});
export type ResearchProfile = z.infer<typeof ResearchProfile>;

export const ProviderRunStats = z.object({
  providerId: Id,
  queries: z.number().int().min(0),
  returned: z.number().int().min(0),
  accepted: z.number().int().min(0),
  downranked: z.number().int().min(0),
  rejected: z.number().int().min(0),
  duplicates: z.number().int().min(0),
  nearDuplicates: z.number().int().min(0),
  errors: z.array(z.string().max(300)).max(20),
  durationMs: z.number().int().min(0),
});

/** One AMIE execution (daily collection or weekly trends). */
export const ResearchRun = RecordEnvelope.extend({
  entity: z.literal('research_run'),
  runId: Id,
  profileId: Id,
  mode: z.enum(['daily', 'weekly', 'manual']),
  status: z.enum(['running', 'succeeded', 'partial', 'failed', 'skipped']),
  startedAt: UtcTimestamp,
  finishedAt: UtcTimestamp.nullable(),
  providers: z.array(ProviderRunStats).max(30),
  totals: z.object({ returned: z.number().int(), newItems: z.number().int(), updatedItems: z.number().int(), alerts: z.number().int() }),
  /** Chargeable spend for this run. AMIE uses free providers, so normally 0; infrastructure is billed by Google separately. */
  externalSpendMinor: z.number().int().min(0),
  notes: z.array(z.string().max(300)).max(20),
});
export type ResearchRun = z.infer<typeof ResearchRun>;

/** Weekly comparison prepared for downstream analysis (no reasoning, counts only). */
export const IntelligenceTrend = RecordEnvelope.extend({
  entity: z.literal('intelligence_trend'),
  weekKey: PeriodKey,
  profileId: Id,
  terms: z
    .array(z.object({ term: z.string().max(120), area: IntelligenceArea, thisWeek: z.number().int(), previousWeek: z.number().int(), fourWeekAverage: z.number(), direction: z.enum(['emerging', 'rising', 'steady', 'declining']), clusterIds: z.array(Id).max(10) }))
    .max(60),
  competitorActivity: z.array(z.object({ name: z.string().max(200), thisWeek: z.number().int(), previousWeek: z.number().int() })).max(50),
  recurringProblems: z.array(z.object({ term: z.string().max(120), mentions: z.number().int(), weeksSeen: z.number().int(), clusterIds: z.array(Id).max(10) })).max(30),
  byArea: z.array(z.object({ area: IntelligenceArea, accepted: z.number().int(), previousWeek: z.number().int() })).max(6),
  /** Weeks of history actually available; comparisons beyond it are not made. */
  historyWeeksAvailable: z.number().int().min(0),
});
export type IntelligenceTrend = z.infer<typeof IntelligenceTrend>;

/** Feedback loop: what an intelligence item led to, so learning uses real outcomes. */
export const IntelligenceLink = RecordEnvelope.extend({
  entity: z.literal('intelligence_link'),
  intelligenceId: Id,
  kind: z.enum(['opportunity', 'risk', 'recommendation', 'decision', 'project', 'outcome', 'usefulness']),
  refId: Id.nullable(),
  note: z.string().max(1000).nullable(),
  useful: z.boolean().nullable(),
  linkedBy: z.string().max(200),
  linkedOn: IsoDate,
});
export type IntelligenceLink = z.infer<typeof IntelligenceLink>;
