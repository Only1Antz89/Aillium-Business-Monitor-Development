/**
 * Rate limits and concurrency against the in-process service (memory
 * stores). These prove the limits and idempotency rules hold under bursts.
 * They say nothing about Cloud Run or Firestore latency, which need gcp-dev.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { monthlyObservations } from '../../fixtures/intaillium/index.js';
import { RateLimiter } from '../../services/shared/auth.js';
import { startHarness, type Harness } from '../helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const READ = ['abmd.read'] as const;
const INGEST = ['abmd.ingest'] as const;

describe('rate limiter', () => {
  it('allows the limit per key per minute, then refuses until the window resets', () => {
    let now = 0;
    const limiter = new RateLimiter(3, () => now);
    for (let i = 0; i < 3; i += 1) limiter.check('a');
    expect(() => limiter.check('a')).toThrow('Too many requests');
    limiter.check('b');
    now = 60_000;
    expect(() => limiter.check('a')).not.toThrow();
  });
});

describe('API under bursts', () => {
  it('returns 429 with Retry-After once a caller passes the read limit, without affecting others', async () => {
    h = await startHarness({ limits: { readsPerMinute: 20, writesPerMinute: 5 } });
    const token = () => h!.signer.sign({ scopes: [...READ] });
    const statuses: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const res = await fetch(`${h.url}/v1/overview`, { headers: { authorization: `Bearer ${await token()}` } });
      statuses.push(res.status);
      if (res.status === 429) {
        expect(res.headers.get('retry-after')).toBe('60');
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe('rate_limited');
      } else await res.arrayBuffer();
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(20);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    // A different person is not affected.
    const other = await fetch(`${h.url}/v1/overview`, { headers: { authorization: `Bearer ${await h.signer.sign({ scopes: [...READ], sub: 'someone_else' })}` } });
    expect(other.status).toBe(200);
  });

  it('serves 200 concurrent reads within the default limit and keeps every response tenant-scoped', async () => {
    h = await startHarness();
    const started = performance.now();
    const results = await Promise.all(Array.from({ length: 200 }, () => h!.call('GET', '/v1/overview', { scopes: [...READ] })));
    const elapsed = performance.now() - started;
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(new Set(results.map((r) => JSON.stringify(r.body.states)))).toHaveProperty('size', 1);
    // In-process only: a sanity bound, not a production latency claim.
    expect(elapsed).toBeLessThan(20_000);
  });

  it('stores a batch once when the same batch arrives many times at once', async () => {
    h = await startHarness({ limits: { writesPerMinute: 100 } });
    const batch = { batchId: 'b_burst', granularity: 'aggregate', observations: monthlyObservations('M:2026-11', 0, h.clock.now()) };
    const results = await Promise.all(Array.from({ length: 20 }, () => h!.call('POST', '/v1/ingest/observations', { scopes: [...INGEST], kind: 'service', body: batch })));
    // Every caller gets a success: the first stores it, the rest see a duplicate.
    expect(results.map((r) => r.status).filter((s) => s >= 300)).toEqual([]);
    const accepted = results.reduce((n, r) => n + r.body.accepted, 0);
    expect(accepted).toBe(batch.observations.length);
    const series = await h.call('GET', `/v1/kpis/${batch.observations[0].kpiId}/series?granularity=month&from=M:2026-11&to=M:2026-11`, { scopes: [...READ] });
    expect(series.status).toBe(200);
    expect(series.body.points[0].revision).toBe(1);
  });
});
