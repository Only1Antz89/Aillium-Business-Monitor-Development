/** Audit trail. Records who did what to which resource, never the content. */
import { SCHEMA_VERSION, type DataOrigin } from '../../contracts/src/common.js';
import type { AuditEvent } from '../../contracts/src/entities.js';
import { randomUUID } from 'node:crypto';
import type { RecordStore } from './store/types.js';

export class AuditLog {
  constructor(
    private readonly store: RecordStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async record(input: {
    tenantId: string | null;
    actor: AuditEvent['actor'];
    action: string;
    resource: AuditEvent['resource'];
    outcome: AuditEvent['outcome'];
    requestId?: string | null;
    detail?: Record<string, unknown>;
    dataOrigin?: DataOrigin;
  }) {
    const event: AuditEvent & { revision: number; recordedAt: string; schemaVersion: string; recordedBy: string } = {
      entity: 'audit_event',
      tenantId: input.tenantId,
      id: `audit_${randomUUID()}`,
      occurredAt: this.now().toISOString(),
      actor: input.actor,
      action: input.action,
      resource: input.resource,
      outcome: input.outcome,
      requestId: input.requestId ?? null,
      detail: input.detail ?? {},
      dataOrigin: input.dataOrigin ?? 'live',
      revision: 1,
      recordedAt: this.now().toISOString(),
      schemaVersion: SCHEMA_VERSION,
      recordedBy: input.actor.id,
    };
    // Audit of a rejected cross-tenant attempt has no trusted tenant: stored under the caller's.
    await this.store.append('audit_events', { ...event, tenantId: event.tenantId ?? '00000000-0000-0000-0000-000000000000' });
    return event;
  }
}
