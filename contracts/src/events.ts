/**
 * Pub/Sub event contracts. OWNER: Claude (shared contract).
 *
 * Envelope follows CloudEvents 1.0 field names. Event ids are deterministic so
 * a replay produces the same id and consumers drop the duplicate.
 */
import { z } from 'zod';
import { DataOrigin, Id, PeriodKey, TenantId, UtcTimestamp } from './common.js';

export const EVENT_TYPES = {
  observationsIngested: 'abmd.observations.ingested.v1',
  intelligenceRequested: 'abmd.intelligence.requested.v1',
  materialChange: 'abmd.intelligence.material_change.v1',
  pipelineStatus: 'abmd.pipeline.status.v1',
  reportReady: 'abmd.report.ready.v1',
} as const;

function envelope<T extends z.ZodTypeAny, K extends string>(type: K, data: T) {
  // Strict: an event carries exactly these fields and nothing else.
  return z.strictObject({
    specversion: z.literal('1.0'),
    id: Id,
    type: z.literal(type),
    source: z.string().max(200),
    time: UtcTimestamp,
    tenantid: TenantId,
    dataorigin: DataOrigin,
    datacontenttype: z.literal('application/json'),
    data,
  });
}

export const ObservationsIngestedEvent = envelope(
  EVENT_TYPES.observationsIngested,
  z.strictObject({ batchId: Id, accepted: z.number().int(), duplicates: z.number().int(), corrections: z.number().int(), periods: z.array(PeriodKey).max(400) }),
);

export const IntelligenceRequestedEvent = envelope(
  EVENT_TYPES.intelligenceRequested,
  z.strictObject({ pipelineRunId: Id, jobId: Id, jobType: z.string().max(60), periodKey: PeriodKey }),
);

/** Published only with content Gemini supplied through a worker result. */
export const MaterialChangeEvent = envelope(
  EVENT_TYPES.materialChange,
  z.strictObject({ kind: z.enum(['risk', 'opportunity', 'competitor', 'market', 'brand', 'kpi']), recordIds: z.array(Id).min(1).max(50), headline: z.string().max(300) }),
);

export const PipelineStatusEvent = envelope(
  EVENT_TYPES.pipelineStatus,
  z.strictObject({ pipelineRunId: Id, kind: z.enum(['daily_cycle', 'month_close']), status: z.string().max(40), step: z.string().max(100).nullable() }),
);

/**
 * One logical event per published report version. Carries no report
 * content: recipients open the report through Business Dev, which checks
 * their permissions.
 */
export const ReportReadyEvent = envelope(
  EVENT_TYPES.reportReady,
  z.strictObject({
    reportId: Id,
    reportVersion: z.number().int().min(1),
    period: PeriodKey,
    publishedAt: UtcTimestamp,
    /** Business Dev route, relative to the AilliumOS portal. */
    portalPath: z.string().regex(/^\/[A-Za-z0-9/_\-.:]*$/),
  }),
);
export type ReportReadyEvent = z.infer<typeof ReportReadyEvent>;

export const EVENT_SCHEMAS = {
  [EVENT_TYPES.observationsIngested]: ObservationsIngestedEvent,
  [EVENT_TYPES.intelligenceRequested]: IntelligenceRequestedEvent,
  [EVENT_TYPES.materialChange]: MaterialChangeEvent,
  [EVENT_TYPES.pipelineStatus]: PipelineStatusEvent,
  [EVENT_TYPES.reportReady]: ReportReadyEvent,
} as const;

export function reportReadyEventId(tenantId: string, reportId: string, reportVersion: number) {
  return `report-ready:${tenantId}:${reportId}:v${reportVersion}`;
}
