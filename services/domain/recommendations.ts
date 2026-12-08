/**
 * Recommendation lifecycle and outcomes (brief section 20).
 *
 * The platform never executes a recommendation or changes business records.
 * People move recommendations through the lifecycle and record outcomes;
 * linking to a Project or To-Do happens only when a person asks AilliumOS to
 * create it, and the link is stored here.
 */
import type { z } from 'zod';
import type { LinkWorkInput, RecommendationOutcomeInput, RecommendationStatusInput } from '../../contracts/src/api.js';
import type { RecommendationOutcome, RecommendationStatus, StrategicRecommendation } from '../../contracts/src/entities.js';
import { Errors } from '../shared/errors.js';
import { deterministicId, hashOf } from '../shared/hash.js';
import { writeRevision } from '../shared/records.js';
import { STATE } from '../shared/store/types.js';
import { nextMonthKey, periodKeyFor } from '../shared/time.js';
import { writeCtx, type Platform } from './platform.js';

type Stored<X> = X & { tenantId: string };

export const TRANSITIONS: Record<RecommendationStatus, RecommendationStatus[]> = {
  proposed: ['accepted', 'rejected', 'superseded'],
  accepted: ['scheduled', 'in_progress', 'rejected', 'superseded'],
  rejected: [],
  scheduled: ['in_progress', 'rejected', 'superseded'],
  in_progress: ['implemented', 'superseded'],
  implemented: ['under_review'],
  under_review: ['successful', 'partially_successful', 'unsuccessful', 'inconclusive'],
  successful: [],
  partially_successful: [],
  unsuccessful: [],
  inconclusive: ['under_review'],
  superseded: [],
};

function strip<T extends Record<string, unknown>>(r: T) {
  const { tenantId: _t, id: _i, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = r;
  return body;
}

export async function setRecommendationStatus(p: Platform, tenantId: string, actor: string, id: string, input: z.infer<typeof RecommendationStatusInput>) {
  const current = await p.stores.records.latest<Stored<StrategicRecommendation>>('strategic_recommendations', tenantId, id);
  if (!current) throw Errors.notFound('Recommendation');
  if (current.status !== input.status && !TRANSITIONS[current.status].includes(input.status)) {
    throw Errors.conflict(`A ${current.status} recommendation cannot become ${input.status}`);
  }
  return writeRevision(p.stores.records, 'strategic_recommendations', writeCtx(p, tenantId, actor, current.dataOrigin), id, {
    ...strip(current),
    status: input.status,
    assignedOwnerUserId: input.assignedOwnerUserId === undefined ? current.assignedOwnerUserId : input.assignedOwnerUserId,
  }, { expectedLatestRevision: input.expectedRevision, changeReason: input.note ?? `status ${input.status}` });
}

/** Store the link after the person has created the Project or To-Do in AilliumOS. */
export async function linkRecommendationWork(p: Platform, tenantId: string, actor: string, id: string, input: z.infer<typeof LinkWorkInput>) {
  const current = await p.stores.records.latest<Stored<StrategicRecommendation>>('strategic_recommendations', tenantId, id);
  if (!current) throw Errors.notFound('Recommendation');
  if (['proposed', 'rejected', 'superseded'].includes(current.status)) throw Errors.conflict('Accept the recommendation before creating work for it');
  return writeRevision(p.stores.records, 'strategic_recommendations', writeCtx(p, tenantId, actor, current.dataOrigin), id, {
    ...strip(current),
    linkedWork: { kind: input.kind, id: input.id, createdBy: actor },
  }, { expectedLatestRevision: input.expectedRevision, changeReason: `linked ${input.kind}` });
}

/**
 * Record an outcome. It becomes available to the monthly cycle after the
 * month it is recorded in, so the next report can learn from it.
 */
export async function recordOutcome(p: Platform, tenantId: string, actor: string, recommendationId: string, input: z.infer<typeof RecommendationOutcomeInput>) {
  const rec = await p.stores.records.latest<Stored<StrategicRecommendation>>('strategic_recommendations', tenantId, recommendationId);
  if (!rec) throw Errors.notFound('Recommendation');
  const idemKey = `${tenantId}:outcome:${input.idempotencyKey}`;
  const { idempotencyKey, ...payload } = input;
  const payloadHash = hashOf({ recommendationId, ...payload });
  const prior = await p.stores.state.get<{ id: string; payloadHash: string }>(STATE.idempotency, idemKey);
  if (prior) {
    if (prior.value.payloadHash !== payloadHash) throw Errors.conflict('Idempotency key was used for a different outcome');
    return { outcome: 'duplicate' as const, id: prior.value.id };
  }
  if (input.statusAfter !== rec.status && !TRANSITIONS[rec.status].includes(input.statusAfter)) throw Errors.conflict(`A ${rec.status} recommendation cannot become ${input.statusAfter}`);
  const outcomeId = deterministicId('out', tenantId, recommendationId, idempotencyKey);
  const recordedMonth = periodKeyFor(p.now(), 'month');
  const written = await writeRevision(p.stores.records, 'recommendation_outcomes', writeCtx(p, tenantId, actor, rec.dataOrigin), outcomeId, {
    entity: 'recommendation_outcome',
    outcomeId,
    recommendationId,
    ...payload,
    recordedByUserId: actor,
    availableFromPeriod: recordedMonth,
  } satisfies Omit<RecommendationOutcome, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'>);
  if (input.statusAfter !== rec.status) {
    await writeRevision(p.stores.records, 'strategic_recommendations', writeCtx(p, tenantId, actor, rec.dataOrigin), recommendationId, { ...strip(rec), status: input.statusAfter }, { expectedLatestRevision: rec.revision, changeReason: `outcome recorded: ${input.statusAfter}` });
  }
  await p.stores.state.runTransaction((tx) => tx.set(STATE.idempotency, idemKey, { id: outcomeId, payloadHash }));
  return { outcome: 'accepted' as const, id: outcomeId, revision: written.revision!, availableFromPeriod: recordedMonth };
}

/** Outcomes the month-close run for `periodKey` may learn from (recorded before its cutoff). */
export async function outcomesForCycle(p: Platform, tenantId: string, cyclePeriodKey: string, dataCutoffAt: string) {
  const all = (await p.stores.records.list<Stored<RecommendationOutcome>>('recommendation_outcomes', tenantId, { asOf: dataCutoffAt, limit: 500 })).items;
  return all.filter((o) => o.availableFromPeriod <= nextMonthKey(cyclePeriodKey));
}
