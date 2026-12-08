/**
 * Shared primitives for every ABMD contract.
 *
 * OWNER: Claude (shared contract). Changes need coordination with Gemini:
 * see docs/handover/SHARED_CONTRACTS.md, "Changing a contract".
 */
import { z } from 'zod';

/** Bumped when any stored record shape changes incompatibly. */
export const SCHEMA_VERSION = '1.0.0';
export const API_VERSION = 'v1';

export const Id = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:\-]*$/, 'Identifiers use letters, digits, _ . : -');

/** AilliumOS tenant UUID. A caller never proves access by sending one. */
export const TenantId = z.string().uuid();

/** Stored timestamps are always UTC ISO-8601 with a Z suffix. */
export const UtcTimestamp = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/, 'UTC timestamp ending in Z');

export const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

/**
 * Where a record came from. Anything other than `live` is never shown as
 * real business intelligence and can never be published in staging or
 * production.
 */
export const DataOrigin = z.enum(['live', 'fixture', 'mock']);
export type DataOrigin = z.infer<typeof DataOrigin>;

/** Reporting granularity. Periods are Europe/London calendar periods. */
export const PeriodGranularity = z.enum(['day', 'week', 'month']);
export type PeriodGranularity = z.infer<typeof PeriodGranularity>;

/** `D:2026-12-08`, `W:2026-W50` (ISO week), `M:2026-12`. */
export const PeriodKey = z
  .string()
  .regex(/^(D:\d{4}-\d{2}-\d{2}|W:\d{4}-W\d{2}|M:\d{4}-\d{2})$/, 'Period key like D:2026-12-08, W:2026-W50 or M:2026-12');

export const ReportingPeriod = z.object({
  key: PeriodKey,
  granularity: PeriodGranularity,
  /** Inclusive UTC start of the Europe/London period. */
  startUtc: UtcTimestamp,
  /** Exclusive UTC end of the Europe/London period. */
  endUtc: UtcTimestamp,
  timeZone: z.literal('Europe/London'),
});
export type ReportingPeriod = z.infer<typeof ReportingPeriod>;

/** Reference to the evidence behind a claim or value. */
export const EvidenceRef = z.object({
  kind: z.enum(['kpi_observation', 'external_evidence', 'department_summary', 'source_record', 'report', 'recommendation_outcome', 'forecast_prediction', 'business_risk', 'business_opportunity', 'market_signal', 'competitor_event', 'brand_observation', 'business_learning_record', 'other']),
  id: Id,
  revision: z.number().int().min(1).optional(),
  note: z.string().max(500).optional(),
});
export type EvidenceRef = z.infer<typeof EvidenceRef>;

/** Common columns on every stored record. Records are append-only revisions. */
export const RecordEnvelope = z.object({
  tenantId: TenantId,
  id: Id,
  revision: z.number().int().min(1),
  schemaVersion: z.string(),
  dataOrigin: DataOrigin,
  recordedAt: UtcTimestamp,
  recordedBy: z.string().max(200),
  supersedesRevision: z.number().int().min(1).nullable(),
  changeReason: z.string().max(1000).nullable(),
});
export type RecordEnvelope = z.infer<typeof RecordEnvelope>;

/** Every intelligence output names the implementation that made it. */
export const ImplementationRef = z.object({
  kind: z.enum(['mock', 'fixture', 'production']),
  id: z.string().min(1).max(200),
  version: z.string().min(1).max(100),
});
export type ImplementationRef = z.infer<typeof ImplementationRef>;

export const Money = z.object({
  amountMinor: z.number().int(),
  currency: z.literal('GBP'),
});

export const ErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string(),
    details: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
});
export type ErrorBody = z.infer<typeof ErrorBody>;

export const PageInfo = z.object({
  nextCursor: z.string().nullable(),
  limit: z.number().int(),
});
