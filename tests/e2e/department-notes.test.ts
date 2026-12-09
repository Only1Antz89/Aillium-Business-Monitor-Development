/**
 * Department notes: the month is logged daily, Business Dev previews the
 * summary from the notes, a department that never submits gets its summary
 * compiled from them, and a department with no work is flagged.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DEPARTMENTS, FIXTURE_TENANT_ID as T, departments } from '../../fixtures/intaillium/index.js';
import { syncDepartments } from '../../services/domain/business.js';
import { openSubmissionMonth, refreshSubmissionStatuses } from '../../services/domain/submissions.js';
import { startHarness, type Harness } from '../helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const ingest = { scopes: ['abmd.ingest' as const], kind: 'service' as const };
const line = (text: string) => ({ text, kind: 'agent_commentary' as const, evidence: [] });

describe('department notes', () => {
  it('previews the month from daily notes without generating anything, and flags quiet departments', async () => {
    h = await startHarness({ start: '2026-11-20T18:00:00Z' });
    await syncDepartments(h.rt.p, T, 'test', departments());
    const mk = DEPARTMENTS.marketing;
    const r = await h.call('POST', '/v1/ingest/department-notes', {
      ...ingest,
      body: {
        notes: [
          { departmentId: mk, noteDate: '2026-11-03', source: 'activity', author: { type: 'system', id: 'core' }, activity: { tasksCompleted: 4, requestsHandled: 2 } },
          { departmentId: mk, noteDate: '2026-11-03', source: 'agent', author: { type: 'agent', id: 'agent_fixture_marketing' }, workDone: [line('Drafted the December newsletter')], challenges: [line('Ask jane@example.com for the brand assets')] },
          { departmentId: mk, noteDate: '2026-11-10', source: 'agent', author: { type: 'agent', id: 'agent_fixture_marketing' }, workDone: [line('Drafted the December newsletter'), line('Scheduled three LinkedIn posts')], achievements: [line('Newsletter open rate above target')] },
          { departmentId: mk, noteDate: '2026-11-25', source: 'agent', author: { type: 'agent', id: 'agent_fixture_marketing' }, workDone: [line('Future note')] },
          { departmentId: 'dept_unknown', noteDate: '2026-11-03', source: 'agent', author: { type: 'agent', id: 'x' } },
        ],
      },
    });
    expect(r.status).toBe(200);
    expect(r.body.accepted).toBe(3);
    expect(r.body.results.filter((x: any) => x.outcome === 'rejected').map((x: any) => x.reason)).toEqual(['Notes cannot be dated in the future', 'Department is not taking part']);

    // Re-sending the same day unchanged is a no-op; changing it adds a revision.
    const again = await h.call('POST', '/v1/ingest/department-notes', { ...ingest, body: { notes: [{ departmentId: mk, noteDate: '2026-11-03', source: 'activity', author: { type: 'system', id: 'core' }, activity: { tasksCompleted: 4, requestsHandled: 2 } }] } });
    expect(again.body.results[0].outcome).toBe('unchanged');

    const pv = await h.call('GET', '/v1/submissions/preview?period=M:2026-11');
    expect(pv.status).toBe(200);
    expect(pv.body.generated).toBe('from_notes');
    const m = pv.body.departments.find((d: any) => d.departmentId === mk);
    expect(m.notes).toMatchObject({ count: 3, daysRecorded: 2, lastNoteDate: '2026-11-10' });
    expect(m.activity).toEqual({ tasksCompleted: 4, requestsHandled: 2 });
    // Newest first, one line per point, contact details removed.
    expect(m.draft.objectives.map((i: any) => i.text)).toEqual(['Drafted the December newsletter', 'Scheduled three LinkedIn posts']);
    expect(m.draft.achievements[0].text).toBe('Newsletter open rate above target');
    expect(m.draft.challenges[0].text).toBe('Ask [email removed] for the brand assets');
    // Work on 2 days by the 20th: worth a nudge, not an alarm.
    expect(m.utilisation.state).toBe('quiet');
    expect(m.utilisation.message).toMatch(/only 2 days/);

    const finance = pv.body.departments.find((d: any) => d.departmentId === DEPARTMENTS.finance);
    expect(finance.utilisation.state).toBe('no_activity');
    expect(finance.utilisation.message).toMatch(/under-used: the Support guide/);
    expect(finance.utilisation.supportGuidePath).toBe('/support-guide');

    const one = await h.call('GET', `/v1/submissions/preview?period=M:2026-11&departmentId=${mk}`);
    expect(one.body.departments).toHaveLength(1);
    const log = await h.call('GET', `/v1/departments/${mk}/notes?period=M:2026-11`);
    expect(log.body.notes).toHaveLength(3);

    // A department-scoped assertion can't write another department's notes.
    expect((await h.call('POST', '/v1/ingest/department-notes', { ...ingest, departmentIds: [DEPARTMENTS.finance], body: { notes: [{ departmentId: mk, noteDate: '2026-11-04', source: 'agent', author: { type: 'agent', id: 'x' } }] } })).status).toBe(403);
    // Readers can't send notes; ingestion is Core's.
    expect((await h.call('POST', '/v1/ingest/department-notes', { body: { notes: [{ departmentId: mk, noteDate: '2026-11-03', source: 'human', author: { type: 'human', id: 'u' } }] } })).status).toBe(403);
  });

  it('compiles the summary from notes when nobody submits, and marks departments with no work unavailable', async () => {
    h = await startHarness({ start: '2026-11-15T09:00:00Z' });
    await syncDepartments(h.rt.p, T, 'test', departments());
    const mk = DEPARTMENTS.marketing;
    const fin = DEPARTMENTS.finance;
    await h.call('POST', '/v1/ingest/department-notes', {
      ...ingest,
      body: {
        notes: [
          { departmentId: mk, noteDate: '2026-11-12', source: 'agent', author: { type: 'agent', id: 'a' }, workDone: [line('Launched the winter campaign')], risks: [line('Ad budget may run out early')] },
          { departmentId: fin, noteDate: '2026-11-12', source: 'activity', author: { type: 'system', id: 'core' }, activity: { invoicesIssued: 3 } },
        ],
      },
    });
    h.clock.set('2026-12-01T09:00:00Z');
    await openSubmissionMonth(h.rt.p, T, 'M:2026-11');
    h.clock.set('2026-12-31T09:00:00Z'); // past every deadline and grace period
    await refreshSubmissionStatuses(h.rt.p, T, 'M:2026-11');
    await refreshSubmissionStatuses(h.rt.p, T, 'M:2026-11');
    const subs = (await h.call('GET', '/v1/submissions?period=M:2026-11&limit=50')).body.items;
    const m = subs.find((s: any) => s.departmentId === mk);
    expect(m).toMatchObject({ status: 'submitted', submittedBy: { type: 'system', id: 'abmd-department-notes' } });
    expect(m.objectives[0].text).toBe('Launched the winter campaign');
    expect(m.risks[0].text).toBe('Ad budget may run out early');
    const f = subs.find((s: any) => s.departmentId === fin);
    expect(f.status).toBe('submitted');
    expect(f.objectives[0].text).toBe('Recorded activity this month: invoices issued: 3.');
    const product = subs.find((s: any) => s.departmentId === DEPARTMENTS.product);
    expect(['unavailable']).toContain(product.status);
  });
});
