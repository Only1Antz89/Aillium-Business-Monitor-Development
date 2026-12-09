/**
 * Production strategic reasoning worker (`strategic_reasoning`).
 * Synthesises the monthly strategic report and recommendations strictly from
 * the frozen evidence pack, using Claude Opus 5.5 on Vertex AI (`eu`) via
 * `claude-opus-monthly` when enabled, or deterministic pack-grounded synthesis
 * under `mock-strategy` in offline local/test runs. Always exercises the
 * reserve -> commit / release / markAmbiguous budget lifecycle.
 *
 * OWNER: Gemini
 */
import type { EvidenceRef, ImplementationRef } from '../../contracts/src/common.js';
import type {
  MonthlyEvidencePack,
  MonthlyReport,
  ReportContent,
  StrategicRecommendation,
} from '../../contracts/src/entities.js';
import { deterministicId, hashOf, sha256 } from '../../services/shared/hash.js';
import { nextMonthKey, periodBounds, ukDate } from '../../services/shared/time.js';
import type { IntelligenceWorker, JobOutput, WorkerContext } from '../interfaces/index.js';
import type { FrozenEvidencePackPayload } from './evidence-pack-worker.js';
import { buildStrategicSystemPrompt, buildStrategicUserPrompt, parseStrategicLlmOutput } from './prompt.js';
import { HttpVertexAnthropicClient, VertexCallError, type VertexAnthropicClient } from './vertex-anthropic.js';
import { HttpVertexGeminiClient, type VertexGeminiClient } from './vertex-gemini.js';

export const STRATEGIC_REASONING_IMPL: ImplementationRef = {
  kind: 'production',
  id: 'abmd.gemini.strategic_reasoning',
  version: '1.0.0',
};

type StrategicRecommendationDraft = Omit<
  StrategicRecommendation,
  'tenantId' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'
>;

export interface StrategicReasoningDeps {
  anthropicClient?: VertexAnthropicClient;
  geminiClient?: VertexGeminiClient;
  gcpProjectId?: string;
}

function formatMoneyGbp(minor: number): string {
  return `£${(minor / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatKpiValue(val: number, unit: string): string {
  if (unit === 'gbp_minor') return formatMoneyGbp(val);
  if (unit === 'ratio') return `${(val * 100).toFixed(1)}%`;
  if (unit === 'percent') return `${val.toFixed(1)}%`;
  return String(val);
}

/**
 * Deterministic evidence-grounded synthesis used when running offline under
 * the local/test `mock-strategy` profile (no live paid API calls).
 */
function synthesizeFromPack(input: {
  pack: FrozenEvidencePackPayload;
  packId: string;
  reportId: string;
  reportVersion: number;
  correctionRequirements: string[];
  now: Date;
}): {
  content: ReportContent;
  recommendations: StrategicRecommendationDraft[];
} {
  const { pack, packId, reportId, reportVersion, correctionRequirements, now } = input;
  const packRef: EvidenceRef = { kind: 'other', id: packId, note: 'frozen evidence pack' };

  const defById = new Map(pack.kpiDefinitions.map((d) => [d.kpiId, d]));
  const periodObs = pack.kpiObservations.filter((o) => o.period.key === pack.period && o.departmentId === null);

  // Latest series by KPI (monthly, aggregate)
  const seriesByKpi = new Map<string, typeof pack.kpiObservations>();
  for (const o of pack.kpiObservations) {
    if (o.period.granularity !== 'month' || o.departmentId !== null) continue;
    const list = seriesByKpi.get(o.kpiId) ?? [];
    const existingIdx = list.findIndex((x) => x.period.key === o.period.key);
    if (existingIdx >= 0) {
      if (o.revision > list[existingIdx]!.revision) list[existingIdx] = o;
    } else {
      list.push(o);
    }
    seriesByKpi.set(o.kpiId, list);
  }
  for (const [k, list] of seriesByKpi.entries()) {
    seriesByKpi.set(k, list.sort((a, b) => a.period.startUtc.localeCompare(b.period.startUtc)));
  }

  const performance: ReportContent['performance'] = [];
  const whatIsWorking: ReportContent['whatIsWorking'] = [];
  const whatIsNotWorking: ReportContent['whatIsNotWorking'] = [];

  for (const obs of periodObs) {
    const def = defById.get(obs.kpiId);
    const name = def?.name ?? obs.kpiId;
    const obsRef: EvidenceRef = { kind: 'kpi_observation', id: obs.id, revision: obs.revision };

    if (obs.valueStatus === 'missing' || obs.value === null) {
      performance.push({
        text: `${name} (${obs.kpiId}) is recorded as missing for ${pack.period} (${obs.coverage.note ?? 'no source connected'}); missing data is not treated as zero.`,
        evidence: [obsRef],
      });
      whatIsNotWorking.push({
        text: `Data collection for ${name} remains disconnected (${obs.coverage.note ?? 'missing'}).`,
        evidence: [obsRef],
      });
      continue;
    }

    const formatted = formatKpiValue(obs.value, obs.unit);
    const series = (seriesByKpi.get(obs.kpiId) ?? []).filter((x) => x.valueStatus === 'reported' && x.value !== null);
    const prev = series.length >= 2 ? series[series.length - 2] : null;
    const deltaText = prev && prev.value !== null
      ? ` compared with ${formatKpiValue(prev.value, prev.unit)} in ${prev.period.key}`
      : '';
    const provisionalNote = obs.verificationStatus === 'provisional' ? ' (provisional cohort)' : '';
    const refs = prev ? [{ kind: 'kpi_observation' as const, id: prev.id, revision: prev.revision }, obsRef] : [obsRef];

    performance.push({
      text: `${name} reached ${formatted} in ${pack.period}${deltaText}${provisionalNote}.`,
      evidence: refs,
    });

    if (prev && prev.value !== null) {
      const delta = obs.value - prev.value;
      const higherIsBetter = (def?.direction ?? 'higher_is_better') !== 'lower_is_better';
      const improved = higherIsBetter ? delta > 0 : delta < 0;
      if (improved) {
        whatIsWorking.push({
          text: `${name} improved from ${formatKpiValue(prev.value, prev.unit)} to ${formatted}.`,
          evidence: refs,
        });
      } else if (delta !== 0) {
        whatIsNotWorking.push({
          text: `${name} moved unfavourably from ${formatKpiValue(prev.value, prev.unit)} to ${formatted}.`,
          evidence: refs,
        });
      }
    }
  }

  if (!performance.length) {
    performance.push({
      text: `No KPI observations were recorded for ${pack.period} before the cutoff (${ukDate(new Date(pack.dataCutoffAt))}).`,
      evidence: [packRef],
    });
  }

  for (const sub of pack.departmentSummaries) {
    const subRef: EvidenceRef = { kind: 'department_summary', id: sub.id, revision: sub.revision };
    if (sub.status === 'unavailable') {
      whatIsNotWorking.push({
        text: `Department ${sub.departmentId} did not submit a monthly summary for ${pack.period} (status: unavailable).`,
        evidence: [subRef],
      });
    } else if (sub.verifiedFacts.length > 0) {
      whatIsWorking.push({
        text: `Department ${sub.departmentId} submitted ${sub.verifiedFacts.length} verified fact(s) for ${pack.period}.`,
        evidence: [subRef],
      });
    }
  }

  const mirroredEvById = new Map(pack.externalEvidence.map((e) => [e.id, e]));
  const amieIntelByCluster = new Map<string, NonNullable<FrozenEvidencePackPayload['amie']>['intelligence']>();
  for (const item of pack.amie?.intelligence ?? []) {
    const list = amieIntelByCluster.get(item.clusterId) ?? [];
    list.push(item);
    amieIntelByCluster.set(item.clusterId, list);
  }
  const amieClusterRefs = (clusterId: string): EvidenceRef[] => {
    const members = amieIntelByCluster.get(clusterId) ?? [];
    return members
      .map((m) => mirroredEvById.get(m.evidenceId))
      .filter((ev): ev is NonNullable<typeof ev> => Boolean(ev))
      .slice(0, 10)
      .map((ev) => ({ kind: 'external_evidence', id: ev.id, revision: ev.revision }));
  };

  const VALID_MANIFEST_KINDS = new Set([
    'kpi_observation',
    'external_evidence',
    'department_summary',
    'recommendation_outcome',
    'forecast_prediction',
    'business_risk',
    'business_opportunity',
    'market_signal',
    'competitor_event',
    'brand_observation',
    'business_learning_record',
  ]);

  const competitorComparison: ReportContent['competitorComparison'] = [];
  const citedCompEvIds = new Set<string>();
  for (const ce of pack.competitorEvents.slice(0, 10)) {
    const evRefs = (ce.evidence as EvidenceRef[] | undefined)?.filter((e) => e.kind === 'external_evidence') ?? [];
    if (evRefs.length) {
      for (const e of evRefs) citedCompEvIds.add(e.id);
      competitorComparison.push({
        text: `Competitor ${String(ce.competitorId)}: ${String(ce.summary)}`,
        evidence: evRefs,
      });
    }
  }
  for (const cluster of (pack.amie?.clusters ?? []).filter((c) => c.area === 'competitor').slice(0, 10)) {
    const evRefs = amieClusterRefs(cluster.id);
    if (!evRefs.length || evRefs.every((e) => citedCompEvIds.has(e.id))) continue;
    const members = amieIntelByCluster.get(cluster.id) ?? [];
    const hasSpeculation = members.some((m) => m.claimType === 'speculation' || m.claimType === 'opinion');
    const sourceNote = cluster.independentSources >= 2 ? ` across ${cluster.independentSources} independent publishers` : '';
    const qualifier = hasSpeculation ? 'Unconfirmed competitor commentary: ' : 'Competitor development: ';
    competitorComparison.push({
      text: `${qualifier}${cluster.title}${sourceNote} (${cluster.relatedEntities.join(', ') || 'watched competitor'}).`,
      evidence: evRefs,
    });
  }

  const threats: ReportContent['threats'] = [];
  for (const r of pack.businessRisks.slice(0, 10)) {
    const evRefs = ((r.evidence as EvidenceRef[] | undefined) ?? []).filter(
      (e) => VALID_MANIFEST_KINDS.has(e.kind),
    );
    threats.push({
      text: `${String(r.title)}: ${String(r.description)}`,
      evidence: evRefs.length ? evRefs : [packRef],
    });
  }

  const opportunities: ReportContent['opportunities'] = [];
  for (const op of pack.businessOpportunities.slice(0, 10)) {
    const evRefs = ((op.evidence as EvidenceRef[] | undefined) ?? []).filter(
      (e) => VALID_MANIFEST_KINDS.has(e.kind),
    );
    opportunities.push({
      text: `${String(op.title)}: ${String(op.description)}`,
      evidence: evRefs.length ? evRefs : [packRef],
    });
  }
  for (const sig of pack.marketSignals.filter((s) => s.relevance >= 0.5).slice(0, 5)) {
    const evRefs = sig.evidence.filter((e) => VALID_MANIFEST_KINDS.has(e.kind));
    opportunities.push({
      text: `Market signal (${sig.category}): ${sig.title}.`,
      evidence: evRefs.length ? evRefs : [packRef],
    });
  }

  const newMarkets: ReportContent['newMarkets'] = [];
  for (const cluster of (pack.amie?.clusters ?? [])
    .filter((c) => ['market', 'technology', 'open_source'].includes(c.area) && (c.topScore >= 0.45 || c.independentSources >= 2))
    .slice(0, 8)) {
    const evRefs = amieClusterRefs(cluster.id);
    if (!evRefs.length) continue;
    const members = amieIntelByCluster.get(cluster.id) ?? [];
    const hasSpeculation = members.some((m) => m.claimType === 'speculation' || m.claimType === 'opinion');
    const qualifier = hasSpeculation ? 'Speculative/commentary signal — ' : '';
    newMarkets.push({
      text: `${qualifier}AMIE ${cluster.area} development: ${cluster.title} (${cluster.independentSources} independent publisher(s), AMIE rules score ${cluster.topScore.toFixed(2)}).`,
      evidence: evRefs,
    });
  }

  const nextMonth = nextMonthKey(pack.period);
  const nextMonthOutlook: ReportContent['nextMonthOutlook'] = [];
  for (const fp of pack.forecastPredictions.filter((p) => p.period.key === nextMonth)) {
    const def = defById.get(fp.kpiId);
    const unit = def?.unit ?? 'count';
    nextMonthOutlook.push({
      text: `Forecast for ${def?.name ?? fp.kpiId} in ${nextMonth} (${fp.modelType}): point estimate ${formatKpiValue(fp.pointEstimate, unit)} (${Math.round(fp.intervalLevel * 100)}% interval ${formatKpiValue(fp.lower, unit)} to ${formatKpiValue(fp.upper, unit)}).`,
      evidence: [{ kind: 'forecast_prediction', id: fp.id, revision: fp.revision }],
    });
  }

  const adaptations: ReportContent['adaptations'] = [];
  const previousRecommendationReview: ReportContent['previousRecommendationReview'] = [];
  for (const oc of pack.recommendationOutcomes) {
    const ocRef: EvidenceRef = { kind: 'recommendation_outcome', id: oc.id, revision: oc.revision };
    previousRecommendationReview.push({
      text: `Previous recommendation ${oc.recommendationId}: implemented=${oc.implemented}, useful=${oc.useful}, status=${oc.statusAfter}${oc.actualOutcome ? ` (${oc.actualOutcome})` : ''}.`,
      evidence: [ocRef],
    });
  }
  for (const lr of pack.learningRecords) {
    const evRefs = ((lr.evidence as EvidenceRef[] | undefined) ?? []).filter((e) => e.kind === 'recommendation_outcome');
    adaptations.push({
      text: `${String(lr.subject)}: ${String(lr.lesson)}`,
      evidence: evRefs.length ? evRefs : [packRef],
    });
  }

  // Recommendations grounded in pack evidence
  const recommendations: StrategicRecommendationDraft[] = [];
  const reviewDate = periodBounds(nextMonthKey(nextMonth)).startUtc.slice(0, 10);
  const firstObjectiveId = pack.approvedObjectives[0]?.id ?? null;

  const enquiriesObs = periodObs.find((o) => o.kpiId === 'qualified_enquiries' && o.valueStatus === 'reported');
  const enquiriesRef: EvidenceRef = enquiriesObs
    ? { kind: 'kpi_observation', id: enquiriesObs.id, revision: enquiriesObs.revision }
    : packRef;
  const enquiriesForecast = pack.forecastPredictions.find((p) => p.kpiId === 'qualified_enquiries' && p.period.key === nextMonth);
  const rec1Id = deterministicId('rec', reportId, reportVersion, 'continue-enquiries');

  recommendations.push({
    entity: 'strategic_recommendation',
    id: rec1Id,
    recommendationId: rec1Id,
    reportId,
    reportVersion,
    action: 'continue',
    priority: 'high',
    title: 'Continue qualified enquiry acquisition across target B2B segments',
    rationale: enquiriesObs
      ? `Qualified enquiries stood at ${enquiriesObs.value} in ${pack.period}; continuing outbound and inbound qualification maintains top-of-funnel momentum toward approved objectives.`
      : `Maintaining structured enquiry tracking supports visibility ahead of next month's review.`,
    objectiveId: firstObjectiveId,
    evidence: enquiriesForecast
      ? [enquiriesRef, { kind: 'forecast_prediction', id: enquiriesForecast.id, revision: enquiriesForecast.revision }]
      : [enquiriesRef],
    proposedOwner: 'Sales & Business Development',
    assignedOwnerUserId: null,
    expectedOutcome: 'Sustain or grow monthly qualified enquiries in line with forecast upper bound.',
    successMetric: {
      kpiId: 'qualified_enquiries',
      description: 'Monthly qualified enquiries',
      target: enquiriesObs?.value !== null && enquiriesObs?.value !== undefined ? enquiriesObs.value + 2 : null,
    },
    baseline: {
      value: enquiriesObs?.value ?? null,
      observationId: enquiriesObs?.observationId ?? null,
      note: enquiriesObs ? `Recorded in ${pack.period}` : 'No reported observation in pack',
    },
    reviewDate,
    status: 'proposed',
    linkedWork: null,
    implementation: STRATEGIC_REASONING_IMPL,
  });

  const missingPaid = periodObs.find((o) => o.kpiId === 'paid_commitments' && o.valueStatus === 'missing');
  if (missingPaid) {
    const rec2Id = deterministicId('rec', reportId, reportVersion, 'change-paid-commitments');
    recommendations.push({
      entity: 'strategic_recommendation',
      id: rec2Id,
      recommendationId: rec2Id,
      reportId,
      reportVersion,
      action: 'change',
      priority: 'high',
      title: 'Connect billing/CRM commitment tracking for Paid Commitments KPI',
      rationale: `Paid commitments remained missing in ${pack.period} (${missingPaid.coverage.note ?? 'no source connected'}), leaving pilot-to-paid conversion unmeasured.`,
      objectiveId: firstObjectiveId,
      evidence: [{ kind: 'kpi_observation', id: missingPaid.id, revision: missingPaid.revision }],
      proposedOwner: 'Finance',
      assignedOwnerUserId: null,
      expectedOutcome: 'Eliminate missing status on paid_commitments before the next month-close.',
      successMetric: { kpiId: 'paid_commitments', description: 'Verified monthly paid commitments reporting', target: 1 },
      baseline: { value: null, observationId: missingPaid.observationId, note: 'Missing in current period' },
      reviewDate,
      status: 'proposed',
      linkedWork: null,
      implementation: STRATEGIC_REASONING_IMPL,
    });
  }

  const mrrObs = periodObs.find((o) => o.kpiId === 'monthly_recurring_revenue' && o.valueStatus === 'reported');
  const rec3Id = deterministicId('rec', reportId, reportVersion, 'test-activation');
  recommendations.push({
    entity: 'strategic_recommendation',
    id: rec3Id,
    recommendationId: rec3Id,
    reportId,
    reportVersion,
    action: 'test',
    priority: 'medium',
    title: 'Test structured pilot onboarding checklist to lift week-four retention',
    rationale: mrrObs
      ? `With MRR at ${formatMoneyGbp(mrrObs.value ?? 0)} in ${pack.period}, testing a guided onboarding milestone plan targets earlier pilot-to-recurring conversion.`
      : 'Testing structured onboarding milestones improves early pilot activation.',
    objectiveId: firstObjectiveId,
    evidence: [mrrObs ? { kind: 'kpi_observation', id: mrrObs.id, revision: mrrObs.revision } : packRef],
    proposedOwner: 'Product',
    assignedOwnerUserId: null,
    expectedOutcome: 'Higher first-week activation and week-four usage in active pilot workspaces.',
    successMetric: { kpiId: 'week_four_usage', description: 'Week-four usage ratio', target: 0.75 },
    baseline: {
      value: periodObs.find((o) => o.kpiId === 'week_four_usage')?.value ?? null,
      observationId: periodObs.find((o) => o.kpiId === 'week_four_usage')?.observationId ?? null,
      note: 'Cohort ratio baseline from closing period',
    },
    reviewDate,
    status: 'proposed',
    linkedWork: null,
    implementation: STRATEGIC_REASONING_IMPL,
  });

  const dataLimitations = [
    ...pack.dataLimitations,
    ...correctionRequirements.map((c) => `Correction addressed: ${c}`),
  ].slice(0, 50);

  const summaryBits = [
    `Monthly strategic business review for ${pack.period} (prepared ${ukDate(now)} from frozen evidence pack ${packId}).`,
    `${periodObs.filter((o) => o.valueStatus === 'reported').length} KPI(s) reported values and ${periodObs.filter((o) => o.valueStatus === 'missing').length} remained missing.`,
    `${nextMonthOutlook.length} KPI forecast(s) and ${recommendations.length} grounded strategic recommendation(s) are included.`,
  ];

  return {
    content: {
      title: `Monthly Strategic Report — ${pack.period.slice(2)}`,
      executiveSummary: summaryBits.join(' '),
      performance: performance.slice(0, 100),
      whatIsWorking: whatIsWorking.slice(0, 50),
      whatIsNotWorking: whatIsNotWorking.slice(0, 50),
      competitorComparison: competitorComparison.slice(0, 50),
      threats: threats.slice(0, 50),
      opportunities: opportunities.slice(0, 50),
      nextMonthOutlook: nextMonthOutlook.slice(0, 50),
      adaptations: adaptations.slice(0, 50),
      newMarkets: newMarkets.slice(0, 50),
      strategicChanges: [],
      previousRecommendationReview: previousRecommendationReview.slice(0, 50),
      recommendationIds: recommendations.map((r) => r.recommendationId),
      dataLimitations,
    },
    recommendations,
  };
}

export function createStrategicReasoningWorker(
  deps: StrategicReasoningDeps = {},
): IntelligenceWorker<'strategic_reasoning'> {
  return {
    jobType: 'strategic_reasoning',
    implementation: STRATEGIC_REASONING_IMPL,

    async run(ctx: WorkerContext) {
      const params = ctx.job.params as {
        evidencePackId?: string;
        evidencePackHash?: string;
        reportVersion?: number;
        correctionAttempt?: number;
        correctionRequirements?: string[];
        budgetProfileId?: string;
      };

      if (!params.evidencePackId) {
        return { status: 'failed', error: { code: 'pack_missing', message: 'evidencePackId is required', retryable: false } };
      }

      const packRecord = await ctx.records.latest<MonthlyEvidencePack>('monthly_evidence_packs', params.evidencePackId);
      if (!packRecord) {
        return { status: 'failed', error: { code: 'pack_missing', message: 'Frozen evidence pack not found', retryable: false } };
      }
      if (params.evidencePackHash && packRecord.contentHash !== params.evidencePackHash) {
        return { status: 'failed', error: { code: 'pack_hash_mismatch', message: 'Evidence pack hash mismatch', retryable: false } };
      }

      const rawPackBytes = await ctx.objects.get(packRecord.contentUri);
      if (!rawPackBytes || sha256(rawPackBytes) !== packRecord.contentHash) {
        return { status: 'failed', error: { code: 'pack_corrupt', message: 'Evidence pack content missing or hash invalid', retryable: false } };
      }
      const packPayload = JSON.parse(rawPackBytes.toString('utf8')) as FrozenEvidencePackPayload;

      // Select & validate profile without silent fallback or downgrade.
      const profile = params.budgetProfileId
        ? ctx.models.assertCallable(params.budgetProfileId)
        : ctx.models.assertCallable(ctx.models.profileFor('monthly_strategy').profileId);

      const reportId = deterministicId('rpt', ctx.job.tenantId, ctx.job.periodKey);
      const reportVersion = params.reportVersion ?? 1;
      const correctionAttempt = (params.correctionAttempt ?? 0) === 1 ? 1 : 0;
      const correctionRequirements = Array.isArray(params.correctionRequirements) ? params.correctionRequirements : [];

      // Mandatory budget reservation before model call.
      const idempotencyKey = `${ctx.job.jobId}:strategy:v${reportVersion}`;
      const estimatedInput = Math.min(profile.maxInputTokens, 200_000);
      const estimatedOutput = Math.min(profile.maxOutputTokens, 20_000);
      const estimatedCost = ctx.budget.estimate(profile.profileId, estimatedInput, estimatedOutput);
      const reservation = await ctx.budget.reserve(profile.profileId, idempotencyKey, estimatedCost);

      if (reservation.outcome === 'existing' && reservation.status !== 'released') {
        return {
          status: 'failed',
          error: {
            code: 'already_called',
            message: `Model reservation ${idempotencyKey} already ${reservation.status}; refusing duplicate call`,
            retryable: false,
          },
        };
      }

      const now = ctx.now();
      let content: ReportContent;
      let recommendations: StrategicRecommendationDraft[];

      if (profile.provider === 'vertex-anthropic' || profile.provider === 'vertex-gemini') {
        const projectId = deps.gcpProjectId ?? process.env.ABMD_GCP_PROJECT_ID ?? '';
        if (!projectId) {
          await ctx.budget.release(idempotencyKey);
          return {
            status: 'failed',
            error: {
              code: 'gcp_project_unconfigured',
              message: `ABMD_GCP_PROJECT_ID is required for ${profile.provider} calls`,
              retryable: false,
            },
          };
        }

        const system = buildStrategicSystemPrompt();
        const userPrompt = buildStrategicUserPrompt({
          packId: packRecord.id,
          packHash: packRecord.contentHash,
          pack: packPayload,
          correctionAttempt,
          correctionRequirements,
        });

        let rawResponseText: string;
        try {
          const resp = profile.provider === 'vertex-anthropic'
            ? await (deps.anthropicClient ?? new HttpVertexAnthropicClient()).generate({
                profile,
                projectId,
                system,
                userPrompt,
                signal: ctx.signal,
              })
            : await (deps.geminiClient ?? new HttpVertexGeminiClient()).generate({
                profile,
                projectId,
                system,
                userPrompt,
                responseMimeType: 'application/json',
                signal: ctx.signal,
              });

          rawResponseText = resp.text;
          if (!resp.usageReported || resp.inputTokens === null || resp.outputTokens === null) {
            ctx.log.warn('Model response omitted usage metadata; committing reserved estimate', {
              profileId: profile.profileId,
              idempotencyKey,
            });
            await ctx.budget.commit(idempotencyKey, { actualCostMinor: estimatedCost });
          } else {
            const actualCost = ctx.budget.estimate(profile.profileId, resp.inputTokens, resp.outputTokens);
            await ctx.budget.commit(idempotencyKey, {
              actualCostMinor: actualCost,
              inputTokens: resp.inputTokens,
              outputTokens: resp.outputTokens,
            });
          }
        } catch (err) {
          if (err instanceof VertexCallError && err.certainlyDidNotRun) {
            await ctx.budget.release(idempotencyKey);
            return {
              status: 'failed',
              error: { code: err.code, message: err.message, retryable: false },
            };
          }
          await ctx.budget.markAmbiguous(idempotencyKey);
          return {
            status: 'failed',
            error: {
              code: err instanceof VertexCallError ? err.code : 'vertex_call_ambiguous',
              message: err instanceof Error ? err.message : 'Vertex AI call failed ambiguously',
              retryable: false,
            },
          };
        }

        // Parse after budget commit so invalid output never attempts markAmbiguous on a committed reservation.
        try {
          const parsed = parseStrategicLlmOutput(rawResponseText);
          const builtRecs: StrategicRecommendationDraft[] = parsed.recommendations.slice(0, 50).map((r, idx) => {
            const recId = deterministicId('rec', reportId, reportVersion, idx + 1);
            return {
              entity: 'strategic_recommendation',
              id: recId,
              recommendationId: recId,
              reportId,
              reportVersion,
              action: r.action,
              priority: r.priority,
              title: r.title,
              rationale: r.rationale,
              objectiveId: r.objectiveId ?? null,
              evidence: r.evidence,
              proposedOwner: r.proposedOwner ?? null,
              assignedOwnerUserId: null,
              expectedOutcome: r.expectedOutcome,
              successMetric: r.successMetric,
              baseline: r.baseline,
              reviewDate: r.reviewDate ?? null,
              status: 'proposed',
              linkedWork: null,
              implementation: STRATEGIC_REASONING_IMPL,
            };
          });
          content = {
            ...parsed.content,
            recommendationIds: builtRecs.map((r) => r.recommendationId),
          };
          recommendations = builtRecs;
        } catch (err) {
          return {
            status: 'failed',
            error: {
              code: 'invalid_model_output',
              message: err instanceof Error ? err.message : 'Model returned invalid report JSON',
              retryable: false,
            },
          };
        }
      } else {
        // Offline / local / test profile (`mock-strategy`): deterministic pack-grounded synthesis.
        const synth = synthesizeFromPack({
          pack: packPayload,
          packId: packRecord.id,
          reportId,
          reportVersion,
          correctionRequirements,
          now,
        });
        content = synth.content;
        recommendations = synth.recommendations;
        // Commit actual usage (zero tokens invoked on deterministic mock path).
        await ctx.budget.commit(idempotencyKey, { actualCostMinor: estimatedCost });
      }

      const report: Omit<
        MonthlyReport,
        'tenantId' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'
      > = {
        entity: 'monthly_report',
        id: reportId,
        reportId,
        reportVersion,
        pipelineRunId: ctx.job.pipelineRunId,
        period: ctx.job.periodKey,
        evidencePackId: packRecord.id,
        evidencePackHash: packRecord.contentHash,
        contentHash: hashOf(content),
        content,
        status: 'awaiting_verification',
        correctionAttempt,
        generatedAt: now.toISOString(),
        model: {
          provider: profile.provider,
          modelId: profile.modelId,
          region: profile.endpointLocation,
          reasoningEffort: profile.reasoningEffort,
        },
        implementation: STRATEGIC_REASONING_IMPL,
      };

      return {
        status: 'succeeded',
        output: { report, recommendations },
      };
    },
  };
}

export const strategicReasoningWorker = createStrategicReasoningWorker();
