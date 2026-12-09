/**
 * Per-business relevance learning from operator signals (accepted/dismissed
 * suggestions, news opened / marked not relevant, confirmed competitors).
 * Strictly tenant-scoped; never shared across businesses.
 *
 * OWNER: Gemini
 */
import type { EvidenceRef, ImplementationRef } from '../../contracts/src/common.js';
import type { BusinessLearningRecord, CompetitorRegistryEntry } from '../../contracts/src/entities.js';
import { deterministicId } from '../../services/shared/hash.js';
import type { WorkerContext } from '../interfaces/index.js';

export const WEIGHTS_SUBJECT = 'Business relevance weights (v1)';
const WEIGHTS_MARKER = 'WEIGHTS_JSON:';
const MAX_ABS_WEIGHT = 0.35;

export type BusinessFeedbackSignal =
  | { kind: 'suggestion_accepted'; terms: string[]; category?: string; competitorName?: string }
  | { kind: 'suggestion_dismissed'; terms: string[]; category?: string; competitorName?: string }
  | { kind: 'news_opened'; title: string; publisher?: string; category?: string; terms?: string[] }
  | { kind: 'news_not_relevant'; title: string; publisher?: string; category?: string; terms?: string[] }
  | { kind: 'competitor_confirmed'; name: string; aliases?: string[] }
  | {
      kind: 'amie_link_outcome';
      area: string;
      topicIds: string[];
      publisher?: string | null;
      title: string;
      targetKind: 'opportunity' | 'risk' | 'recommendation' | 'decision' | 'project' | 'outcome' | 'not_relevant';
      usefulness: 'useful' | 'not_useful' | 'unknown';
    };

export interface BusinessRelevanceWeights {
  version: 1;
  updatedAt: string;
  termWeights: Record<string, number>;
  publisherWeights: Record<string, number>;
  categoryWeights: Record<string, number>;
  areaWeights?: Record<string, number>;
  topicWeights?: Record<string, number>;
  confirmedCompetitorNames: string[];
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'their',
  'have', 'has', 'are', 'was', 'were', 'will', 'can', 'how', 'why', 'what',
  'about', 'more', 'most', 'new', 'news', 'update', 'report', 'reports',
  'business', 'businesses', 'company', 'companies',
]);

function extractTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

function clampWeight(val: number): number {
  return Number(Math.max(-MAX_ABS_WEIGHT, Math.min(MAX_ABS_WEIGHT, val)).toFixed(3));
}

function adjustWeight(map: Record<string, number>, key: string, delta: number) {
  const norm = key.trim().toLowerCase();
  if (!norm || norm.length < 2) return;
  map[norm] = clampWeight((map[norm] ?? 0) + delta);
}

/**
 * Compute updated per-business relevance weights from confirmed competitors
 * and operator feedback signals, optionally starting from prior weights.
 */
export function computeBusinessRelevanceWeights(input: {
  prior?: BusinessRelevanceWeights | null;
  confirmedCompetitors?: Array<{ name: string; aliases?: string[] }>;
  feedbackSignals?: BusinessFeedbackSignal[];
  nowIso: string;
}): BusinessRelevanceWeights {
  const termWeights: Record<string, number> = { ...(input.prior?.termWeights ?? {}) };
  const publisherWeights: Record<string, number> = { ...(input.prior?.publisherWeights ?? {}) };
  const categoryWeights: Record<string, number> = { ...(input.prior?.categoryWeights ?? {}) };
  const areaWeights: Record<string, number> = { ...(input.prior?.areaWeights ?? {}) };
  const topicWeights: Record<string, number> = { ...(input.prior?.topicWeights ?? {}) };
  const competitorNames = new Set<string>(input.prior?.confirmedCompetitorNames ?? []);

  for (const comp of input.confirmedCompetitors ?? []) {
    if (comp.name.trim()) competitorNames.add(comp.name.trim());
    for (const a of comp.aliases ?? []) {
      if (a.trim()) competitorNames.add(a.trim());
    }
    for (const tok of extractTokens(comp.name)) {
      adjustWeight(termWeights, tok, 0.08);
    }
  }

  for (const sig of input.feedbackSignals ?? []) {
    switch (sig.kind) {
      case 'suggestion_accepted':
        for (const t of sig.terms) adjustWeight(termWeights, t, 0.12);
        if (sig.category) adjustWeight(categoryWeights, sig.category, 0.1);
        if (sig.competitorName?.trim()) competitorNames.add(sig.competitorName.trim());
        break;
      case 'suggestion_dismissed':
        for (const t of sig.terms) adjustWeight(termWeights, t, -0.1);
        if (sig.category) adjustWeight(categoryWeights, sig.category, -0.08);
        break;
      case 'news_opened':
        for (const t of [...(sig.terms ?? []), ...extractTokens(sig.title)]) {
          adjustWeight(termWeights, t, 0.08);
        }
        if (sig.publisher) adjustWeight(publisherWeights, sig.publisher, 0.1);
        if (sig.category) adjustWeight(categoryWeights, sig.category, 0.08);
        break;
      case 'news_not_relevant':
        for (const t of [...(sig.terms ?? []), ...extractTokens(sig.title)]) {
          adjustWeight(termWeights, t, -0.08);
        }
        if (sig.publisher) adjustWeight(publisherWeights, sig.publisher, -0.1);
        if (sig.category) adjustWeight(categoryWeights, sig.category, -0.08);
        break;
      case 'competitor_confirmed':
        if (sig.name.trim()) competitorNames.add(sig.name.trim());
        for (const a of sig.aliases ?? []) {
          if (a.trim()) competitorNames.add(a.trim());
        }
        for (const tok of extractTokens(sig.name)) adjustWeight(termWeights, tok, 0.08);
        break;
      case 'amie_link_outcome': {
        // Outcome-based learning ONLY (useful / not_relevant / not_useful); never popularity or clicks.
        const isNegative = sig.targetKind === 'not_relevant' || sig.usefulness === 'not_useful';
        const isPositive = !isNegative && sig.usefulness === 'useful';
        const topicDelta = isNegative ? -0.1 : isPositive ? 0.12 : 0.04;
        const areaDelta = isNegative ? -0.06 : isPositive ? 0.08 : 0.04;
        const pubDelta = isNegative ? -0.1 : isPositive ? 0.1 : 0.03;
        const termDelta = isNegative ? -0.06 : isPositive ? 0.08 : 0.02;

        if (sig.area) adjustWeight(areaWeights, sig.area, areaDelta);
        for (const tid of sig.topicIds) adjustWeight(topicWeights, tid, topicDelta);
        if (sig.publisher) adjustWeight(publisherWeights, sig.publisher, pubDelta);
        for (const tok of extractTokens(sig.title)) adjustWeight(termWeights, tok, termDelta);
        break;
      }
    }
  }

  // Keep compact top entries so stored record stays well under contract limits.
  const trimMap = (m: Record<string, number>, maxEntries: number) =>
    Object.fromEntries(
      Object.entries(m)
        .filter(([, v]) => Math.abs(v) >= 0.01)
        .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
        .slice(0, maxEntries),
    );

  return {
    version: 1,
    updatedAt: input.nowIso,
    termWeights: trimMap(termWeights, 45),
    publisherWeights: trimMap(publisherWeights, 25),
    categoryWeights: trimMap(categoryWeights, 15),
    areaWeights: trimMap(areaWeights, 15),
    topicWeights: trimMap(topicWeights, 30),
    confirmedCompetitorNames: [...competitorNames].slice(0, 50),
  };
}

export function encodeWeightsLearningRecord(
  tenantId: string,
  periodKey: string,
  weights: BusinessRelevanceWeights,
  evidence: EvidenceRef[],
  implementation: ImplementationRef,
): Omit<
  BusinessLearningRecord,
  'tenantId' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'
> {
  const payload = JSON.stringify(weights);
  return {
    entity: 'business_learning_record',
    id: deterministicId('learn', tenantId, periodKey, 'weights-v1'),
    subject: WEIGHTS_SUBJECT,
    lesson: `${WEIGHTS_MARKER}${payload}`.slice(0, 3950),
    confidence: 0.75,
    sourceRecommendationIds: [],
    implementation,
    evidence: evidence.slice(0, 50),
  };
}

export function decodeWeightsLearningRecord(lesson: string): BusinessRelevanceWeights | null {
  const idx = lesson.indexOf(WEIGHTS_MARKER);
  if (idx < 0) return null;
  try {
    const parsed = JSON.parse(lesson.slice(idx + WEIGHTS_MARKER.length)) as BusinessRelevanceWeights;
    if (parsed && parsed.version === 1 && typeof parsed.termWeights === 'object') {
      return {
        ...parsed,
        areaWeights: parsed.areaWeights ?? {},
        topicWeights: parsed.topicWeights ?? {},
      };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Load per-business relevance weights from `business_learning_records` and
 * merge live confirmed competitors from `competitor_registry`.
 */
export async function loadBusinessRelevanceWeights(ctx: WorkerContext): Promise<BusinessRelevanceWeights> {
  const [learningRecords, competitors] = await Promise.all([
    ctx.records.list<BusinessLearningRecord>('business_learning_records', { limit: 100 }).then((r) => r.items),
    ctx.records.list<CompetitorRegistryEntry>('competitor_registry', { where: { status: 'watching' }, limit: 200 }).then((r) => r.items),
  ]);

  const weightRecords = learningRecords
    .filter((r) => r.subject === WEIGHTS_SUBJECT)
    .map((r) => decodeWeightsLearningRecord(r.lesson))
    .filter((w): w is BusinessRelevanceWeights => w !== null)
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));

  const latest = weightRecords.at(-1) ?? null;
  if (competitors.length === 0 && latest) return latest;

  return computeBusinessRelevanceWeights({
    prior: latest,
    confirmedCompetitors: competitors.map((c) => ({ name: c.name, aliases: c.aliases })),
    nowIso: latest?.updatedAt ?? ctx.now().toISOString(),
  });
}

/** Score boost/penalty from per-business relevance weights for a candidate text, publisher and category. */
export function scoreWithBusinessWeights(
  weights: BusinessRelevanceWeights | null | undefined,
  input: {
    text: string;
    publisher?: string | null;
    category?: string | null;
    area?: string | null;
    topicIds?: string[];
  },
): number {
  if (!weights) return 0;
  let delta = 0;
  const lower = input.text.toLowerCase();

  for (const [term, w] of Object.entries(weights.termWeights)) {
    if (lower.includes(term)) delta += w;
  }
  for (const name of weights.confirmedCompetitorNames) {
    if (name.length >= 2 && lower.includes(name.toLowerCase())) delta += 0.15;
  }
  if (input.publisher) {
    const pw = weights.publisherWeights[input.publisher.trim().toLowerCase()];
    if (pw) delta += pw;
  }
  if (input.category) {
    const cw = weights.categoryWeights[input.category.trim().toLowerCase()];
    if (cw) delta += cw;
  }
  if (input.area && weights.areaWeights) {
    const aw = weights.areaWeights[input.area.trim().toLowerCase()];
    if (aw) delta += aw;
  }
  if (input.topicIds && weights.topicWeights) {
    for (const tid of input.topicIds) {
      const tw = weights.topicWeights[tid.trim().toLowerCase()];
      if (tw) delta += tw;
    }
  }
  return Math.max(-0.4, Math.min(0.45, delta));
}
