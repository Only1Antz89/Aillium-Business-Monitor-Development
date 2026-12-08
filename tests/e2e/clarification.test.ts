/**
 * Clarification loop: a reviewer asks a department to clarify its summary,
 * Core learns about it from /v1/ingest/state, and a resubmission with a new
 * idempotency key clears it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DEPARTMENTS, FIXTURE_TENANT_ID as T, departments, submission } from '../../fixtures/intaillium/index.js';
import { syncDepartments } from '../../services/domain/business.js';
import { openSubmissionMonth } from '../../services/domain/submissions.js';
import { STATE } from '../../services/shared/store/types.js';
import { startHarness, type Harness } from '../helpers.js';

const MONTH = 'M:2026-11';
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('summary clarification', () => {
  it('lists departments asked to clarify and clears them after a resubmission', async () => {
    h = await startHarness({ start: '2026-12-02T09:00:00Z' });
    await syncDepartments(h.rt.p, T, 'test', departments());
    await openSubmissionMonth(h.rt.p, T, MONTH);
    await h.rt.p.stores.state.runTransaction((tx) => tx.set(STATE.settings, `${T}:submission-month`, { periodKey: MONTH }));
    const dept = DEPARTMENTS.marketing;
    const sent = await h.call('POST', '/v1/ingest/department-summaries', { scopes: ['abmd.ingest'], kind: 'service', departmentIds: [dept], body: submission(dept, MONTH) });
    expect(sent.status).toBeLessThan(300);

    let state = await h.call('GET', '/v1/ingest/state', { scopes: ['abmd.ingest'], kind: 'service' });
    expect(state.body.clarifications).toEqual([]);

    const subs = await h.call('GET', `/v1/submissions?period=${MONTH}`);
    const row = subs.body.items.find((s: { departmentId: string }) => s.departmentId === dept);
    const review = await h.call('POST', `/v1/submissions/${row.id}/review`, { scopes: ['abmd.read', 'abmd.admin'], body: { action: 'request_clarification', note: 'Which campaign drove the enquiries?', expectedRevision: row.revision } });
    expect(review.status).toBeLessThan(300);

    state = await h.call('GET', '/v1/ingest/state', { scopes: ['abmd.ingest'], kind: 'service' });
    expect(state.body.clarifications).toEqual([{ departmentId: dept, revision: expect.any(Number), request: 'Which campaign drove the enquiries?' }]);

    const again = await h.call('POST', '/v1/ingest/department-summaries', { scopes: ['abmd.ingest'], kind: 'service', departmentIds: [dept], body: { ...submission(dept, MONTH), idempotencyKey: `fixture-submission-${dept}-r${state.body.clarifications[0].revision}` } });
    expect(again.status).toBeLessThan(300);
    state = await h.call('GET', '/v1/ingest/state', { scopes: ['abmd.ingest'], kind: 'service' });
    expect(state.body.clarifications).toEqual([]);
  });
});
