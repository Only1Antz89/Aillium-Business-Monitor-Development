/** Durable usage ledger: atomic reservations, exhaustion, ambiguous calls, replays. */
import { describe, expect, it } from 'vitest';
import { BudgetLedger } from '../../services/shared/budget.js';
import { loadConfig } from '../../services/shared/config.js';
import { createMemoryStores } from '../../services/shared/store/memory.js';

const T = '00000000-0000-4000-8000-00000000a1b1';

function ledger(monthly = 100, perExec = 50) {
  const { config } = loadConfig('test', {});
  const profiles = structuredClone(config.modelProfiles);
  const m = profiles.find((p) => p.profileId === 'mock-strategy')!;
  m.monthlyBudgetMinor = monthly;
  m.perExecutionBudgetMinor = perExec;
  const s = createMemoryStores();
  return { b: new BudgetLedger(s.state, s.records, profiles, () => new Date('2026-12-08T10:00:00Z')), s, profiles };
}
const r = (key: string, cost = 30) => ({ tenantId: T, profileId: 'mock-strategy', idempotencyKey: key, purpose: 'test', estimatedCostMinor: cost });

describe('budget ledger', () => {
  it('never over-reserves under concurrency', async () => {
    const { b } = ledger(100);
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => b.reserve(r(`k${i}`))));
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(3);
    const t = await b.totals(T, 'mock-strategy', '2026-12');
    expect(t.reservedMinor).toBe(90);
  });

  it('returns the existing reservation for a replayed key instead of a second call', async () => {
    const { b } = ledger();
    const first = await b.reserve(r('same'));
    const second = await b.reserve(r('same'));
    expect(first.outcome).toBe('reserved');
    expect(second.outcome).toBe('existing');
    expect((await b.totals(T, 'mock-strategy', '2026-12')).reservedMinor).toBe(30);
  });

  it('refuses an estimate above the per-execution budget', async () => {
    const { b } = ledger(1000, 20);
    await expect(b.reserve(r('big', 30))).rejects.toMatchObject({ code: 'budget_exhausted' });
  });

  it('commits actual cost and frees the reservation', async () => {
    const { b } = ledger();
    await b.reserve(r('c1'));
    await b.commit(T, 'c1', { actualCostMinor: 25 });
    expect(await b.totals(T, 'mock-strategy', '2026-12')).toEqual({ committedMinor: 25, reservedMinor: 0, ambiguousMinor: 0 });
  });

  it('treats an ambiguous call as spent until reconciled', async () => {
    const { b } = ledger(60);
    await b.reserve(r('a1'));
    await b.markAmbiguous(T, 'a1');
    expect((await b.totals(T, 'mock-strategy', '2026-12')).ambiguousMinor).toBe(30);
    await expect(b.reserve(r('a2', 40))).rejects.toMatchObject({ code: 'budget_exhausted' });
    expect((await b.reserve(r('a1'))).outcome).toBe('existing');
    await b.reconcile(T, 'a1', 10);
    expect(await b.totals(T, 'mock-strategy', '2026-12')).toEqual({ committedMinor: 10, reservedMinor: 0, ambiguousMinor: 0 });
  });

  it('allows a new reservation only after a release', async () => {
    const { b } = ledger();
    await b.reserve(r('rel'));
    await b.release(T, 'rel');
    expect((await b.reserve(r('rel'))).outcome).toBe('reserved');
  });

  it('refuses disabled and unapproved paid profiles', async () => {
    const { b } = ledger();
    await expect(b.reserve({ ...r('x'), profileId: 'claude-opus-monthly' })).rejects.toMatchObject({ code: 'budget_exhausted' });
  });

  it('writes every transition to the usage ledger', async () => {
    const { b, s } = ledger();
    const { reservation } = (await b.reserve(r('l1'))) as { reservation: { reservationId: string } };
    await b.commit(T, 'l1', { actualCostMinor: 5 });
    const h = await s.records.history('model_usage_ledger', T, reservation.reservationId);
    expect(h.map((x) => (x as unknown as { status: string }).status)).toEqual(['reserved', 'committed']);
  });
});
