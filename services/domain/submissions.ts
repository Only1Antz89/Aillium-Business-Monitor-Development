/**
 * Monthly department intelligence submissions (brief section 12).
 *
 * Every active, participating department in the registry gets a record for
 * the month. No department list is hard-coded: a department created in
 * AilliumOS appears through the department sync and takes part with no code
 * change. Verified facts must point at evidence that exists; agent and human
 * commentary is labelled as commentary.
 */
import type { z } from 'zod';
import type { DepartmentSubmissionInput, SubmissionReviewInput } from '../../contracts/src/api.js';
import type { DepartmentRegistryEntry, DepartmentSummary, SubmissionStatus } from '../../contracts/src/entities.js';
import { Errors } from '../shared/errors.js';
import { deterministicId, hashOf } from '../shared/hash.js';
import { writeRevision } from '../shared/records.js';
import { STATE } from '../shared/store/types.js';
import { monthCloseSchedule } from '../shared/time.js';
import { getSettings, listDepartments } from './business.js';
import { compileFromNotes } from './notes.js';
import { writeCtx, type Platform } from './platform.js';

type Stored<X> = X & { tenantId: string };
const SECTIONS = ['objectives', 'achievements', 'missedTargets', 'challenges', 'risks', 'opportunities', 'resourceConstraints', 'dependencies', 'suggestedImprovements', 'previousRecommendationOutcomes'] as const;

export const submissionId = (tenantId: string, departmentId: string, periodKey: string) => deterministicId('sub', tenantId, departmentId, periodKey);

async function schedule(p: Platform, tenantId: string, periodKey: string) {
  const s = await getSettings(p, tenantId);
  return monthCloseSchedule(periodKey, s.reportingSchedule.deadlineDaysAfterMonthEnd, s.reportingSchedule.graceDays, p.config.schedule.monthCloseHourLocal);
}

function emptySummary(dept: DepartmentRegistryEntry, periodKey: string, deadlineAt: string, graceEndsAt: string, status: SubmissionStatus, reason: string | null) {
  return {
    entity: 'department_summary' as const,
    departmentId: dept.departmentId,
    period: periodKey,
    status,
    deadlineAt,
    graceEndsAt,
    submittedAt: null,
    submittedBy: null,
    objectives: [],
    kpiPerformance: [],
    achievements: [],
    missedTargets: [],
    challenges: [],
    risks: [],
    opportunities: [],
    resourceConstraints: [],
    dependencies: [],
    suggestedImprovements: [],
    supportingEvidence: [],
    previousRecommendationOutcomes: [],
    verifiedBy: null,
    clarificationRequest: null,
    unavailableReason: reason,
  };
}

/** Open the month for every participating department. Idempotent. */
export async function openSubmissionMonth(p: Platform, tenantId: string, periodKey: string) {
  const { deadlineAt, graceEndsAt } = await schedule(p, tenantId, periodKey);
  const departments = (await listDepartments(p, tenantId)).filter((d) => d.status === 'active' && d.participation.enabled);
  const opened: string[] = [];
  for (const dept of departments) {
    const id = submissionId(tenantId, dept.departmentId, periodKey);
    if (await p.stores.records.latest('department_summaries', tenantId, id)) continue;
    // A department with no active agent and no required submission is unavailable, not late.
    const status: SubmissionStatus = dept.participation.submissionRequired ? 'awaiting_submission' : 'unavailable';
    await writeRevision(p.stores.records, 'department_summaries', writeCtx(p, tenantId, 'abmd-orchestrator'), id, emptySummary(dept, periodKey, deadlineAt, graceEndsAt, status, status === 'unavailable' ? 'Submission not required for this department' : null), { changeReason: 'month opened' });
    opened.push(dept.departmentId);
  }
  return { periodKey, deadlineAt, graceEndsAt, opened, participating: departments.map((d) => d.departmentId) };
}

/** Verified facts must cite records that exist for this tenant. */
async function checkVerifiedFacts(p: Platform, tenantId: string, input: z.infer<typeof DepartmentSubmissionInput>) {
  const problems: Array<{ path: string; message: string }> = [];
  const items: Array<[string, { kind: string; evidence: Array<{ kind: string; id: string }> }]> = [];
  for (const s of SECTIONS) input[s].forEach((item, i) => items.push([`${s}.${i}`, item]));
  input.kpiPerformance.forEach((k, i) => items.push([`kpiPerformance.${i}.statement`, k.statement]));
  for (const [path, item] of items) {
    if (item.kind !== 'verified_fact') continue;
    if (!item.evidence.length) problems.push({ path, message: 'A verified fact needs evidence; label opinions as commentary' });
    for (const ev of item.evidence) {
      const table = ev.kind === 'kpi_observation' ? 'kpi_observations' : ev.kind === 'recommendation_outcome' ? 'recommendation_outcomes' : null;
      if (!table) continue;
      if (!(await p.stores.records.latest(table, tenantId, ev.id))) problems.push({ path, message: `Evidence ${ev.id} not found` });
    }
  }
  for (const [i, k] of input.kpiPerformance.entries()) {
    if (k.observationId && !(await p.stores.records.latest('kpi_observations', tenantId, k.observationId))) problems.push({ path: `kpiPerformance.${i}`, message: `Observation ${k.observationId} not found` });
  }
  if (problems.length) throw Errors.invalid('Submission rejected', problems);
}

export async function submitDepartmentSummary(p: Platform, tenantId: string, actor: string, input: z.infer<typeof DepartmentSubmissionInput>) {
  const dept = await p.stores.records.latest<Stored<DepartmentRegistryEntry>>('department_registry', tenantId, input.departmentId);
  if (!dept || dept.status !== 'active' || !dept.participation.enabled) throw Errors.invalid('This department is not taking part');
  const idemKey = `${tenantId}:sub:${input.idempotencyKey}`;
  const { idempotencyKey, ...payload } = input;
  const payloadHash = hashOf(payload);
  const prior = await p.stores.state.get<{ id: string; revision: number; payloadHash: string }>(STATE.idempotency, idemKey);
  if (prior) {
    if (prior.value.payloadHash !== payloadHash) throw Errors.conflict('Idempotency key was used for a different submission');
    return { outcome: 'duplicate' as const, id: prior.value.id, revision: prior.value.revision };
  }
  await checkVerifiedFacts(p, tenantId, input);
  const id = submissionId(tenantId, input.departmentId, input.periodKey);
  let current = await p.stores.records.latest<Stored<DepartmentSummary>>('department_summaries', tenantId, id);
  if (!current) {
    await openSubmissionMonth(p, tenantId, input.periodKey);
    current = await p.stores.records.latest<Stored<DepartmentSummary>>('department_summaries', tenantId, id);
    if (!current) throw Errors.invalid('This department is not taking part this month');
  }
  if (current.status === 'verified') throw Errors.conflict('A verified submission cannot be replaced');
  const now = p.now();
  const empty = !input.kpiPerformance.length && SECTIONS.every((s) => !input[s].length);
  const status: SubmissionStatus = input.unavailableReason ? 'unavailable' : empty || !input.kpiPerformance.length ? 'incomplete' : now.toISOString() > current.deadlineAt ? 'late' : 'submitted';
  const { departmentId, periodKey, submittedBy, unavailableReason, ...sections } = payload;
  const supportingEvidence = [...SECTIONS.flatMap((s) => input[s].flatMap((i) => i.evidence)), ...input.kpiPerformance.flatMap((k) => k.statement.evidence)].slice(0, 100);
  const written = await writeRevision(p.stores.records, 'department_summaries', writeCtx(p, tenantId, actor), id, {
    ...emptySummary(dept, periodKey, current.deadlineAt, current.graceEndsAt, status, unavailableReason),
    ...sections,
    supportingEvidence,
    submittedAt: now.toISOString(),
    submittedBy,
  }, { expectedLatestRevision: current.revision, changeReason: status === 'late' ? 'submitted after the deadline' : `submission ${status}` });
  await p.stores.state.runTransaction((tx) => tx.set(STATE.idempotency, idemKey, { id, revision: written.revision, payloadHash }));
  return { outcome: 'accepted' as const, id, revision: written.revision!, status };
}

export async function reviewSubmission(p: Platform, tenantId: string, actor: string, id: string, input: z.infer<typeof SubmissionReviewInput>) {
  const current = await p.stores.records.latest<Stored<DepartmentSummary>>('department_summaries', tenantId, id);
  if (!current) throw Errors.notFound('Submission');
  if (!['submitted', 'late', 'incomplete', 'requires_clarification'].includes(current.status)) throw Errors.conflict(`A ${current.status} submission cannot be reviewed`);
  if (input.action === 'verify' && current.status === 'incomplete') throw Errors.conflict('An incomplete submission cannot be verified');
  const { tenantId: _t, id: _i, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = current;
  return writeRevision(p.stores.records, 'department_summaries', writeCtx(p, tenantId, actor), id, {
    ...body,
    status: input.action === 'verify' ? 'verified' : 'requires_clarification',
    verifiedBy: input.action === 'verify' ? actor : null,
    clarificationRequest: input.action === 'request_clarification' ? input.note : null,
  }, { expectedLatestRevision: input.expectedRevision, changeReason: input.action === 'verify' ? 'verified by an authorised person' : 'clarification requested' });
}

/** Move overdue submissions on: late after the deadline, unavailable after grace. */
export async function refreshSubmissionStatuses(p: Platform, tenantId: string, periodKey: string) {
  const now = p.now().toISOString();
  const rows = (await p.stores.records.list<Stored<DepartmentSummary>>('department_summaries', tenantId, { where: { period: periodKey }, limit: 500 })).items;
  const changes: Array<{ departmentId: string; status: SubmissionStatus }> = [];
  for (const row of rows) {
    let next: SubmissionStatus | null = null;
    if (row.status === 'awaiting_submission' && now > row.graceEndsAt) next = 'unavailable';
    else if (row.status === 'awaiting_submission' && now > row.deadlineAt) next = 'late';
    else if (row.status === 'late' && !row.submittedAt && now > row.graceEndsAt) next = 'unavailable';
    if (!next) continue;
    const { tenantId: _t, id: _i, revision, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = row;
    if (next === 'unavailable') {
      // Nobody submitted: the month's notes become the summary rather than losing the month.
      const compiled = await compileFromNotes(p, tenantId, periodKey, row.departmentId);
      if (compiled) {
        await writeRevision(p.stores.records, 'department_summaries', writeCtx(p, tenantId, 'abmd-orchestrator'), row.id, {
          ...body,
          ...compiled.sections,
          status: 'submitted',
          submittedAt: p.now().toISOString(),
          submittedBy: { type: 'system', id: 'abmd-department-notes' },
          unavailableReason: null,
        }, { expectedLatestRevision: revision, changeReason: `compiled from ${compiled.noteCount} daily note(s) over ${compiled.activeDays} day(s)` });
        changes.push({ departmentId: row.departmentId, status: 'submitted' });
        continue;
      }
    }
    await writeRevision(p.stores.records, 'department_summaries', writeCtx(p, tenantId, 'abmd-orchestrator'), row.id, {
      ...body,
      status: next,
      unavailableReason: next === 'unavailable' ? 'No submission and no work recorded this month' : body.unavailableReason,
    }, { expectedLatestRevision: revision, changeReason: `status ${next}` });
    changes.push({ departmentId: row.departmentId, status: next });
  }
  return changes;
}

export async function listSubmissions(p: Platform, tenantId: string, periodKey: string, asOf?: string) {
  return (await p.stores.records.list<Stored<DepartmentSummary>>('department_summaries', tenantId, { where: { period: periodKey }, limit: 500, asOf })).items;
}

/**
 * Departments asked to clarify their summary for this month, so Core can ask
 * the department again. Only the reviewer's note and the revision go back;
 * the resubmission uses a new idempotency key per revision.
 */
export async function pendingClarifications(p: Platform, tenantId: string, periodKey: string) {
  const out: Array<{ departmentId: string; revision: number; request: string | null }> = [];
  for (const dept of await listDepartments(p, tenantId)) {
    if (dept.status !== 'active' || !dept.participation.enabled) continue;
    const latest = await p.stores.records.latest<Stored<DepartmentSummary>>('department_summaries', tenantId, submissionId(tenantId, dept.departmentId, periodKey));
    if (latest?.status === 'requires_clarification') out.push({ departmentId: dept.departmentId, revision: latest.revision, request: latest.clarificationRequest });
  }
  return out;
}
