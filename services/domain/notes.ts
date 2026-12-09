/**
 * Department working notes: the month is written down as it happens.
 *
 * Core sends a note per department per day: counters it calculated from
 * activity, plus whatever the department agent (or a person) wrote about the
 * work. Business Dev's monthly summary is a live preview built from these
 * notes (no model call when it is opened), and at the end of the grace period
 * a department that never submitted gets its summary compiled from its notes
 * instead of being marked unavailable. A department with no work recorded is
 * flagged as possibly unneeded or under-used.
 */
import type { DepartmentNoteInput, DepartmentNotesBatch } from '../../contracts/src/api.js';
import type { DepartmentNote, DepartmentRegistryEntry, DepartmentSummary, SubmissionItem } from '../../contracts/src/entities.js';
import { Errors } from '../shared/errors.js';
import { deterministicId, hashOf } from '../shared/hash.js';
import { writeRevision } from '../shared/records.js';
import { isoWeek, londonParts, periodBounds, periodKeyFor } from '../shared/time.js';
import { listDepartments } from './business.js';
import { writeCtx, type Platform } from './platform.js';

type Stored<X> = X & { tenantId: string; id: string; revision: number; recordedAt: string; dataOrigin: 'live' | 'fixture' | 'mock' };

export const NOTE_SECTIONS = ['workDone', 'objectives', 'achievements', 'missedTargets', 'challenges', 'risks', 'opportunities', 'resourceConstraints', 'dependencies', 'suggestedImprovements'] as const;
export type NoteSection = (typeof NOTE_SECTIONS)[number];
/** Summary sections a draft fills. Work done counts as progress on objectives. */
const DRAFT_SECTIONS = ['objectives', 'achievements', 'missedTargets', 'challenges', 'risks', 'opportunities', 'resourceConstraints', 'dependencies', 'suggestedImprovements'] as const;
export type DraftSection = (typeof DRAFT_SECTIONS)[number];

export const SUPPORT_GUIDE_PATH = '/support-guide';

export const noteId = (tenantId: string, departmentId: string, date: string, source: string) => deterministicId('note', tenantId, departmentId, date, source);

/** Remove contact details; Core already does this, ABMD does it again. */
export function redact(text: string) {
  return text
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email removed]')
    .replace(/(?:\+?\d[\d\s().-]{8,}\d)/g, '[number removed]')
    .trim()
    .slice(0, 2000);
}

function cleanItems(items: SubmissionItem[]): SubmissionItem[] {
  return items.map((i) => ({ ...i, text: redact(i.text) })).filter((i) => i.text.length > 0);
}

function weekKeyOf(date: string) {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const w = isoWeek(y, m, d);
  return `W:${w.weekYear}-W${String(w.week).padStart(2, '0')}`;
}

export async function ingestNotes(p: Platform, tenantId: string, actor: string, batch: DepartmentNotesBatch) {
  const departments = new Map((await listDepartments(p, tenantId)).map((d) => [d.departmentId, d]));
  const today = periodKeyFor(p.now(), 'day').slice(2);
  const results: Array<{ departmentId: string; noteDate: string; outcome: 'accepted' | 'unchanged' | 'rejected'; reason?: string; id?: string }> = [];
  for (const n of batch.notes) {
    const dept = departments.get(n.departmentId);
    if (!dept || dept.status !== 'active' || !dept.participation.enabled) {
      results.push({ departmentId: n.departmentId, noteDate: n.noteDate, outcome: 'rejected', reason: 'Department is not taking part' });
      continue;
    }
    if (n.noteDate > today) {
      results.push({ departmentId: n.departmentId, noteDate: n.noteDate, outcome: 'rejected', reason: 'Notes cannot be dated in the future' });
      continue;
    }
    const body = noteBody(n);
    const id = noteId(tenantId, n.departmentId, n.noteDate, n.source);
    const current = await p.stores.records.latest<Stored<DepartmentNote>>('department_notes', tenantId, id);
    if (current && hashOf(stripEnvelope(current)) === hashOf(body)) {
      results.push({ departmentId: n.departmentId, noteDate: n.noteDate, outcome: 'unchanged', id });
      continue;
    }
    await writeRevision(p.stores.records, 'department_notes', writeCtx(p, tenantId, actor), id, body, { changeReason: current ? 'note updated' : null });
    results.push({ departmentId: n.departmentId, noteDate: n.noteDate, outcome: 'accepted', id });
  }
  return { results, accepted: results.filter((r) => r.outcome === 'accepted').length };
}

function noteBody(n: DepartmentNoteInput) {
  const sections = Object.fromEntries(NOTE_SECTIONS.map((s) => [s, cleanItems(n[s])])) as Record<NoteSection, SubmissionItem[]>;
  return {
    entity: 'department_note' as const,
    departmentId: n.departmentId,
    period: `M:${n.noteDate.slice(0, 7)}`,
    noteDate: n.noteDate,
    weekKey: weekKeyOf(n.noteDate),
    source: n.source,
    author: n.author,
    ...sections,
    activity: n.activity,
  };
}

function stripEnvelope<T extends Record<string, unknown>>(r: T) {
  const { tenantId: _t, id: _i, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...rest } = r;
  return rest;
}

export async function notesFor(p: Platform, tenantId: string, periodKey: string, departmentId?: string) {
  const items = (await p.stores.records.list<Stored<DepartmentNote>>('department_notes', tenantId, { where: { period: periodKey, ...(departmentId ? { departmentId } : {}) }, limit: 5000 })).items;
  return items.sort((a, b) => b.noteDate.localeCompare(a.noteDate) || a.source.localeCompare(b.source));
}

const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Newest first, one line per distinct point. Deterministic: no model call. */
export function draftFrom(notes: DepartmentNote[]): Record<DraftSection, SubmissionItem[]> {
  const out = Object.fromEntries(DRAFT_SECTIONS.map((s) => [s, [] as SubmissionItem[]])) as Record<DraftSection, SubmissionItem[]>;
  const seen = Object.fromEntries(DRAFT_SECTIONS.map((s) => [s, new Set<string>()])) as Record<DraftSection, Set<string>>;
  for (const n of notes) {
    for (const s of NOTE_SECTIONS) {
      const target: DraftSection = s === 'workDone' ? 'objectives' : s;
      for (const item of n[s]) {
        const key = norm(item.text);
        if (!key || seen[target].has(key) || out[target].length >= 50) continue;
        seen[target].add(key);
        out[target].push(item);
      }
    }
  }
  return out;
}

export type Utilisation = 'active' | 'quiet' | 'no_activity';

function hasContent(n: DepartmentNote) {
  return NOTE_SECTIONS.some((s) => n[s].length > 0) || Object.values(n.activity).some((v) => v > 0);
}

export function utilisationOf(dept: DepartmentRegistryEntry, notes: DepartmentNote[], monthFractionElapsed: number): { state: Utilisation; message: string | null } {
  const activeDays = new Set(notes.filter(hasContent).map((n) => n.noteDate)).size;
  if (activeDays === 0) {
    if (monthFractionElapsed < 0.25) return { state: 'quiet', message: null };
    return {
      state: 'no_activity',
      message: `No work has been recorded for ${dept.displayName} this month. If the business needs this department now, it is under-used: the Support guide shows how to give its agent work. If it isn't needed yet, an admin can turn off its monthly summary.`,
    };
  }
  if (monthFractionElapsed >= 0.5 && activeDays <= 2) {
    return { state: 'quiet', message: `${dept.displayName} has recorded work on only ${activeDays} day${activeDays === 1 ? '' : 's'} this month. It may be under-used: see the Support guide for what its agent can take on.` };
  }
  return { state: 'active', message: null };
}

function monthFraction(p: Platform, periodKey: string) {
  const b = periodBounds(periodKey);
  const start = new Date(b.startUtc).getTime();
  const end = new Date(b.endUtc).getTime();
  return Math.min(1, Math.max(0, (p.now().getTime() - start) / (end - start)));
}

/**
 * Live preview of the month's summary for each department (or one), built
 * from notes so far. Opening it never generates anything.
 */
export async function previewMonth(p: Platform, tenantId: string, periodKey?: string, departmentId?: string) {
  const period = periodKey ?? periodKeyFor(p.now(), 'month');
  if (!/^M:\d{4}-\d{2}$/.test(period)) throw Errors.invalid('Use a month key such as M:2026-12');
  const all = await notesFor(p, tenantId, period, departmentId);
  const depts = (await listDepartments(p, tenantId)).filter((d) => d.status === 'active' && d.participation.enabled && (!departmentId || d.departmentId === departmentId));
  if (departmentId && !depts.length) throw Errors.notFound('Department');
  const fraction = monthFraction(p, period);
  const subs = (await p.stores.records.list<Stored<DepartmentSummary>>('department_summaries', tenantId, { where: { period }, limit: 500 })).items;
  const departments = depts.map((d) => {
    const notes = all.filter((n) => n.departmentId === d.departmentId);
    const activity: Record<string, number> = {};
    for (const n of notes) for (const [k, v] of Object.entries(n.activity)) activity[k] = (activity[k] ?? 0) + v;
    const sub = subs.find((s) => s.departmentId === d.departmentId) ?? null;
    const util = utilisationOf(d, notes, fraction);
    return {
      departmentId: d.departmentId,
      displayName: d.displayName,
      supervision: d.supervision,
      submission: sub ? { id: sub.id, status: sub.status, submittedAt: sub.submittedAt, submittedBy: sub.submittedBy, revision: sub.revision } : null,
      notes: {
        count: notes.length,
        daysRecorded: new Set(notes.filter(hasContent).map((n) => n.noteDate)).size,
        lastNoteDate: notes[0]?.noteDate ?? null,
        bySource: { activity: notes.filter((n) => n.source === 'activity').length, agent: notes.filter((n) => n.source === 'agent').length, human: notes.filter((n) => n.source === 'human').length },
      },
      activity,
      draft: draftFrom(notes),
      weeks: [...new Set(notes.map((n) => n.weekKey))].sort(),
      utilisation: { ...util, supportGuidePath: util.message ? SUPPORT_GUIDE_PATH : null },
      isTestData: notes.some((n) => n.dataOrigin !== 'live'),
    };
  });
  return {
    period,
    monthElapsed: Math.round(fraction * 100) / 100,
    generated: 'from_notes' as const,
    departments,
    isTestData: departments.some((d) => d.isTestData) || p.config.fixtureMode,
  };
}

/** Recent notes for one department (for the log view). */
export async function listNotes(p: Platform, tenantId: string, periodKey: string, departmentId: string) {
  return (await notesFor(p, tenantId, periodKey, departmentId)).map((n) => ({ id: n.id, revision: n.revision, ...stripEnvelope(n), isTestData: n.dataOrigin !== 'live' }));
}

/**
 * Called at the end of the grace period for a department that never
 * submitted: build its summary from its notes. Returns null when there is
 * nothing to compile.
 */
export async function compileFromNotes(p: Platform, tenantId: string, periodKey: string, departmentId: string): Promise<{ sections: Record<DraftSection, SubmissionItem[]>; noteCount: number; activeDays: number } | null> {
  const notes = (await notesFor(p, tenantId, periodKey, departmentId)).filter(hasContent);
  if (!notes.length) return null;
  const draft = draftFrom(notes);
  if (DRAFT_SECTIONS.every((s) => !draft[s].length)) {
    // Only counters: say what was done in one line so the month is not empty.
    const totals: Record<string, number> = {};
    for (const n of notes) for (const [k, v] of Object.entries(n.activity)) totals[k] = (totals[k] ?? 0) + v;
    const line = Object.entries(totals).filter(([, v]) => v > 0).map(([k, v]) => `${k.replace(/([A-Z])/g, ' $1').toLowerCase()}: ${v}`).join(', ');
    if (!line) return null;
    draft.objectives.push({ text: `Recorded activity this month: ${line}.`, kind: 'agent_commentary', evidence: [] });
  }
  return { sections: draft, noteCount: notes.length, activeDays: new Set(notes.map((n) => n.noteDate)).size };
}

export function londonDate(d: Date) {
  const lp = londonParts(d);
  return `${lp.year}-${String(lp.month).padStart(2, '0')}-${String(lp.day).padStart(2, '0')}`;
}
