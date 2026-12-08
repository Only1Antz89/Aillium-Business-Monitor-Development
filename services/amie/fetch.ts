/**
 * Safe fetch for AMIE collectors. External content is untrusted:
 * - https only; at most 3 redirects, each re-checked against the allowed hosts
 * - refuses loopback, private, link-local, CGNAT, multicast and metadata
 *   addresses, including names that resolve to them
 * - bounded time and response size; no cookies or credentials are sent
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { siteOf } from './text.js';

export const AMIE_USER_AGENT = 'AilliumMarketIntelligence/1.0 (research collector; respects robots and terms)';

export class FetchRefused extends Error {}

export interface SafeFetchOptions {
  /** Hosts a redirect may land on, in addition to the original host. */
  allowedHosts?: string[];
  timeoutMs?: number;
  maxBytes?: number;
  accept?: string;
  headers?: Record<string, string>;
  /** Test seam. */
  fetchImpl?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
}

export interface SafeResponse {
  status: number;
  url: string;
  contentType: string;
  body: string;
  headers: Headers;
}

function v4Private(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number) as [number, number];
  return (
    a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224
  );
}

export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return v4Private(ip);
  if (kind === 6) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return v4Private(mapped[1]!);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
  }
  return true;
}

async function defaultResolve(host: string): Promise<string[]> {
  const res = await lookup(host, { all: true, verbatim: true });
  return res.map((r) => r.address);
}

async function assertPublicHost(host: string, resolve: (h: string) => Promise<string[]>) {
  const h = host.toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local') || h === 'metadata.google.internal') {
    throw new FetchRefused(`Refused host ${h}`);
  }
  if (isIP(h)) {
    if (isPrivateAddress(h)) throw new FetchRefused(`Refused private address ${h}`);
    return;
  }
  const addrs = await resolve(h);
  if (!addrs.length || addrs.some(isPrivateAddress)) throw new FetchRefused(`Refused ${h}: resolves to a private or unknown address`);
}

export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeResponse> {
  const doFetch = opts.fetchImpl ?? fetch;
  const resolve = opts.resolve ?? defaultResolve;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const maxBytes = opts.maxBytes ?? 2_000_000;
  let url = new URL(rawUrl);
  const allowed = new Set([url.hostname.toLowerCase(), ...(opts.allowedHosts ?? []).map((h) => h.toLowerCase())]);
  // Redirects may stay within the same site (github.blog → blog.github.com is not; docs.x.com → x.com is).
  const site = siteOf(url.toString());
  for (let hop = 0; hop <= 3; hop++) {
    if (url.protocol !== 'https:') throw new FetchRefused(`Refused non-https URL ${url.protocol}`);
    if (url.username || url.password) throw new FetchRefused('Refused URL with credentials');
    if (hop > 0 && !allowed.has(url.hostname.toLowerCase()) && siteOf(url.toString()) !== site) throw new FetchRefused(`Refused redirect to unapproved host ${url.hostname}`);
    await assertPublicHost(url.hostname, resolve);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal: ctrl.signal,
        headers: { 'user-agent': AMIE_USER_AGENT, accept: opts.accept ?? '*/*', ...(opts.headers ?? {}) },
      });
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new FetchRefused(`Redirect without location from ${url.hostname}`);
      url = new URL(loc, url);
      continue;
    }
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new FetchRefused(`Response from ${url.hostname} larger than ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
    const body = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    return { status: res.status, url: url.toString(), contentType: res.headers.get('content-type') ?? '', body, headers: res.headers };
  }
  throw new FetchRefused('Too many redirects');
}
