/**
 * Read models for Business Dev, REST and MCP: overview, performance, brand,
 * competitors, market, forecasts, strategy, reports.
 *
 * Honest states only: when something is not there, the response says why
 * (not connected, insufficient history, awaiting first report, ...). There
 * is no business health score. Fixture or mock content is flagged.
 */
import type {
  BrandObservation,
  BusinessObjective,
  BusinessOpportunity,
  BusinessRisk,
  CompetitorEvent,
  CompetitorRegistryEntry,
  ExternalEvidence,
  ForecastPrediction,
  ForecastRun,
  KpiDefinition,
  MarketSignal,
  NewsBriefing,
  MonthlyReport,
  PipelineRun,
  RecommendationOutcome,
  ReportPublicationState,
  ReportVerification,
  SourceRegistryEntry,
  StrategicRecommendation,
} from '../../contracts/src/entities.js';
import type { EntityTable } from '../../contracts/src/entities.js';
import { Errors } from '../shared/errors.js';
import { STATE, type StoredRecord } from '../shared/store/types.js';
import { periodBounds, periodKeyFor, previousMonthKey } from '../shared/time.js';
import { listDepartments, sourceHealth } from './business.js';
import { kpiSeries, listDefinitions, percentChange } from './kpis.js';
import type { Platform } from './platform.js';
import { listSubmissions } from './submissions.js';

type Stored<X> = X & { tenantId: string };

export type HonestState =
  | 'collecting_initial_data'
  | 'awaiting_departmental_submissions'
  | 'source_not_connected'
  | 'insufficient_history'
  | 'forecasting_not_configured'
  | 'intelligence_unavailable'
  | 'awaiting_first_report';

/** Minimum monthly points before forecasts are attempted. */
export const MIN_FORECAST_HISTORY_MONTHS = 6;

async function latestList<T extends StoredRecord>(p: Platform, table: EntityTable, tenantId: string, where: Record<string, string | number | boolean | null> = {}, limit = 50) {
  return (await p.stores.records.list<T>(table, tenantId, { where, limit })).items;
}

const origins = (rows: Array<{ dataOrigin: string }>) => [...new Set(rows.map((r) => r.dataOrigin))];

export async function publishedReports(p: Platform, tenantId: string) {
  const pubs = await latestList<Stored<ReportPublicationState>>(p, 'report_publication_state', tenantId, { }, 200);
  return pubs.filter((x) => x.state === 'published').sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
}

/** A report version, only when published. */
export async function getPublishedReport(p: Platform, tenantId: string, reportId: string, version?: number) {
  const pubs = (await publishedReports(p, tenantId)).filter((x) => x.reportId === reportId);
  if (!pubs.length) throw Errors.notFound('Report');
  const pub = version ? pubs.find((x) => x.reportVersion === version) : pubs.sort((a, b) => b.reportVersion - a.reportVersion)[0];
  if (!pub) throw Errors.notFound('Report version');
  const history = await p.stores.records.history<Stored<MonthlyReport>>('monthly_reports', tenantId, reportId);
  const report = history.filter((r) => r.reportVersion === pub.reportVersion && r.status === 'published').at(-1);
  if (!report) throw Errors.notFound('Report version');
  const verifications = (await p.stores.records.list<Stored<ReportVerification>>('report_verifications', tenantId, { where: { reportId, reportVersion: pub.reportVersion }, limit: 10 })).items;
  return {
    report,
    publication: pub,
    versions: pubs.map((x) => ({ version: x.reportVersion, publishedAt: x.publishedAt })),
    verification: verifications.map((v) => ({ layer: v.layer, outcome: v.outcome, verifiedAt: v.verifiedAt, implementation: v.implementation })),
    isTestData: report.dataOrigin !== 'live',
  };
}

export async function reportHistory(p: Platform, tenantId: string) {
  const pubs = await publishedReports(p, tenantId);
  const out = [];
  for (const pub of pubs) {
    const history = await p.stores.records.history<Stored<MonthlyReport>>('monthly_reports', tenantId, pub.reportId);
    const r = history.filter((x) => x.reportVersion === pub.reportVersion && x.status === 'published').at(-1);
    if (r) out.push({ reportId: r.reportId, version: r.reportVersion, period: r.period, title: r.content.title, publishedAt: pub.publishedAt, verification: 'verified', isTestData: r.dataOrigin !== 'live' });
  }
  return out;
}

export async function processingStatus(p: Platform, tenantId: string) {
  const runs = await latestList<Stored<PipelineRun>>(p, 'pipeline_runs', tenantId, {}, 20);
  const pauses = (await p.pauses.list()).filter((x) => x.paused && (x.target.scope !== 'tenant' || x.target.tenantId === tenantId));
  const workersConfigured = await p.stores.state.get<{ jobTypes: Record<string, string> }>(STATE.settings, `${tenantId}:workers`);
  const strategy = p.config.modelProfiles.find((m) => m.purpose === 'monthly_strategy' && m.provider !== 'mock');
  return {
    lastDailyCycle: runs.filter((r) => r.kind === 'daily_cycle').sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] ?? null,
    lastMonthClose: runs.filter((r) => r.kind === 'month_close').sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0] ?? null,
    pauses,
    intelligence: {
      /** Real (non-mock) intelligence workers are not yet installed: Gemini's Stage 2. */
      productionWorkersInstalled: Object.values(workersConfigured?.value.jobTypes ?? {}).some((k) => k === 'production'),
      strategicModel: strategy ? { profileId: strategy.profileId, enabled: strategy.enabled, modelId: strategy.modelId, location: strategy.endpointLocation, effort: strategy.reasoningEffort, effortSupport: strategy.effortSupport } : null,
    },
    environment: p.config.name,
    fixtureMode: p.config.fixtureMode,
  };
}

export async function performance(p: Platform, tenantId: string, granularity: 'day' | 'week' | 'month', fromKey: string, toKey: string, departmentId: string | null = null) {
  const defs = (await listDefinitions(p, tenantId)).filter((d) => d.status === 'active');
  const out = [];
  for (const def of defs) {
    if (!def.granularities.includes(granularity)) {
      out.push({ kpiId: def.kpiId, name: def.name, unit: def.unit, granularity, available: false, reason: `Reported ${def.granularities.join(', ')} only`, points: [], latest: null, change: null });
      continue;
    }
    const series = await kpiSeries(p, tenantId, def.kpiId, { granularity, fromKey, toKey, departmentId });
    const pts = series.points;
    const latest = [...pts].reverse().find((x) => x.state !== 'missing') ?? null;
    const idx = latest ? pts.indexOf(latest) : -1;
    out.push({
      kpiId: def.kpiId,
      name: def.name,
      unit: def.unit,
      description: def.description,
      definitionVersion: def.definitionVersion,
      granularity,
      available: true,
      reason: latest ? null : 'No observations yet',
      points: pts,
      latest,
      change: latest && idx > 0 ? percentChange(def, pts[idx - 1], latest) : null,
      immatureCohorts: pts.filter((x) => x.cohort && !x.cohort.matured).map((x) => x.periodKey),
      isTestData: pts.some((x) => x.dataOrigin !== null && x.dataOrigin !== 'live'),
    });
  }
  return { granularity, fromKey, toKey, departmentId, kpis: out, isTestData: out.some((k) => 'isTestData' in k && k.isTestData) };
}

export async function overview(p: Platform, tenantId: string) {
  const now = p.now();
  const thisMonth = periodKeyFor(now, 'month');
  const lastMonth = previousMonthKey(thisMonth);
  const sixMonthsAgo = [1, 2, 3, 4].reduce((k) => previousMonthKey(k), lastMonth);
  const [defs, objectives, risks, opportunities, sources, reports, status, departments, submissions, signals, forecasts] = await Promise.all([
    listDefinitions(p, tenantId),
    latestList<Stored<BusinessObjective>>(p, 'business_objectives', tenantId, {}, 200),
    latestList<Stored<BusinessRisk>>(p, 'business_risks', tenantId, { status: 'open' }, 10),
    latestList<Stored<BusinessOpportunity>>(p, 'business_opportunities', tenantId, { status: 'open' }, 10),
    latestList<Stored<SourceRegistryEntry>>(p, 'source_registry', tenantId, {}, 100),
    reportHistory(p, tenantId),
    processingStatus(p, tenantId),
    listDepartments(p, tenantId),
    listSubmissions(p, tenantId, lastMonth),
    latestList<Stored<MarketSignal>>(p, 'market_signals', tenantId, {}, 10),
    latestList<Stored<ForecastRun>>(p, 'forecast_runs', tenantId, {}, 5),
  ]);
  const perf = await performance(p, tenantId, 'month', sixMonthsAgo, thisMonth);
  // Monthly figures exist only after a month close. Until then, a KPI reported
  // daily shows its latest real day (labelled with that day), never "missing"
  // when a figure exists.
  const daily = await performance(p, tenantId, 'day', periodKeyFor(new Date(now.getTime() - 35 * 86_400_000), 'day'), periodKeyFor(now, 'day'));
  const headline = perf.kpis.map((k) => {
    if (k.latest) return k;
    const d = daily.kpis.find((x) => x.kpiId === k.kpiId);
    return d?.latest ? { ...k, latest: d.latest, change: d.change, available: true, reason: null } : k;
  });
  const states: HonestState[] = [];
  const anyObservation = headline.some((k) => k.latest);
  if (!anyObservation) states.push('collecting_initial_data');
  const monthsWithData = Math.max(0, ...perf.kpis.map((k) => k.points.filter((pt) => pt.state !== 'missing').length));
  if (monthsWithData < MIN_FORECAST_HISTORY_MONTHS) states.push('insufficient_history');
  if (submissions.some((s) => s.status === 'awaiting_submission' || s.status === 'late')) states.push('awaiting_departmental_submissions');
  if (sources.some((s) => s.lifecycle === 'initial' && s.status !== 'active')) states.push('source_not_connected');
  if (!forecasts.length) states.push('forecasting_not_configured');
  if (!status.intelligence.productionWorkersInstalled) states.push('intelligence_unavailable');
  if (!reports.length) states.push('awaiting_first_report');
  const shown = [...objectives, ...risks, ...opportunities, ...signals];
  return {
    generatedAt: now.toISOString(),
    period: { current: periodBounds(thisMonth), previous: lastMonth },
    states,
    performance: headline.map((k) => ({ kpiId: k.kpiId, name: k.name, unit: k.unit, latest: k.latest, change: k.change, available: k.available, reason: k.reason })),
    objectives: objectives
      .filter((o) => o.status !== 'cancelled')
      .map((o) => ({ id: o.id, title: o.title, status: o.status, priority: o.priority, approved: o.approval.approved, progress: o.progress, targetDate: o.targetDate })),
    materialChanges: signals.map((s) => ({ id: s.id, title: s.title, category: s.category, observedAt: s.observedAt, implementation: s.implementation })),
    risks: risks.map((r) => ({ id: r.id, title: r.title, impact: r.impact, likelihood: r.likelihood, horizon: r.horizon, implementation: r.implementation })),
    opportunities: opportunities.map((r) => ({ id: r.id, title: r.title, impact: r.impact, likelihood: r.likelihood, horizon: r.horizon, implementation: r.implementation })),
    latestReport: reports[0] ?? null,
    freshness: {
      kpis: defs.map((d) => {
        const k = perf.kpis.find((x) => x.kpiId === d.kpiId);
        return { kpiId: d.kpiId, latestPeriod: k?.latest?.periodKey ?? null, state: k?.latest?.state ?? 'missing', slaHours: d.freshnessSlaHours };
      }),
      sources: sources.map((s) => sourceHealth(s, now)),
    },
    departments: {
      participating: departments.filter((d) => d.status === 'active' && d.participation.enabled).length,
      submissions: submissions.map((s) => ({ departmentId: s.departmentId, status: s.status })),
    },
    processing: status,
    dataOrigins: origins(shown),
    isTestData: shown.some((x) => x.dataOrigin !== 'live') || p.config.fixtureMode,
  };
}

export async function brandIntelligence(p: Platform, tenantId: string) {
  const sources = await latestList<Stored<SourceRegistryEntry>>(p, 'source_registry', tenantId, {}, 100);
  const brandSources = sources.filter((s) => ['search_console', 'brand_mentions', 'social_listening'].includes(s.category));
  const observations = (await p.stores.records.list<Stored<BrandObservation>>('brand_observations', tenantId, { limit: 500, orderBy: { field: 'period.key', direction: 'asc' } })).items;
  const metrics = ['search_impressions', 'search_clicks', 'branded_search_queries', 'average_search_position', 'brand_mentions'] as const;
  return {
    coverage: brandSources.map((s) => ({ sourceId: s.sourceId, category: s.category, status: s.status, operational: s.status === 'active', lifecycle: s.lifecycle })),
    metrics: metrics.map((m) => {
      const rows = observations.filter((o) => o.metric === m && o.dimension.kind === 'total');
      const source = m === 'brand_mentions' ? brandSources.find((s) => s.category === 'brand_mentions') : brandSources.find((s) => s.category === 'search_console');
      return {
        metric: m,
        state: !source || source.status !== 'active' ? (rows.length ? 'available' : 'source_not_connected') : rows.length ? 'available' : 'collecting_initial_data',
        points: rows.map((r) => ({ periodKey: r.period.key, value: r.value, valueStatus: r.valueStatus, isTestData: r.dataOrigin !== 'live' })),
      };
    }),
  };
}

export async function competitors(p: Platform, tenantId: string) {
  const list = await latestList<Stored<CompetitorRegistryEntry>>(p, 'competitor_registry', tenantId, {}, 200);
  const events = await latestList<Stored<CompetitorEvent>>(p, 'competitor_events', tenantId, {}, 200);
  return {
    watchlist: list.map((c) => ({ ...c, recentEvents: events.filter((e) => e.competitorId === c.competitorId).slice(0, 10) })),
    recentEvents: events.slice(0, 50),
    state: !list.length ? 'watchlist_empty' : events.length ? 'available' : 'awaiting_intelligence',
  };
}

/**
 * Weekly news briefings, newest first. States: available, awaiting_first_briefing
 * (curation set up, nothing curated yet) or news_not_set_up (no curation worker).
 */
export async function news(p: Platform, tenantId: string, limit = 8) {
  const briefings = (await latestList<Stored<NewsBriefing>>(p, 'news_briefings', tenantId, {}, 100)).sort((a, b) => b.weekKey.localeCompare(a.weekKey)).slice(0, Math.min(Math.max(limit, 1), 26));
  const workers = await p.stores.state.get<{ jobTypes: Record<string, string> }>(STATE.settings, `${tenantId}:workers`);
  const kind = workers?.value.jobTypes.news_curation ?? 'missing';
  return {
    state: briefings.length ? 'available' : kind === 'missing' ? 'news_not_set_up' : 'awaiting_first_briefing',
    briefings: briefings.map((b) => ({ weekKey: b.weekKey, headline: b.headline, items: b.items, implementation: b.implementation, recordedAt: b.recordedAt, isTestData: b.dataOrigin !== 'live' })),
    isTestData: briefings.some((b) => b.dataOrigin !== 'live'),
  };
}

export async function marketIntelligence(p: Platform, tenantId: string) {
  const signals = await latestList<Stored<MarketSignal>>(p, 'market_signals', tenantId, {}, 200);
  const categories = ['economic', 'government', 'regulatory', 'consumer', 'industry', 'seasonal', 'opportunity'] as const;
  return {
    categories: categories.map((c) => ({ category: c, signals: signals.filter((s) => s.category === c) })),
    state: signals.length ? 'available' : 'intelligence_unavailable',
  };
}

export async function forecasts(p: Platform, tenantId: string, kpiId?: string) {
  const runs = await latestList<Stored<ForecastRun>>(p, 'forecast_runs', tenantId, {}, 20);
  const latest = runs.filter((r) => r.status === 'completed').sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (!latest) return { state: runs.length ? 'insufficient_history' : 'forecasting_not_configured', run: runs[0] ?? null, predictions: [] };
  const predictions = (await p.stores.records.list<Stored<ForecastPrediction>>('forecast_predictions', tenantId, { where: { runId: latest.runId, ...(kpiId ? { kpiId } : {}) }, limit: 500, orderBy: { field: 'period.key', direction: 'asc' } })).items;
  return { state: latest.dataSufficiency === 'insufficient' ? 'insufficient_history' : 'available', run: latest, predictions, isTestData: latest.dataOrigin !== 'live' };
}

export async function strategy(p: Platform, tenantId: string) {
  const recs = await latestList<Stored<StrategicRecommendation>>(p, 'strategic_recommendations', tenantId, {}, 200);
  const outcomes = await latestList<Stored<RecommendationOutcome>>(p, 'recommendation_outcomes', tenantId, {}, 500);
  const published = new Set((await publishedReports(p, tenantId)).map((x) => `${x.reportId}:${x.reportVersion}`));
  // Only recommendations from published reports are shown.
  const visible = recs.filter((r) => published.has(`${r.reportId}:${r.reportVersion}`));
  const by = (a: string) => visible.filter((r) => r.action === a);
  return {
    state: visible.length ? 'available' : 'awaiting_first_report',
    continue: by('continue'),
    change: by('change'),
    test: by('test'),
    stop: by('stop'),
    outcomes: outcomes.filter((o) => visible.some((r) => r.recommendationId === o.recommendationId)),
  };
}

export async function evidenceRecord(p: Platform, tenantId: string, id: string) {
  const ev = await p.stores.records.latest<Stored<ExternalEvidence>>('external_evidence', tenantId, id);
  if (!ev) throw Errors.notFound('Evidence');
  // Untrusted content is returned as data, labelled, with no stored content body.
  return { ...ev, untrusted: true as const };
}

export async function kpiDefinitions(p: Platform, tenantId: string): Promise<KpiDefinition[]> {
  return listDefinitions(p, tenantId);
}

export async function objectives(p: Platform, tenantId: string) {
  const list = await latestList<Stored<BusinessObjective>>(p, 'business_objectives', tenantId, {}, 500);
  return { state: list.length ? 'available' : 'not_set', objectives: list.sort((a, b) => a.title.localeCompare(b.title)) };
}

export async function sources(p: Platform, tenantId: string) {
  const now = p.now();
  const list = await latestList<Stored<SourceRegistryEntry>>(p, 'source_registry', tenantId, {}, 200);
  return list.sort((a, b) => a.sourceId.localeCompare(b.sourceId)).map((s) => ({ ...s, health: sourceHealth(s, now) }));
}

export async function risks(p: Platform, tenantId: string) {
  const list = await latestList<Stored<BusinessRisk>>(p, 'business_risks', tenantId, {}, 200);
  return { state: list.length ? 'available' : 'intelligence_unavailable', risks: list, isTestData: list.some((x) => x.dataOrigin !== 'live') };
}

export async function opportunities(p: Platform, tenantId: string) {
  const list = await latestList<Stored<BusinessOpportunity>>(p, 'business_opportunities', tenantId, {}, 200);
  return { state: list.length ? 'available' : 'intelligence_unavailable', opportunities: list, isTestData: list.some((x) => x.dataOrigin !== 'live') };
}

/** Department participation plus the latest month's submission state. Commentary is kept apart from verified facts. */
export async function departmentIntelligence(p: Platform, tenantId: string, periodKey?: string) {
  const period = periodKey ?? previousMonthKey(periodKeyFor(p.now(), 'month'));
  const [departments, submissions] = await Promise.all([listDepartments(p, tenantId), listSubmissions(p, tenantId, period)]);
  return {
    period,
    departments: departments.map((d) => {
      const s = submissions.find((x) => x.departmentId === d.departmentId) ?? null;
      return {
        departmentId: d.departmentId,
        name: d.displayName,
        status: d.status,
        supervision: d.supervision,
        participation: d.participation,
        submission: s
          ? (() => {
              const items = [...s.objectives, ...s.kpiPerformance.map((k) => k.statement), ...s.achievements, ...s.missedTargets, ...s.challenges, ...s.risks, ...s.opportunities, ...s.resourceConstraints, ...s.dependencies, ...s.suggestedImprovements, ...s.previousRecommendationOutcomes];
              return { id: s.id, status: s.status, submittedAt: s.submittedAt, deadlineAt: s.deadlineAt, verifiedFacts: items.filter((i) => i.kind === 'verified_fact'), commentary: items.filter((i) => i.kind !== 'verified_fact'), isTestData: s.dataOrigin !== 'live' };
            })()
          : null,
      };
    }),
  };
}

export async function latestReport(p: Platform, tenantId: string) {
  const pubs = await publishedReports(p, tenantId);
  if (!pubs.length) return { state: 'awaiting_first_report' as const, report: null };
  return { state: 'available' as const, ...(await getPublishedReport(p, tenantId, pubs[0]!.reportId, pubs[0]!.reportVersion)) };
}

export async function recommendationOutcomes(p: Platform, tenantId: string) {
  const s = await strategy(p, tenantId);
  return { state: s.state, outcomes: s.outcomes };
}
