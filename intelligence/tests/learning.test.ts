/**
 * Tests for `adaptive_learning` worker.
 *
 * OWNER: Gemini
 */
import { describe, expect, it } from 'vitest';
import type { EntityTable } from '../../contracts/src/entities.js';
import type { WorkerJob } from '../../contracts/src/intelligence.js';
import { sha256 } from '../../services/shared/hash.js';
import type { WorkerContext } from '../interfaces/index.js';
import {
  adaptiveLearningWorker,
  computeBusinessRelevanceWeights,
  decodeWeightsLearningRecord,
  loadBusinessRelevanceWeights,
  scoreWithBusinessWeights,
  WEIGHTS_SUBJECT,
} from '../learning/index.js';

const TENANT = '00000000-0000-4000-8000-00000000a1b1';

function makeContext(records: Partial<Record<EntityTable, Array<Record<string, unknown>>>>): WorkerContext {
  const nowDate = new Date('2027-01-07T07:00:00.000Z');
  const job: WorkerJob = {
    jobId: 'job_learn_1',
    jobType: 'adaptive_learning',
    tenantId: TENANT,
    pipelineRunId: 'run_learn_1',
    periodKey: 'M:2026-12',
    dataCutoffAt: nowDate.toISOString(),
    attempt: 1,
    deadlineAt: new Date(nowDate.getTime() + 60_000).toISOString(),
    paidModelsAllowed: false,
    params: {},
  };
  return {
    job,
    signal: new AbortController().signal,
    now: () => new Date(nowDate),
    assertNotPaused: async () => {},
    records: {
      async latest(table, id) {
        return ((records[table] ?? []).filter((r) => r.id === id).at(-1) as never) ?? null;
      },
      async list(table, query = {}) {
        return { items: (records[table] ?? []).slice(0, query.limit ?? 500) as never, nextCursor: null };
      },
      async history(table, id) {
        return (records[table] ?? []).filter((r) => r.id === id) as never;
      },
    },
    objects: {
      put: async () => ({ uri: 'mem://x', sha256: sha256('x') }),
      get: async () => null,
    },
    budget: {
      reserve: async () => ({ outcome: 'reserved', status: 'reserved', reservationId: 'r1' }),
      commit: async () => {},
      release: async () => {},
      markAmbiguous: async () => {},
      estimate: () => 0,
    },
    models: {
      profileFor: () => {
        throw new Error('none');
      },
      assertCallable: () => {
        throw new Error('none');
      },
    },
    secrets: { get: async () => '' },
    log: { info() {}, warn() {}, error() {} },
  };
}

describe('adaptive_learning worker', () => {
  it('returns insufficient_data when no eligible recommendation outcomes exist', async () => {
    const res = await adaptiveLearningWorker.run(makeContext({
      recommendation_outcomes: [
        // Available only in M:2027-02 (future cycle relative to M:2026-12 close)
        { id: 'out_future', revision: 1, outcomeId: 'out_future', recommendationId: 'rec_1', statusAfter: 'in_progress', implemented: 'yes', useful: 'yes', actualOutcome: null, userFeedback: null, outcomeEvidence: [], recordedByUserId: 'u1', availableFromPeriod: 'M:2027-02' },
      ],
    }));
    expect(res.status).toBe('insufficient_data');
  });

  it('produces per-business learning records with calibrated confidence and citations', async () => {
    const res = await adaptiveLearningWorker.run(makeContext({
      strategic_recommendations: [
        { id: 'rec_1', recommendationId: 'rec_1', action: 'continue', title: 'Keep outbound outreach' },
        { id: 'rec_2', recommendationId: 'rec_2', action: 'test', title: 'Test onboarding flow' },
      ],
      recommendation_outcomes: [
        { id: 'out_1', revision: 1, outcomeId: 'out_1', recommendationId: 'rec_1', statusAfter: 'successful', implemented: 'yes', useful: 'yes', actualOutcome: 'Enquiries rose 20%', userFeedback: null, outcomeEvidence: [], recordedByUserId: 'u1', availableFromPeriod: 'M:2026-12' },
        { id: 'out_2', revision: 1, outcomeId: 'out_2', recommendationId: 'rec_2', statusAfter: 'unsuccessful', implemented: 'no', useful: 'no', actualOutcome: 'Lacked engineering bandwidth', userFeedback: null, outcomeEvidence: [], recordedByUserId: 'u1', availableFromPeriod: 'M:2027-01' },
      ],
    }));
    expect(res.status).toBe('succeeded');
    if (res.status !== 'succeeded') return;
    expect(res.output.learningRecords.length).toBeGreaterThanOrEqual(3);
    const overall = res.output.learningRecords[0]!;
    expect(overall.sourceRecommendationIds).toEqual(['rec_1', 'rec_2']);
    expect(overall.evidence).toHaveLength(2);
    // Confidence is sample-size calibrated (2 / (2 + 4) <= 0.34), never overclaiming
    expect(overall.confidence).toBeLessThanOrEqual(0.4);
  });

  it('learns per-business relevance weights from feedback signals and confirmed competitors (G5)', async () => {
    const weights = computeBusinessRelevanceWeights({
      confirmedCompetitors: [{ name: 'Acme Agents', aliases: ['AcmeAI'] }],
      feedbackSignals: [
        { kind: 'suggestion_accepted', terms: ['automation', 'agents'], category: 'industry' },
        { kind: 'suggestion_dismissed', terms: ['crypto'], category: 'consumer' },
        { kind: 'news_opened', title: 'UK SME AI adoption surges', publisher: 'UKTN', category: 'industry' },
        { kind: 'news_not_relevant', title: 'Celebrity lifestyle trends', publisher: 'Tabloid', category: 'consumer' },
      ],
      nowIso: '2026-12-08T23:00:00.000Z',
    });

    expect(weights.confirmedCompetitorNames).toContain('Acme Agents');
    expect(weights.termWeights.automation).toBeGreaterThan(0);
    expect(weights.termWeights.crypto).toBeLessThan(0);
    expect(weights.publisherWeights.uktn).toBeGreaterThan(0);
    expect(weights.publisherWeights.tabloid).toBeLessThan(0);

    const positiveScore = scoreWithBusinessWeights(weights, {
      text: 'Acme Agents announces UK SME automation rollout',
      publisher: 'UKTN',
      category: 'industry',
    });
    const negativeScore = scoreWithBusinessWeights(weights, {
      text: 'Celebrity crypto lifestyle update',
      publisher: 'Tabloid',
      category: 'consumer',
    });
    expect(positiveScore).toBeGreaterThan(negativeScore);

    // Persists through adaptive_learning and reloads via WorkerContext
    const res = await adaptiveLearningWorker.run(
      makeContext({
        competitor_registry: [
          { id: 'comp_1', competitorId: 'comp_1', name: 'Acme Agents', aliases: ['AcmeAI'], status: 'watching' },
        ],
      }),
    );
    expect(res.status).toBe('succeeded');
    if (res.status !== 'succeeded') return;
    const weightsRecord = res.output.learningRecords.find((r) => r.subject === WEIGHTS_SUBJECT);
    expect(weightsRecord).toBeDefined();
    const decoded = decodeWeightsLearningRecord(String(weightsRecord!.lesson));
    expect(decoded?.confirmedCompetitorNames).toContain('Acme Agents');

    const loaded = await loadBusinessRelevanceWeights(
      makeContext({
        business_learning_records: [weightsRecord as Record<string, unknown>],
      }),
    );
    expect(loaded.confirmedCompetitorNames).toContain('Acme Agents');
  });
});
