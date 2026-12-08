/**
 * MOCK INTELLIGENCE WORKERS. NOT REAL INTELLIGENCE.
 *
 * OWNER: Claude. These prove the platform end to end (scheduling, budgets,
 * storage, verification gate, publication, delivery). They do no analysis:
 * outputs are labelled "[MOCK]", carry implementation.kind = "mock", are
 * stored with dataOrigin = "mock", and the publication gate refuses them
 * outside local, test and gcp-dev. Gemini replaces each one through
 * intelligence/registry.ts; nothing else needs to change.
 */
import { canonicalJson, deterministicId, hashOf } from '../../services/shared/hash.js';
import { nextMonthKey, periodBounds } from '../../services/shared/time.js';
import type { ImplementationRef } from '../../contracts/src/common.js';
import type { JobType } from '../../contracts/src/intelligence.js';
import type { IntelligenceWorker, JobOutput, WorkerContext, WorkerOutcome, WorkerRegistry } from '../interfaces/index.js';

const impl = (job: JobType): ImplementationRef => ({ kind: 'mock', id: `abmd.mock.${job}`, version: '1' });

type Obs = { id: string; revision: number; kpiId: string; value: number | null; valueStatus: string; period: { key: string; granularity: string; startUtc: string; endUtc: string; timeZone: 'Europe/London' }; dataQualityStatus: string };

async function simulate(ctx: WorkerContext) {
  const s = ctx.job.params.simulate;
  if (s === 'timeout') await new Promise((resolve, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  if (s === 'crash') throw new Error('Simulated worker crash');
}

function worker<J extends JobType>(jobType: J, run: (ctx: WorkerContext) => Promise<WorkerOutcome<J>>): IntelligenceWorker<J> {
  return {
    jobType,
    implementation: impl(jobType),
    async run(ctx) {
      await simulate(ctx);
      return run(ctx);
    },
  };
}

const externalCollection = worker('external_collection', async (ctx) => {
  // Fixture source adapter: a single labelled record, no network access.
  const now = ctx.now().toISOString();
  const body = canonicalJson({ mock: true, note: 'Fixture source adapter output. Not real evidence.', at: now });
  const { uri, sha256 } = await ctx.objects.put('snapshots', `fixture-source/${ctx.job.jobId}.json`, body, 'application/json');
  const id = deterministicId('ev', ctx.job.tenantId, ctx.job.jobId);
  return {
    status: 'succeeded',
    output: {
      evidence: [{
        entity: 'external_evidence', id, sourceId: 'fixture_source', category: 'news', title: '[MOCK] Fixture evidence record', url: null,
        publishedAt: now, retrievedAt: now, contentUri: uri, contentHash: sha256, untrusted: true, licence: 'Fixture only',
        retentionUntil: new Date(ctx.now().getTime() + 30 * 86_400_000).toISOString(), classification: null, implementation: impl('external_collection'),
      }],
      sourceHealth: [{ sourceId: 'fixture_source', ok: true, error: null, refreshedAt: now }],
    } satisfies JobOutput<'external_collection'>,
  };
});

const evidenceNormalization = worker('evidence_normalization', async () => ({ status: 'succeeded', output: { evidence: [] } }));

const evidenceClassification = worker('evidence_classification', async (ctx) => {
  const evidence = (await ctx.records.list<{ id: string; revision: number }>('external_evidence', { limit: 5 })).items;
  const now = ctx.now().toISOString();
  return {
    status: 'succeeded',
    output: {
      evidence: [],
      competitorEvents: [],
      brandObservations: [],
      marketSignals: evidence.slice(0, 1).map((e) => ({
        entity: 'market_signal' as const, id: deterministicId('sig', ctx.job.tenantId, e.id), category: 'industry' as const,
        title: '[MOCK] Industry signal', summary: 'Mock classification output. Not real intelligence.', relevance: 0.5, region: 'GB', observedAt: now,
        implementation: impl('evidence_classification'), evidence: [{ kind: 'external_evidence' as const, id: e.id, revision: e.revision }],
      })),
    },
  };
});

const performanceAnalysis = worker('performance_analysis', async (ctx) => {
  const now = ctx.now().toISOString();
  const obs = (await ctx.records.list<Obs>('kpi_observations', { limit: 1 })).items[0];
  if (!obs) return { status: 'insufficient_data', output: null, reason: 'No observations yet' };
  const riskId = deterministicId('risk', ctx.job.tenantId, ctx.job.jobId);
  return {
    status: 'succeeded',
    output: {
      risks: [{ entity: 'business_risk', id: riskId, title: '[MOCK] Example risk', description: 'Mock analysis output. Not real intelligence.', category: 'mock', likelihood: 'low', impact: 'low', horizon: 'next_month', status: 'open', detectedAt: now, implementation: impl('performance_analysis'), evidence: [{ kind: 'kpi_observation', id: obs.id, revision: obs.revision }] }],
      opportunities: [],
      materialChanges: [{ kind: 'risk', recordIds: [riskId], headline: '[MOCK] Example material change' }],
    },
  };
});

const statisticalForecasting = worker('statistical_forecasting', async (ctx) => {
  const obs = (await ctx.records.list<Obs>('kpi_observations', { where: { 'period.granularity': 'month', departmentId: null }, limit: 500, orderBy: { field: 'period.startUtc', direction: 'asc' } })).items;
  const runId = deterministicId('fc', ctx.job.tenantId, ctx.job.jobId);
  const now = ctx.now().toISOString();
  const byKpi = new Map<string, Obs[]>();
  for (const o of obs) if (o.value !== null && o.valueStatus === 'reported') byKpi.set(o.kpiId, [...(byKpi.get(o.kpiId) ?? []), o]);
  const usable = [...byKpi.entries()].filter(([, pts]) => pts.length >= 3);
  const sufficiency = usable.length === 0 ? 'insufficient' : usable.some(([, p]) => p.length >= 6) ? 'sufficient' : 'limited';
  const run = {
    entity: 'forecast_run' as const, id: runId, runId, pipelineRunId: ctx.job.pipelineRunId, kpiIds: usable.map(([k]) => k), horizonPeriods: 3, granularity: 'month' as const,
    dataCutoffAt: ctx.job.dataCutoffAt, modelVersionId: null, status: usable.length ? ('completed' as const) : ('insufficient_data' as const), dataSufficiency: sufficiency as 'sufficient' | 'limited' | 'insufficient',
    startedAt: now, completedAt: now, implementation: impl('statistical_forecasting'),
  };
  // Mock: repeats the last value with a fixed band. This is not a forecast.
  const predictions = usable.flatMap(([kpiId, pts]) => {
    const last = pts[pts.length - 1];
    let key = last.period.key;
    return [1, 2, 3].map((h) => {
      key = nextMonthKey(key);
      return { entity: 'forecast_prediction' as const, id: deterministicId('fp', runId, kpiId, h), runId, kpiId, period: periodBounds(key), pointEstimate: last.value!, lower: last.value! * 0.8, upper: last.value! * 1.2, intervalLevel: 0.8, modelType: 'mock_naive_repeat', implementation: impl('statistical_forecasting') };
    });
  });
  if (!usable.length) return { status: 'insufficient_data', output: { runs: [run], predictions: [] }, reason: 'Fewer than 3 monthly points for every KPI' };
  return { status: 'succeeded', output: { runs: [run], predictions } };
});

const historicalBacktesting = worker('historical_backtesting', async () => ({ status: 'insufficient_data', output: { evaluations: [] }, reason: 'Mock does not backtest' }));

const forecastModelSelection = worker('forecast_model_selection', async (ctx) => ({
  status: 'succeeded',
  output: { modelVersions: [{ entity: 'forecast_model_version', id: 'mock-naive-repeat-v1', modelVersionId: 'mock-naive-repeat-v1', modelType: 'mock_naive_repeat', bqmlModel: null, params: {}, trainedAt: ctx.now().toISOString(), dataCutoffAt: ctx.job.dataCutoffAt, role: 'baseline', implementation: impl('forecast_model_selection') }] },
}));

const adaptiveLearning = worker('adaptive_learning', async (ctx) => {
  const outcomes = (await ctx.records.list<{ id: string; recommendationId: string }>('recommendation_outcomes', { limit: 200 })).items;
  if (!outcomes.length) return { status: 'insufficient_data', output: { learningRecords: [] }, reason: 'No recommendation outcomes yet' };
  return {
    status: 'succeeded',
    output: {
      learningRecords: [{
        entity: 'business_learning_record', id: deterministicId('learn', ctx.job.tenantId, ctx.job.jobId), subject: '[MOCK] Outcome count',
        lesson: `[MOCK] ${outcomes.length} recommendation outcome(s) were available to this cycle.`, confidence: 0, sourceRecommendationIds: [...new Set(outcomes.map((o) => o.recommendationId))].slice(0, 50),
        implementation: impl('adaptive_learning'), evidence: outcomes.slice(0, 50).map((o) => ({ kind: 'recommendation_outcome' as const, id: o.id })),
      }],
    },
  };
});

const MANIFEST_TABLES = ['kpi_observations', 'department_summaries', 'business_objectives', 'external_evidence', 'recommendation_outcomes', 'forecast_predictions', 'business_learning_records'] as const;

const evidencePackGeneration = worker('evidence_pack_generation', async (ctx) => {
  const manifest: Array<{ entity: string; id: string; revision: number }> = [];
  const records: Record<string, unknown[]> = {};
  for (const table of MANIFEST_TABLES) {
    const where: Record<string, string> = table === 'department_summaries' ? { period: ctx.job.periodKey } : {};
    const rows = (await ctx.records.list<{ id: string; revision: number }>(table, { where, limit: 500 })).items;
    records[table] = rows;
    for (const r of rows) manifest.push({ entity: table, id: r.id, revision: r.revision });
  }
  const pack = { tenantId: ctx.job.tenantId, period: ctx.job.periodKey, dataCutoffAt: ctx.job.dataCutoffAt, manifest, records, mock: true };
  const { uri, sha256 } = await ctx.objects.put('reports', `evidence-packs/${ctx.job.periodKey.replace(':', '-')}/${ctx.job.jobId}.json`, canonicalJson(pack), 'application/json');
  const id = deterministicId('pack', ctx.job.tenantId, ctx.job.pipelineRunId);
  return {
    status: 'succeeded',
    output: { evidencePack: { entity: 'monthly_evidence_pack', id, evidencePackId: id, pipelineRunId: ctx.job.pipelineRunId, period: ctx.job.periodKey, dataCutoffAt: ctx.job.dataCutoffAt, manifest, contentUri: uri, contentHash: sha256, status: 'frozen', implementation: impl('evidence_pack_generation') } },
  };
});

const strategicReasoning = worker('strategic_reasoning', async (ctx) => {
  const params = ctx.job.params as { evidencePackId: string; evidencePackHash: string; reportVersion?: number; correctionAttempt?: number; correctionRequirements?: string[]; budgetProfileId?: string };
  const pack = await ctx.records.latest<{ id: string; manifest: Array<{ entity: string; id: string; revision: number }>; contentHash: string }>('monthly_evidence_packs', params.evidencePackId);
  if (!pack) return { status: 'failed', error: { code: 'pack_missing', message: 'Evidence pack not found', retryable: false } };
  // Exercise the budget path the real Opus adapter must use.
  const profileId = params.budgetProfileId ?? 'mock-strategy';
  const key = `${ctx.job.jobId}:strategy`;
  const reservation = await ctx.budget.reserve(profileId, key, ctx.budget.estimate(profileId, 200_000, 20_000));
  if (reservation.outcome === 'existing' && reservation.status !== 'released') {
    return { status: 'failed', error: { code: 'already_called', message: `Model call ${key} already ${reservation.status}; not repeated`, retryable: false } };
  }
  await ctx.budget.commit(key, { actualCostMinor: ctx.budget.estimate(profileId, 150_000, 15_000), inputTokens: 150_000, outputTokens: 15_000 });

  const obs = pack.manifest.filter((m) => m.entity === 'kpi_observations').slice(0, 3);
  const cite = obs.length ? obs.map((o) => ({ kind: 'kpi_observation' as const, id: o.id, revision: o.revision })) : [{ kind: 'other' as const, id: pack.id, note: 'evidence pack' }];
  const unsupported = ctx.job.params.simulate === 'unsupported_claim' && !params.correctionRequirements?.length;
  const claim = (text: string) => ({ text: `[MOCK] ${text}`, evidence: unsupported ? [{ kind: 'kpi_observation' as const, id: 'obs_missing_reference' }] : cite });
  const reportId = deterministicId('rpt', ctx.job.tenantId, ctx.job.periodKey);
  const reportVersion = params.reportVersion ?? 1;
  const recIds = [deterministicId('rec', reportId, reportVersion, 1), deterministicId('rec', reportId, reportVersion, 2)];
  const content = {
    title: `[MOCK] Monthly business report ${ctx.job.periodKey.slice(2)}`,
    executiveSummary: 'MOCK REPORT. Generated by the platform test worker. It is not real intelligence and contains no analysis.',
    performance: [claim('KPI observations were received for this period.')],
    whatIsWorking: [], whatIsNotWorking: [], competitorComparison: [], threats: [], opportunities: [],
    nextMonthOutlook: [], adaptations: [], newMarkets: [], strategicChanges: [], previousRecommendationReview: [],
    recommendationIds: recIds,
    dataLimitations: ['Mock worker: no analysis performed.', ...(params.correctionRequirements ?? []).map((c) => `Corrected: ${c}`)],
  };
  const now = ctx.now().toISOString();
  const rec = (id: string, action: 'continue' | 'test', title: string) => ({
    entity: 'strategic_recommendation' as const, id, recommendationId: id, reportId, reportVersion, action, priority: 'low' as const, title: `[MOCK] ${title}`,
    rationale: 'Mock output.', objectiveId: null, evidence: cite, proposedOwner: null, assignedOwnerUserId: null, expectedOutcome: 'Mock', successMetric: { kpiId: null, description: 'Mock', target: null },
    baseline: { value: null, observationId: null, note: null }, reviewDate: null, status: 'proposed' as const, linkedWork: null, implementation: impl('strategic_reasoning'),
  });
  return {
    status: 'succeeded',
    output: {
      report: {
        entity: 'monthly_report', id: reportId, reportId, reportVersion, pipelineRunId: ctx.job.pipelineRunId, period: ctx.job.periodKey, evidencePackId: pack.id, evidencePackHash: pack.contentHash,
        contentHash: hashOf(content), content, status: 'awaiting_verification', correctionAttempt: params.correctionAttempt ?? 0, generatedAt: now,
        model: { provider: 'mock', modelId: 'mock-strategist', region: 'local', reasoningEffort: 'xhigh' }, implementation: impl('strategic_reasoning'),
      },
      recommendations: [rec(recIds[0], 'continue', 'Keep collecting daily KPI data'), rec(recIds[1], 'test', 'Example test recommendation')],
    },
  };
});

const reportVerification = worker('report_verification', async (ctx) => {
  const params = ctx.job.params as { reportId: string; reportVersion: number; forceOutcome?: 'ready' | 'needs_correction' | 'cannot_verify' };
  const history = await ctx.records.history<{ reportVersion: number; contentHash: string; evidencePackId: string; evidencePackHash: string; content: { performance: Array<{ evidence: Array<{ kind: string; id: string }> }> } }>('monthly_reports', params.reportId);
  const report = history.filter((r) => r.reportVersion === params.reportVersion).at(-1);
  if (!report) return { status: 'failed', error: { code: 'report_missing', message: 'Report version not found', retryable: false } };
  const pack = await ctx.records.latest<{ manifest: Array<{ id: string }> }>('monthly_evidence_packs', report.evidencePackId);
  const inPack = new Set(pack?.manifest.map((m) => m.id) ?? []);
  const missing = report.content.performance.flatMap((c, i) => c.evidence.filter((e) => e.kind !== 'other' && !inPack.has(e.id)).map((e) => ({ path: `performance.${i}`, reference: e.id })));
  const outcome = params.forceOutcome ?? (missing.length ? 'needs_correction' : 'ready');
  return {
    status: 'succeeded',
    output: {
      verification: {
        entity: 'report_verification', id: deterministicId('ver', params.reportId, params.reportVersion, 'analytical'), verificationId: deterministicId('ver', params.reportId, params.reportVersion, 'analytical'),
        reportId: params.reportId, reportVersion: params.reportVersion, reportContentHash: report.contentHash, evidencePackId: report.evidencePackId, evidencePackHash: report.evidencePackHash,
        verifiedAt: ctx.now().toISOString(), layer: 'analytical', outcome, validationFailures: [], unsupportedClaims: [], missingEvidence: missing, contradictions: [],
        correctionRequirements: outcome === 'needs_correction' ? ['[MOCK] Cite evidence that is in the frozen pack.'] : [], implementation: impl('report_verification'),
      },
    },
  };
});

/** Mock weekly briefing: labelled, links only to fixture placeholders, never real news. */
const newsCuration = worker('news_curation', async (ctx) => {
  const weekKey = String(ctx.job.params.weekKey ?? '');
  const evidence = (await ctx.records.list<{ id: string; revision: number; title: string }>('external_evidence', { limit: 3 })).items;
  return {
    status: 'succeeded',
    output: {
      briefing: {
        entity: 'news_briefing', id: `nb_${weekKey}`, weekKey, headline: '[MOCK] Weekly briefing (test data)',
        items: evidence.map((e, i) => ({
          title: `[MOCK] ${e.title}`, url: `https://example.org/mock/${i + 1}`, publisher: 'Fixture source', publishedAt: null,
          category: 'mock', whyItMatters: 'Mock curation output. Not real news.', evidenceId: e.id,
        })),
        implementation: impl('news_curation'),
        evidence: evidence.map((e) => ({ kind: 'external_evidence' as const, id: e.id, revision: e.revision })),
      },
    } satisfies JobOutput<'news_curation'>,
  };
});

export const MOCK_WORKERS: WorkerRegistry = {
  external_collection: externalCollection,
  evidence_normalization: evidenceNormalization,
  evidence_classification: evidenceClassification,
  performance_analysis: performanceAnalysis,
  statistical_forecasting: statisticalForecasting,
  historical_backtesting: historicalBacktesting,
  forecast_model_selection: forecastModelSelection,
  adaptive_learning: adaptiveLearning,
  evidence_pack_generation: evidencePackGeneration,
  strategic_reasoning: strategicReasoning,
  report_verification: reportVerification,
  news_curation: newsCuration,
};
