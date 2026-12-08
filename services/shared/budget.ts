/**
 * Model usage ledger and atomic budget reservations (brief section 26).
 *
 * Every model call reserves its estimated cost first. Reservations,
 * commitments and ambiguous calls all count against the month, so
 * concurrent calls cannot overspend. A timed-out call is `ambiguous` and
 * counts as spent until reconciled. A retry with the same idempotency key
 * returns the earlier state instead of calling the model again.
 *
 * This is an application-level control. Google Cloud budget alerts are
 * notifications only, not a hard limit.
 */
import type { ModelProfile } from '../../contracts/src/config.js';
import { Errors } from './errors.js';
import { deterministicId } from './hash.js';
import { writeRevision } from './records.js';
import { STATE, type RecordStore, type StateStore } from './store/types.js';
import { monthOf } from './time.js';

export type ReservationStatus = 'reserved' | 'committed' | 'released' | 'ambiguous' | 'reconciled';

export interface Reservation {
  reservationId: string;
  tenantId: string;
  idempotencyKey: string;
  profileId: string;
  purpose: string;
  month: string;
  status: ReservationStatus;
  estimatedCostMinor: number;
  actualCostMinor: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: string;
  updatedAt: string;
}

interface MonthTotals {
  committedMinor: number;
  reservedMinor: number;
  ambiguousMinor: number;
}

export type ReserveResult =
  | { outcome: 'reserved'; reservation: Reservation }
  /** Same key already used: do not call the model again unless status is released. */
  | { outcome: 'existing'; reservation: Reservation };

export class BudgetLedger {
  constructor(
    private readonly state: StateStore,
    private readonly records: RecordStore,
    private readonly profiles: ModelProfile[],
    private readonly now: () => Date = () => new Date(),
  ) {}

  private profile(profileId: string) {
    const p = this.profiles.find((x) => x.profileId === profileId);
    if (!p) throw Errors.invalid(`Unknown model profile ${profileId}`);
    return p;
  }

  /** Estimated cost in pence from token counts and the profile's verified pricing. */
  estimate(profileId: string, inputTokens: number, outputTokens: number) {
    const p = this.profile(profileId);
    return Math.ceil((inputTokens * p.pricing.inputPerMillionMinor + outputTokens * p.pricing.outputPerMillionMinor) / 1_000_000);
  }

  async totals(tenantId: string, profileId: string, month = monthOf(this.now())) {
    const v = await this.state.get<MonthTotals>(STATE.budgets, `${tenantId}:${profileId}:${month}`);
    return v?.value ?? { committedMinor: 0, reservedMinor: 0, ambiguousMinor: 0 };
  }

  async reserve(input: { tenantId: string; profileId: string; idempotencyKey: string; purpose: string; estimatedCostMinor: number }): Promise<ReserveResult> {
    const p = this.profile(input.profileId);
    if (!p.enabled) throw Errors.budget(`Model profile ${p.profileId} is disabled`);
    if (p.paid && (!p.budgetApprovedBy || p.monthlyBudgetMinor <= 0)) throw Errors.budget(`Model profile ${p.profileId} has no approved budget`);
    if (input.estimatedCostMinor < 0) throw Errors.invalid('Estimate cannot be negative');
    const month = monthOf(this.now());
    const resKey = `${input.tenantId}:${input.idempotencyKey}`;
    const monthKey = `${input.tenantId}:${p.profileId}:${month}`;
    const result = await this.state.runTransaction<ReserveResult>(async (tx) => {
      const existing = await tx.get<Reservation>(STATE.reservations, resKey);
      if (existing && existing.value.status !== 'released') return { outcome: 'existing', reservation: existing.value };
      if (input.estimatedCostMinor > p.perExecutionBudgetMinor) throw Errors.budget(`Estimate exceeds the per-execution budget for ${p.profileId}`);
      const totals = (await tx.get<MonthTotals>(STATE.budgets, monthKey))?.value ?? { committedMinor: 0, reservedMinor: 0, ambiguousMinor: 0 };
      const used = totals.committedMinor + totals.reservedMinor + totals.ambiguousMinor;
      if (used + input.estimatedCostMinor > p.monthlyBudgetMinor) throw Errors.budget(`Monthly budget for ${p.profileId} is exhausted`);
      const now = this.now().toISOString();
      const reservation: Reservation = {
        reservationId: deterministicId('res', input.tenantId, input.idempotencyKey, existing ? existing.version : 0),
        tenantId: input.tenantId,
        idempotencyKey: input.idempotencyKey,
        profileId: p.profileId,
        purpose: input.purpose,
        month,
        status: 'reserved',
        estimatedCostMinor: input.estimatedCostMinor,
        actualCostMinor: null,
        inputTokens: null,
        outputTokens: null,
        createdAt: now,
        updatedAt: now,
      };
      await tx.set(STATE.reservations, resKey, reservation);
      await tx.set(STATE.budgets, monthKey, { ...totals, reservedMinor: totals.reservedMinor + input.estimatedCostMinor });
      return { outcome: 'reserved', reservation };
    });
    if (result.outcome === 'reserved') await this.ledger(result.reservation);
    return result;
  }

  private async transition(tenantId: string, idempotencyKey: string, allowed: ReservationStatus[], next: ReservationStatus, patch: Partial<Reservation>) {
    const resKey = `${tenantId}:${idempotencyKey}`;
    const updated = await this.state.runTransaction(async (tx) => {
      const existing = await tx.get<Reservation>(STATE.reservations, resKey);
      if (!existing) throw Errors.notFound('Reservation');
      const r = existing.value;
      if (!allowed.includes(r.status)) throw Errors.conflict(`Reservation is ${r.status}, cannot become ${next}`);
      const monthKey = `${tenantId}:${r.profileId}:${r.month}`;
      const totals = (await tx.get<MonthTotals>(STATE.budgets, monthKey))?.value ?? { committedMinor: 0, reservedMinor: 0, ambiguousMinor: 0 };
      const t = { ...totals };
      // Remove the old contribution, then add the new one.
      if (r.status === 'reserved') t.reservedMinor -= r.estimatedCostMinor;
      if (r.status === 'ambiguous') t.ambiguousMinor -= r.estimatedCostMinor;
      const actual = patch.actualCostMinor ?? r.actualCostMinor ?? 0;
      if (next === 'committed' || next === 'reconciled') t.committedMinor += actual;
      if (next === 'ambiguous') t.ambiguousMinor += r.estimatedCostMinor;
      const value: Reservation = { ...r, ...patch, status: next, updatedAt: this.now().toISOString() };
      await tx.set(STATE.reservations, resKey, value);
      await tx.set(STATE.budgets, monthKey, t);
      return value;
    });
    await this.ledger(updated);
    return updated;
  }

  commit(tenantId: string, idempotencyKey: string, usage: { actualCostMinor: number; inputTokens?: number; outputTokens?: number }) {
    return this.transition(tenantId, idempotencyKey, ['reserved'], 'committed', { actualCostMinor: usage.actualCostMinor, inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null });
  }

  /** Only when the provider definitely did not run the call. */
  release(tenantId: string, idempotencyKey: string) {
    return this.transition(tenantId, idempotencyKey, ['reserved'], 'released', {});
  }

  /** Provider timeout or unknown result: treat as billed until reconciled. */
  markAmbiguous(tenantId: string, idempotencyKey: string) {
    return this.transition(tenantId, idempotencyKey, ['reserved'], 'ambiguous', {});
  }

  reconcile(tenantId: string, idempotencyKey: string, actualCostMinor: number) {
    return this.transition(tenantId, idempotencyKey, ['ambiguous'], 'reconciled', { actualCostMinor });
  }

  async get(tenantId: string, idempotencyKey: string) {
    return (await this.state.get<Reservation>(STATE.reservations, `${tenantId}:${idempotencyKey}`))?.value ?? null;
  }

  private async ledger(r: Reservation) {
    const p = this.profile(r.profileId);
    await writeRevision(this.records, 'model_usage_ledger', { tenantId: r.tenantId, actor: 'budget-ledger', dataOrigin: p.provider === 'mock' ? 'mock' : 'live', now: this.now }, r.reservationId, {
      entity: 'model_usage',
      reservationId: r.reservationId,
      idempotencyKey: r.idempotencyKey,
      purpose: r.purpose,
      provider: p.provider,
      modelId: p.modelId,
      region: p.endpointLocation,
      status: r.status,
      estimatedCostMinor: r.estimatedCostMinor,
      actualCostMinor: r.actualCostMinor,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      budgetMonth: r.month,
    }, { changeReason: `budget ${r.status}` });
  }
}
