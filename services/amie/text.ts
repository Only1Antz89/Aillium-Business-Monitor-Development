/** AMIE text utilities: canonical URLs, hashes, near-duplicate fingerprints, tokens. */
import { createHash } from 'node:crypto';

const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref|ref_src|ref_url|source|src|cmpid|campaign|_hsenc|_hsmi|mkt_tok|yclid|spm|share|si)$/i;

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * Canonical form of a public URL: https, lower-case host without `www.`,
 * no fragment, no tracking parameters, sorted query, no trailing slash.
 * Returns null for anything that is not a public http(s) URL.
 */
export function canonicalUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  u.protocol = 'https:';
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  u.hash = '';
  if ((u.port === '443' || u.port === '80')) u.port = '';
  const kept = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.test(k)).sort(([a], [b]) => a.localeCompare(b));
  u.search = '';
  for (const [k, v] of kept) u.searchParams.append(k, v);
  let path = u.pathname.replace(/\/{2,}/g, '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  u.pathname = path;
  return u.toString();
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Registrable-ish domain (last two labels, three for common UK/second-level suffixes). */
export function siteOf(url: string): string {
  const host = hostOf(url);
  const parts = host.split('.');
  const sld = parts.slice(-2).join('.');
  if (/^(co|org|gov|ac|com|net)\.(uk|au|nz|jp|in|za)$/.test(sld) && parts.length >= 3) return parts.slice(-3).join('.');
  return sld;
}

const STOP = new Set(
  'a an and are as at be been but by can could did do does for from had has have how i if in into is it its just may might more most new no not of on or our out over so such than that the their them then there these they this to too up us was we were what when where which who why will with would you your about after all also any because before being both each few further here him his her into its only other same some very via vs versus get got make made one two three per'.split(
    ' ',
  ),
);

export function normaliseText(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z#0-9]+;/g, ' ')
    .replace(/[^a-z0-9+#.\- ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokens(s: string): string[] {
  return normaliseText(s)
    .split(' ')
    .map((t) => t.replace(/^[.\-]+|[.\-]+$/g, ''))
    .filter((t) => t.length > 1 && !STOP.has(t));
}

/** 64-bit SimHash over word unigrams and bigrams, as 16 hex characters. */
export function simhash(text: string): string {
  const toks = tokens(text);
  const feats: string[] = [...toks];
  for (let i = 0; i + 1 < toks.length; i++) feats.push(`${toks[i]} ${toks[i + 1]}`);
  const v = new Array<number>(64).fill(0);
  for (const f of feats) {
    const h = createHash('sha256').update(f).digest();
    for (let bit = 0; bit < 64; bit++) {
      const byte = h[bit >> 3]!;
      v[bit]! += (byte >> (bit & 7)) & 1 ? 1 : -1;
    }
  }
  let out = 0n;
  for (let bit = 0; bit < 64; bit++) if (v[bit]! > 0) out |= 1n << BigInt(bit);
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

export function jaccard(a: string[], b: string[]): number {
  const A = new Set(a);
  const B = new Set(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

/** Strip markup and control characters from untrusted text and cap its length. */
export function cleanUntrusted(s: string | null | undefined, max: number): string {
  if (!s) return '';
  const t = s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => {
      const c = Number(n);
      return c >= 32 && c < 0x10ffff ? String.fromCodePoint(c) : ' ';
    })
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** Parse a date string into a UTC ISO timestamp, or null when it is missing, invalid or in the future. */
export function toUtc(raw: string | null | undefined, now: Date): string | null {
  if (!raw) return null;
  const s = raw.trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  if (d.getTime() > now.getTime() + 36 * 3600_000) return null;
  return d.toISOString().replace(/\.\d{3}Z$/, '.000Z');
}

/** Light suffix stripping so "changes"/"change" and "businesses"/"business" match when clustering. */
export function stem(t: string): string {
  if (t.length > 6 && t.endsWith('ing')) return t.slice(0, -3);
  if (t.length > 5 && t.endsWith('ed')) return t.slice(0, -2);
  if (t.length > 5 && t.endsWith('es')) return t.slice(0, -2);
  if (t.length > 4 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
  return t;
}

export function clusterTokens(title: string): string[] {
  return tokens(title).map(stem);
}
