/** Everything a request or job needs, wired once per process. */
import type { EnvironmentConfig } from '../../contracts/src/config.js';
import type { DataOrigin } from '../../contracts/src/common.js';
import { AuditLog } from '../shared/audit.js';
import { BudgetLedger } from '../shared/budget.js';
import { createLogger, type Logger } from '../shared/logger.js';
import { PauseControls } from '../shared/pause.js';
import type { WriteContext } from '../shared/records.js';
import type { Stores } from '../shared/store/types.js';

export interface Platform {
  config: EnvironmentConfig;
  stores: Stores;
  audit: AuditLog;
  budget: BudgetLedger;
  pauses: PauseControls;
  log: Logger;
  now: () => Date;
  /** Origin stamped on records written by this process. */
  dataOrigin: DataOrigin;
}

export function createPlatform(config: EnvironmentConfig, stores: Stores, opts: { now?: () => Date; log?: Logger } = {}): Platform {
  const now = opts.now ?? (() => new Date());
  return {
    config,
    stores,
    audit: new AuditLog(stores.records, now),
    budget: new BudgetLedger(stores.state, stores.records, config.modelProfiles, now),
    pauses: new PauseControls(stores.state, now),
    log: opts.log ?? createLogger({ service: 'abmd', env: config.name }),
    now,
    dataOrigin: config.fixtureMode ? 'fixture' : 'live',
  };
}

export function writeCtx(p: Platform, tenantId: string, actor: string, dataOrigin: DataOrigin = p.dataOrigin): WriteContext {
  return { tenantId, actor, dataOrigin, now: p.now };
}
