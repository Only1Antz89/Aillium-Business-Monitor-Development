/** The weekly briefing is curated once, on the daily cycle for the last day of a week. */
import { afterEach, describe, expect, it } from 'vitest';
import { MOCK_WORKERS } from '../../intelligence/mocks/index.js';
import { startHarness, type Harness } from '../helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('weekly news', () => {
  it('says news is not set up when there is no curation worker', async () => {
    h = await startHarness({ start: '2026-12-08T05:00:00Z', workers: { news_curation: MOCK_WORKERS.news_curation }, mutate: (cfg) => { cfg.mockWorkersAllowed = false; } });
    const r = await h.call('GET', '/v1/news');
    expect(r.status).toBe(200);
    expect(r.body.briefings).toEqual([]);
    expect(r.body.state).toBe('news_not_set_up');
  });

  it('curates the finished week on Monday, labels mock output as test data, and skips other days', async () => {
    h = await startHarness({ start: '2026-12-07T05:00:00Z', workers: { news_curation: MOCK_WORKERS.news_curation } }); // Monday: the cycle covers Sunday 6 Dec.
    const run = await h.internal('/internal/daily');
    expect(run.status).toBe(200);
    let r = await h.call('GET', '/v1/news');
    expect(r.body.state).toBe('available');
    expect(r.body.briefings[0].weekKey).toBe('W:2026-W49');
    expect(r.body.briefings[0].isTestData).toBe(true);
    expect(r.body.isTestData).toBe(true);
    for (const item of r.body.briefings[0].items) expect(item.url).toMatch(/^https:\/\//);

    // Tuesday's cycle (for Monday) does not curate again.
    h.clock.set('2026-12-08T05:00:00Z');
    await h.internal('/internal/daily');
    r = await h.call('GET', '/v1/news');
    expect(r.body.briefings).toHaveLength(1);
  });
});
