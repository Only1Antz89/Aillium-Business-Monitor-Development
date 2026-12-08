/**
 * The AMIE Cloud Run job: one daily collection per enabled business, plus
 * the weekly trend comparison on the research profile's weekly day.
 * Exits non-zero only when every business failed, so one bad provider or
 * business never hides the others' results.
 */
import type { Platform } from '../domain/platform.js';
import { londonParts } from '../shared/time.js';
import { getResearchProfile, runAmie } from './engine.js';
import { runWeeklyTrends } from './trends.js';

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;

export async function runAmieJob(p: Platform): Promise<{ ok: number; failed: number }> {
  let ok = 0;
  let failed = 0;
  for (const t of p.config.enabledTenants) {
    try {
      const run = await runAmie(p, t.tenantId, { kind: 'daily' });
      p.log.info('AMIE run finished', { tenantId: t.tenantId, status: run.status, counts: run.counts, note: run.note });
      const profile = await getResearchProfile(p, t.tenantId);
      const parts = londonParts(p.now());
      const weekday = WEEKDAYS[new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay()];
      if (profile.enabled && weekday === profile.schedule.weeklyDay) {
        await runWeeklyTrends(p, t.tenantId);
        p.log.info('AMIE weekly trends written', { tenantId: t.tenantId });
      }
      if (run.status === 'failed') failed += 1;
      else ok += 1;
    } catch (error) {
      failed += 1;
      p.log.error('AMIE run failed', { tenantId: t.tenantId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ok, failed };
}
