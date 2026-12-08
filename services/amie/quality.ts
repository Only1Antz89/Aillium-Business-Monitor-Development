/**
 * Deterministic filtering, relevance scoring and claim typing for AMIE.
 * No model calls: Gemini's pipeline does the advanced analysis downstream.
 *
 * Popularity is recorded as context but never raises relevance or
 * credibility. Repeat collection of one item never counts as corroboration.
 */
import type { AmieProvider, ClaimType, CredibilityTier, ResearchArea, ResearchProfile } from '../../contracts/src/amie.js';
import type { RawFinding } from './engines.js';
import { mentions, normaliseText, words } from './text.js';

export const SCORING_METHOD = 'amie-rules-v1';

const SPAM: Array<[RegExp, string]> = [
  [/\b(\d{1,2}% off|discount code|coupon|promo code|use code|limited[- ]time offer|black friday deal|cyber monday deal)\b/i, 'marketing_offer'],
  [/\b(affiliate|sponsored|partner link|referral link|#ad\b)/i, 'affiliate_or_sponsored'],
  [/\b(you won'?t believe|shocking|this one trick|goes viral|must[- ]see|click here|smash that)\b/i, 'engagement_bait'],
  [/\b(giveaway|airdrop|free crypto|guaranteed returns|make \$\d+|passive income)\b/i, 'spam'],
  [/\b(follow me|like and subscribe|dm me|link in bio)\b/i, 'automated_or_social_bait'],
];
const SELF_PROMO = /\b(please (consider )?add(ing)?|add (my|our) (tool|project|startup|company)|i (built|made|launched) (a|my|an)|show hn:|check out my)\b/i;
const GENERATED = /\b(in today'?s fast-paced|in the ever-evolving|unlock the power of|delve into|game[- ]changer|revolutioni[sz]e your)\b/i;

export interface FilterResult {
  status: 'accepted' | 'downranked' | 'rejected';
  reasons: string[];
}

export function prefilter(f: RawFinding, profile: ResearchProfile): FilterResult {
  const text = `${f.title}\n${f.text}`;
  const reasons: string[] = [];
  for (const [re, why] of SPAM) if (re.test(text)) reasons.push(why);
  if (reasons.length) return { status: 'rejected', reasons };
  for (const t of profile.excludeTerms) if (mentions(text, t)) return { status: 'rejected', reasons: [`excluded_term:${t.slice(0, 40)}`] };
  if (words(f.title).length < 2) return { status: 'rejected', reasons: ['too_short'] };
  const soft: string[] = [];
  if (SELF_PROMO.test(text)) soft.push('self_promotion');
  if (GENERATED.test(text)) soft.push('likely_generated');
  const letters = f.title.replace(/[^A-Za-z]/g, '');
  if (letters.length > 12 && letters === letters.toUpperCase()) soft.push('shouting_title');
  if ((f.title.match(/[!?]/g) ?? []).length >= 3) soft.push('engagement_bait');
  return soft.length ? { status: 'downranked', reasons: soft } : { status: 'accepted', reasons: [] };
}

export interface ScoreInput {
  finding: RawFinding;
  provider: Pick<AmieProvider, 'credibility' | 'areas'>;
  profile: ResearchProfile;
  knowledgeTerms: string[];
  objectives: Array<{ id: string; terms: string[] }>;
  now: Date;
  isNewDevelopment: boolean;
  independentSources: number;
}

export interface ScoreResult {
  score: number;
  factors: Record<string, number>;
  area: ResearchArea;
  topicIds: string[];
  entities: string[];
  objectiveIds: string[];
}

const CREDIBILITY_WEIGHT: Record<CredibilityTier, number> = { official: 0.15, primary: 0.12, established_publication: 0.08, community: 0.03, unknown: 0 };
const SECURITY = /\b(cve-\d{4}-\d+|vulnerabilit|exploit|zero[- ]day|ransomware|breach|patch(ed)? (now|urgently)|security advisory)\b/i;
const REGULATION = /\b(regulation|regulator|legislation|bill|act 20\d\d|consultation|guidance|ico|ofcom|cma|dsit|eu ai act|compliance|fine[sd]?)\b/i;
const OPEN_SOURCE = /\b(open[- ]source|github\.com|mit licen[cs]e|apache[- ]2|repository|self[- ]host)/i;

export function score(input: ScoreInput): ScoreResult {
  const { finding: f, profile } = input;
  const text = `${f.title}\n${f.text}`;
  const factors: Record<string, number> = {};
  const entities: string[] = [];

  const competitors = profile.competitors.filter((c) => c.enabled && [c.name, ...c.aliases].some((n) => mentions(text, n)));
  for (const c of competitors) entities.push(c.name);
  factors.competitor = competitors.length ? 0.35 : 0;

  const topicHits = profile.topics
    .filter((t) => t.enabled)
    .map((t) => {
      const terms = [...new Set([...t.keywords, ...words(t.query).filter((w) => w.length > 3)])];
      const hits = terms.filter((k) => mentions(text, k)).length;
      return { t, hits: f.topicId === t.topicId ? hits + 1 : hits, ratio: terms.length ? hits / terms.length : 0 };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits);
  factors.topic = Math.min(0.3, topicHits.reduce((s, x) => s + 0.08 * Math.min(x.hits, 3), 0));

  const deps = profile.dependencies.filter((d) => mentions(text, d));
  for (const d of deps) entities.push(d);
  factors.dependency = deps.length ? (SECURITY.test(text) ? 0.3 : 0.15) : 0;

  const kHits = input.knowledgeTerms.filter((k) => mentions(text, k)).length;
  factors.businessKnowledge = Math.min(0.15, kHits * 0.05);

  const objectiveIds = input.objectives.filter((o) => o.terms.some((t) => mentions(text, t))).map((o) => o.id);
  factors.objectives = objectiveIds.length ? 0.1 : 0;

  factors.credibility = CREDIBILITY_WEIGHT[input.provider.credibility];

  if (f.publishedAt) {
    const ageDays = (input.now.getTime() - new Date(f.publishedAt).getTime()) / 86400_000;
    factors.recency = ageDays < 0 ? 0.1 : Math.max(0, 0.1 * (1 - ageDays / Math.max(profile.windowDays, 1)));
  } else {
    factors.recency = 0;
  }
  factors.novelty = input.isNewDevelopment ? 0.08 : 0;
  factors.corroboration = Math.min(0.1, 0.05 * Math.max(0, input.independentSources - 1));
  // Recorded so the method is explicit: popularity never adds relevance.
  factors.popularity = 0;

  // Nothing that matches the business at all stays near zero however credible or fresh.
  const matched = factors.competitor + factors.topic + factors.dependency + factors.businessKnowledge + factors.objectives;
  const total = matched > 0 ? Object.values(factors).reduce((a, b) => a + b, 0) : Math.min(0.08, factors.credibility * 0.5);

  let area: ResearchArea;
  if (competitors.length) area = 'competitor';
  else if (SECURITY.test(text) || (REGULATION.test(text) && input.provider.areas.includes('risk'))) area = 'risk';
  else if (topicHits[0]) area = topicHits[0].t.area;
  else if (OPEN_SOURCE.test(text) && input.provider.areas.includes('open_source')) area = 'open_source';
  else area = input.provider.areas[0];

  return {
    score: Math.round(Math.min(1, total) * 1000) / 1000,
    factors: Object.fromEntries(Object.entries(factors).map(([k, v]) => [k, Math.round(v * 1000) / 1000])),
    area,
    topicIds: topicHits.map((x) => x.t.topicId).slice(0, 20),
    entities: [...new Set(entities)].slice(0, 20),
    objectiveIds: objectiveIds.slice(0, 20),
  };
}

/** Thresholds for what reaches people and Gemini. */
export function finalStatus(pre: FilterResult, s: number): FilterResult {
  if (pre.status === 'rejected') return pre;
  if (s < 0.12) return { status: 'rejected', reasons: [...pre.reasons, 'not_relevant'] };
  if (pre.status === 'downranked' || s < 0.25) return { status: 'downranked', reasons: pre.reasons.length ? pre.reasons : ['low_relevance'] };
  return pre;
}

const CUES: Array<[ClaimType, RegExp]> = [
  ['prediction', /\b(will (launch|reach|grow|replace|be)|expected to|forecast|predicts?|by 20\d\d|next year|outlook)\b/i],
  ['speculation', /\b(rumou?r|might|could|may be|reportedly (considering|planning|in talks)|leak(ed)?|possibly|speculat)/i],
  ['reported_claim', /\b(says|said|claims?|according to|reports? that|alleged|told)\b/i],
  ['opinion', /\b(i think|in my opinion|imo|why you should|should you|is overrated|is dead|the best|the worst|we need to talk|hot take|unpopular)\b/i],
];
const ANNOUNCEMENT = /\b(launch(es|ed)?|releases?d?|announc(es|ed)|now available|introduc(es|ing)|general availability|rolls? out|update[sd]?|pricing|deprecat|cve-\d{4})/i;

export function claimType(f: RawFinding, tier: CredibilityTier): ClaimType {
  const text = `${f.title}. ${f.text.slice(0, 400)}`;
  for (const [type, re] of CUES) if (re.test(text)) return type;
  if ((tier === 'official' || tier === 'primary') && ANNOUNCEMENT.test(text)) return 'fact';
  return 'unknown';
}

/** Words from Company Knowledge and the business profile that make a finding relevant. */
export function knowledgeTermsFrom(texts: string[]): string[] {
  const counts = new Map<string, number>();
  for (const t of texts) for (const w of words(t)) if (w.length > 4) counts.set(w, (counts.get(w) ?? 0) + 1);
  return [...counts.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([w]) => normaliseText(w));
}
