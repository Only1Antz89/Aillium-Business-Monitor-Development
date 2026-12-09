/**
 * Versioned REST routes (brief section 21). One table drives the Express
 * app, the authorisation checks and the generated OpenAPI document, so the
 * contract cannot drift from the code.
 *
 * Surfaces:
 * - `api`: Business Dev reads (abmd.read), business admin writes
 *   (abmd.admin) and operations (abmd.operate). Called by AilliumOS Core
 *   on behalf of a signed-in user; Portal never calls Google Cloud.
 * - `ingestion`: Core's daily aggregate export and department submissions
 *   (abmd.ingest). A separate Cloud Run service with its own invoker.
 *
 * Every route takes the tenant from the verified assertion only.
 */
import { z } from 'zod';
import {
  CompetitorInput,
  DepartmentSubmissionInput,
  DepartmentNotesBatch,
  SubmissionPreviewQuery,
  CompanyKnowledgeSyncInput,
  DepartmentSyncInput,
  KpiDefinitionInput,
  LinkWorkInput,
  ListParams,
  ObjectiveInput,
  ObservationBatch,
  PauseInput,
  ProfileUpdateInput,
  RecommendationOutcomeInput,
  RecommendationStatusInput,
  SeriesParams,
  SettingsInput,
  SourceUpdateInput,
  StartMonthCloseInput,
  SubmissionReviewInput,
} from '../../contracts/src/api.js';
import { Id, PeriodKey } from '../../contracts/src/common.js';
import { getProfile, getSettings, listDepartments, saveCompetitor, saveObjective, syncDepartments, updateProfile, updateSettings, updateSource } from '../domain/business.js';
import * as insights from '../domain/insights.js';
import { getCompanyKnowledge, syncCompanyKnowledge } from '../domain/knowledge.js';
import * as amie from '../amie/read.js';
import { ResearchArea } from '../../contracts/src/amie.js';
import { getDefinition, ingestObservations, kpiSeries, upsertDefinition } from '../domain/kpis.js';
import type { Platform } from '../domain/platform.js';
import { linkRecommendationWork, recordOutcome, setRecommendationStatus } from '../domain/recommendations.js';
import { ingestNotes, listNotes, previewMonth } from '../domain/notes.js';
import { listSubmissions, pendingClarifications, reviewSubmission, submitDepartmentSummary } from '../domain/submissions.js';
import type { Orchestrator } from '../orchestration/pipeline.js';
import type { Principal, Scope } from '../shared/auth.js';
import { Errors } from '../shared/errors.js';
import { STATE } from '../shared/store/types.js';
import { periodKeyFor, previousMonthKey } from '../shared/time.js';

export type Surface = 'api' | 'ingestion';

export interface RouteContext<B = unknown, Q = unknown> {
  p: Platform;
  principal: Principal;
  tenantId: string;
  params: Record<string, string>;
  body: B;
  query: Q;
  orchestrator: Orchestrator | null;
  requestId: string;
}

export interface RouteDef<B extends z.ZodType = z.ZodType, Q extends z.ZodType = z.ZodType> {
  id: string;
  method: 'get' | 'post' | 'put';
  path: string;
  surface: Surface;
  scope: Scope;
  summary: string;
  tag: string;
  body?: B;
  query?: Q;
  /** Writes: single-use assertion, audited. */
  write?: boolean;
  /** Success status (default 200). */
  status?: number;
  handler: (ctx: RouteContext<z.infer<B>, z.infer<Q>>) => Promise<unknown>;
}

const route = <B extends z.ZodType = z.ZodType, Q extends z.ZodType = z.ZodType>(def: RouteDef<B, Q>) => def as unknown as RouteDef;

const actorOf = (pr: Principal) => `${pr.kind}:${pr.subject}`;
const isAdmin = (pr: Principal) => pr.scopes.includes('abmd.admin');

const PeriodQuery = z.object({ period: PeriodKey.optional() });
const ReportQuery = z.object({ version: z.coerce.number().int().min(1).max(1000).optional() });
const ForecastQuery = z.object({ kpiId: Id.optional() });
const BudgetQuery = z.object({ month: PeriodKey.optional() });
const DayQuery = z.object({ day: PeriodKey.optional() });

/** Offset cursors over bounded, already tenant-scoped lists. */
export function paginate<T>(items: T[], q: { limit: number; cursor?: string | undefined }) {
  const start = q.cursor ? Number.parseInt(Buffer.from(q.cursor, 'base64url').toString('utf8'), 10) : 0;
  if (!Number.isFinite(start) || start < 0) throw Errors.invalid('Bad cursor');
  const page = items.slice(start, start + q.limit);
  const next = start + q.limit < items.length ? Buffer.from(String(start + q.limit), 'utf8').toString('base64url') : null;
  return { items: page, page: { limit: q.limit, nextCursor: next, total: items.length } };
}

function defaultRange(granularity: 'day' | 'week' | 'month', now: Date) {
  const to = periodKeyFor(now, granularity);
  if (granularity === 'month') return { from: [...Array(11)].reduce<string>((k) => previousMonthKey(k), to), to };
  const days = granularity === 'day' ? 30 : 12 * 7;
  return { from: periodKeyFor(new Date(now.getTime() - days * 86_400_000), granularity), to };
}

function requireOrchestrator(o: Orchestrator | null) {
  if (!o) throw Errors.unavailable('Orchestration is not available on this service');
  return o;
}

export const ROUTES: RouteDef[] = [
  // ── Business Dev reads ────────────────────────────────────────────────
  route({ id: 'getOverview', method: 'get', path: '/v1/overview', surface: 'api', scope: 'abmd.read', tag: 'Overview', summary: 'Business overview with honest data states', handler: ({ p, tenantId }) => insights.overview(p, tenantId) }),
  route({ id: 'getStatus', method: 'get', path: '/v1/status', surface: 'api', scope: 'abmd.read', tag: 'Overview', summary: 'Processing status, pauses and intelligence availability', handler: ({ p, tenantId }) => insights.processingStatus(p, tenantId) }),
  route({ id: 'getProfile', method: 'get', path: '/v1/profile', surface: 'api', scope: 'abmd.read', tag: 'Profile', summary: 'Business profile (missing fields are marked missing)', handler: ({ p, tenantId }) => getProfile(p, tenantId) }),
  route({ id: 'listObjectives', method: 'get', path: '/v1/objectives', surface: 'api', scope: 'abmd.read', tag: 'Objectives', summary: 'Business objectives with progress basis', handler: ({ p, tenantId }) => insights.objectives(p, tenantId) }),
  route({ id: 'listKpis', method: 'get', path: '/v1/kpis', surface: 'api', scope: 'abmd.read', tag: 'Performance', summary: 'KPI registry (definitions and versions)', handler: async ({ p, tenantId }) => ({ kpis: await insights.kpiDefinitions(p, tenantId) }) }),
  route({
    id: 'getKpiSeries', method: 'get', path: '/v1/kpis/:kpiId/series', surface: 'api', scope: 'abmd.read', tag: 'Performance', summary: 'KPI series; missing periods are returned as missing, never zero', query: SeriesParams,
    handler: async ({ p, tenantId, params, query }) => {
      const def = await getDefinition(p, tenantId, params.kpiId!);
      if (!def) throw Errors.notFound('KPI');
      const range = defaultRange(query.granularity, p.now());
      return kpiSeries(p, tenantId, def.kpiId, { granularity: query.granularity, fromKey: query.from ?? range.from, toKey: query.to ?? range.to, departmentId: query.departmentId ?? null });
    },
  }),
  route({
    id: 'getPerformance', method: 'get', path: '/v1/performance', surface: 'api', scope: 'abmd.read', tag: 'Performance', summary: 'All active KPIs for a range', query: SeriesParams,
    handler: ({ p, tenantId, query }) => {
      const range = defaultRange(query.granularity, p.now());
      return insights.performance(p, tenantId, query.granularity, query.from ?? range.from, query.to ?? range.to, query.departmentId ?? null);
    },
  }),
  route({ id: 'listDepartments', method: 'get', path: '/v1/departments', surface: 'api', scope: 'abmd.read', tag: 'Departments', summary: 'Department participation and latest submission state', query: PeriodQuery, handler: ({ p, tenantId, query }) => insights.departmentIntelligence(p, tenantId, query.period) }),
  route({
    id: 'listSubmissions', method: 'get', path: '/v1/submissions', surface: 'api', scope: 'abmd.read', tag: 'Departments', summary: 'Department submissions for a month', query: PeriodQuery.extend(ListParams.shape),
    handler: async ({ p, tenantId, query }) => paginate(await listSubmissions(p, tenantId, query.period ?? previousMonthKey(periodKeyFor(p.now(), 'month'))), query),
  }),
  route({ id: 'getBrand', method: 'get', path: '/v1/brand', surface: 'api', scope: 'abmd.read', tag: 'Intelligence', summary: 'Brand intelligence', handler: ({ p, tenantId }) => insights.brandIntelligence(p, tenantId) }),
  route({ id: 'getCompetitors', method: 'get', path: '/v1/competitors', surface: 'api', scope: 'abmd.read', tag: 'Intelligence', summary: 'Approved competitors and recent public events', handler: ({ p, tenantId }) => insights.competitors(p, tenantId) }),
  route({ id: 'getMarket', method: 'get', path: '/v1/market', surface: 'api', scope: 'abmd.read', tag: 'Intelligence', summary: 'Market, economic and regulatory signals', handler: ({ p, tenantId }) => insights.marketIntelligence(p, tenantId) }),
  route({ id: 'getRisks', method: 'get', path: '/v1/risks', surface: 'api', scope: 'abmd.read', tag: 'Intelligence', summary: 'Business risks', handler: ({ p, tenantId }) => insights.risks(p, tenantId) }),
  route({ id: 'getOpportunities', method: 'get', path: '/v1/opportunities', surface: 'api', scope: 'abmd.read', tag: 'Intelligence', summary: 'Business opportunities', handler: ({ p, tenantId }) => insights.opportunities(p, tenantId) }),
  route({ id: 'getForecasts', method: 'get', path: '/v1/forecasts', surface: 'api', scope: 'abmd.read', tag: 'Forecasts', summary: 'Latest completed forecast run with intervals', query: ForecastQuery, handler: ({ p, tenantId, query }) => insights.forecasts(p, tenantId, query.kpiId) }),
  route({ id: 'getStrategy', method: 'get', path: '/v1/strategy', surface: 'api', scope: 'abmd.read', tag: 'Strategy', summary: 'Recommendations from published reports, grouped continue/change/test/stop', handler: ({ p, tenantId }) => insights.strategy(p, tenantId) }),
  route({ id: 'listReports', method: 'get', path: '/v1/reports', surface: 'api', scope: 'abmd.read', tag: 'Reports', summary: 'Published report history', query: ListParams, handler: async ({ p, tenantId, query }) => paginate(await insights.reportHistory(p, tenantId), query) }),
  route({ id: 'getLatestReport', method: 'get', path: '/v1/reports/latest', surface: 'api', scope: 'abmd.read', tag: 'Reports', summary: 'Latest published monthly report', handler: ({ p, tenantId }) => insights.latestReport(p, tenantId) }),
  route({ id: 'getReport', method: 'get', path: '/v1/reports/:reportId', surface: 'api', scope: 'abmd.read', tag: 'Reports', summary: 'A published report version (unpublished versions are never returned)', query: ReportQuery, handler: ({ p, tenantId, params, query }) => insights.getPublishedReport(p, tenantId, params.reportId!, query.version) }),
  route({ id: 'getEvidence', method: 'get', path: '/v1/evidence/:evidenceId', surface: 'api', scope: 'abmd.read', tag: 'Reports', summary: 'An evidence record (external content is labelled untrusted)', handler: ({ p, tenantId, params }) => insights.evidenceRecord(p, tenantId, params.evidenceId!) }),
  route({ id: 'listSources', method: 'get', path: '/v1/sources', surface: 'api', scope: 'abmd.read', tag: 'Settings', summary: 'Source registry and health (no credentials)', handler: async ({ p, tenantId }) => ({ sources: await insights.sources(p, tenantId) }) }),

  // ── Business admin writes ─────────────────────────────────────────────
  route({ id: 'getSettings', method: 'get', path: '/v1/settings', surface: 'api', scope: 'abmd.admin', tag: 'Settings', summary: 'Business Monitor settings', handler: async ({ p, tenantId }) => ({ settings: await getSettings(p, tenantId), departments: await listDepartments(p, tenantId) }) }),
  route({ id: 'updateSettings', method: 'put', path: '/v1/settings', surface: 'api', scope: 'abmd.admin', tag: 'Settings', summary: 'Update reporting schedule and department participation', body: SettingsInput, write: true, handler: ({ p, tenantId, principal, body }) => updateSettings(p, tenantId, actorOf(principal), body) }),
  route({ id: 'getNews', method: 'get', path: '/v1/news', surface: 'api', scope: 'abmd.read', tag: 'Market', summary: 'Weekly news briefings picked for this business, newest first (each item links to its public source)', handler: ({ p, tenantId }) => insights.news(p, tenantId) }),
  // ── Market Intelligence Engine (AMIE) ─────────────────────────────────
  route({ id: 'amieSummary', method: 'get', path: '/v1/amie/summary', surface: 'api', scope: 'abmd.read', tag: 'AMIE', summary: 'Market intelligence summary: new developments by area, freshness and recent alerts', handler: ({ p, tenantId }) => amie.summary(p, tenantId) }),
  route({ id: 'amieIntelligence', method: 'get', path: '/v1/amie/intelligence', surface: 'api', scope: 'abmd.read', tag: 'AMIE', summary: 'Intelligence records (interface amie.v1), most relevant first. External text is untrusted.', query: amie.IntelligenceQuery, handler: ({ p, tenantId, query }) => amie.intelligence(p, tenantId, query) }),
  route({ id: 'amieFinding', method: 'get', path: '/v1/amie/intelligence/:intelligenceId', surface: 'api', scope: 'abmd.read', tag: 'AMIE', summary: 'One finding with its observations, versions and links', handler: ({ p, tenantId, params }) => amie.finding(p, tenantId, params.intelligenceId!) }),
  route({ id: 'amieClusters', method: 'get', path: '/v1/amie/clusters', surface: 'api', scope: 'abmd.read', tag: 'AMIE', summary: 'Developments reported across sources, with independent source counts', query: z.object({ area: ResearchArea.optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }), handler: ({ p, tenantId, query }) => amie.clusters(p, tenantId, query) }),
  route({ id: 'amieHistory', method: 'get', path: '/v1/amie/history', surface: 'api', scope: 'abmd.read', tag: 'AMIE', summary: 'New developments over 30, 60, 90, 180 and 365 days, as far back as collection goes', query: z.object({ area: ResearchArea.optional() }), handler: ({ p, tenantId, query }) => amie.history(p, tenantId, query.area) }),
  route({ id: 'amieTrends', method: 'get', path: '/v1/amie/trends', surface: 'api', scope: 'abmd.read', tag: 'AMIE', summary: 'Latest weekly trend comparison', handler: ({ p, tenantId }) => amie.trends(p, tenantId) }),
  route({ id: 'amieAlerts', method: 'get', path: '/v1/amie/alerts', surface: 'api', scope: 'abmd.read', tag: 'AMIE', summary: 'Material findings raised before the monthly report', query: z.object({ status: z.enum(['new', 'delivered', 'dismissed']).optional() }), handler: ({ p, tenantId, query }) => amie.alerts(p, tenantId, query.status) }),
  route({ id: 'amieDismissAlert', method: 'post', path: '/v1/amie/alerts/:alertId/dismiss', surface: 'api', scope: 'abmd.admin', tag: 'AMIE', summary: 'Dismiss an alert', write: true, handler: ({ p, tenantId, principal, params }) => amie.markAlert(p, tenantId, actorOf(principal), params.alertId!, 'dismissed') }),
  route({ id: 'amiePerformance', method: 'get', path: '/v1/amie/performance', surface: 'api', scope: 'abmd.read', tag: 'AMIE', summary: 'Provider registry and health, run success, duplicate filtering, coverage and estimated cost in GBP', handler: ({ p, tenantId }) => amie.performance(p, tenantId) }),
  route({ id: 'amieGetProfile', method: 'get', path: '/v1/amie/profile', surface: 'api', scope: 'abmd.read', tag: 'AMIE', summary: 'Research profile: competitors, topics, dependencies, schedules, alert and spending limits', handler: ({ p, tenantId }) => amie.getProfile(p, tenantId) }),
  route({ id: 'amieUpdateProfile', method: 'put', path: '/v1/amie/profile', surface: 'api', scope: 'abmd.admin', tag: 'AMIE', summary: 'Change the research profile (new revision)', body: amie.ResearchProfileInput, write: true, handler: ({ p, tenantId, principal, body }) => amie.updateProfile(p, tenantId, actorOf(principal), body) }),
  route({ id: 'amieUpdateProvider', method: 'put', path: '/v1/amie/providers/:providerId', surface: 'api', scope: 'abmd.admin', tag: 'AMIE', summary: 'Switch a provider on or off (only providers whose terms allow this use can be switched on)', body: amie.ProviderUpdateInput, write: true, handler: ({ p, tenantId, principal, params, body }) => amie.updateProvider(p, tenantId, actorOf(principal), params.providerId!, body) }),
  route({ id: 'amieAddLink', method: 'post', path: '/v1/amie/links', surface: 'api', scope: 'abmd.admin', tag: 'AMIE', summary: 'Link a finding to an opportunity, risk, recommendation, decision, project or outcome (feeds learning)', body: amie.LinkInput, write: true, status: 201, handler: ({ p, tenantId, principal, body }) => amie.addLink(p, tenantId, actorOf(principal), body) }),
  route({ id: 'amieLinks', method: 'get', path: '/v1/amie/links', surface: 'api', scope: 'abmd.read', tag: 'AMIE', summary: 'Links from findings to what the business did and what happened', handler: ({ p, tenantId }) => amie.links(p, tenantId) }),
  route({ id: 'getCompanyKnowledge', method: 'get', path: '/v1/company-knowledge', surface: 'api', scope: 'abmd.read', tag: 'Profile', summary: 'Company Knowledge as last received from AilliumOS', handler: ({ p, tenantId }) => getCompanyKnowledge(p, tenantId) }),
  route({ id: 'updateProfile', method: 'put', path: '/v1/profile', surface: 'api', scope: 'abmd.admin', tag: 'Profile', summary: 'Update the business profile (new revision)', body: ProfileUpdateInput, write: true, handler: ({ p, tenantId, principal, body }) => updateProfile(p, tenantId, actorOf(principal), body) }),
  route({ id: 'createObjective', method: 'post', path: '/v1/objectives', surface: 'api', scope: 'abmd.admin', tag: 'Objectives', summary: 'Create an objective', body: ObjectiveInput, write: true, status: 201, handler: ({ p, tenantId, principal, body }) => saveObjective(p, tenantId, actorOf(principal), null, body) }),
  route({ id: 'updateObjective', method: 'put', path: '/v1/objectives/:objectiveId', surface: 'api', scope: 'abmd.admin', tag: 'Objectives', summary: 'Revise an objective', body: ObjectiveInput, write: true, handler: ({ p, tenantId, principal, params, body }) => saveObjective(p, tenantId, actorOf(principal), params.objectiveId!, body) }),
  route({
    id: 'upsertKpi', method: 'put', path: '/v1/kpis/:kpiId', surface: 'api', scope: 'abmd.admin', tag: 'Performance', summary: 'Create or revise a KPI definition (semantic changes bump the definition version)', body: KpiDefinitionInput, write: true,
    handler: ({ p, tenantId, principal, params, body }) => {
      const { expectedRevision, changeReason, ...input } = body;
      return upsertDefinition(p, tenantId, params.kpiId!, input, actorOf(principal), { expectedRevision, changeReason });
    },
  }),
  route({ id: 'createCompetitor', method: 'post', path: '/v1/competitors', surface: 'api', scope: 'abmd.admin', tag: 'Intelligence', summary: 'Approve a competitor for public monitoring', body: CompetitorInput, write: true, status: 201, handler: ({ p, tenantId, principal, body }) => saveCompetitor(p, tenantId, actorOf(principal), null, body) }),
  route({ id: 'updateCompetitor', method: 'put', path: '/v1/competitors/:competitorId', surface: 'api', scope: 'abmd.admin', tag: 'Intelligence', summary: 'Revise a competitor', body: CompetitorInput, write: true, handler: ({ p, tenantId, principal, params, body }) => saveCompetitor(p, tenantId, actorOf(principal), params.competitorId!, body) }),
  route({ id: 'updateSource', method: 'put', path: '/v1/sources/:sourceId', surface: 'api', scope: 'abmd.admin', tag: 'Settings', summary: 'Approve, pause or configure a source (activation needs a licence review)', body: SourceUpdateInput, write: true, handler: ({ p, tenantId, principal, params, body }) => updateSource(p, tenantId, actorOf(principal), params.sourceId!, body) }),
  route({ id: 'getSubmissionPreview', method: 'get', path: '/v1/submissions/preview', surface: 'api', scope: 'abmd.read', tag: 'Departments', summary: 'Monthly summary so far for each department, built from its daily notes (nothing is generated on opening); flags departments with little or no work recorded', query: SubmissionPreviewQuery, handler: ({ p, tenantId, query }) => previewMonth(p, tenantId, query.period, query.departmentId) }),
  route({
    id: 'listDepartmentNotes', method: 'get', path: '/v1/departments/:departmentId/notes', surface: 'api', scope: 'abmd.read', tag: 'Departments', summary: 'A department\'s daily notes for a month, newest first', query: z.object({ period: PeriodKey.optional() }),
    handler: async ({ p, tenantId, params, query }) => ({ notes: await listNotes(p, tenantId, query.period ?? periodKeyFor(p.now(), 'month'), params.departmentId!) }),
  }),
  route({ id: 'reviewSubmission', method: 'post', path: '/v1/submissions/:submissionId/review', surface: 'api', scope: 'abmd.admin', tag: 'Departments', summary: 'Verify a submission or request clarification', body: SubmissionReviewInput, write: true, handler: ({ p, tenantId, principal, params, body }) => reviewSubmission(p, tenantId, actorOf(principal), params.submissionId!, body) }),
  route({ id: 'setRecommendationStatus', method: 'post', path: '/v1/recommendations/:recommendationId/status', surface: 'api', scope: 'abmd.admin', tag: 'Strategy', summary: 'Accept, reject, defer or mark a recommendation (never executes anything)', body: RecommendationStatusInput, write: true, handler: ({ p, tenantId, principal, params, body }) => setRecommendationStatus(p, tenantId, actorOf(principal), params.recommendationId!, body) }),
  route({ id: 'linkRecommendationWork', method: 'post', path: '/v1/recommendations/:recommendationId/link-work', surface: 'api', scope: 'abmd.admin', tag: 'Strategy', summary: 'Record a Project or To-Do the user created from a recommendation', body: LinkWorkInput, write: true, handler: ({ p, tenantId, principal, params, body }) => linkRecommendationWork(p, tenantId, actorOf(principal), params.recommendationId!, body) }),
  route({ id: 'recordRecommendationOutcome', method: 'post', path: '/v1/recommendations/:recommendationId/outcomes', surface: 'api', scope: 'abmd.admin', tag: 'Strategy', summary: 'Record whether a recommendation was implemented and useful', body: RecommendationOutcomeInput, write: true, status: 201, handler: ({ p, tenantId, principal, params, body }) => recordOutcome(p, tenantId, actorOf(principal), params.recommendationId!, body) }),

  // ── Operations ────────────────────────────────────────────────────────
  route({
    id: 'listPauses', method: 'get', path: '/v1/ops/pauses', surface: 'api', scope: 'abmd.operate', tag: 'Operations', summary: 'Pause controls visible to this business',
    handler: async ({ p, tenantId }) => ({ pauses: (await p.pauses.list()).filter((x) => x.target.scope !== 'tenant' || x.target.tenantId === tenantId) }),
  }),
  route({
    id: 'setPause', method: 'post', path: '/v1/ops/pauses', surface: 'api', scope: 'abmd.operate', tag: 'Operations', summary: 'Pause or resume processing (global, job type, source or this business)', body: PauseInput, write: true,
    handler: async ({ p, tenantId, principal, body }) => {
      if (body.target.scope === 'tenant' && body.target.tenantId !== tenantId) throw Errors.forbidden('Tenant mismatch');
      // Platform-wide pauses only while one business is enabled; with more, they need a platform operator (Stage 3).
      if (body.target.scope !== 'tenant' && p.config.enabledTenants.length > 1) throw Errors.forbidden('Platform-wide pauses need a platform operator');
      const target = body.target.scope === 'job' ? { scope: 'job' as const, jobType: body.target.jobType as never } : body.target;
      return p.pauses.set(target, body.paused, actorOf(principal), body.reason);
    },
  }),
  route({
    id: 'startMonthClose', method: 'post', path: '/v1/ops/month-close', surface: 'api', scope: 'abmd.operate', tag: 'Operations', summary: 'Start (or find) the month-close run; operatorRerun starts a new run after a finished one', body: StartMonthCloseInput, write: true, status: 202,
    handler: async ({ p, tenantId, principal, body, orchestrator }) => {
      const o = requireOrchestrator(orchestrator);
      const r = await o.startMonthClose(tenantId, body.periodKey, { operatorRerun: body.operatorRerun, actor: actorOf(principal) });
      await p.audit.record({ tenantId, actor: { type: principal.kind === 'service' ? 'service' : 'user', id: actorOf(principal) }, action: 'month_close.start', resource: { type: 'pipeline_run', id: r.run.runId }, outcome: 'succeeded', detail: { created: r.created } });
      return { runId: r.run.runId, created: r.created, status: r.run.status };
    },
  }),
  route({
    id: 'getRun', method: 'get', path: '/v1/ops/runs/:runId', surface: 'api', scope: 'abmd.operate', tag: 'Operations', summary: 'Pipeline run state',
    handler: async ({ tenantId, params, orchestrator }) => {
      const run = await requireOrchestrator(orchestrator).getRun(params.runId!);
      if (!run || run.tenantId !== tenantId) throw Errors.notFound('Run');
      return run;
    },
  }),
  route({
    id: 'getBudget', method: 'get', path: '/v1/ops/budget', surface: 'api', scope: 'abmd.operate', tag: 'Operations', summary: 'Model spend this month by profile (reserved, committed, ambiguous)', query: BudgetQuery,
    handler: async ({ p, tenantId, query }) => {
      const month = (query.month ?? periodKeyFor(p.now(), 'month')).replace(/^M:/, '');
      const profiles = [];
      for (const m of p.config.modelProfiles) profiles.push({ profileId: m.profileId, enabled: m.enabled, paid: m.paid, monthlyBudgetMinor: m.monthlyBudgetMinor, totals: await p.budget.totals(tenantId, m.profileId, month) });
      return { month, currency: 'GBP', profiles };
    },
  }),

  // ── Ingestion (Core → ABMD) ───────────────────────────────────────────
  route({ id: 'ingestObservations', method: 'post', path: '/v1/ingest/observations', surface: 'ingestion', scope: 'abmd.ingest', tag: 'Ingestion', summary: 'Daily aggregate KPI observations (aggregate only; whole batch rejected on any invalid item)', body: ObservationBatch, write: true, handler: ({ p, tenantId, principal, body }) => ingestObservations(p, tenantId, actorOf(principal), body) }),
  route({ id: 'syncCompanyKnowledge', method: 'post', path: '/v1/ingest/company-knowledge', surface: 'ingestion', scope: 'abmd.ingest', tag: 'Ingestion', summary: 'Company Knowledge from AilliumOS (company-level text only); plain parts fill the profile, never over a person\'s entries', body: CompanyKnowledgeSyncInput, write: true, handler: ({ p, tenantId, principal, body }) => syncCompanyKnowledge(p, tenantId, actorOf(principal), body) }),
  route({ id: 'pendingAmieAlerts', method: 'get', path: '/v1/ingest/amie-alerts', surface: 'ingestion', scope: 'abmd.ingest', tag: 'Ingestion', summary: 'Live alerts AilliumOS has not yet told people about (titles are untrusted external text)', handler: ({ p, tenantId }) => amie.pendingAlerts(p, tenantId) }),
  route({ id: 'ackAmieAlert', method: 'post', path: '/v1/ingest/amie-alerts/:alertId/delivered', surface: 'ingestion', scope: 'abmd.ingest', tag: 'Ingestion', summary: 'AilliumOS confirms it notified people about an alert (once per alert)', write: true, handler: ({ p, tenantId, principal, params }) => amie.markAlert(p, tenantId, actorOf(principal), params.alertId!, 'delivered') }),
  route({ id: 'syncDepartments', method: 'post', path: '/v1/ingest/departments', surface: 'ingestion', scope: 'abmd.ingest', tag: 'Ingestion', summary: 'Department registry sync by stable AilliumOS department id', body: DepartmentSyncInput, write: true, handler: ({ p, tenantId, principal, body }) => syncDepartments(p, tenantId, actorOf(principal), body) }),
  route({ id: 'ingestDepartmentNotes', method: 'post', path: '/v1/ingest/department-notes', surface: 'ingestion', scope: 'abmd.ingest', tag: 'Ingestion', summary: 'Daily department notes (activity counters, agent or person); re-sending a day replaces that day', body: DepartmentNotesBatch, write: true, handler: ({ p, tenantId, principal, body }) => {
      // An assertion naming departments may only write notes for those departments.
      if (principal.departmentIds.length && !isAdmin(principal) && body.notes.some((n) => !principal.departmentIds.includes(n.departmentId))) throw Errors.forbidden('Not this department');
      return ingestNotes(p, tenantId, actorOf(principal), body);
    } }),
  route({
    id: 'submitDepartmentSummary', method: 'post', path: '/v1/ingest/department-summaries', surface: 'ingestion', scope: 'abmd.ingest', tag: 'Ingestion', summary: 'Monthly department summary from the department agent or a human', body: DepartmentSubmissionInput, write: true,
    handler: ({ p, tenantId, principal, body }) => {
      // A department agent may only submit for the departments Core named in its assertion.
      if (principal.departmentIds.length && !principal.departmentIds.includes(body.departmentId) && !isAdmin(principal)) throw Errors.forbidden('Not this department');
      return submitDepartmentSummary(p, tenantId, actorOf(principal), body);
    },
  }),
  route({
    id: 'getIngestionState', method: 'get', path: '/v1/ingest/state', surface: 'ingestion', scope: 'abmd.ingest', tag: 'Ingestion', summary: 'Which KPI definitions Core should calculate, and the open submission month', query: DayQuery,
    handler: async ({ p, tenantId }) => {
      const defs = await insights.kpiDefinitions(p, tenantId);
      const month = previousMonthKey(periodKeyFor(p.now(), 'month'));
      const open = await p.stores.state.get<{ periodKey: string }>(STATE.settings, `${tenantId}:submission-month`);
      return {
        kpis: defs.filter((d) => d.status === 'active').map((d) => ({ kpiId: d.kpiId, definitionVersion: d.definitionVersion, type: d.calculation.type, rule: d.calculation.rule, params: d.calculation.params, maturityDays: d.calculation.type === 'cohort_ratio' ? d.calculation.maturityDays : null, granularities: d.granularities, sourceSystems: d.sourceSystems })),
        submissionMonth: open?.value.periodKey ?? month,
        clarifications: await pendingClarifications(p, tenantId, open?.value.periodKey ?? month),
      };
    },
  }),
];

export function routesFor(surface: Surface) {
  return ROUTES.filter((r) => r.surface === surface);
}
