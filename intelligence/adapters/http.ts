/**
 * HTTP utilities, SSRF/redirect guards, robots.txt enforcement, URL
 * canonicalisation and untrusted external content sanitisation.
 *
 * OWNER: Gemini
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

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
  /** Optional allowlist of approved hostnames for this request and all redirect hops. */
  allowedHosts?: string[];
}

export type HttpFetcher = (url: string, init?: HttpRequestInit) => Promise<HttpResponse>;
export type DnsResolver = (hostname: string) => Promise<string[]>;

const USER_AGENT = 'ABMD-Intelligence/1.0 (+https://intaillium.example/abmd)';
const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const defaultDnsResolver: DnsResolver = async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => r.address);
};

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

/** True for loopback, RFC 1918 private, link-local, CGNAT, unspecified or IPv6 ULA/link-local addresses. */
export function isPrivateOrForbiddenIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  const kind = isIP(ip);
  if (kind === 0) return false;

  if (kind === 4) {
    const num = ipv4ToInt(ip);
    if (num === null) return true;
    const first = (num >>> 24) & 0xff;
    const second = (num >>> 16) & 0xff;
    if (first === 0) return true; // 0.0.0.0/8
    if (first === 10) return true; // 10.0.0.0/8 (RFC 1918)
    if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (first === 127) return true; // 127.0.0.0/8 (loopback)
    if (first === 169 && second === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
    if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12 (RFC 1918)
    if (first === 192 && second === 168) return true; // 192.168.0.0/16 (RFC 1918)
    if (first >= 224) return true; // multicast / reserved
    return false;
  }

  // IPv6
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (isIP(mapped) === 4) return isPrivateOrForbiddenIp(mapped);
    return true;
  }
  const firstHextetHex = ip.split(':')[0] || '0';
  const firstHextet = Number.parseInt(firstHextetHex, 16);
  if (!Number.isNaN(firstHextet)) {
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 (unique local)
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
    if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  }
  return false;
}

/** True for localhost, internal/cloud metadata domains, or private IP literals. */
export function isForbiddenHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  ) {
    return true;
  }
  if (isIP(host) !== 0) {
    return isPrivateOrForbiddenIp(host);
  }
  return false;
}

function hostMatchesAllowlist(hostname: string, allowedHosts: string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  return allowedHosts.some((raw) => {
    const allowed = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!allowed) return false;
    return host === allowed || host.endsWith(`.${allowed}`);
  });
}

/**
 * Validate an outbound HTTP(S) URL against scheme, private/metadata hosts,
 * optional approved host allowlist, and resolved DNS IP addresses.
 */
export async function assertSafeFetchUrl(
  rawUrl: string,
  opts: { allowedHosts?: string[]; resolveHost?: DnsResolver } = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Refused unsupported scheme ${parsed.protocol}`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isForbiddenHostname(hostname)) {
    throw new Error(`Refused private or forbidden host ${hostname}`);
  }
  if (opts.allowedHosts && opts.allowedHosts.length > 0 && !hostMatchesAllowlist(hostname, opts.allowedHosts)) {
    throw new Error(`Refused unapproved host ${hostname}`);
  }
  if (isIP(hostname) === 0) {
    const resolveHost = opts.resolveHost ?? defaultDnsResolver;
    let addresses: string[];
    try {
      addresses = await resolveHost(hostname);
    } catch {
      addresses = [];
    }
    for (const addr of addresses) {
      if (isPrivateOrForbiddenIp(addr)) {
        throw new Error(`Refused host ${hostname} resolving to private or link-local IP ${addr}`);
      }
    }
  }
  return parsed;
}

/**
 * Create an SSRF-safe HTTP fetcher using `redirect: 'manual'`, following at most
 * 5 hops and re-checking every hop against approved hosts and private IPs.
 */
export function createSafeHttpFetcher(
  deps: { fetchImpl?: typeof fetch; resolveHost?: DnsResolver } = {},
): HttpFetcher {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const resolveHost = deps.resolveHost ?? defaultDnsResolver;

  return async (url, init = {}) => {
    let currentUrl = (await assertSafeFetchUrl(url, { allowedHosts: init.allowedHosts, resolveHost })).toString();
    let method = init.method ?? 'GET';
    let body = init.body;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const res = await fetchImpl(currentUrl, {
        method,
        redirect: 'manual',
        headers: {
          'user-agent': USER_AGENT,
          accept: 'application/json, application/atom+xml, application/rss+xml, text/html, text/plain;q=0.9',
          ...(init.headers ?? {}),
        },
        body,
        signal: init.signal,
      });

      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get('location');
        if (!location) {
          throw new Error(`Redirect HTTP ${res.status} without Location header`);
        }
        if (hop >= MAX_REDIRECT_HOPS) {
          throw new Error(`Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS})`);
        }
        const nextUrl = new URL(location, currentUrl).toString();
        currentUrl = (await assertSafeFetchUrl(nextUrl, { allowedHosts: init.allowedHosts, resolveHost })).toString();
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          method = 'GET';
          body = undefined;
        }
        continue;
      }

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
    }

    throw new Error(`Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS})`);
  };
}

/** Default SSRF-safe fetch wrapper respecting AbortSignal, manual redirects and ABMD User-Agent. */
export const defaultHttpFetcher: HttpFetcher = createSafeHttpFetcher();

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
