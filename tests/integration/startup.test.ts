// The orchestrator listens before tenant seeding finishes (Cloud Run start-up
// check), so health answers at once and internal calls wait for seeding.
import { describe, expect, it } from 'vitest';
import { startHarness } from '../helpers.js';

describe('start-up readiness', () => {
  it('answers /healthz before seeding finishes and holds internal calls until it does', async () => {
    let finish!: () => void;
    const ready = new Promise<void>((r) => (finish = r));
    const h = await startHarness({ ready });
    try {
      const health = await h.call('GET', '/healthz');
      expect(health.status).toBe(200);
      expect((await h.call('GET', '/health')).status).toBe(200);

      let settled = false;
      const pending = h.internal('/internal/outbox').then((r) => {
        settled = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(settled).toBe(false);

      finish();
      const res = await pending;
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    } finally {
      await h.close();
    }
  });
});
