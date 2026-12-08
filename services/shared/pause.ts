/** Global, tenant, job and source pause switches (brief section 26). */
import type { PauseControl, PauseScope } from '../../contracts/src/config.js';
import { Errors } from './errors.js';
import { STATE, type StateStore } from './store/types.js';

export function pauseKey(target: PauseScope): string {
  switch (target.scope) {
    case 'global':
      return 'global';
    case 'tenant':
      return `tenant:${target.tenantId}`;
    case 'job':
      return `job:${target.jobType}`;
    case 'source':
      return `source:${target.sourceId}`;
  }
}

export class PauseControls {
  constructor(
    private readonly state: StateStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async set(target: PauseScope, paused: boolean, changedBy: string, reason: string | null): Promise<PauseControl> {
    const control: PauseControl = { key: pauseKey(target), target, paused, reason, changedBy, changedAt: this.now().toISOString() };
    await this.state.runTransaction((tx) => tx.set(STATE.pauses, control.key, control));
    return control;
  }

  async list(): Promise<PauseControl[]> {
    return (await this.state.list<PauseControl>(STATE.pauses)).map((x) => x.value);
  }

  /** The first pause that blocks this work, or null. */
  async blocking(ctx: { tenantId?: string; jobType?: string; sourceId?: string }): Promise<PauseControl | null> {
    const keys = ['global'];
    if (ctx.tenantId) keys.push(`tenant:${ctx.tenantId}`);
    if (ctx.jobType) keys.push(`job:${ctx.jobType}`);
    if (ctx.sourceId) keys.push(`source:${ctx.sourceId}`);
    for (const key of keys) {
      const v = await this.state.get<PauseControl>(STATE.pauses, key);
      if (v?.value.paused) return v.value;
    }
    return null;
  }

  async assertRunnable(ctx: { tenantId?: string; jobType?: string; sourceId?: string }) {
    const p = await this.blocking(ctx);
    if (p) throw Errors.paused(`Paused (${p.key}): ${p.reason ?? 'no reason given'}`);
  }
}
