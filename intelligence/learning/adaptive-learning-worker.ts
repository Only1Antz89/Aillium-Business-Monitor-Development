/**
 * Production adaptive learning worker (`adaptive_learning`).
 * Reads eligible `recommendation_outcomes` and `strategic_recommendations`
 * (and optionally `forecast_evaluations`) up to `dataCutoffAt`, and produces
 * per-business `BusinessLearningRecord`s without mutating KPIs or config.
 *
 * OWNER: Gemini
 */
import type { EvidenceRef, ImplementationRef } from '../../contracts/src/common.js';
import type {
  ForecastEvaluation,
  RecommendationOutcome,
  StrategicRecommendation,
} from '../../contracts/src/entities.js';
import { deterministicId } from '../../services/shared/hash.js';
import { nextMonthKey } from '../../services/shared/time.js';
import type { IntelligenceWorker, JobOutput, WorkerContext } from '../interfaces/index.js';

export const ADAPTIVE_LEARNING_IMPL: ImplementationRef = {
  kind: 'production',
  id: 'abmd.gemini.adaptive_learning',
  version: '1.0.0',
};

function calibratedConfidence(sampleSize: number, agreementRatio: number): number {
  const sizeWeight = sampleSize / (sampleSize + 4);
  return Number(Math.min(0.95, Math.max(0.05, sizeWeight * agreementRatio)).toFixed(3));
}

export const adaptiveLearningWorker: IntelligenceWorker<'adaptive_learning'> = {
  jobType: 'adaptive_learning',
  implementation: ADAPTIVE_LEARNING_IMPL,

  async run(ctx: WorkerContext) {
    const [outcomes, recommendations, forecastEvals] = await Promise.all([
      ctx.records.list<RecommendationOutcome>('recommendation_outcomes', { limit: 500 }).then((r) => r.items),
      ctx.records.list<StrategicRecommendation>('strategic_recommendations', { limit: 500 }).then((r) => r.items),
      ctx.records.list<ForecastEvaluation>('forecast_evaluations', { limit: 500 }).then((r) => r.items),
    ]);

    const cycleCutoffPeriod = nextMonthKey(ctx.job.periodKey);
    const eligibleOutcomes = outcomes.filter((o) => o.availableFromPeriod <= cycleCutoffPeriod);

    if (!eligibleOutcomes.length) {
      return {
        status: 'insufficient_data',
        output: { learningRecords: [] },
        reason: 'No eligible recommendation outcomes available for this monthly cycle',
      };
    }

    const recById = new Map(recommendations.map((r) => [r.recommendationId, r]));
    const learningRecords: JobOutput<'adaptive_learning'>['learningRecords'] = [];

    // 1. Overall implementation & usefulness summary
    const total = eligibleOutcomes.length;
    const implementedFullOrPart = eligibleOutcomes.filter((o) => o.implemented === 'yes' || o.implemented === 'partly').length;
    const usefulFullOrPart = eligibleOutcomes.filter((o) => o.useful === 'yes' || o.useful === 'partly').length;
    const unimplemented = eligibleOutcomes.filter((o) => o.implemented === 'no').length;
    const unsuccessful = eligibleOutcomes.filter((o) => o.useful === 'no' || o.statusAfter === 'unsuccessful').length;

    const allSourceRecIds = [...new Set(eligibleOutcomes.map((o) => o.recommendationId))].slice(0, 50);
    const allEvidence: EvidenceRef[] = eligibleOutcomes.slice(0, 50).map((o) => ({
      kind: 'recommendation_outcome',
      id: o.id,
      revision: o.revision,
    }));

    const usefulnessRate = usefulFullOrPart / total;
    learningRecords.push({
      entity: 'business_learning_record',
      id: deterministicId('learn', ctx.job.tenantId, ctx.job.periodKey, 'overall'),
      subject: 'Recommendation adoption and usefulness',
      lesson: `Across ${total} eligible recommendation outcome(s), ${implementedFullOrPart} (${Math.round((implementedFullOrPart / total) * 100)}%) were implemented in full or in part and ${usefulFullOrPart} (${Math.round(usefulnessRate * 100)}%) were rated useful; ${unimplemented} were not implemented and ${unsuccessful} were ineffective or unsuccessful.`,
      confidence: calibratedConfidence(total, Math.max(usefulnessRate, 1 - usefulnessRate)),
      sourceRecommendationIds: allSourceRecIds,
      implementation: ADAPTIVE_LEARNING_IMPL,
      evidence: allEvidence,
    });

    // 2. Per-action breakdown (continue / change / test / stop)
    const byAction = new Map<string, RecommendationOutcome[]>();
    for (const outcome of eligibleOutcomes) {
      const rec = recById.get(outcome.recommendationId);
      const action = rec?.action ?? 'unknown';
      byAction.set(action, [...(byAction.get(action) ?? []), outcome]);
    }

    for (const [action, group] of byAction.entries()) {
      if (action === 'unknown') continue;
      const gTotal = group.length;
      const gUseful = group.filter((o) => o.useful === 'yes' || o.useful === 'partly').length;
      const gImpl = group.filter((o) => o.implemented === 'yes' || o.implemented === 'partly').length;
      const rate = gUseful / gTotal;
      const notes = group
        .map((o) => o.actualOutcome ?? o.userFeedback)
        .filter((x): x is string => Boolean(x))
        .slice(0, 3);
      const noteText = notes.length ? ` Observed notes: ${notes.join(' | ')}.` : '';

      learningRecords.push({
        entity: 'business_learning_record',
        id: deterministicId('learn', ctx.job.tenantId, ctx.job.periodKey, 'action', action),
        subject: `Effectiveness of "${action}" recommendations`,
        lesson: `${gTotal} "${action}" recommendation(s) reviewed: ${gImpl}/${gTotal} implemented (in full or part) and ${gUseful}/${gTotal} judged useful.${noteText}`,
        confidence: calibratedConfidence(gTotal, Math.max(rate, 1 - rate)),
        sourceRecommendationIds: [...new Set(group.map((o) => o.recommendationId))].slice(0, 50),
        implementation: ADAPTIVE_LEARNING_IMPL,
        evidence: group.slice(0, 50).map((o) => ({
          kind: 'recommendation_outcome' as const,
          id: o.id,
          revision: o.revision,
        })),
      });
    }

    // 3. Optional note on forecast accuracy if evaluations exist in the cycle
    const maseEvals = forecastEvals.filter((e) => e.metric === 'mase');
    if (maseEvals.length > 0 && allEvidence.length > 0) {
      const meanMase = maseEvals.reduce((s, e) => s + e.value, 0) / maseEvals.length;
      learningRecords.push({
        entity: 'business_learning_record',
        id: deterministicId('learn', ctx.job.tenantId, ctx.job.periodKey, 'forecast-cal'),
        subject: 'Forecasting backtest calibration signal',
        lesson: `Recent rolling-origin backtesting across ${maseEvals.length} KPI-model pair(s) recorded a mean MASE of ${meanMase.toFixed(2)} (values below 1.00 beat a seasonal/naive baseline).`,
        confidence: calibratedConfidence(maseEvals.length, 0.75),
        sourceRecommendationIds: allSourceRecIds.slice(0, 5),
        implementation: ADAPTIVE_LEARNING_IMPL,
        evidence: allEvidence.slice(0, 5),
      });
    }

    return {
      status: 'succeeded',
      output: { learningRecords: learningRecords.slice(0, 500) },
    };
  },
};
