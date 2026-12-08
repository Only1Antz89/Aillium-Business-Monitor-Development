/**
 * Deterministic text tools for AMIE: canonical URLs, content hashes,
 * SimHash near-duplicate keys and simple similarity. No model calls.
 */
import { createHash } from 'node:crypto';

const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref|ref_src|ref_url|source|src|cmpid|_hsenc|_hsmi|spm)$/i;

/** One canonical form per page: https, lower-case host without www, no tracking, fragment or trailing slash. */
export function canonicalUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  u.protocol = 'https:';
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  u.hash = '';
  u.port = '';
  const kept = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.test(k)).sort(([a], [b]) => a.localeCompare(b));
  u.search = '';
  for (const [k, v] of kept) u.searchParams.append(k, v);
  let path = u.pathname.replace(/\/{2,}/g, '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  u.pathname = path;
  return u.toString();
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Lower-case words, punctuation removed. */
export function normaliseText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9£$%.+\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOP = new Set(
  'a an and are as at be but by for from has have in into is it its of on or our that the their this to was were will with you your we new how why what when who about after over more than just now'.split(' '),
);

export function words(text: string): string[] {
  return normaliseText(text)
    .split(' ')
    .map((w) => w.replace(/^[.\-+]+|[.\-+]+$/g, ''))
    .filter((w) => w.length > 1 && !STOP.has(w));
}

/** sha256 of the normalised title and excerpt: identical content, identical hash. */
export function contentHash(title: string, excerpt: string): string {
  return sha256(`${normaliseText(title)}\n${normaliseText(excerpt)}`);
}

function hash64(token: string): bigint {
  return BigInt(`0x${sha256(token).slice(0, 16)}`);
}

/** 64-bit SimHash over word bigrams (and single words for short text). */
export function simhash(text: string): string {
  const w = words(text);
  const features = w.length < 4 ? w : w.slice(0, -1).map((x, i) => `${x} ${w[i + 1]}`);
  if (!features.length) return '0'.repeat(16);
  const v = new Array<number>(64).fill(0);
  for (const f of features) {
    const h = hash64(f);
    for (let bit = 0; bit < 64; bit += 1) v[bit] += (h >> BigInt(bit)) & 1n ? 1 : -1;
  }
  let out = 0n;
  for (let bit = 0; bit < 64; bit += 1) if (v[bit] > 0) out |= 1n << BigInt(bit);
  return out.toString(16).padStart(16, '0');
}

export function hamming(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

/** Jaccard similarity of two titles' word sets. */
export function titleSimilarity(a: string, b: string): number {
  const A = new Set(words(a));
  const B = new Set(words(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/** Whole-word, case-insensitive match of a phrase in text. */
export function mentions(text: string, phrase: string): boolean {
  const p = normaliseText(phrase);
  if (!p) return false;
  const t = ` ${normaliseText(text)} `;
  return t.includes(` ${p} `);
}

/** A short, safe excerpt: no control characters, no markup, bounded length. */
export function excerpt(text: string, max = 600): string {
  const clean = text
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export function publisherFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'unknown';
  }
}

/** Stable id for a source item: its canonical URL. */
export function sourceItemId(canonical: string): string {
  return `src_${sha256(canonical).slice(0, 24)}`;
}
