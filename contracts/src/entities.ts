/**
 * The 28 logical ABMD entities (brief section 14).
 *
 * OWNER: Claude (shared contract). Gemini writes several of these entities
 * (marked GEMINI-WRITES) through the worker interfaces, but never changes the
 * shapes without the coordination step in docs/handover/SHARED_CONTRACTS.md.
 *
 * Every entity is an append-only revision stream: a change is a new revision
 * with `supersedesRevision` and `changeReason`. Nothing is updated in place.
 */
import { z } from 'zod';
import {
  DataOrigin,
  EvidenceRef,
  Id,
  ImplementationRef,
  IsoDate,
  PeriodKey,
  RecordEnvelope,
  ReportingPeriod,
  TenantId,
  UtcTimestamp,
} from './common.js';
import { AmieAlert, AmieProvider, AmieRun, IntelligenceCluster, IntelligenceLink, IntelligenceRecord, ResearchProfile, WeeklyTrends } from './amie.js';

// ── Business Intelligence Profile (section 8) ──────────────────────────────

/** A profile field is configured, explicitly missing, or not applicable. Never invented. */
export const ProfileFieldStatus = z.enum(['configured', 'missing', 'not_applicable']);
export function profileField<T extends z.ZodTypeAny>(value: T) {
  return z.object({
    status: ProfileFieldStatus,
    value: value.nullable(),
    /** Who supplied it: an authorised person, or an AilliumOS record. */
    source: z.enum(['authorised_user', 'ailliumos_record', 'unset']),
    updatedAt: UtcTimestamp.nullable(),
    updatedBy: z.string().max(200).nullable(),
  });
}

export const BusinessMaturity = z.enum([
  'pre_launch',
  'early_validation',
  'pilot_stage',
  'early_commercialisation',
  'growth',
  'established_business',
]);

export const RiskTolerance = z.enum(['low', 'moderate', 'high']);

export const BusinessProfile = RecordEnvelope.extend({
  entity: z.literal('business_profile'),
  businessId: Id,
  businessName: profileField(z.string().max(200)),
  industry: profileField(z.string().max(200)),
  sector: profileField(z.string().max(200)),
  productsAndServices: profileField(z.array(z.object({ name: z.string().max(200), description: z.string().max(2000).nullable() })).max(100)),
  businessModel: profileField(z.string().max(2000)),
  maturity: profileField(BusinessMaturity),
  geographicMarkets: profileField(z.array(z.string().max(100)).max(100)),
  targetCustomerProfiles: profileField(z.array(z.object({ name: z.string().max(200), description: z.string().max(2000) })).max(50)),
  shortTermObjectiveIds: profileField(z.array(Id).max(100)),
  longTermObjectiveIds: profileField(z.array(Id).max(100)),
  financialConstraints: profileField(z.string().max(4000)),
  operationalConstraints: profileField(z.string().max(4000)),
  brand: profileField(z.object({ names: z.array(z.string().max(200)).max(20), websites: z.array(z.string().url()).max(20), description: z.string().max(2000).nullable() })),
  competitorWatchlistIds: profileField(z.array(Id).max(200)),
  regulatoryEnvironment: profileField(z.array(z.string().max(500)).max(100)),
  availableResources: profileField(z.string().max(4000)),
  riskTolerance: profileField(RiskTolerance),
  strategicPriorities: profileField(z.array(z.string().max(500)).max(50)),
});
export type BusinessProfile = z.infer<typeof BusinessProfile>;

// ── Business objectives (section 9) ────────────────────────────────────────

export const ObjectiveStatus = z.enum(['draft', 'active', 'on_hold', 'achieved', 'missed', 'cancelled']);
export const Priority = z.enum(['critical', 'high', 'medium', 'low']);
export const ReviewFrequency = z.enum(['weekly', 'fortnightly', 'monthly', 'quarterly']);

/**
 * The business's own Company Knowledge from AilliumOS (company-level text
 * only: what it does, products, customers, brand, key facts). Never emails,
 * conversations, staff or customer records. One versioned record per
 * business; a new revision only when Core's content hash changes.
 */
export const CompanyKnowledge = RecordEnvelope.extend({
  entity: z.literal('company_knowledge'),
  businessId: Id,
  sourceRevision: z.string().min(8).max(128),
  businessName: z.string().max(200),
  sections: z.object({
    overview: z.string().max(12000),
    productsAndServices: z.string().max(12000),
    customers: z.string().max(12000),
    brandAndVoice: z.string().max(12000),
    keyFacts: z.string().max(12000),
  }),
  updatedInAilliumOsAt: UtcTimestamp.nullable(),
});
export type CompanyKnowledge = z.infer<typeof CompanyKnowledge>;

export const BusinessObjective = RecordEnvelope.extend({
  entity: z.literal('business_objective'),
  title: z.string().min(1).max(300),
  description: z.string().max(4000).nullable(),
  horizon: z.enum(['short_term', 'long_term']),
  responsibleDepartmentId: Id.nullable(),
  responsibleOwnerUserId: Id.nullable(),
  startDate: IsoDate.nullable(),
  targetDate: IsoDate.nullable(),
  kpiTargets: z.array(z.object({ kpiId: Id, targetValue: z.number(), unit: z.string().max(40), byDate: IsoDate.nullable() })).max(20),
  priority: Priority,
  status: ObjectiveStatus,
  /** Progress is measured from KPI observations or the linked Project, never estimated. */
  progress: z.object({
    percent: z.number().min(0).max(100).nullable(),
    basis: z.enum(['kpi_observation', 'ailliumos_project', 'not_measured']),
    asOf: UtcTimestamp.nullable(),
  }),
  dependencies: z.array(Id).max(50),
  reviewFrequency: ReviewFrequency,
  /** Linked AilliumOS Project (Projects app). Objectives do not replace Projects. */
  ailliumProjectId: z.string().max(100).nullable(),
  /** Only approved objectives reach the intelligence engine. */
  approval: z.object({ approved: z.boolean(), approvedBy: z.string().max(200).nullable(), approvedAt: UtcTimestamp.nullable() }),
});
export type BusinessObjective = z.infer<typeof BusinessObjective>;

// ── Department registry (sections 12, 14) ──────────────────────────────────

export const DepartmentRegistryEntry = RecordEnvelope.extend({
  entity: z.literal('department'),
  /** AilliumOS Department.id: the stable key. Names are display only. */
  departmentId: z.string().max(100),
  displayName: z.string().max(200),
  status: z.enum(['active', 'archived']),
  canonicalKey: z.string().max(100).nullable(),
  supervision: z.enum(['autonomous', 'human_supervised', 'human_led']),
  activeAgentIds: z.array(z.string().max(100)).max(50),
  participation: z.object({ enabled: z.boolean(), submissionRequired: z.boolean() }),
  syncedAt: UtcTimestamp,
});
export type DepartmentRegistryEntry = z.infer<typeof DepartmentRegistryEntry>;

// ── KPI registry (section 10) ──────────────────────────────────────────────

export const KpiUnit = z.enum(['count', 'ratio', 'gbp_minor', 'percent']);
export const KpiCalculation = z.discriminatedUnion('type', [
  z.object({ type: z.literal('count'), rule: Id, params: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('ratio'), rule: Id, params: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('sum'), rule: Id, params: z.record(z.string(), z.unknown()) }),
  z.object({
    type: z.literal('cohort_ratio'),
    rule: Id,
    params: z.record(z.string(), z.unknown()),
    /** A cohort counts in the final rate only once it has matured. */
    maturityDays: z.number().int().min(1).max(365),
  }),
]);

export const KpiDefinition = RecordEnvelope.extend({
  entity: z.literal('kpi_definition'),
  kpiId: Id,
  /** Definition version. Observations name the version they were calculated with. */
  definitionVersion: z.number().int().min(1),
  name: z.string().max(200),
  description: z.string().max(4000),
  unit: KpiUnit,
  direction: z.enum(['higher_is_better', 'lower_is_better', 'target_band']),
  calculation: KpiCalculation,
  ownerDepartmentIds: z.array(z.string().max(100)).max(20),
  sourceSystems: z.array(z.string().max(100)).min(1).max(20),
  granularities: z.array(z.enum(['day', 'week', 'month'])).min(1),
  freshnessSlaHours: z.number().int().min(1).max(24 * 62),
  /** Percent change is shown only where it means something. */
  percentChangeMeaningful: z.boolean(),
  status: z.enum(['active', 'retired']),
  effectiveFrom: UtcTimestamp,
  approvedBy: z.string().max(200).nullable(),
});
export type KpiDefinition = z.infer<typeof KpiDefinition>;

/**
 * How a value stands. `missing` is never zero; a reported value of 0 is
 * `reported` with value 0.
 */
export const ValueStatus = z.enum(['reported', 'missing', 'not_applicable', 'insufficient_evidence']);
export const VerificationStatus = z.enum(['verified', 'provisional', 'unverified']);
export const Freshness = z.enum(['fresh', 'stale', 'unknown']);
/** The single state the UI shows (brief 10, "Distinguish"). */
export const DataQualityStatus = z.enum(['missing', 'zero', 'stale', 'provisional', 'verified', 'not_applicable', 'insufficient_evidence']);
export type DataQualityStatus = z.infer<typeof DataQualityStatus>;

export const KpiObservation = RecordEnvelope.extend({
  entity: z.literal('kpi_observation'),
  /** Stable observation id (deterministic from tenant, kpi, period, department, source scope). */
  observationId: Id,
  departmentId: z.string().max(100).nullable(),
  kpiId: Id,
  definitionVersion: z.number().int().min(1),
  period: ReportingPeriod,
  valueStatus: ValueStatus,
  value: z.number().nullable(),
  unit: KpiUnit,
  numerator: z.number().nullable(),
  denominator: z.number().nullable(),
  target: z.number().nullable(),
  sourceSystem: z.string().max(100),
  sourceReference: z.string().max(500),
  coverage: z.object({ ratio: z.number().min(0).max(1).nullable(), note: z.string().max(500).nullable() }),
  cohort: z
    .object({ cohortKey: z.string().max(100), matured: z.boolean(), maturesAt: UtcTimestamp })
    .nullable(),
  verificationStatus: VerificationStatus,
  eventTimestamp: UtcTimestamp,
  availabilityTimestamp: UtcTimestamp,
  ingestionTimestamp: UtcTimestamp,
  freshness: Freshness,
  dataQualityStatus: DataQualityStatus,
  /** Caller's idempotency key for this exact submission. */
  idempotencyKey: z.string().max(200),
  payloadHash: z.string().length(64),
});
export type KpiObservation = z.infer<typeof KpiObservation>;

// ── Department monthly submissions (section 12) ────────────────────────────

export const SubmissionStatus = z.enum([
  'awaiting_submission',
  'submitted',
  'incomplete',
  'late',
  'verified',
  'requires_clarification',
  'unavailable',
]);
export type SubmissionStatus = z.infer<typeof SubmissionStatus>;

/** Facts come from records; commentary is labelled as such. */
export const SubmissionItem = z.object({
  text: z.string().min(1).max(2000),
  kind: z.enum(['verified_fact', 'agent_commentary', 'human_commentary']),
  evidence: z.array(EvidenceRef).max(20),
});

export const DepartmentSummary = RecordEnvelope.extend({
  entity: z.literal('department_summary'),
  departmentId: z.string().max(100),
  period: PeriodKey,
  status: SubmissionStatus,
  deadlineAt: UtcTimestamp,
  graceEndsAt: UtcTimestamp,
  submittedAt: UtcTimestamp.nullable(),
  submittedBy: z.object({ type: z.enum(['agent', 'human', 'system']), id: z.string().max(200) }).nullable(),
  objectives: z.array(SubmissionItem).max(50),
  kpiPerformance: z.array(z.object({ kpiId: Id, observationId: Id.nullable(), statement: SubmissionItem })).max(50),
  achievements: z.array(SubmissionItem).max(50),
  missedTargets: z.array(SubmissionItem).max(50),
  challenges: z.array(SubmissionItem).max(50),
  risks: z.array(SubmissionItem).max(50),
  opportunities: z.array(SubmissionItem).max(50),
  resourceConstraints: z.array(SubmissionItem).max(50),
  dependencies: z.array(SubmissionItem).max(50),
  suggestedImprovements: z.array(SubmissionItem).max(50),
  supportingEvidence: z.array(EvidenceRef).max(100),
  previousRecommendationOutcomes: z.array(SubmissionItem).max(50),
  verifiedBy: z.string().max(200).nullable(),
  clarificationRequest: z.string().max(2000).nullable(),
  unavailableReason: z.string().max(500).nullable(),
});
export type DepartmentSummary = z.infer<typeof DepartmentSummary>;

/**
 * A department's working log for one day, written as the month goes (by
 * Core from activity, by the department agent, or by a person). The monthly
 * summary is previewed and, if nobody submits, compiled from these notes, so
 * nobody has to recall the whole month at the end. Aggregates and opaque ids
 * only: no names, emails or conversation text.
 */
export const DepartmentNote = RecordEnvelope.extend({
  entity: z.literal('department_note'),
  departmentId: z.string().max(100),
  period: PeriodKey,
  noteDate: IsoDate,
  weekKey: PeriodKey,
  source: z.enum(['activity', 'agent', 'human']),
  author: z.object({ type: z.enum(['agent', 'human', 'system']), id: z.string().max(200) }),
  workDone: z.array(SubmissionItem).max(50),
  objectives: z.array(SubmissionItem).max(50),
  achievements: z.array(SubmissionItem).max(50),
  missedTargets: z.array(SubmissionItem).max(50),
  challenges: z.array(SubmissionItem).max(50),
  risks: z.array(SubmissionItem).max(50),
  opportunities: z.array(SubmissionItem).max(50),
  resourceConstraints: z.array(SubmissionItem).max(50),
  dependencies: z.array(SubmissionItem).max(50),
  suggestedImprovements: z.array(SubmissionItem).max(50),
  /** Counters Core calculated for the day (tasks completed, requests handled...). */
  activity: z.record(z.string().regex(/^[a-z][a-zA-Z0-9]{1,39}$/), z.number().int().min(0)),
});
export type DepartmentNote = z.infer<typeof DepartmentNote>;

// ── External intelligence registry (section 13) ────────────────────────────

export const SourceCategory = z.enum([
  'search_console',
  'official_statistics',
  'competitor_public',
  'government_publication',
  'central_bank',
  'economic_dataset',
  'legislation_feed',
  'news',
  'brand_mentions',
  'social_listening',
  'consumer_trends',
  'industry_reports',
  'market_data',
]);

export const SourceRegistryEntry = RecordEnvelope.extend({
  entity: z.literal('source'),
  sourceId: Id,
  category: SourceCategory,
  publisher: z.string().max(200),
  endpoint: z.string().url().nullable(),
  /** Secret Manager secret name. Never a value. */
  authSecretRef: z.string().regex(/^[a-z][a-z0-9-]{2,62}$/).nullable(),
  collectionFrequency: z.enum(['hourly', 'daily', 'weekly', 'monthly', 'on_demand']),
  expectedPublicationFrequency: z.string().max(100),
  geographicCoverage: z.array(z.string().max(50)).max(50),
  industryRelevance: z.array(z.string().max(100)).max(50),
  licensing: z.object({ terms: z.string().max(1000), restrictions: z.array(z.string().max(300)).max(20), approvedForUse: z.boolean() }),
  retention: z.object({ days: z.number().int().min(1).max(3650), snapshotAllowed: z.boolean() }),
  rateLimit: z.object({ requestsPerMinute: z.number().int().min(1), dailyQuota: z.number().int().min(1).nullable() }),
  lifecycle: z.enum(['initial', 'future']),
  status: z.enum(['not_connected', 'awaiting_authorisation', 'active', 'paused', 'failing', 'retired']),
  lastSuccessfulRefreshAt: UtcTimestamp.nullable(),
  lastAttemptAt: UtcTimestamp.nullable(),
  lastError: z.string().max(1000).nullable(),
});
export type SourceRegistryEntry = z.infer<typeof SourceRegistryEntry>;

/** External content is untrusted data. It can never grant permissions. */
export const ExternalEvidence = RecordEnvelope.extend({
  entity: z.literal('external_evidence'),
  sourceId: Id,
  category: SourceCategory,
  title: z.string().max(500),
  url: z.string().url().nullable(),
  publishedAt: UtcTimestamp.nullable(),
  retrievedAt: UtcTimestamp,
  contentUri: z.string().max(1000).nullable(),
  contentHash: z.string().length(64).nullable(),
  untrusted: z.literal(true),
  licence: z.string().max(300),
  retentionUntil: UtcTimestamp,
  classification: z
    .object({ labels: z.array(z.string().max(100)).max(20), relevance: z.number().min(0).max(1), summary: z.string().max(2000) })
    .nullable(),
  implementation: ImplementationRef,
});
export type ExternalEvidence = z.infer<typeof ExternalEvidence>;

export const CompetitorRegistryEntry = RecordEnvelope.extend({
  entity: z.literal('competitor'),
  competitorId: Id,
  name: z.string().max(200),
  website: z.string().url().nullable(),
  aliases: z.array(z.string().max(200)).max(20),
  approvedSourceIds: z.array(Id).max(50),
  status: z.enum(['watching', 'archived']),
  notes: z.string().max(2000).nullable(),
  addedBy: z.string().max(200),
});
export type CompetitorRegistryEntry = z.infer<typeof CompetitorRegistryEntry>;

const GeminiOutput = { implementation: ImplementationRef, evidence: z.array(EvidenceRef).max(50) };

export const CompetitorEvent = RecordEnvelope.extend({
  entity: z.literal('competitor_event'),
  competitorId: Id,
  eventType: z.enum(['product_announcement', 'pricing_change', 'funding', 'partnership', 'hiring', 'leadership', 'market_entry', 'other']),
  summary: z.string().max(2000),
  occurredAt: UtcTimestamp.nullable(),
  materiality: z.enum(['low', 'medium', 'high']),
  ...GeminiOutput,
});

export const BrandObservation = RecordEnvelope.extend({
  entity: z.literal('brand_observation'),
  sourceId: Id,
  metric: z.enum(['search_impressions', 'search_clicks', 'branded_search_queries', 'average_search_position', 'brand_mentions']),
  period: ReportingPeriod,
  valueStatus: ValueStatus,
  value: z.number().nullable(),
  dimension: z.object({ kind: z.enum(['total', 'query', 'page', 'country']), value: z.string().max(500).nullable() }),
  ...GeminiOutput,
});

export const MarketSignal = RecordEnvelope.extend({
  entity: z.literal('market_signal'),
  category: z.enum(['economic', 'government', 'regulatory', 'consumer', 'industry', 'seasonal', 'opportunity']),
  title: z.string().max(300),
  summary: z.string().max(4000),
  relevance: z.number().min(0).max(1),
  region: z.string().max(50),
  observedAt: UtcTimestamp,
  ...GeminiOutput,
});

/**
 * The weekly "what you need to know" briefing: a handful of external items
 * picked for this business from collected evidence, each with a plain line
 * on why it matters. Every item links to its public source.
 */
export const NewsBriefing = RecordEnvelope.extend({
  entity: z.literal('news_briefing'),
  weekKey: PeriodKey,
  headline: z.string().max(300).nullable(),
  items: z
    .array(
      z.object({
        title: z.string().max(300),
        url: z.string().url(),
        publisher: z.string().max(200),
        publishedAt: UtcTimestamp.nullable(),
        category: z.string().max(60),
        whyItMatters: z.string().max(600),
        evidenceId: Id.nullable(),
      }),
    )
    .max(15),
  ...GeminiOutput,
});
export type NewsBriefing = z.infer<typeof NewsBriefing>;

const RiskOrOpportunity = {
  title: z.string().max(300),
  description: z.string().max(4000),
  category: z.string().max(100),
  likelihood: z.enum(['low', 'medium', 'high']).nullable(),
  impact: z.enum(['low', 'medium', 'high']).nullable(),
  horizon: z.enum(['this_month', 'next_month', 'quarter', 'year']),
  status: z.enum(['open', 'monitoring', 'closed']),
  detectedAt: UtcTimestamp,
  ...GeminiOutput,
};
export const BusinessRisk = RecordEnvelope.extend({ entity: z.literal('business_risk'), ...RiskOrOpportunity });
export const BusinessOpportunity = RecordEnvelope.extend({ entity: z.literal('business_opportunity'), ...RiskOrOpportunity });

// ── Forecasting (GEMINI-WRITES) ────────────────────────────────────────────

export const DataSufficiency = z.enum(['sufficient', 'limited', 'insufficient']);

export const ForecastRun = RecordEnvelope.extend({
  entity: z.literal('forecast_run'),
  runId: Id,
  pipelineRunId: Id,
  kpiIds: z.array(Id).max(50),
  horizonPeriods: z.number().int().min(1).max(24),
  granularity: z.enum(['day', 'week', 'month']),
  dataCutoffAt: UtcTimestamp,
  modelVersionId: Id.nullable(),
  status: z.enum(['running', 'completed', 'failed', 'insufficient_data']),
  dataSufficiency: DataSufficiency,
  startedAt: UtcTimestamp,
  completedAt: UtcTimestamp.nullable(),
  implementation: ImplementationRef,
});

export const ForecastPrediction = RecordEnvelope.extend({
  entity: z.literal('forecast_prediction'),
  runId: Id,
  kpiId: Id,
  period: ReportingPeriod,
  pointEstimate: z.number(),
  lower: z.number(),
  upper: z.number(),
  intervalLevel: z.number().gt(0).lt(1),
  modelType: z.string().max(100),
  implementation: ImplementationRef,
});

export const ForecastEvaluation = RecordEnvelope.extend({
  entity: z.literal('forecast_evaluation'),
  modelVersionId: Id,
  kpiId: Id,
  metric: z.enum(['mape', 'smape', 'mase', 'rmse', 'interval_coverage']),
  value: z.number(),
  backtestWindow: z.object({ from: UtcTimestamp, to: UtcTimestamp, folds: z.number().int().min(1) }),
  implementation: ImplementationRef,
});

export const ForecastModelVersion = RecordEnvelope.extend({
  entity: z.literal('forecast_model_version'),
  modelVersionId: Id,
  modelType: z.string().max(100),
  bqmlModel: z.string().max(300).nullable(),
  params: z.record(z.string(), z.unknown()),
  trainedAt: UtcTimestamp,
  dataCutoffAt: UtcTimestamp,
  role: z.enum(['baseline', 'challenger', 'champion', 'retired']),
  implementation: ImplementationRef,
});

// ── Monthly evidence pack and report ───────────────────────────────────────

export const EvidenceManifestItem = z.object({ entity: z.string().max(60), id: Id, revision: z.number().int().min(1) });

export const MonthlyEvidencePack = RecordEnvelope.extend({
  entity: z.literal('monthly_evidence_pack'),
  evidencePackId: Id,
  pipelineRunId: Id,
  period: PeriodKey,
  dataCutoffAt: UtcTimestamp,
  manifest: z.array(EvidenceManifestItem).max(20000),
  contentUri: z.string().max(1000),
  /** sha256 over the canonical JSON of the frozen pack. */
  contentHash: z.string().length(64),
  status: z.enum(['frozen', 'superseded']),
  implementation: ImplementationRef,
});
export type MonthlyEvidencePack = z.infer<typeof MonthlyEvidencePack>;

export const ReportClaim = z.object({
  text: z.string().min(1).max(4000),
  evidence: z.array(EvidenceRef).min(1).max(50),
});

export const RecommendationAction = z.enum(['continue', 'change', 'test', 'stop']);

export const ReportContent = z.object({
  title: z.string().max(300),
  executiveSummary: z.string().max(8000),
  performance: z.array(ReportClaim).max(100),
  whatIsWorking: z.array(ReportClaim).max(50),
  whatIsNotWorking: z.array(ReportClaim).max(50),
  competitorComparison: z.array(ReportClaim).max(50),
  threats: z.array(ReportClaim).max(50),
  opportunities: z.array(ReportClaim).max(50),
  nextMonthOutlook: z.array(ReportClaim).max(50),
  adaptations: z.array(ReportClaim).max(50),
  newMarkets: z.array(ReportClaim).max(20),
  strategicChanges: z.array(ReportClaim).max(20),
  previousRecommendationReview: z.array(ReportClaim).max(50),
  recommendationIds: z.array(Id).max(50),
  dataLimitations: z.array(z.string().max(1000)).max(50),
});
export type ReportContent = z.infer<typeof ReportContent>;

export const ReportStatus = z.enum(['draft', 'awaiting_verification', 'needs_correction', 'verified', 'published', 'rejected', 'superseded']);

export const MonthlyReport = RecordEnvelope.extend({
  entity: z.literal('monthly_report'),
  reportId: Id,
  /** Report version; each correction is a new version and must be re-verified. */
  reportVersion: z.number().int().min(1),
  pipelineRunId: Id,
  period: PeriodKey,
  evidencePackId: Id,
  evidencePackHash: z.string().length(64),
  /** sha256 of the canonical JSON of `content`. Verification binds to it. */
  contentHash: z.string().length(64),
  content: ReportContent,
  status: ReportStatus,
  correctionAttempt: z.number().int().min(0).max(1),
  generatedAt: UtcTimestamp,
  model: z.object({ provider: z.string(), modelId: z.string(), region: z.string(), reasoningEffort: z.string().nullable() }).nullable(),
  implementation: ImplementationRef,
});
export type MonthlyReport = z.infer<typeof MonthlyReport>;

export const VerificationOutcome = z.enum(['ready', 'needs_correction', 'cannot_verify']);

export const ReportVerification = RecordEnvelope.extend({
  entity: z.literal('report_verification'),
  verificationId: Id,
  reportId: Id,
  reportVersion: z.number().int().min(1),
  reportContentHash: z.string().length(64),
  evidencePackId: Id,
  evidencePackHash: z.string().length(64),
  verifiedAt: UtcTimestamp,
  /** structural = Claude's publication gate; analytical = Gemini's semantic checks. */
  layer: z.enum(['structural', 'analytical']),
  outcome: VerificationOutcome,
  validationFailures: z.array(z.object({ path: z.string().max(300), message: z.string().max(1000) })).max(200),
  unsupportedClaims: z.array(z.object({ path: z.string().max(300), claim: z.string().max(2000), reason: z.string().max(1000) })).max(200),
  missingEvidence: z.array(z.object({ path: z.string().max(300), reference: z.string().max(300) })).max(200),
  contradictions: z.array(z.object({ path: z.string().max(300), detail: z.string().max(2000), evidence: z.array(EvidenceRef).max(20) })).max(200),
  correctionRequirements: z.array(z.string().max(2000)).max(100),
  implementation: ImplementationRef,
});
export type ReportVerification = z.infer<typeof ReportVerification>;

// ── Recommendations and outcomes (section 20) ──────────────────────────────

export const RecommendationStatus = z.enum([
  'proposed',
  'accepted',
  'rejected',
  'scheduled',
  'in_progress',
  'implemented',
  'under_review',
  'successful',
  'partially_successful',
  'unsuccessful',
  'inconclusive',
  'superseded',
]);
export type RecommendationStatus = z.infer<typeof RecommendationStatus>;

export const StrategicRecommendation = RecordEnvelope.extend({
  entity: z.literal('strategic_recommendation'),
  recommendationId: Id,
  reportId: Id,
  reportVersion: z.number().int().min(1),
  action: RecommendationAction,
  priority: Priority,
  title: z.string().max(300),
  rationale: z.string().max(4000),
  objectiveId: Id.nullable(),
  evidence: z.array(EvidenceRef).max(50),
  proposedOwner: z.string().max(200).nullable(),
  assignedOwnerUserId: z.string().max(100).nullable(),
  expectedOutcome: z.string().max(2000),
  successMetric: z.object({ kpiId: Id.nullable(), description: z.string().max(1000), target: z.number().nullable() }),
  baseline: z.object({ value: z.number().nullable(), observationId: Id.nullable(), note: z.string().max(500).nullable() }),
  reviewDate: IsoDate.nullable(),
  status: RecommendationStatus,
  /** Set only when an authorised person explicitly created linked work. */
  linkedWork: z.object({ kind: z.enum(['project', 'todo']), id: z.string().max(100), createdBy: z.string().max(200) }).nullable(),
  implementation: ImplementationRef,
});
export type StrategicRecommendation = z.infer<typeof StrategicRecommendation>;

export const RecommendationOutcome = RecordEnvelope.extend({
  entity: z.literal('recommendation_outcome'),
  outcomeId: Id,
  recommendationId: Id,
  statusAfter: RecommendationStatus,
  implemented: z.enum(['yes', 'no', 'partly', 'unknown']),
  useful: z.enum(['yes', 'no', 'partly', 'unknown']),
  actualOutcome: z.string().max(4000).nullable(),
  userFeedback: z.string().max(4000).nullable(),
  outcomeEvidence: z.array(EvidenceRef).max(50),
  recordedByUserId: z.string().max(100),
  /** The monthly cycle this outcome becomes available to. */
  availableFromPeriod: PeriodKey,
});
export type RecommendationOutcome = z.infer<typeof RecommendationOutcome>;

export const BusinessLearningRecord = RecordEnvelope.extend({
  entity: z.literal('business_learning_record'),
  subject: z.string().max(300),
  lesson: z.string().max(4000),
  confidence: z.number().min(0).max(1),
  sourceRecommendationIds: z.array(Id).max(50),
  ...GeminiOutput,
});

// ── Operations ─────────────────────────────────────────────────────────────

export const StepStatus = z.enum(['pending', 'running', 'succeeded', 'failed', 'skipped', 'blocked', 'cancelled']);

export const PipelineRun = RecordEnvelope.extend({
  entity: z.literal('pipeline_run'),
  runId: Id,
  kind: z.enum(['daily_cycle', 'month_close']),
  period: PeriodKey,
  status: z.enum(['running', 'waiting', 'succeeded', 'failed', 'blocked', 'cancelled', 'paused']),
  steps: z.array(
    z.object({
      name: z.string().max(100),
      status: StepStatus,
      attempts: z.number().int().min(0),
      startedAt: UtcTimestamp.nullable(),
      finishedAt: UtcTimestamp.nullable(),
      outputRef: z.string().max(300).nullable(),
      error: z.string().max(2000).nullable(),
      implementation: ImplementationRef.nullable(),
    }),
  ),
  dataCutoffAt: UtcTimestamp.nullable(),
  startedAt: UtcTimestamp,
  finishedAt: UtcTimestamp.nullable(),
});
export type PipelineRun = z.infer<typeof PipelineRun>;

export const ModelUsageLedgerEntry = RecordEnvelope.extend({
  entity: z.literal('model_usage'),
  reservationId: Id,
  idempotencyKey: z.string().max(300),
  purpose: z.string().max(100),
  provider: z.string().max(60),
  modelId: z.string().max(100),
  region: z.string().max(60),
  status: z.enum(['reserved', 'committed', 'released', 'ambiguous', 'reconciled']),
  estimatedCostMinor: z.number().int().min(0),
  actualCostMinor: z.number().int().min(0).nullable(),
  inputTokens: z.number().int().min(0).nullable(),
  outputTokens: z.number().int().min(0).nullable(),
  budgetMonth: z.string().regex(/^\d{4}-\d{2}$/),
});
export type ModelUsageLedgerEntry = z.infer<typeof ModelUsageLedgerEntry>;

export const ReportPublicationState = RecordEnvelope.extend({
  entity: z.literal('report_publication'),
  reportId: Id,
  reportVersion: z.number().int().min(1),
  state: z.enum(['published', 'withdrawn']),
  publishedAt: UtcTimestamp,
  /** Deterministic event id: one report-ready event per report version. */
  eventId: Id,
  eventDeliveredAt: UtcTimestamp.nullable(),
});
export type ReportPublicationState = z.infer<typeof ReportPublicationState>;

export const AuditEvent = z.object({
  entity: z.literal('audit_event'),
  tenantId: TenantId.nullable(),
  id: Id,
  occurredAt: UtcTimestamp,
  actor: z.object({ type: z.enum(['user', 'service', 'agent', 'scheduler', 'worker']), id: z.string().max(200) }),
  action: z.string().max(100),
  resource: z.object({ type: z.string().max(60), id: z.string().max(300).nullable() }),
  outcome: z.enum(['allowed', 'denied', 'succeeded', 'failed']),
  requestId: z.string().max(100).nullable(),
  detail: z.record(z.string(), z.unknown()),
  dataOrigin: DataOrigin,
});
export type AuditEvent = z.infer<typeof AuditEvent>;

/** Entity name → schema. Table names match brief section 14. */
export const ENTITY_SCHEMAS = {
  business_profiles: BusinessProfile,
  company_knowledge: CompanyKnowledge,
  business_objectives: BusinessObjective,
  department_registry: DepartmentRegistryEntry,
  kpi_definitions: KpiDefinition,
  kpi_observations: KpiObservation,
  department_summaries: DepartmentSummary,
  department_notes: DepartmentNote,
  source_registry: SourceRegistryEntry,
  external_evidence: ExternalEvidence,
  competitor_registry: CompetitorRegistryEntry,
  competitor_events: CompetitorEvent,
  brand_observations: BrandObservation,
  market_signals: MarketSignal,
  news_briefings: NewsBriefing,
  business_risks: BusinessRisk,
  business_opportunities: BusinessOpportunity,
  forecast_runs: ForecastRun,
  forecast_predictions: ForecastPrediction,
  forecast_evaluations: ForecastEvaluation,
  forecast_model_versions: ForecastModelVersion,
  monthly_evidence_packs: MonthlyEvidencePack,
  monthly_reports: MonthlyReport,
  report_verifications: ReportVerification,
  strategic_recommendations: StrategicRecommendation,
  recommendation_outcomes: RecommendationOutcome,
  business_learning_records: BusinessLearningRecord,
  pipeline_runs: PipelineRun,
  model_usage_ledger: ModelUsageLedgerEntry,
  report_publication_state: ReportPublicationState,
  audit_events: AuditEvent,
  amie_research_profiles: ResearchProfile,
  amie_providers: AmieProvider,
  amie_intelligence: IntelligenceRecord,
  amie_clusters: IntelligenceCluster,
  amie_runs: AmieRun,
  amie_weekly_trends: WeeklyTrends,
  amie_alerts: AmieAlert,
  amie_links: IntelligenceLink,
} as const;
export type EntityTable = keyof typeof ENTITY_SCHEMAS;
export const ENTITY_TABLES = Object.keys(ENTITY_SCHEMAS) as EntityTable[];

/** Tables Gemini's workers may append to (through the worker result path only). */
export const GEMINI_WRITABLE_TABLES: EntityTable[] = [
  'external_evidence',
  'news_briefings',
  'competitor_events',
  'brand_observations',
  'market_signals',
  'business_risks',
  'business_opportunities',
  'forecast_runs',
  'forecast_predictions',
  'forecast_evaluations',
  'forecast_model_versions',
  'monthly_evidence_packs',
  'monthly_reports',
  'report_verifications',
  'strategic_recommendations',
  'business_learning_records',
];

// Inferred types for schemas declared above without one.
export type BrandObservation = z.infer<typeof BrandObservation>;
export type BusinessLearningRecord = z.infer<typeof BusinessLearningRecord>;
export type BusinessMaturity = z.infer<typeof BusinessMaturity>;
export type BusinessOpportunity = z.infer<typeof BusinessOpportunity>;
export type BusinessRisk = z.infer<typeof BusinessRisk>;
export type CompetitorEvent = z.infer<typeof CompetitorEvent>;
export type DataSufficiency = z.infer<typeof DataSufficiency>;
export type EvidenceManifestItem = z.infer<typeof EvidenceManifestItem>;
export type ForecastEvaluation = z.infer<typeof ForecastEvaluation>;
export type ForecastModelVersion = z.infer<typeof ForecastModelVersion>;
export type ForecastPrediction = z.infer<typeof ForecastPrediction>;
export type ForecastRun = z.infer<typeof ForecastRun>;
export type Freshness = z.infer<typeof Freshness>;
export type KpiCalculation = z.infer<typeof KpiCalculation>;
export type KpiUnit = z.infer<typeof KpiUnit>;
export type MarketSignal = z.infer<typeof MarketSignal>;
export type ObjectiveStatus = z.infer<typeof ObjectiveStatus>;
export type Priority = z.infer<typeof Priority>;
export type ProfileFieldStatus = z.infer<typeof ProfileFieldStatus>;
export type RecommendationAction = z.infer<typeof RecommendationAction>;
export type ReportClaim = z.infer<typeof ReportClaim>;
export type ReportStatus = z.infer<typeof ReportStatus>;
export type ReviewFrequency = z.infer<typeof ReviewFrequency>;
export type RiskTolerance = z.infer<typeof RiskTolerance>;
export type SourceCategory = z.infer<typeof SourceCategory>;
export type StepStatus = z.infer<typeof StepStatus>;
export type SubmissionItem = z.infer<typeof SubmissionItem>;
export type ValueStatus = z.infer<typeof ValueStatus>;
export type VerificationOutcome = z.infer<typeof VerificationOutcome>;
export type VerificationStatus = z.infer<typeof VerificationStatus>;
