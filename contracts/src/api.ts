/**
 * REST request bodies. OWNER: Claude (shared contract).
 * Responses reuse the entity schemas (see contracts/openapi).
 *
 * Ingestion bodies are strict: unknown fields are rejected, so raw emails,
 * conversations, personal data or credentials cannot ride along.
 */
import { z } from 'zod';
import { Id, IsoDate, PeriodKey, TenantId, UtcTimestamp } from './common.js';
import { IntelligenceArea, IntelligenceLink, ResearchProfile } from './amie.js';
import {
  BusinessMaturity,
  KpiCalculation,
  KpiUnit,
  ObjectiveStatus,
  Priority,
  RecommendationStatus,
  ReviewFrequency,
  RiskTolerance,
  SourceCategory,
  SubmissionItem,
  ValueStatus,
  VerificationStatus,
} from './entities.js';

/** Opaque source references only: ids and paths, never names or addresses. */
export const SourceReference = z
  .string()
  .min(1)
  .max(300)
  .regex(/^[A-Za-z0-9:_\-./#]+$/, 'Opaque reference (ids only)')
  .refine((v) => !v.includes('@'), 'References cannot contain email addresses');

export const ObservationInput = z.strictObject({
  kpiId: Id,
  definitionVersion: z.number().int().min(1),
  departmentId: z.string().max(100).nullable(),
  periodKey: PeriodKey,
  valueStatus: ValueStatus,
  value: z.number().finite().nullable(),
  numerator: z.number().finite().nullable(),
  denominator: z.number().finite().nullable(),
  target: z.number().finite().nullable(),
  sourceSystem: z.string().max(100).regex(/^[a-z0-9_.-]+$/),
  sourceReference: SourceReference,
  coverage: z.strictObject({ ratio: z.number().min(0).max(1).nullable(), note: z.string().max(500).nullable() }),
  cohort: z.strictObject({ cohortKey: z.string().max(100), matured: z.boolean(), maturesAt: UtcTimestamp }).nullable(),
  verificationStatus: VerificationStatus,
  eventTimestamp: UtcTimestamp,
  availabilityTimestamp: UtcTimestamp,
  idempotencyKey: z.string().min(8).max(200),
  /** Present only when this replaces an earlier value for the same observation. */
  correction: z.strictObject({ reason: z.string().min(3).max(1000) }).nullable(),
});
export type ObservationInput = z.infer<typeof ObservationInput>;

export const ObservationBatch = z.strictObject({
  batchId: Id,
  /** Declared aggregation level. Only `aggregate` is accepted. */
  granularity: z.literal('aggregate'),
  observations: z.array(ObservationInput).min(1).max(2000),
});

/** Core → ABMD: the business's Company Knowledge (company-level text only). */
export const CompanyKnowledgeSyncInput = z.strictObject({
  sourceRevision: z.string().min(8).max(128),
  businessName: z.string().min(1).max(200),
  sections: z.strictObject({
    overview: z.string().max(12000),
    productsAndServices: z.string().max(12000),
    customers: z.string().max(12000),
    brandAndVoice: z.string().max(12000),
    keyFacts: z.string().max(12000),
  }),
  updatedInAilliumOsAt: UtcTimestamp.nullable(),
});
export type CompanyKnowledgeSyncInput = z.infer<typeof CompanyKnowledgeSyncInput>;

export const DepartmentSyncInput = z.strictObject({
  departments: z
    .array(
      z.strictObject({
        departmentId: z.string().max(100),
        displayName: z.string().max(200),
        status: z.enum(['active', 'archived']),
        canonicalKey: z.string().max(100).nullable(),
        supervision: z.enum(['autonomous', 'human_supervised', 'human_led']),
        activeAgentIds: z.array(z.string().max(100)).max(50),
      }),
    )
    .max(200),
});

export const DepartmentSubmissionInput = z.strictObject({
  departmentId: z.string().max(100),
  periodKey: z.string().regex(/^M:\d{4}-\d{2}$/),
  submittedBy: z.strictObject({ type: z.enum(['agent', 'human']), id: z.string().max(200) }),
  idempotencyKey: z.string().min(8).max(200),
  objectives: z.array(SubmissionItem).max(50).default([]),
  kpiPerformance: z.array(z.strictObject({ kpiId: Id, observationId: Id.nullable(), statement: SubmissionItem })).max(50).default([]),
  achievements: z.array(SubmissionItem).max(50).default([]),
  missedTargets: z.array(SubmissionItem).max(50).default([]),
  challenges: z.array(SubmissionItem).max(50).default([]),
  risks: z.array(SubmissionItem).max(50).default([]),
  opportunities: z.array(SubmissionItem).max(50).default([]),
  resourceConstraints: z.array(SubmissionItem).max(50).default([]),
  dependencies: z.array(SubmissionItem).max(50).default([]),
  suggestedImprovements: z.array(SubmissionItem).max(50).default([]),
  previousRecommendationOutcomes: z.array(SubmissionItem).max(50).default([]),
  unavailableReason: z.string().max(500).nullable().default(null),
});
export type DepartmentSubmissionInput = z.infer<typeof DepartmentSubmissionInput>;

export const SubmissionReviewInput = z.strictObject({
  action: z.enum(['verify', 'request_clarification']),
  note: z.string().max(2000).nullable(),
  expectedRevision: z.number().int().min(1),
});

const field = <T extends z.ZodTypeAny>(value: T) =>
  z.strictObject({ status: z.enum(['configured', 'missing', 'not_applicable']), value: value.nullable() }).optional();

export const ProfileUpdateInput = z.strictObject({
  expectedRevision: z.number().int().min(0),
  changeReason: z.string().min(3).max(500),
  businessName: field(z.string().max(200)),
  industry: field(z.string().max(200)),
  sector: field(z.string().max(200)),
  productsAndServices: field(z.array(z.strictObject({ name: z.string().max(200), description: z.string().max(2000).nullable() })).max(100)),
  businessModel: field(z.string().max(2000)),
  maturity: field(BusinessMaturity),
  geographicMarkets: field(z.array(z.string().max(100)).max(100)),
  targetCustomerProfiles: field(z.array(z.strictObject({ name: z.string().max(200), description: z.string().max(2000) })).max(50)),
  financialConstraints: field(z.string().max(4000)),
  operationalConstraints: field(z.string().max(4000)),
  brand: field(z.strictObject({ names: z.array(z.string().max(200)).max(20), websites: z.array(z.string().url()).max(20), description: z.string().max(2000).nullable() })),
  regulatoryEnvironment: field(z.array(z.string().max(500)).max(100)),
  availableResources: field(z.string().max(4000)),
  riskTolerance: field(RiskTolerance),
  strategicPriorities: field(z.array(z.string().max(500)).max(50)),
});
export type ProfileUpdateInput = z.infer<typeof ProfileUpdateInput>;

export const ObjectiveInput = z.strictObject({
  expectedRevision: z.number().int().min(0),
  changeReason: z.string().max(500).nullable(),
  title: z.string().min(1).max(300),
  description: z.string().max(4000).nullable(),
  horizon: z.enum(['short_term', 'long_term']),
  responsibleDepartmentId: z.string().max(100).nullable(),
  responsibleOwnerUserId: z.string().max(100).nullable(),
  startDate: IsoDate.nullable(),
  targetDate: IsoDate.nullable(),
  kpiTargets: z.array(z.strictObject({ kpiId: Id, targetValue: z.number(), unit: z.string().max(40), byDate: IsoDate.nullable() })).max(20),
  priority: Priority,
  status: ObjectiveStatus,
  dependencies: z.array(Id).max(50),
  reviewFrequency: ReviewFrequency,
  ailliumProjectId: z.string().max(100).nullable(),
  approve: z.boolean(),
});
export type ObjectiveInput = z.infer<typeof ObjectiveInput>;

export const KpiDefinitionInput = z.strictObject({
  expectedRevision: z.number().int().min(0),
  changeReason: z.string().min(3).max(500),
  name: z.string().max(200),
  description: z.string().max(4000),
  unit: KpiUnit,
  direction: z.enum(['higher_is_better', 'lower_is_better', 'target_band']),
  calculation: KpiCalculation,
  ownerDepartmentIds: z.array(z.string().max(100)).max(20),
  sourceSystems: z.array(z.string().max(100)).min(1).max(20),
  granularities: z.array(z.enum(['day', 'week', 'month'])).min(1),
  freshnessSlaHours: z.number().int().min(1).max(24 * 62),
  percentChangeMeaningful: z.boolean(),
  status: z.enum(['active', 'retired']),
});
export type KpiDefinitionInput = z.infer<typeof KpiDefinitionInput>;

export const CompetitorInput = z.strictObject({
  expectedRevision: z.number().int().min(0),
  name: z.string().min(1).max(200),
  website: z.string().url().nullable(),
  aliases: z.array(z.string().max(200)).max(20),
  approvedSourceIds: z.array(Id).max(50),
  status: z.enum(['watching', 'archived']),
  notes: z.string().max(2000).nullable(),
});

export const SourceUpdateInput = z.strictObject({
  expectedRevision: z.number().int().min(1),
  changeReason: z.string().min(3).max(500),
  status: z.enum(['not_connected', 'awaiting_authorisation', 'active', 'paused', 'retired']),
  endpoint: z.string().url().nullable(),
  collectionFrequency: z.enum(['hourly', 'daily', 'weekly', 'monthly', 'on_demand']),
  licensingApproved: z.boolean(),
});

export const SettingsInput = z.strictObject({
  departmentParticipation: z.array(z.strictObject({ departmentId: z.string().max(100), enabled: z.boolean(), submissionRequired: z.boolean() })).max(200).optional(),
  notificationPreferences: z.strictObject({ reportReady: z.boolean(), materialChanges: z.boolean(), submissionReminders: z.boolean() }).optional(),
  reportingSchedule: z.strictObject({ deadlineDaysAfterMonthEnd: z.number().int().min(0).max(10), graceDays: z.number().int().min(0).max(10) }).optional(),
});

export const RecommendationStatusInput = z.strictObject({
  expectedRevision: z.number().int().min(1),
  status: RecommendationStatus,
  assignedOwnerUserId: z.string().max(100).nullable().optional(),
  note: z.string().max(1000).nullable(),
});

export const RecommendationOutcomeInput = z.strictObject({
  idempotencyKey: z.string().min(8).max(200),
  statusAfter: RecommendationStatus,
  implemented: z.enum(['yes', 'no', 'partly', 'unknown']),
  useful: z.enum(['yes', 'no', 'partly', 'unknown']),
  actualOutcome: z.string().max(4000).nullable(),
  userFeedback: z.string().max(4000).nullable(),
  outcomeEvidence: z
    .array(z.strictObject({ kind: z.enum(['kpi_observation', 'external_evidence', 'department_summary', 'source_record', 'report', 'recommendation_outcome', 'forecast_prediction', 'other']), id: Id, revision: z.number().int().min(1).optional(), note: z.string().max(500).optional() }))
    .max(50),
});

export const LinkWorkInput = z.strictObject({
  expectedRevision: z.number().int().min(1),
  kind: z.enum(['project', 'todo']),
  id: z.string().max(100),
});

export const PauseInput = z.strictObject({
  target: z.discriminatedUnion('scope', [
    z.strictObject({ scope: z.literal('global') }),
    z.strictObject({ scope: z.literal('job'), jobType: z.string().max(60) }),
    z.strictObject({ scope: z.literal('source'), sourceId: Id }),
    z.strictObject({ scope: z.literal('tenant'), tenantId: TenantId }),
  ]),
  paused: z.boolean(),
  reason: z.string().max(500).nullable(),
});

export const StartMonthCloseInput = z.strictObject({
  periodKey: z.string().regex(/^M:\d{4}-\d{2}$/),
  /** A new run after a failed or corrected one needs an explicit operator action. */
  operatorRerun: z.boolean().default(false),
});

export const ListParams = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});

export const SeriesParams = z.object({
  granularity: z.enum(['day', 'week', 'month']).default('day'),
  from: PeriodKey.optional(),
  to: PeriodKey.optional(),
  departmentId: z.string().max(100).optional(),
});

export const SourceCategoryParam = SourceCategory;

// ── AMIE (market intelligence) ──────────────────────────────────────────────

export const IntelligenceListParams = z.object({
  area: IntelligenceArea.optional(),
  status: z.enum(['accepted', 'downranked', 'rejected', 'all']).default('accepted'),
  q: z.string().max(120).optional(),
  competitor: z.string().max(200).optional(),
  days: z.coerce.number().int().min(1).max(730).optional(),
  sort: z.enum(['relevance', 'recent']).default('relevance'),
  alertsOnly: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});

export const ResearchProviderInput = z.strictObject({
  enabled: z.boolean(),
  reason: z.string().max(400).nullable().default(null),
});

export const ResearchProfileInput = z.strictObject({
  expectedRevision: z.number().int().min(0),
  enabled: z.boolean().optional(),
  topics: ResearchProfile.shape.topics.optional(),
  competitors: ResearchProfile.shape.competitors.optional(),
  feeds: ResearchProfile.shape.feeds.optional(),
  existingCapabilities: ResearchProfile.shape.existingCapabilities.optional(),
  dependencies: ResearchProfile.shape.dependencies.optional(),
  thresholds: ResearchProfile.shape.thresholds.optional(),
  notifications: ResearchProfile.shape.notifications.optional(),
});

export const IntelligenceLinkInput = z.strictObject({
  kind: IntelligenceLink.shape.kind,
  refId: Id.nullable().default(null),
  note: z.string().max(1000).nullable().default(null),
  useful: z.boolean().nullable().default(null),
});
