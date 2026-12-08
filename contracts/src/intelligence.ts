/**
 * Worker job contracts for the 11 intelligence extension points (brief 15).
 *
 * OWNER: Claude (shared contract). Gemini implements workers that accept a
 * WorkerJob and return a WorkerResult of the matching output shape. The
 * platform validates every result against these schemas before storing it.
 */
import { z } from 'zod';
import { Id, ImplementationRef, PeriodKey, TenantId, UtcTimestamp } from './common.js';
import {
  BrandObservation,
  BusinessLearningRecord,
  BusinessOpportunity,
  BusinessRisk,
  CompetitorEvent,
  ExternalEvidence,
  ForecastEvaluation,
  ForecastModelVersion,
  ForecastPrediction,
  ForecastRun,
  MarketSignal,
  MonthlyEvidencePack,
  MonthlyReport,
  NewsBriefing,
  ReportVerification,
  StrategicRecommendation,
} from './entities.js';

export const JOB_TYPES = [
  'external_collection',
  'evidence_normalization',
  'evidence_classification',
  'performance_analysis',
  'statistical_forecasting',
  'historical_backtesting',
  'forecast_model_selection',
  'adaptive_learning',
  'evidence_pack_generation',
  'strategic_reasoning',
  'report_verification',
  'news_curation',
] as const;
export const JobType = z.enum(JOB_TYPES);
export type JobType = z.infer<typeof JobType>;

export const WorkerJob = z.object({
  jobId: Id,
  jobType: JobType,
  tenantId: TenantId,
  pipelineRunId: Id,
  periodKey: PeriodKey,
  /** Workers must only read records available at or before this instant. */
  dataCutoffAt: UtcTimestamp,
  attempt: z.number().int().min(1),
  deadlineAt: UtcTimestamp,
  /** True only when the platform allows paid model calls for this job. */
  paidModelsAllowed: z.boolean(),
  params: z.record(z.string(), z.unknown()),
});
export type WorkerJob = z.infer<typeof WorkerJob>;

/** Records a worker produces, before the platform adds envelope fields. */
const Draft = <T extends z.ZodObject<any>>(schema: T) =>
  schema.omit({ tenantId: true, revision: true, schemaVersion: true, dataOrigin: true, recordedAt: true, recordedBy: true, supersedesRevision: true, changeReason: true });

export const JOB_OUTPUTS = {
  external_collection: z.object({ evidence: z.array(Draft(ExternalEvidence)).max(5000), sourceHealth: z.array(z.object({ sourceId: Id, ok: z.boolean(), error: z.string().max(1000).nullable(), refreshedAt: UtcTimestamp })).max(200) }),
  evidence_normalization: z.object({ evidence: z.array(Draft(ExternalEvidence)).max(5000) }),
  evidence_classification: z.object({
    evidence: z.array(Draft(ExternalEvidence)).max(5000),
    competitorEvents: z.array(Draft(CompetitorEvent)).max(2000),
    brandObservations: z.array(Draft(BrandObservation)).max(5000),
    marketSignals: z.array(Draft(MarketSignal)).max(2000),
  }),
  performance_analysis: z.object({ risks: z.array(Draft(BusinessRisk)).max(200), opportunities: z.array(Draft(BusinessOpportunity)).max(200), materialChanges: z.array(z.object({ kind: z.enum(['risk', 'opportunity', 'competitor', 'market', 'brand', 'kpi']), recordIds: z.array(Id).min(1), headline: z.string().max(300) })).max(50) }),
  statistical_forecasting: z.object({ runs: z.array(Draft(ForecastRun)).max(50), predictions: z.array(Draft(ForecastPrediction)).max(5000) }),
  historical_backtesting: z.object({ evaluations: z.array(Draft(ForecastEvaluation)).max(5000) }),
  forecast_model_selection: z.object({ modelVersions: z.array(Draft(ForecastModelVersion)).max(200) }),
  adaptive_learning: z.object({ learningRecords: z.array(Draft(BusinessLearningRecord)).max(500) }),
  evidence_pack_generation: z.object({ evidencePack: Draft(MonthlyEvidencePack) }),
  strategic_reasoning: z.object({ report: Draft(MonthlyReport), recommendations: z.array(Draft(StrategicRecommendation)).max(50) }),
  report_verification: z.object({ verification: Draft(ReportVerification) }),
  news_curation: z.object({ briefing: Draft(NewsBriefing) }),
} as const satisfies Record<JobType, z.ZodTypeAny>;

export const WorkerResult = z.object({
  jobId: Id,
  jobType: JobType,
  tenantId: TenantId,
  status: z.enum(['succeeded', 'failed', 'insufficient_data']),
  implementation: ImplementationRef,
  output: z.unknown().nullable(),
  error: z.object({ code: z.string().max(100), message: z.string().max(2000), retryable: z.boolean() }).nullable(),
  metrics: z.object({ durationMs: z.number().int().min(0), modelCalls: z.number().int().min(0), costMinor: z.number().int().min(0) }),
});
export type WorkerResult = z.infer<typeof WorkerResult>;
