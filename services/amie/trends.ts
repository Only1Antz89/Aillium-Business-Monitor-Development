/**
 * Weekly AMIE trends: new independent developments per research topic this
 * week against the weeks before. Counts clusters (developments), never raw
 * collections, so re-collecting the same story cannot make a trend.
 * With no earlier weeks the direction is `insufficient_history`, not a guess.
 */
import { AMIE_INTERFACE_VERSION, type IntelligenceCluster, type ResearchProfile, type WeeklyTrends } from '../../contracts/src/amie.js';
import { writeRevision } from '../shared/records.js';
import { periodBounds, periodKeyFor } from '../shared/time.js';
import { writeCtx, type Platform } from '../domain/platform.js';
import { getResearchProfile } from './engine.js';

type Stored<T> = T & { tenantId: string; revision: number };
type Row = WeeklyTrends['rows'][number];

export function directionOf(thisWeek: number, previousAverage: number | null, weeksOfHistory: number): Row['direction'] {
  if (!weeksOfHistory || previousAverage === null) return 'insufficient_history';
  if (previousAverage === 0) return thisWeek > 0 ? 'new' : 'steady';
  const ratio = thisWeek / previousAverage;
  if (ratio >= 2 && thisWeek >= 3) return 'emerging';
  if (ratio >= 1.5) return 'rising';
  if (ratio <= 0.5) return 'declining';
  return 'steady';
}

export function computeTrends(profile: ResearchProfile, clusters: IntelligenceCluster[], weekKey: string, historyWeeks: number, earliestDataAt: string | null): Omit<WeeklyTrends, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'> {
  const week = periodBounds(weekKey);
  const start = new Date(week.startUtc).getTime();
  const end = new Date(week.endUtc).getTime();
  const weekMs = 7 * 86400_000;
  // Only weeks the engine was actually collecting count as history.
  const firstData = earliestDataAt ? new Date(earliestDataAt).getTime() : end;
  const weeksAvailable = Math.max(0, Math.min(historyWeeks, Math.floor((start - firstData) / weekMs)));
  const inRange = (c: IntelligenceCluster, from: number, to: number) => {
    const t = new Date(c.firstSeenAt).getTime();
    return t >= from && t < to;
  };
  const rows: Row[] = [];
  for (const t of profile.topics.filter((x) => x.enabled)) {
    const mine = clusters.filter((c) => c.topicIds.includes(t.topicId));
    const thisWeek = mine.filter((c) => inRange(c, start, end)).length;
    let prev: number | null = null;
    if (weeksAvailable > 0) {
      let total = 0;
      for (let i = 1; i <= weeksAvailable; i += 1) total += mine.filter((c) => inRange(c, start - i * weekMs, start - (i - 1) * weekMs)).length;
      prev = Math.round((total / weeksAvailable) * 100) / 100;
    }
    rows.push({ key: t.topicId, area: t.area, label: t.query, thisWeek, previousAverage: prev, weeksOfHistory: weeksAvailable, direction: directionOf(thisWeek, prev, weeksAvailable) });
  }
  const recurringProblems = clusters
    .filter((c) => c.area === 'market' && c.independentSources >= 2 && new Date(c.lastSeenAt).getTime() >= start)
    .sort((a, b) => b.independentSources - a.independentSources)
    .slice(0, 10)
    .map((c) => ({ label: c.title.slice(0, 300), clusterIds: [c.id] }));
  return { entity: 'amie_weekly_trends', interfaceVersion: AMIE_INTERFACE_VERSION, weekKey, rows: rows.slice(0, 200), recurringProblems };
}

/** Trends for the last complete ISO week (Europe/London). */
export async function runWeeklyTrends(p: Platform, tenantId: string, weekKey = periodKeyFor(new Date(p.now().getTime() - 7 * 86400_000), 'week')) {
  const profile = await getResearchProfile(p, tenantId);
  const clusters = (await p.stores.records.list<Stored<IntelligenceCluster>>('amie_clusters', tenantId, { limit: 500, orderBy: { field: 'firstSeenAt', direction: 'desc' } })).items;
  const earliest = clusters.reduce<string | null>((m, c) => (!m || c.firstSeenAt < m ? c.firstSeenAt : m), null);
  const body = computeTrends(profile, clusters, weekKey, 4, earliest);
  return writeRevision(p.stores.records, 'amie_weekly_trends', writeCtx(p, tenantId, 'service:amie'), `tr_${weekKey.replace(/[^A-Za-z0-9-]/g, '_')}`, body);
}
