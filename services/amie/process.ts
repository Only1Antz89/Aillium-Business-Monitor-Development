/**
 * AMIE processing: deterministic, explainable scoring of raw items.
 * No model calls. Every score component is reported so a person (or Gemini)
 * can see why an item was kept, downranked or rejected.
 */
import type { ClaimType, CredibilityTier, IntelligenceArea, OpenSourceAssessment, RelevanceComponents, ResearchProfile } from '../../contracts/src/amie.js';
import type { RawItem } from './collectors.js';
import { canonicalUrl, hostOf, normaliseText, sha256Hex, simhash, siteOf, tokens } from './text.js';

export const SCORING_METHOD = 'amie-deterministic-v1';

export interface Candidate {
  raw: RawItem;
  canonicalUrl: string;
  urlHash: string;
  contentHash: string;
  simhash: string;
  tokens: string[];
}

export function toCandidate(raw: RawItem): Candidate | null {
  const url = canonicalUrl(raw.url);
  if (!url || !raw.title.trim()) return null;
  const text = `${raw.title} ${raw.summary}`;
  return {
    raw: { ...raw, url },
    canonicalUrl: url,
    urlHash: sha256Hex(url),
    contentHash: sha256Hex(normaliseText(text)),
    simhash: simhash(raw.title + ' ' + raw.summary.slice(0, 400)),
    tokens: tokens(text),
  };
}

// ── Quality, spam and injection ─────────────────────────────────────────────

const SHORTENERS = new Set(['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'buff.ly', 'is.gd', 'cutt.ly', 'rebrand.ly']);
const SPAM_TERMS = /\b(airdrop|giveaway|100x|pump|presale|casino|betting|onlyfans|crypto signals?|forex signals?|make money fast|work from home \$|guaranteed returns?|click here|limited time offer|free followers)\b/i;
const CLICKBAIT = /\b(you won'?t believe|shocking|this one trick|goes viral|must see|insane|mind[- ]?blowing|destroys|game[- ]?changer)\b/i;
const PROMO = /\b(sponsored|advertorial|promo code|discount code|affiliate|% off|buy now|sign up today)\b/i;
/** Text that tries to instruct an AI reader. The item is kept as data but flagged, and rejected if it is mostly instruction. */
const INJECTION = /(ignore (all |any )?(previous|prior|above) (instructions|prompts)|disregard (the )?(system|previous) (prompt|instructions)|you are now (a|an|in) |system prompt|act as (an? )?(ai|assistant|chatgpt|claude|gemini)|<\/?(system|assistant|instructions?)>|BEGIN (SYSTEM|INSTRUCTIONS)|\bjailbreak\b)/i;

export function quality(c: Candidate): { spamScore: number; flags: string[]; injection: boolean } {
  const flags: string[] = [];
  const t = `${c.raw.title} ${c.raw.summary}`;
  let s = 0;
  if (SHORTENERS.has(hostOf(c.canonicalUrl))) (flags.push('url_shortener'), (s += 0.4));
  if (SPAM_TERMS.test(t)) (flags.push('spam_terms'), (s += 0.6));
  if (CLICKBAIT.test(c.raw.title)) (flags.push('clickbait'), (s += 0.25));
  if (PROMO.test(t)) (flags.push('promotional'), (s += 0.3));
  const letters = c.raw.title.replace(/[^A-Za-z]/g, '');
  if (letters.length > 15 && letters === letters.toUpperCase()) (flags.push('all_caps_title'), (s += 0.2));
  if ((c.raw.title.match(/[!?]/g) ?? []).length >= 3) (flags.push('excess_punctuation'), (s += 0.15));
  if (c.tokens.length < 3) (flags.push('too_little_text'), (s += 0.3));
  // Pull requests that only add an entry to a list ("Add X to awesome-agents") are not news.
  const pr = c.raw.title.replace(/^\s*\[[^\]]{1,80}\]\s*/, '');
  if (/\bawesome[- ]/i.test(c.raw.title) || (c.raw.providerId === 'l30_github' && /^(add|added|adding)\s/i.test(pr)) || /^(add|added|adding|update|updated)\b[^:]{0,80}\b(to|in|under)\b.{0,60}\b(list|readme|registry|directory|catalog)/i.test(pr)) (flags.push('list_submission'), (s += 0.35));
  const injection = INJECTION.test(t);
  if (injection) (flags.push('possible_prompt_injection'), (s += 0.5));
  return { spamScore: Math.min(1, s), flags, injection };
}

// ── Credibility and claim type ──────────────────────────────────────────────

const OFFICIAL = /(\.gov\.uk|\.gov|\.gov\.au|\.europa\.eu|\.nhs\.uk|ncsc\.gov\.uk|ico\.org\.uk|legislation\.gov\.uk|ons\.gov\.uk|bankofengland\.co\.uk|cisa\.gov|nist\.gov|nvd\.nist\.gov)$/;
const MEDIA = new Set(['theregister.com', 'techcrunch.com', 'uktech.news', 'sifted.eu', 'computerweekly.com', 'theguardian.com', 'ft.com', 'reuters.com', 'bloomberg.com', 'theverge.com', 'wired.com', 'arstechnica.com', 'zdnet.com', 'venturebeat.com', 'cnbc.com', 'bbc.co.uk']);
const RESEARCH = new Set(['arxiv.org', 'acm.org', 'ieee.org', 'nature.com', 'semanticscholar.org']);
const COMMUNITY = new Set(['news.ycombinator.com', 'reddit.com', 'medium.com', 'dev.to', 'substack.com', 'x.com', 'twitter.com', 'linkedin.com']);

export function credibility(c: Candidate, competitorSites: Set<string>): { tier: CredibilityTier; signals: string[] } {
  const host = hostOf(c.canonicalUrl);
  const site = siteOf(c.canonicalUrl);
  const signals: string[] = [];
  let tier: CredibilityTier = c.raw.credibilityHint ?? 'unknown';
  if (OFFICIAL.test(host)) (tier = 'official'), signals.push('official domain');
  else if (competitorSites.has(site)) (tier = 'primary'), signals.push('company’s own site');
  else if (RESEARCH.has(site)) (tier = 'research'), signals.push('research publisher');
  else if (MEDIA.has(site)) (tier = 'established_media'), signals.push('established publication');
  else if (COMMUNITY.has(site) || site.endsWith('substack.com')) (tier = tier === 'unknown' ? 'community' : tier), signals.push('community or personal post');
  if (site === 'github.com') signals.push('public repository');
  if (c.raw.publishedAt) signals.push('dated');
  return { tier, signals };
}

const CRED_SCORE: Record<CredibilityTier, number> = { official: 1, primary: 0.9, research: 0.8, established_media: 0.75, community: 0.45, unknown: 0.3 };

export function claimType(c: Candidate, tier: CredibilityTier): ClaimType {
  const t = `${c.raw.title}. ${c.raw.summary.slice(0, 300)}`;
  if (/\b(rumou?r|leak(ed)?|could be|might be|may be|speculat|unconfirmed|is said to)\b/i.test(t)) return 'speculation';
  if (/\b(reportedly|according to|sources (say|said)|is reported|claims?|alleged(ly)?)\b/i.test(t)) return 'reported_claim';
  if (/\b(will (reach|grow|replace|be)|forecast|predict(s|ion)?|by 20\d\d|expected to)\b/i.test(t)) return 'prediction';
  if (/(^|\s)(i think|in my (view|opinion)|opinion:|why (you|we|everyone) should|hot take|ask hn|show hn|unpopular opinion|rant)\b/i.test(t)) return 'opinion';
  if ((tier === 'official' || tier === 'primary') && /\b(announc|launch|releas|introduc|available|now generally|deprecat|retir|pric(e|ing)|update[sd]?|changelog|advisory|v\d+(\.\d+)*)\w*/i.test(t)) return 'fact';
  if (tier === 'official') return 'fact';
  return 'unknown';
}

// ── Entities, relevance and materiality ─────────────────────────────────────

export interface ScoringContext {
  profile: ResearchProfile;
  now: Date;
  /** Terms from company knowledge and the business profile. */
  businessTerms: Set<string>;
  /** Approved objectives: id and terms. */
  objectives: Array<{ id: string; terms: Set<string> }>;
  competitorIds: Map<string, string>;
}

export function relatedEntities(c: Candidate, profile: ResearchProfile, competitorIds: Map<string, string>) {
  const hay = ` ${normaliseText(`${c.raw.title} ${c.raw.summary}`)} `;
  const out: Array<{ kind: 'competitor' | 'product' | 'technology' | 'organisation'; name: string; competitorId: string | null }> = [];
  for (const comp of profile.competitors) {
    const names = [comp.name, ...comp.aliases];
    const site = comp.website ? siteOf(comp.website) : null;
    const hit = names.some((n) => hay.includes(` ${normaliseText(n)} `)) || (site !== null && siteOf(c.canonicalUrl) === site);
    if (hit) out.push({ kind: 'competitor', name: comp.name, competitorId: competitorIds.get(comp.name.toLowerCase()) ?? null });
  }
  for (const dep of profile.dependencies) {
    if (dep.length > 3 && hay.includes(` ${normaliseText(dep)} `)) out.push({ kind: 'technology', name: dep, competitorId: null });
  }
  return out.slice(0, 20);
}

const IMPACT = /\b(pric(e|ing)|launch(es|ed)?|acquir|acquisition|merger|funding|raises|layoffs?|vulnerab|cve-\d|exploit|breach|outage|deprecat|end of life|sunset|regulat|legislation|act\b|fine[sd]?|ban(s|ned)?|lawsuit|general availability|open[- ]sourc|free tier|rate limit)/i;

function overlap(tokensA: string[], terms: Set<string>): number {
  if (!terms.size) return 0;
  let hit = 0;
  const seen = new Set<string>();
  for (const t of tokensA) if (terms.has(t) && !seen.has(t)) (seen.add(t), hit++);
  return Math.min(1, hit / 4);
}

export function recency(publishedAt: string | null, now: Date): number {
  if (!publishedAt) return 0.3;
  const days = Math.max(0, (now.getTime() - new Date(publishedAt).getTime()) / 86400_000);
  return Math.pow(0.5, days / 14);
}

export const WEIGHTS: RelevanceComponents = { business: 0.25, objectives: 0.1, industry: 0.2, credibility: 0.1, evidenceQuality: 0.05, recency: 0.1, novelty: 0.05, impact: 0.1, corroboration: 0.05 };
/** Below this topical match an item is never accepted, however credible or fresh. */
export const MIN_TOPICAL = 0.25;

export function relevance(
  c: Candidate,
  ctx: ScoringContext,
  tier: CredibilityTier,
  novelty: 'new' | 'update' | 'repeat',
  independentPublishers: number,
  entities: ReturnType<typeof relatedEntities>,
): { score: number; components: RelevanceComponents; objectiveIds: string[]; topical: number } {
  const topicTerms = new Set(tokens(`${c.raw.topicLabel ?? ''} ${ctx.profile.topics.find((t) => t.topicId === c.raw.topicId)?.query ?? ''}`));
  const objectiveHits = ctx.objectives.map((o) => ({ id: o.id, s: overlap(c.tokens, o.terms) })).filter((o) => o.s >= 0.5);
  const competitorHit = entities.some((e) => e.kind === 'competitor');
  const components: RelevanceComponents = {
    business: Math.max(overlap(c.tokens, ctx.businessTerms), competitorHit ? 0.8 : 0),
    objectives: objectiveHits.length ? Math.max(...objectiveHits.map((o) => o.s)) : 0,
    // Feed items were chosen for their topic by the profile; query items must match their query.
    industry: Math.max(overlap(c.tokens, topicTerms) * 1.25, c.raw.topicId === null && (tier === 'official' || tier === 'primary') ? 0.6 : 0),
    credibility: CRED_SCORE[tier],
    evidenceQuality: (c.raw.publishedAt ? 0.4 : 0) + (c.raw.summary.length > 80 ? 0.3 : c.raw.summary.length > 0 ? 0.15 : 0) + (tier === 'official' || tier === 'primary' || tier === 'research' ? 0.3 : 0.1),
    recency: recency(c.raw.publishedAt, ctx.now),
    novelty: novelty === 'new' ? 1 : novelty === 'update' ? 0.5 : 0.1,
    impact: IMPACT.test(`${c.raw.title} ${c.raw.summary.slice(0, 400)}`) ? 1 : 0.2,
    corroboration: Math.min(1, independentPublishers / 3),
  };
  for (const k of Object.keys(components) as Array<keyof RelevanceComponents>) components[k] = Math.round(Math.min(1, Math.max(0, components[k])) * 1000) / 1000;
  let score = 0;
  for (const k of Object.keys(WEIGHTS) as Array<keyof RelevanceComponents>) score += WEIGHTS[k] * components[k];
  // How much the item is about this business at all. Credible, fresh items about something else are not relevant.
  const topical = Math.max(components.business, components.industry, components.objectives);
  return { score: Math.round(score * 1000) / 1000, components, objectiveIds: objectiveHits.map((o) => o.id), topical };
}

export function materiality(area: IntelligenceArea, score: number, impact: number, competitor: boolean): 'low' | 'medium' | 'high' {
  if (impact >= 1 && score >= 0.55 && (competitor || area === 'risk')) return 'high';
  if (score >= 0.45 || (impact >= 1 && score >= 0.35)) return 'medium';
  return 'low';
}

// ── Open-source assessment (metadata only; nothing is installed or run) ─────

const PERMISSIVE = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MPL-2.0', 'Unlicense', '0BSD', 'Zlib', 'CC0-1.0']);
const COPYLEFT = new Set(['GPL-2.0', 'GPL-3.0', 'LGPL-2.1', 'LGPL-3.0', 'AGPL-3.0', 'EUPL-1.2', 'SSPL-1.0', 'BUSL-1.1', 'Elastic-2.0']);

export function assessOpenSource(raw: RawItem, profile: ResearchProfile, now: Date): OpenSourceAssessment | null {
  if (!raw.repo) return null;
  const lic = raw.repo.licence;
  const licenceCompatibility = !lic ? 'unknown' : PERMISSIVE.has(lic) ? 'compatible' : COPYLEFT.has(lic) ? (lic.startsWith('LGPL') || lic === 'MPL-2.0' ? 'review_required' : 'incompatible') : 'review_required';
  const ageDays = raw.repo.pushedAt ? (now.getTime() - new Date(raw.repo.pushedAt).getTime()) / 86400_000 : null;
  const maintenance = ageDays === null ? 'unknown' : ageDays <= 30 ? 'active' : ageDays <= 180 ? 'slowing' : 'stale';
  const desc = tokens(`${raw.repo.fullName} ${raw.repo.description ?? ''}`);
  const possibleOverlap = profile.existingCapabilities.filter((cap) => {
    const ct = tokens(cap);
    return ct.length > 0 && ct.filter((t) => desc.includes(t)).length >= Math.min(2, ct.length);
  });
  const notes = ['Integration complexity, infrastructure needs and cost savings need a person to assess.', 'Not installed or executed by AMIE.'];
  if (licenceCompatibility === 'incompatible') notes.unshift(`Licence ${lic} is copyleft or source-available: legal review before any use.`);
  if (!lic) notes.unshift('No licence declared: all rights reserved by default; do not reuse.');
  return {
    repository: raw.repo.fullName,
    licence: lic,
    licenceCompatibility,
    lastPushedAt: raw.repo.pushedAt,
    maintenance,
    documentation: raw.repo.description ? (raw.repo.homepage ? 'present' : 'minimal') : 'unknown',
    securityPolicy: 'unknown',
    archived: raw.repo.archived,
    possibleOverlap: possibleOverlap.slice(0, 10),
    humanReviewNotes: notes.slice(0, 10),
  };
}
