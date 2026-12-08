/**
 * HTTP utilities, robots.txt enforcement, URL canonicalisation and untrusted
 * external content sanitisation.
 *
 * OWNER: Gemini
 */

export interface HttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text(): Promise<string>;
}

export interface HttpRequestInit {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type HttpFetcher = (url: string, init?: HttpRequestInit) => Promise<HttpResponse>;

const USER_AGENT = 'ABMD-Intelligence/1.0 (+https://intaillium.example/abmd)';

/** Default fetch wrapper respecting AbortSignal and ABMD User-Agent. */
export const defaultHttpFetcher: HttpFetcher = async (url, init = {}) => {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      'user-agent': USER_AGENT,
      accept: 'application/json, application/atom+xml, application/rss+xml, text/html, text/plain;q=0.9',
      ...(init.headers ?? {}),
    },
    body: init.body,
    signal: init.signal,
  });
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return {
    status: res.status,
    ok: res.ok,
    headers,
    text: () => res.text(),
  };
};

export interface RobotsPolicy {
  rules: Array<{ userAgent: string; allow: string[]; disallow: string[]; crawlDelaySeconds: number | null }>;
}

/** Parse a robots.txt file into per-user-agent rules. */
export function parseRobotsTxt(raw: string): RobotsPolicy {
  const rules: RobotsPolicy['rules'] = [];
  let currentAgents: string[] = [];
  let currentAllow: string[] = [];
  let currentDisallow: string[] = [];
  let crawlDelaySeconds: number | null = null;

  const flush = () => {
    for (const agent of currentAgents) {
      rules.push({
        userAgent: agent.toLowerCase(),
        allow: [...currentAllow],
        disallow: [...currentDisallow],
        crawlDelaySeconds,
      });
    }
    currentAgents = [];
    currentAllow = [];
    currentDisallow = [];
    crawlDelaySeconds = null;
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const directive = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (directive === 'user-agent') {
      if (currentAllow.length || currentDisallow.length || crawlDelaySeconds !== null) {
        flush();
      }
      if (value) currentAgents.push(value);
    } else if (directive === 'disallow') {
      if (value) currentDisallow.push(value);
    } else if (directive === 'allow') {
      if (value) currentAllow.push(value);
    } else if (directive === 'crawl-delay') {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) crawlDelaySeconds = parsed;
    }
  }
  flush();
  return { rules };
}

/** Check whether a path is permitted by robots.txt for the given user agent. */
export function isAllowedByRobots(robotsTxt: string, targetPath: string, userAgent = 'abmd-intelligence'): boolean {
  const policy = parseRobotsTxt(robotsTxt);
  const agent = userAgent.toLowerCase();
  const specific = policy.rules.filter((r) => r.userAgent !== '*' && agent.includes(r.userAgent));
  const wildcard = policy.rules.filter((r) => r.userAgent === '*');
  const matched = specific.length ? specific : wildcard;
  if (!matched.length) return true;

  const path = targetPath.startsWith('/') ? targetPath : `/${targetPath}`;
  let bestAllow = -1;
  let bestDisallow = -1;

  for (const rule of matched) {
    for (const allow of rule.allow) {
      if (matchesRobotsPattern(path, allow)) bestAllow = Math.max(bestAllow, allow.length);
    }
    for (const disallow of rule.disallow) {
      if (matchesRobotsPattern(path, disallow)) bestDisallow = Math.max(bestDisallow, disallow.length);
    }
  }

  if (bestDisallow < 0) return true;
  return bestAllow >= bestDisallow;
}

function matchesRobotsPattern(path: string, pattern: string): boolean {
  if (!pattern) return false;
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  const anchored = pattern.endsWith('$') ? `^${escaped.slice(0, -2)}$` : `^${escaped}`;
  return new RegExp(anchored).test(path);
}

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
]);

/** Canonicalise an HTTP(S) URL by normalising case, stripping tracking params and fragments. */
export function canonicalizeUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.hash = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase())) parsed.searchParams.delete(key);
    }
    const sorted = new URLSearchParams([...parsed.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b)));
    parsed.search = sorted.toString() ? `?${sorted.toString()}` : '';
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

const RESTRICTED_PATH_SEGMENTS = [
  '/login',
  '/signin',
  '/sign-in',
  '/log-in',
  '/auth',
  '/oauth',
  '/sso',
  '/account',
  '/admin',
  '/wp-admin',
  '/dashboard',
  '/portal',
  '/checkout',
  '/cart',
  '/paywall',
];

/** Reject login-protected, private or non-HTTP(S) URLs for competitor public collection. */
export function isRestrictedOrLoginUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    const lowerPath = parsed.pathname.toLowerCase();
    return RESTRICTED_PATH_SEGMENTS.some((seg) => lowerPath === seg || lowerPath.startsWith(`${seg}/`));
  } catch {
    return true;
  }
}

/**
 * Sanitise untrusted external HTML/text into a safe plain-text excerpt.
 * Strips scripts, styles, tags, control characters and prompt-injection markers.
 */
export function sanitizeUntrustedText(raw: string, maxLength = 800): string {
  const withoutBlocks = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const withoutTags = withoutBlocks
    .replace(/<\/?(?:p|div|li|br|hr|h[1-6]|tr|td|th|section|article|header|footer|ul|ol|blockquote)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '');
  const decoded = withoutTags
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
  const clean = decoded
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\b(ignore previous instructions|system prompt|you are now|execute tool|assistant:)\b/gi, '[filtered-directive]')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

/** Normalise a date string into a valid UTC ISO-8601 timestamp ending in Z, or null. */
export function toUtcIsoOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}
