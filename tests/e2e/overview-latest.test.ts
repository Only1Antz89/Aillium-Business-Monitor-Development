/** Before any month close, the overview shows the latest real day, not "missing". */
import { afterEach, describe, expect, it } from 'vitest';
import { FIXTURE_TENANT_ID as T, dailyEnquiries } from '../../fixtures/intaillium/index.js';
import { ingestObservations } from '../../services/domain/kpis.js';
import { startHarness, type Harness } from '../helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('overview headline figures', () => {
  it('uses the latest daily figure when no monthly figure exists yet', async () => {
    h = await startHarness({ start: '2026-12-08T22:00:00Z' });
    const dec = dailyEnquiries('M:2026-12').filter((o) => o.periodKey <= 'D:2026-12-07');
    await ingestObservations(h.rt.p, T, 'test', { batchId: 'b_daily_dec', granularity: 'aggregate', observations: dec });
    const r = await h.call('GET', '/v1/overview');
    expect(r.status).toBe(200);
    const enquiries = r.body.performance.find((k: { kpiId: string }) => k.kpiId === 'qualified_enquiries');
    expect(enquiries.latest.periodKey).toBe('D:2026-12-07');
    expect(enquiries.reason).toBeNull();
    expect(r.body.states).not.toContain('collecting_initial_data');
    // A KPI with no figure at all stays missing, never zero.
    const mrr = r.body.performance.find((k: { kpiId: string }) => k.kpiId === 'monthly_recurring_revenue');
    expect(mrr.latest).toBeNull();
  });
});
