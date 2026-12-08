/**
 * Platform configuration contracts: environments, model profiles, budgets,
 * pause controls, schedules and tenant entitlements.
 *
 * OWNER: Claude. Gemini reads model profiles and budgets; Gemini must not
 * widen them. Changes are infrastructure changes (see docs/operations).
 */
import { z } from 'zod';
import { Id, TenantId, UtcTimestamp } from './common.js';
import { JobType } from './intelligence.js';

export const EnvironmentName = z.enum(['local', 'test', 'gcp-dev', 'gcp-staging', 'production']);
export type EnvironmentName = z.infer<typeof EnvironmentName>;

export const ReasoningEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * One model the platform may call. Paid profiles stay disabled until an
 * approved budget exists. Effort support on a given endpoint must be
 * verified, not assumed.
 */
export const ModelProfile = z.object({
  profileId: Id,
  purpose: z.enum(['daily_classification', 'market_extraction', 'relevance_filtering', 'routine_processing', 'statistical_forecasting', 'monthly_strategy', 'report_verification']),
  provider: z.enum(['vertex-gemini', 'vertex-anthropic', 'bigquery-ml', 'mock']),
  modelId: z.string().max(100),
  /** Vertex endpoint: `global`, `eu`, `us` or a single region. */
  endpointLocation: z.string().max(40),
  /** The location the platform requires. A mismatch blocks the call (no silent substitution). */
  requiredLocation: z.string().max(40),
  reasoningEffort: ReasoningEffort.nullable(),
  /** `verified` only after a real call proved the endpoint honours the effort setting. */
  effortSupport: z.enum(['verified', 'unverified', 'not_applicable']),
  maxInputTokens: z.number().int().min(1),
  maxOutputTokens: z.number().int().min(1),
  perExecutionBudgetMinor: z.number().int().min(0),
  monthlyBudgetMinor: z.number().int().min(0),
  retry: z.object({ maxAttempts: z.number().int().min(1).max(3), backoffSeconds: z.number().int().min(1) }),
  enabled: z.boolean(),
  paid: z.boolean(),
  /** A paid profile can be enabled only with a named budget approval. */
  budgetApprovedBy: z.string().max(200).nullable(),
  /** `max` effort stays off unless this is explicitly set. */
  allowMaxEffort: z.boolean(),
  /** `none` = fail closed. Any fallback must be explicitly listed and is recorded on the output. */
  fallback: z.object({ policy: z.enum(['none', 'explicit']), profileIds: z.array(Id).max(3) }),
  pricing: z.object({ inputPerMillionMinor: z.number().int().min(0), outputPerMillionMinor: z.number().int().min(0), verifiedAt: UtcTimestamp.nullable() }),
});
export type ModelProfile = z.infer<typeof ModelProfile>;

export const ResourceLimits = z.object({
  cloudRunMaxInstances: z.number().int().min(1).max(20),
  cloudRunConcurrency: z.number().int().min(1).max(80),
  maxConcurrentJobs: z.number().int().min(1).max(20),
  jobTimeoutSeconds: z.number().int().min(60).max(86400),
  jobCpu: z.string(),
  jobMemory: z.string(),
  maxRetryAttempts: z.number().int().min(0).max(3),
  bigQueryMaxBytesBilledPerQuery: z.number().int().min(10_000_000),
  storageRetentionDays: z.object({ evidence: z.number().int().min(1), reports: z.number().int().min(30), snapshots: z.number().int().min(1) }),
  externalApiDailyCalls: z.number().int().min(0),
});

export const SubmissionSchedule = z.object({
  /** Days after month end (Europe/London) that department submissions are due. */
  deadlineDaysAfterMonthEnd: z.number().int().min(0).max(10),
  graceDays: z.number().int().min(0).max(10),
  /** Local hour the month-close run starts after the grace period. */
  monthCloseHourLocal: z.number().int().min(0).max(23),
  dailyCycleHourLocal: z.number().int().min(0).max(23),
});

export const EnvironmentConfig = z.object({
  name: EnvironmentName,
  /** Fixture mode fills the app with labelled test data. Forbidden in staging and production. */
  fixtureMode: z.boolean(),
  /** Mock workers allowed. Mock output can never be published outside local/test/dev. */
  mockWorkersAllowed: z.boolean(),
  /** Whether a published report can be built from mock or fixture data (local/test only). */
  allowNonLiveReportPublication: z.boolean(),
  store: z.enum(['memory', 'gcp']),
  gcp: z
    .object({
      projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
      region: z.string(),
      bigQueryDataset: z.string().regex(/^[a-z_][a-z0-9_]{0,1023}$/),
      bigQueryLocation: z.string(),
      firestoreDatabase: z.string(),
      evidenceBucket: z.string(),
      reportsBucket: z.string(),
      snapshotsBucket: z.string(),
      pubsubTopicPrefix: z.string(),
    })
    .nullable(),
  auth: z.object({
    /** AilliumOS Core issuer whose signed assertions the API accepts. */
    coreIssuer: z.string(),
    coreJwksUri: z.string().nullable(),
    audience: z.string(),
    /** Seconds of clock skew allowed on assertions. */
    clockToleranceSeconds: z.number().int().min(0).max(120),
  }),
  delivery: z.object({
    /** Core endpoint that receives report-ready events. */
    coreEventsUrl: z.string().nullable(),
  }),
  limits: ResourceLimits,
  schedule: SubmissionSchedule,
  modelProfiles: z.array(ModelProfile),
  /** Tenants allowed to use ABMD in this environment. Only IntAillium in this release. */
  enabledTenants: z.array(z.object({ tenantId: TenantId, label: z.string(), entitlements: z.array(z.enum(['abmd.read', 'abmd.ingest', 'abmd.admin', 'abmd.mcp', 'abmd.operate'])) })),
  protection: z.object({
    /** Terraform/deploy must be run with this exact confirmation string. */
    deployConfirmation: z.string().nullable(),
    allowLiveData: z.boolean(),
  }),
});
export type EnvironmentConfig = z.infer<typeof EnvironmentConfig>;

export const PauseScope = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('global') }),
  z.object({ scope: z.literal('job'), jobType: JobType }),
  z.object({ scope: z.literal('source'), sourceId: Id }),
  z.object({ scope: z.literal('tenant'), tenantId: TenantId }),
]);
export type PauseScope = z.infer<typeof PauseScope>;

export const PauseControl = z.object({
  key: z.string(),
  target: PauseScope,
  paused: z.boolean(),
  reason: z.string().max(500).nullable(),
  changedBy: z.string().max(200),
  changedAt: UtcTimestamp,
});
export type PauseControl = z.infer<typeof PauseControl>;
