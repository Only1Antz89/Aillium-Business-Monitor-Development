/** Fixture figures are labelled as test data wherever a series is shown. */
import { afterEach, describe, expect, it } from 'vitest';
import { FIXTURE_TENANT_ID as T, monthlyObservations } from '../../fixtures/intaillium/index.js';
import { ingestObservations } from '../../services/domain/kpis.js';
import { startHarness, type Harness } from '../helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('performance labelling', () => {
  it('marks fixture points and KPIs as test data, and leaves missing periods unlabelled', async () => {
    h = await startHarness({ start: '2026-12-07T07:00:00Z' });
    await ingestObservations(h.rt.p, T, 'test', { batchId: 'b_label', granularity: 'aggregate', observations: monthlyObservations('M:2026-11', 0, h.clock.now()) });
    const r = await h.call('GET', '/v1/performance?granularity=month');
    expect(r.status).toBe(200);
    expect(r.body.isTestData).toBe(true);
    const kpi = r.body.kpis.find((k: { points: unknown[] }) => k.points.length);
    expect(kpi.isTestData).toBe(true);
    const nov = kpi.points.find((p: { periodKey: string }) => p.periodKey === 'M:2026-11');
    expect(nov.dataOrigin).not.toBe('live');
    const missing = kpi.points.find((p: { state: string }) => p.state === 'missing');
    if (missing) expect(missing.dataOrigin).toBeNull();
  });
});
