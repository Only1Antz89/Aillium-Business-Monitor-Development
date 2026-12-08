/**
 * Scheduled entry points. Cloud Scheduler calls the orchestrator service's
 * internal endpoints (Google OIDC, scheduler service account only):
 *
 * - daily (dailyCycleHourLocal, Europe/London): start or resume yesterday's
 *   daily cycle for each enabled business.
 * - month-close check (hourly): once the previous month's grace period has
 *   ended and the close hour has passed, start or resume its month close.
 *   Duplicate calls find the same run (deterministic run id).
 * - resume (every 10 minutes): tick runs that are running or waiting.
 * - outbox (every 5 minutes): deliver pending report-ready events.
 *
 * Every call is safe to repeat.
 */
import type { Platform } from '../domain/platform.js';
import { getSettings } from '../domain/business.js';
import { dispatchOutbox, type Deliver } from '../publication/delivery.js';
import { STATE } from '../shared/store/types.js';
import { monthCloseSchedule, periodKeyFor, previousMonthKey } from '../shared/time.js';
import type { Orchestrator, RunState } from './pipeline.js';

export interface TickSummary {
  runId: string;
  status: RunState['status'];
  created?: boolean;
}

/** The London day before `now`. */
export function yesterdayKey(now: Date) {
  return periodKeyFor(new Date(now.getTime() - 24 * 3600_000), 'day');
}

export async function runDaily(p: Platform, o: Orchestrator): Promise<TickSummary[]> {
  const out: TickSummary[] = [];
  for (const t of p.config.enabledTenants) {
    if (await p.pauses.blocking({ tenantId: t.tenantId })) continue;
    const { run, created } = await o.startDaily(t.tenantId, yesterdayKey(p.now()));
    const after = await o.tick(run.runId);
    out.push({ runId: run.runId, status: after.status, created });
  }
  return out;
}

/** Start the previous month's close once its schedule allows; otherwise do nothing. */
export async function runMonthCloseCheck(p: Platform, o: Orchestrator): Promise<TickSummary[]> {
  const out: TickSummary[] = [];
  const month = previousMonthKey(periodKeyFor(p.now(), 'month'));
  for (const t of p.config.enabledTenants) {
    const s = await getSettings(p, t.tenantId);
    const sched = monthCloseSchedule(month, s.reportingSchedule.deadlineDaysAfterMonthEnd, s.reportingSchedule.graceDays, p.config.schedule.monthCloseHourLocal);
    // Submissions open at month end; the run waits through the grace period itself.
    if (p.now() < new Date(sched.monthEndAt)) continue;
    const { run, created } = await o.startMonthClose(t.tenantId, month, { actor: 'abmd-scheduler' });
    const after = await o.tick(run.runId);
    out.push({ runId: run.runId, status: after.status, created });
  }
  return out;
}

/** Resume runs that are running or waiting (for example after the grace period ends). */
export async function resumeRuns(p: Platform, o: Orchestrator): Promise<TickSummary[]> {
  const runs = (await p.stores.state.list<RunState>(STATE.runs)).map((r) => r.value).filter((r) => ['running', 'waiting', 'paused'].includes(r.status));
  const out: TickSummary[] = [];
  for (const run of runs) {
    if (!p.config.enabledTenants.some((t) => t.tenantId === run.tenantId)) continue;
    const after = await o.tick(run.runId);
    out.push({ runId: run.runId, status: after.status });
  }
  return out;
}

export async function dispatch(p: Platform, deliver?: Deliver) {
  return dispatchOutbox(p, deliver);
}
