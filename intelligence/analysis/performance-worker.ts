/**
 * Production performance analysis worker (`performance_analysis`).
 * Analyses KPI observations (missing stays missing, zero is zero),
 * approved objectives, department summaries (verified facts vs commentary)
 * and external signals to surface risks, opportunities and material changes.
 *
 * OWNER: Gemini
 */
import type { AmieAlert } from '../../contracts/src/amie.js';
import type { EvidenceRef, ImplementationRef } from '../../contracts/src/common.js';
import type {
  BusinessObjective,
  DepartmentSummary,
  ExternalEvidence,
  KpiDefinition,
  KpiObservation,
  MarketSignal,
} from '../../contracts/src/entities.js';
import { deterministicId } from '../../services/shared/hash.js';
import type { IntelligenceWorker, JobOutput, WorkerContext } from '../interfaces/index.js';
import { classifyAmieClusters } from './amie-classifier.js';

export const PERFORMANCE_ANALYSIS_IMPL: ImplementationRef = {
  kind: 'production',
  id: 'abmd.gemini.performance_analysis',
  version: '1.0.0',
};

type CompetitorEventRow = {
  id: string;
  revision: number;
  competitorId: string;
  eventType: string;
  summary: string;
  materiality: 'low' | 'medium' | 'high';
  evidence: EvidenceRef[];
};

function latestReportedMonthlyByKpi(observations: KpiObservation[]): Map<string, KpiObservation[]> {
  const perKpiPeriod = new Map<string, Map<string, KpiObservation>>();
  for (const obs of observations) {
    if (obs.period.granularity !== 'month' || obs.departmentId !== null) continue;
    let byPeriod = perKpiPeriod.get(obs.kpiId);
    if (!byPeriod) {
      byPeriod = new Map();
      perKpiPeriod.set(obs.kpiId, byPeriod);
    }
    const prev = byPeriod.get(obs.period.key);
    if (!prev || obs.revision > prev.revision) {
      byPeriod.set(obs.period.key, obs);
    }
  }
  const out = new Map<string, KpiObservation[]>();
  for (const [kpiId, byPeriod] of perKpiPeriod.entries()) {
    const sorted = [...byPeriod.values()].sort((a, b) => a.period.startUtc.localeCompare(b.period.startUtc));
    out.set(kpiId, sorted);
  }
  return out;
}

export const performanceAnalysisWorker: IntelligenceWorker<'performance_analysis'> = {
  jobType: 'performance_analysis',
  implementation: PERFORMANCE_ANALYSIS_IMPL,

  async run(ctx: WorkerContext) {
    const nowIso = ctx.now().toISOString();
    const [kpiDefs, observations, signals, competitorEvents, objectives, summaries, amieAlerts, amieResult] = await Promise.all([
      ctx.records.list<KpiDefinition>('kpi_definitions', { limit: 200 }).then((r) => r.items),
      ctx.records.list<KpiObservation>('kpi_observations', { limit: 1000 }).then((r) => r.items),
      ctx.records.list<MarketSignal>('market_signals', { limit: 500 }).then((r) => r.items),
      ctx.records.list<CompetitorEventRow>('competitor_events', { limit: 500 }).then((r) => r.items),
      ctx.records.list<BusinessObjective>('business_objectives', { limit: 200 }).then((r) => r.items),
      ctx.records.list<DepartmentSummary>('department_summaries', { limit: 200 }).then((r) => r.items),
      ctx.records.list<AmieAlert>('amie_alerts', { limit: 200 }).then((r) => r.items),
      classifyAmieClusters(ctx, { runLlm: false }),
    ]);

    if (!observations.length && !signals.length && !competitorEvents.length && !amieResult.classifications.length) {
      return {
        status: 'insufficient_data',
        output: null,
        reason: 'No KPI observations, market signals, competitor events or AMIE findings available at cutoff',
      };
    }

    const defById = new Map(kpiDefs.map((k) => [k.kpiId, k]));
    const byKpi = latestReportedMonthlyByKpi(observations);

    const risks: JobOutput<'performance_analysis'>['risks'] = [];
    const opportunities: JobOutput<'performance_analysis'>['opportunities'] = [];
    const materialChanges: JobOutput<'performance_analysis'>['materialChanges'] = [];

    // 1. KPI trend & missingness analysis
    for (const [kpiId, series] of byKpi.entries()) {
      const def = defById.get(kpiId);
      const kpiName = def?.name ?? kpiId;
      const latest = series.at(-1);
      if (!latest) continue;

      if (latest.valueStatus === 'missing' || latest.value === null) {
        const riskId = deterministicId('risk', ctx.job.tenantId, ctx.job.periodKey, 'missing', kpiId);
        risks.push({
          entity: 'business_risk',
          id: riskId,
          title: `Missing data for ${kpiName} (${latest.period.key})`,
          description: `${kpiName} is recorded as ${latest.valueStatus} for ${latest.period.key} (${latest.coverage.note ?? 'source not yet connected'}). Missing data is not zero and limits forecasting.`,
          category: 'data_coverage',
          likelihood: 'high',
          impact: 'medium',
          horizon: 'this_month',
          status: 'open',
          detectedAt: nowIso,
          implementation: PERFORMANCE_ANALYSIS_IMPL,
          evidence: [{ kind: 'kpi_observation', id: latest.id, revision: latest.revision }],
        });
        continue;
      }

      const reported = series.filter((s) => s.valueStatus === 'reported' && s.value !== null);
      if (reported.length >= 2) {
        const prev = reported[reported.length - 2]!;
        const curr = reported[reported.length - 1]!;
        const delta = curr.value! - prev.value!;
        const higherIsBetter = (def?.direction ?? 'higher_is_better') !== 'lower_is_better';
        const pct = def?.percentChangeMeaningful && prev.value! !== 0 ? (delta / Math.abs(prev.value!)) * 100 : null;
        const pctLabel = pct !== null ? ` (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%)` : '';
        const unfavourable = higherIsBetter ? delta < 0 : delta > 0;
        const significantMove = pct !== null ? Math.abs(pct) >= 15 : Math.abs(delta) > 0;

        const evidenceRefs: EvidenceRef[] = [
          { kind: 'kpi_observation', id: prev.id, revision: prev.revision },
          { kind: 'kpi_observation', id: curr.id, revision: curr.revision },
        ];

        if (unfavourable && significantMove) {
          const riskId = deterministicId('risk', ctx.job.tenantId, ctx.job.periodKey, 'decline', kpiId);
          risks.push({
            entity: 'business_risk',
            id: riskId,
            title: `Unfavourable movement in ${kpiName}${pctLabel}`,
            description: `${kpiName} moved from ${prev.value} (${prev.period.key}) to ${curr.value} (${curr.period.key})${pctLabel}.`,
            category: 'kpi_performance',
            likelihood: 'medium',
            impact: pct !== null && Math.abs(pct) >= 25 ? 'high' : 'medium',
            horizon: 'next_month',
            status: 'open',
            detectedAt: nowIso,
            implementation: PERFORMANCE_ANALYSIS_IMPL,
            evidence: evidenceRefs,
          });
          materialChanges.push({
            kind: 'kpi',
            recordIds: [curr.id, riskId],
            headline: `${kpiName} declined${pctLabel} in ${curr.period.key}`,
          });
        } else if (!unfavourable && significantMove && delta !== 0) {
          const oppId = deterministicId('opp', ctx.job.tenantId, ctx.job.periodKey, 'momentum', kpiId);
          opportunities.push({
            entity: 'business_opportunity',
            id: oppId,
            title: `Positive momentum in ${kpiName}${pctLabel}`,
            description: `${kpiName} improved from ${prev.value} (${prev.period.key}) to ${curr.value} (${curr.period.key})${pctLabel}.`,
            category: 'kpi_momentum',
            likelihood: 'medium',
            impact: pct !== null && Math.abs(pct) >= 25 ? 'high' : 'medium',
            horizon: 'next_month',
            status: 'open',
            detectedAt: nowIso,
            implementation: PERFORMANCE_ANALYSIS_IMPL,
            evidence: evidenceRefs,
          });
          materialChanges.push({
            kind: 'kpi',
            recordIds: [curr.id, oppId],
            headline: `${kpiName} improved${pctLabel} in ${curr.period.key}`,
          });
        }
      }
    }

    // 2. Approved business objectives tracking against latest reported KPIs
    for (const obj of objectives) {
      if (!obj.approval.approved || obj.status !== 'active') continue;
      for (const target of obj.kpiTargets) {
        const latest = byKpi.get(target.kpiId)?.at(-1);
        if (!latest || latest.valueStatus !== 'reported' || latest.value === null) continue;
        if (latest.value < target.targetValue * 0.5) {
          const riskId = deterministicId('risk', ctx.job.tenantId, ctx.job.periodKey, 'obj', obj.id, target.kpiId);
          risks.push({
            entity: 'business_risk',
            id: riskId,
            title: `Objective "${obj.title}" tracking below target`,
            description: `Latest ${target.kpiId} (${latest.value}) is below half of the ${target.targetValue} ${target.unit} target.`,
            category: 'objective_gap',
            likelihood: 'medium',
            impact: obj.priority === 'critical' || obj.priority === 'high' ? 'high' : 'medium',
            horizon: obj.horizon === 'short_term' ? 'next_month' : 'quarter',
            status: 'open',
            detectedAt: nowIso,
            implementation: PERFORMANCE_ANALYSIS_IMPL,
            evidence: [{ kind: 'kpi_observation', id: latest.id, revision: latest.revision }],
          });
        }
      }
    }

    // 3. Competitor events (high materiality -> risk & material change)
    for (const ce of competitorEvents) {
      if (ce.materiality === 'low') continue;
      const riskId = deterministicId('risk', ctx.job.tenantId, ctx.job.periodKey, 'comp', ce.id);
      const evRefs: EvidenceRef[] = ce.evidence.length ? ce.evidence : [{ kind: 'other', id: ce.id, note: 'competitor event' }];
      risks.push({
        entity: 'business_risk',
        id: riskId,
        title: `Competitor ${ce.eventType.replace(/_/g, ' ')}: ${ce.competitorId}`,
        description: ce.summary,
        category: 'competitive',
        likelihood: 'medium',
        impact: ce.materiality === 'high' ? 'high' : 'medium',
        horizon: 'quarter',
        status: 'monitoring',
        detectedAt: nowIso,
        implementation: PERFORMANCE_ANALYSIS_IMPL,
        evidence: evRefs,
      });
      if (ce.materiality === 'high') {
        materialChanges.push({
          kind: 'competitor',
          recordIds: [ce.id, riskId],
          headline: `Competitor ${ce.competitorId}: ${ce.eventType.replace(/_/g, ' ')}`,
        });
      }
    }

    // 4. Market signals -> regulatory/economic risks or growth opportunities
    for (const sig of signals) {
      if (sig.relevance < 0.5) continue;
      const evRefs: EvidenceRef[] = sig.evidence.length ? sig.evidence : [{ kind: 'other', id: sig.id, note: 'market signal' }];
      if (sig.category === 'opportunity') {
        const oppId = deterministicId('opp', ctx.job.tenantId, ctx.job.periodKey, 'sig', sig.id);
        opportunities.push({
          entity: 'business_opportunity',
          id: oppId,
          title: sig.title,
          description: sig.summary,
          category: 'market_opportunity',
          likelihood: 'medium',
          impact: sig.relevance >= 0.75 ? 'high' : 'medium',
          horizon: 'quarter',
          status: 'open',
          detectedAt: nowIso,
          implementation: PERFORMANCE_ANALYSIS_IMPL,
          evidence: evRefs,
        });
      } else if (sig.category === 'regulatory' || sig.category === 'economic') {
        const riskId = deterministicId('risk', ctx.job.tenantId, ctx.job.periodKey, 'sig', sig.id);
        risks.push({
          entity: 'business_risk',
          id: riskId,
          title: `${sig.category === 'regulatory' ? 'Regulatory' : 'Economic'} signal: ${sig.title}`,
          description: sig.summary,
          category: sig.category,
          likelihood: 'medium',
          impact: sig.relevance >= 0.75 ? 'high' : 'medium',
          horizon: 'quarter',
          status: 'monitoring',
          detectedAt: nowIso,
          implementation: PERFORMANCE_ANALYSIS_IMPL,
          evidence: evRefs,
        });
      }
    }

    // 5. Department summary verified-fact linkage (commentary is never treated as verified fact)
    for (const sub of summaries) {
      const commentaryCount = sub.challenges.filter((c) => c.kind !== 'verified_fact').length;
      if (sub.status === 'unavailable') {
        const riskId = deterministicId('risk', ctx.job.tenantId, ctx.job.periodKey, 'sub', sub.id);
        risks.push({
          entity: 'business_risk',
          id: riskId,
          title: `Department summary unavailable (${sub.departmentId})`,
          description: `Department ${sub.departmentId} did not submit for ${sub.period} (${sub.unavailableReason ?? 'unavailable'}).`,
          category: 'governance',
          likelihood: 'high',
          impact: 'low',
          horizon: 'this_month',
          status: 'open',
          detectedAt: nowIso,
          implementation: PERFORMANCE_ANALYSIS_IMPL,
          evidence: [{ kind: 'department_summary', id: sub.id, revision: sub.revision }],
        });
      } else if (commentaryCount > 0) {
        const oppId = deterministicId('opp', ctx.job.tenantId, ctx.job.periodKey, 'dept_note', sub.id);
        opportunities.push({
          entity: 'business_opportunity',
          id: oppId,
          title: `Department commentary logged for review (${sub.departmentId})`,
          description: `Department ${sub.departmentId} reported ${commentaryCount} unverified commentary note(s) in ${sub.period}; requires corroborating KPI or project evidence before treating as fact.`,
          category: 'operational_review',
          likelihood: 'low',
          impact: 'low',
          horizon: 'this_month',
          status: 'monitoring',
          detectedAt: nowIso,
          implementation: PERFORMANCE_ANALYSIS_IMPL,
          evidence: [{ kind: 'department_summary', id: sub.id, revision: sub.revision }],
        });
      }
    }

    // 6. AMIE intelligence clusters -> strategic risks, opportunities & material changes
    const alertByClusterId = new Map(amieAlerts.map((a) => [a.clusterId, a]));
    for (const c of amieResult.classifications) {
      if (c.significance === 'low') continue;

      const evRefs: EvidenceRef[] = c.evidenceIds
        .map((id) => amieResult.mirroredEvidenceById.get(id))
        .filter((ev): ev is ExternalEvidence => Boolean(ev))
        .slice(0, 20)
        .map((ev) => ({ kind: 'external_evidence', id: ev.id, revision: ev.revision }));

      if (!evRefs.length) continue;

      const claimPrefix =
        c.claimTypeChecked === 'speculation'
          ? 'Unverified speculation — '
          : c.claimTypeChecked === 'opinion'
            ? 'Commentary/opinion — '
            : c.claimTypeChecked === 'prediction'
              ? 'Forecast/prediction — '
              : c.claimTypeChecked === 'reported_claim'
                ? 'Reported claim — '
                : '';

      const objText = c.affectedObjectiveIds.length
        ? ` Potentially affects objective(s): ${c.affectedObjectiveIds.join(', ')}.`
        : '';
      const provenance = ` [${c.method}; ${c.rulesMethod}=${c.rulesScore.toFixed(2)}; sources=${c.independentSources}]`;

      if (c.suggestedKind === 'risk' || (c.suggestedKind === 'competitor_event' && c.significance === 'high')) {
        const riskId = deterministicId('risk', ctx.job.tenantId, ctx.job.periodKey, 'amie', c.clusterId);
        risks.push({
          entity: 'business_risk',
          id: riskId,
          title: `${c.area === 'competitor' ? 'Competitive' : 'External'} risk: ${c.title}`.slice(0, 300),
          description: `${claimPrefix}${c.rationale}${objText}${provenance}`.slice(0, 4000),
          category: c.area === 'competitor' ? 'competitive' : 'amie_risk',
          likelihood: c.claimTypeChecked === 'speculation' ? 'low' : c.independentSources >= 2 ? 'medium' : 'low',
          impact: c.significance === 'high' ? 'high' : 'medium',
          horizon: 'quarter',
          status: 'monitoring',
          detectedAt: nowIso,
          implementation: PERFORMANCE_ANALYSIS_IMPL,
          evidence: evRefs,
        });

        if (c.significance === 'high' && (c.independentSources >= 2 || alertByClusterId.has(c.clusterId))) {
          materialChanges.push({
            kind: c.area === 'competitor' ? 'competitor' : 'market',
            recordIds: [...evRefs.map((e) => e.id).slice(0, 5), riskId],
            headline: `AMIE high-significance development: ${c.title}`.slice(0, 240),
          });
        }
      } else if (c.suggestedKind === 'opportunity') {
        const oppId = deterministicId('opp', ctx.job.tenantId, ctx.job.periodKey, 'amie', c.clusterId);
        opportunities.push({
          entity: 'business_opportunity',
          id: oppId,
          title: `Market opportunity: ${c.title}`.slice(0, 300),
          description: `${claimPrefix}${c.rationale}${objText}${provenance}`.slice(0, 4000),
          category: 'amie_opportunity',
          likelihood: c.claimTypeChecked === 'speculation' ? 'low' : c.independentSources >= 2 ? 'medium' : 'low',
          impact: c.significance === 'high' ? 'high' : 'medium',
          horizon: 'quarter',
          status: 'open',
          detectedAt: nowIso,
          implementation: PERFORMANCE_ANALYSIS_IMPL,
          evidence: evRefs,
        });
      }
    }

    return {
      status: 'succeeded',
      output: {
        risks: risks.slice(0, 200),
        opportunities: opportunities.slice(0, 200),
        materialChanges: materialChanges.slice(0, 50),
      },
    };
  },
};
