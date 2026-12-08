/**
 * KPI registry and daily observation ingestion (brief sections 10, 11).
 *
 * Values arrive already calculated by deterministic source-side rules in
 * AilliumOS Core. This module validates them, never fills gaps, keeps every
 * correction as a new revision, and makes replays safe.
 */
import type { z } from 'zod';
import type { KpiDefinitionInput, ObservationBatch, ObservationInput } from '../../contracts/src/api.js';
import type { DataQualityStatus, KpiDefinition, KpiObservation } from '../../contracts/src/entities.js';
import { Errors } from '../shared/errors.js';
import { deterministicId, hashOf } from '../shared/hash.js';
import { writeRevision } from '../shared/records.js';
import { STATE } from '../shared/store/types.js';
import { parsePeriodKey, periodBounds, periodKeyFor } from '../shared/time.js';
import { BRIEF_APPROVAL, INITIAL_KPIS } from './kpi-catalog.js';
import { writeCtx, type Platform } from './platform.js';

type Batch = z.infer<typeof ObservationBatch>;

const SEMANTIC_FIELDS = ['unit', 'calculation', 'granularities', 'direction'] as const;

export async function getDefinition(p: Platform, tenantId: string, kpiId: string, version?: number): Promise<KpiDefinition | null> {
  if (version === undefined) return p.stores.records.latest<KpiDefinition & { tenantId: string }>('kpi_definitions', tenantId, kpiId);
  const history = await p.stores.records.history<KpiDefinition & { tenantId: string }>('kpi_definitions', tenantId, kpiId);
  // Latest revision carrying that definition version.
  return history.filter((h) => h.definitionVersion === version).at(-1) ?? null;
}

export async function listDefinitions(p: Platform, tenantId: string) {
  return (await p.stores.records.list<KpiDefinition & { tenantId: string }>('kpi_definitions', tenantId, { limit: 200, orderBy: { field: 'kpiId', direction: 'asc' } })).items;
}

/** Create or revise a KPI definition. Changing how it is calculated bumps the definition version. */
export async function upsertDefinition(p: Platform, tenantId: string, kpiId: string, input: Omit<KpiDefinitionInput, 'expectedRevision' | 'changeReason'>, actor: string, opts: { expectedRevision: number; changeReason: string | null; approvedBy?: string | null }) {
  const current = await p.stores.records.latest<KpiDefinition & { tenantId: string }>('kpi_definitions', tenantId, kpiId);
  const semanticChange = !current || SEMANTIC_FIELDS.some((f) => hashOf(current[f]) !== hashOf(input[f]));
  const definitionVersion = current ? current.definitionVersion + (semanticChange ? 1 : 0) : 1;
  return writeRevision(p.stores.records, 'kpi_definitions', writeCtx(p, tenantId, actor), kpiId, {
    entity: 'kpi_definition',
    kpiId,
    definitionVersion,
    ...input,
    effectiveFrom: semanticChange || !current ? p.now().toISOString() : current.effectiveFrom,
    approvedBy: opts.approvedBy ?? actor,
  }, { expectedLatestRevision: opts.expectedRevision, changeReason: opts.changeReason });
}

/** Seed the six brief KPIs once. Safe to call repeatedly. */
export async function seedInitialKpis(p: Platform, tenantId: string) {
  const out = [];
  for (const def of INITIAL_KPIS) {
    const existing = await p.stores.records.latest('kpi_definitions', tenantId, def.kpiId);
    if (existing) continue;
    const { kpiId, ...rest } = def;
    out.push(await upsertDefinition(p, tenantId, kpiId, rest, 'abmd-seed', { expectedRevision: 0, changeReason: 'Initial KPI from the Stage 1 brief', approvedBy: BRIEF_APPROVAL }));
  }
  return out;
}

export function deriveDataQuality(o: { valueStatus: string; value: number | null; verificationStatus: string; freshness: string }): DataQualityStatus {
  if (o.valueStatus === 'missing') return 'missing';
  if (o.valueStatus === 'not_applicable') return 'not_applicable';
  if (o.valueStatus === 'insufficient_evidence') return 'insufficient_evidence';
  if (o.freshness === 'stale') return 'stale';
  if (o.verificationStatus !== 'verified') return 'provisional';
  if (o.value === 0) return 'zero';
  return 'verified';
}

export function observationId(tenantId: string, input: Pick<ObservationInput, 'kpiId' | 'periodKey' | 'departmentId' | 'sourceSystem'>) {
  return deterministicId('obs', tenantId, input.kpiId, input.periodKey, input.departmentId ?? 'business', input.sourceSystem);
}

/** Problems with one observation against its definition. Empty = valid. */
export function validateObservation(input: ObservationInput, def: KpiDefinition | null, now: Date, knownDepartments: Set<string>): string[] {
  const problems: string[] = [];
  if (!def) return [`Unknown KPI ${input.kpiId} version ${input.definitionVersion}`];
  if (def.status !== 'active') problems.push(`KPI ${input.kpiId} is retired`);
  const { granularity } = parsePeriodKey(input.periodKey);
  if (!def.granularities.includes(granularity)) problems.push(`KPI ${input.kpiId} is not reported per ${granularity}`);
  if (input.valueStatus === 'reported') {
    if (input.value === null) problems.push('A reported observation needs a value');
    if (def.unit === 'ratio' || def.calculation.type === 'ratio' || def.calculation.type === 'cohort_ratio') {
      if (input.numerator === null || input.denominator === null) problems.push('Ratios need numerator and denominator');
      else if (input.denominator <= 0) problems.push('A ratio with no eligible records is insufficient_evidence, not reported');
      else if (input.value !== null && Math.abs(input.numerator / input.denominator - input.value) > 1e-9) problems.push('Value must equal numerator / denominator');
    }
    if (def.unit === 'gbp_minor' && input.value !== null && !Number.isInteger(input.value)) problems.push('Money is reported in whole pence');
    if (def.unit === 'count' && input.value !== null && (!Number.isInteger(input.value) || input.value < 0)) problems.push('Counts are whole, non-negative numbers');
  } else if (input.value !== null || input.numerator !== null) {
    // Never substitute zero (or anything) for missing information.
    problems.push(`A ${input.valueStatus} observation must not carry a value`);
  }
  if (def.calculation.type === 'cohort_ratio' && input.valueStatus === 'reported' && !input.cohort) problems.push('Cohort KPIs need cohort details');
  if (input.cohort && def.calculation.type === 'cohort_ratio') {
    const matured = new Date(input.cohort.maturesAt).getTime() <= now.getTime();
    if (input.cohort.matured !== matured) problems.push('Cohort maturity does not match maturesAt');
  }
  if (input.eventTimestamp > input.availabilityTimestamp) problems.push('Event time is after availability time');
  if (new Date(input.availabilityTimestamp).getTime() > now.getTime() + 5 * 60_000) problems.push('Availability time is in the future');
  if (input.departmentId && !knownDepartments.has(input.departmentId)) problems.push(`Unknown department ${input.departmentId}`);
  return problems;
}

export interface IngestItemResult {
  index: number;
  observationId: string;
  outcome: 'accepted' | 'duplicate' | 'corrected';
  revision: number;
}

/**
 * Ingest a batch. Every item is validated first; one invalid item rejects
 * the whole batch so a source never half-applies a day.
 */
export async function ingestObservations(p: Platform, tenantId: string, actor: string, batch: Batch) {
  const now = p.now();
  const departments = new Set(
    (await p.stores.records.list<{ departmentId: string; tenantId: string; id: string; dataOrigin: 'live' }>('department_registry', tenantId, { limit: 500 })).items.map((d) => d.departmentId),
  );
  const defs = new Map<string, KpiDefinition | null>();
  const problems: Array<{ path: string; message: string }> = [];
  for (const [i, o] of batch.observations.entries()) {
    const key = `${o.kpiId}@${o.definitionVersion}`;
    if (!defs.has(key)) defs.set(key, await getDefinition(p, tenantId, o.kpiId, o.definitionVersion));
    for (const msg of validateObservation(o, defs.get(key)!, now, departments)) problems.push({ path: `observations.${i}`, message: msg });
  }
  if (problems.length) throw Errors.invalid('Observation batch rejected', problems);

  const results: IngestItemResult[] = [];
  for (const [index, o] of batch.observations.entries()) {
    const def = defs.get(`${o.kpiId}@${o.definitionVersion}`)!;
    const id = observationId(tenantId, o);
    const { correction, idempotencyKey, ...payload } = o;
    const payloadHash = hashOf(payload);
    const idemKey = `${tenantId}:obs:${idempotencyKey}`;
    const prior = await p.stores.state.get<{ observationId: string; revision: number; payloadHash: string }>(STATE.idempotency, idemKey);
    if (prior) {
      if (prior.value.payloadHash !== payloadHash || prior.value.observationId !== id) throw Errors.conflict(`Idempotency key ${idempotencyKey} was used for different data`);
      results.push({ index, observationId: id, outcome: 'duplicate', revision: prior.value.revision });
      continue;
    }
    const current = await p.stores.records.latest<KpiObservation & { tenantId: string }>('kpi_observations', tenantId, id);
    if (current && current.payloadHash === payloadHash) {
      // Same data under a new key: nothing changed.
      await p.stores.state.runTransaction((tx) => tx.set(STATE.idempotency, idemKey, { observationId: id, revision: current.revision, payloadHash }));
      results.push({ index, observationId: id, outcome: 'duplicate', revision: current.revision });
      continue;
    }
    if (current && !correction) throw Errors.conflict(`Observation ${o.kpiId} ${o.periodKey} already exists; send a correction with a reason`);
    if (!current && correction) throw Errors.invalid(`Nothing to correct for ${o.kpiId} ${o.periodKey}`);
    const period = periodBounds(o.periodKey);
    const lateByHours = (new Date(o.availabilityTimestamp).getTime() - new Date(period.endUtc).getTime()) / 3_600_000;
    const freshness = lateByHours > def.freshnessSlaHours ? 'stale' : 'fresh';
    const record = {
      entity: 'kpi_observation' as const,
      observationId: id,
      departmentId: o.departmentId,
      kpiId: o.kpiId,
      definitionVersion: o.definitionVersion,
      period,
      valueStatus: o.valueStatus,
      value: o.value,
      unit: def.unit,
      numerator: o.numerator,
      denominator: o.denominator,
      target: o.target,
      sourceSystem: o.sourceSystem,
      sourceReference: o.sourceReference,
      coverage: o.coverage,
      cohort: o.cohort,
      verificationStatus: o.verificationStatus,
      eventTimestamp: o.eventTimestamp,
      availabilityTimestamp: o.availabilityTimestamp,
      ingestionTimestamp: now.toISOString(),
      freshness,
      dataQualityStatus: deriveDataQuality({ ...o, freshness }),
      idempotencyKey,
      payloadHash,
    };
    const written = await writeRevision(p.stores.records, 'kpi_observations', writeCtx(p, tenantId, actor), id, record, {
      changeReason: correction ? `correction: ${correction.reason}` : null,
      expectedLatestRevision: current?.revision ?? null,
    });
    await p.stores.state.runTransaction((tx) => tx.set(STATE.idempotency, idemKey, { observationId: id, revision: written.revision!, payloadHash }));
    results.push({ index, observationId: id, outcome: correction ? 'corrected' : 'accepted', revision: written.revision! });
  }
  return {
    batchId: batch.batchId,
    accepted: results.filter((r) => r.outcome === 'accepted').length,
    corrections: results.filter((r) => r.outcome === 'corrected').length,
    duplicates: results.filter((r) => r.outcome === 'duplicate').length,
    results,
  };
}

export interface SeriesPoint {
  periodKey: string;
  periodStartUtc: string;
  state: DataQualityStatus;
  value: number | null;
  numerator: number | null;
  denominator: number | null;
  target: number | null;
  observationId: string | null;
  revision: number | null;
  definitionVersion: number | null;
  cohort: { matured: boolean; maturesAt: string } | null;
  /** Where the figure came from; anything but `live` is labelled as test data. Null when missing. */
  dataOrigin: string | null;
}

/**
 * A KPI series for display. Periods with no observation are returned as
 * `missing` with a null value, never zero.
 */
export async function kpiSeries(p: Platform, tenantId: string, kpiId: string, opts: { granularity: 'day' | 'week' | 'month'; fromKey: string; toKey: string; departmentId?: string | null; asOf?: string }) {
  const def = await getDefinition(p, tenantId, kpiId);
  if (!def) throw Errors.notFound('KPI');
  const all = await p.stores.records.list<KpiObservation & { tenantId: string }>('kpi_observations', tenantId, {
    where: { kpiId, 'period.granularity': opts.granularity, departmentId: opts.departmentId ?? null },
    asOf: opts.asOf,
    limit: 500,
    orderBy: { field: 'period.startUtc', direction: 'asc' },
  });
  const byKey = new Map(all.items.map((o) => [o.period.key, o]));
  const points: SeriesPoint[] = [];
  let cursor = new Date(periodBounds(opts.fromKey).startUtc);
  const end = new Date(periodBounds(opts.toKey).endUtc).getTime();
  let guard = 0;
  while (cursor.getTime() < end && guard++ < 400) {
    const key = periodKeyFor(cursor, opts.granularity);
    const o = byKey.get(key);
    points.push({
      periodKey: key,
      periodStartUtc: periodBounds(key).startUtc,
      state: o ? o.dataQualityStatus : 'missing',
      value: o ? o.value : null,
      numerator: o?.numerator ?? null,
      denominator: o?.denominator ?? null,
      target: o?.target ?? null,
      observationId: o?.observationId ?? null,
      revision: o?.revision ?? null,
      definitionVersion: o?.definitionVersion ?? null,
      cohort: o?.cohort ? { matured: o.cohort.matured, maturesAt: o.cohort.maturesAt } : null,
      dataOrigin: o?.dataOrigin ?? null,
    });
    cursor = new Date(periodBounds(key).endUtc);
  }
  return { definition: def, points };
}

/** Percent change only between two verified, non-zero-base values of a KPI where it is meaningful. */
export function percentChange(def: Pick<KpiDefinition, 'percentChangeMeaningful'>, previous: SeriesPoint | undefined, current: SeriesPoint | undefined): number | null {
  if (!def.percentChangeMeaningful || !previous || !current) return null;
  const ok = (s: DataQualityStatus) => s === 'verified' || s === 'zero';
  if (!ok(previous.state) || !ok(current.state) || previous.value === null || current.value === null || previous.value === 0) return null;
  return ((current.value - previous.value) / Math.abs(previous.value)) * 100;
}
