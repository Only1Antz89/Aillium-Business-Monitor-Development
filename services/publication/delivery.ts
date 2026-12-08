/**
 * Report-ready delivery to AilliumOS (brief section 23).
 *
 * Events leave through the transactional outbox. In Google Cloud the
 * dispatcher publishes to the `report-ready` Pub/Sub topic; a push
 * subscription delivers to AilliumOS Core with a Google-signed OIDC token
 * (see infrastructure/terraform). Core resolves recipients with its own
 * organisation permissions and creates one notification per recipient per
 * report version. The event carries no report content.
 */
import type { Platform } from '../domain/platform.js';
import { STATE } from '../shared/store/types.js';

interface OutboxEntry {
  event: { id: string; [key: string]: unknown };
  topic: string;
  attempts: number;
  deliveredAt: string | null;
  lastError: string | null;
}

export type Deliver = (topic: string, event: { id: string; [key: string]: unknown }) => Promise<void>;

/** Deliver pending outbox events. Safe to run concurrently and repeatedly. */
export async function dispatchOutbox(p: Platform, deliver: Deliver = (topic, event) => p.stores.events.publish(topic, event), maxAttempts = 10) {
  const pending = (await p.stores.state.list<OutboxEntry>(STATE.outbox)).filter((e) => !e.value.deliveredAt && e.value.attempts < maxAttempts);
  const delivered: string[] = [];
  for (const { key, value } of pending) {
    // Claim the entry so two dispatchers do not both send it.
    const claimed = await p.stores.state.runTransaction(async (tx) => {
      const current = (await tx.get<OutboxEntry>(STATE.outbox, key))?.value;
      if (!current || current.deliveredAt) return false;
      await tx.set(STATE.outbox, key, { ...current, attempts: current.attempts + 1 });
      return true;
    });
    if (!claimed) continue;
    try {
      await deliver(value.topic, value.event);
      await p.stores.state.runTransaction(async (tx) => {
        const current = (await tx.get<OutboxEntry>(STATE.outbox, key))!.value;
        await tx.set(STATE.outbox, key, { ...current, deliveredAt: p.now().toISOString(), lastError: null });
      });
      delivered.push(value.event.id);
    } catch (error) {
      await p.stores.state.runTransaction(async (tx) => {
        const current = (await tx.get<OutboxEntry>(STATE.outbox, key))!.value;
        await tx.set(STATE.outbox, key, { ...current, lastError: error instanceof Error ? error.message.slice(0, 500) : 'delivery failed' });
      });
      p.log.warn('Outbox delivery failed', { eventId: value.event.id });
    }
  }
  return delivered;
}
