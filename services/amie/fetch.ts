/**
 * The only way AMIE's direct providers reach the internet.
 *
 * - https only, to hosts on the provider's allow list
 * - redirects followed by hand (at most 3), each hop re-checked
 * - refuses loopback, private, link-local, CGNAT and metadata addresses,
 *   including names that resolve to them
 * - bounded time and body size; never sends cookies or credentials
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class FetchRefused extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface SafeFetchOptions {
  allowedHosts: string[];
  timeoutMs?: number;
  maxBytes?: number;
  accept?: string;
  /** Test seam. */
  fetchImpl?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
}

const BLOCKED_NAMES = new Set(['localhost', 'metadata.google.internal', 'metadata', 'metadata.goog']);

export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6 === '::' || v6 === '::1') return true;
  if (v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe8') || v6.startsWith('fe9') || v6.startsWith('fea') || v6.startsWith('feb') || v6.startsWith('ff')) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  return mapped ? isPrivateAddress(mapped[1]) : false;
}

function hostAllowed(host: string, allowed: string[]) {
  return allowed.some((a) => host === a || host.endsWith(`.${a}`));
}

async function defaultResolve(host: string) {
  return (await lookup(host, { all: true })).map((r) => r.address);
}

async function checkUrl(raw: string, opts: SafeFetchOptions): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new FetchRefused('bad_url', 'Not a valid address');
  }
  if (u.protocol !== 'https:') throw new FetchRefused('not_https', `Refused ${u.protocol} address`);
  if (u.username || u.password) throw new FetchRefused('credentials_in_url', 'Refused an address with credentials');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (BLOCKED_NAMES.has(host) || host.endsWith('.internal') || host.endsWith('.local')) throw new FetchRefused('blocked_host', `Refused host ${host}`);
  if (isIP(host.replace(/^\[|\]$/g, ''))) throw new FetchRefused('ip_literal', 'Refused a bare IP address');
  if (!hostAllowed(host, opts.allowedHosts)) throw new FetchRefused('host_not_allowed', `Host ${host} is not approved for this provider`);
  const addresses = await (opts.resolve ?? defaultResolve)(host);
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new FetchRefused('private_address', `Host ${host} resolves to a private address`);
  return u;
}

export async function safeFetchText(url: string, opts: SafeFetchOptions): Promise<{ status: number; url: string; text: string; contentType: string }> {
  const doFetch = opts.fetchImpl ?? fetch;
  const maxBytes = opts.maxBytes ?? 2_000_000;
  let current = url;
  for (let hop = 0; hop <= 3; hop += 1) {
    const u = await checkUrl(current, opts);
    const res = await doFetch(u.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
      headers: { 'user-agent': 'AilliumMarketIntelligence/1.0 (+https://aillium.cloud)', accept: opts.accept ?? 'application/rss+xml, application/atom+xml, application/xml, application/json;q=0.9, text/xml;q=0.8' },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new FetchRefused('bad_redirect', 'Redirect without a location');
      current = new URL(loc, u).toString();
      continue;
    }
    const reader = res.body?.getReader();
    let size = 0;
    const chunks: Uint8Array[] = [];
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new FetchRefused('too_large', `Response larger than ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
    return { status: res.status, url: u.toString(), text: Buffer.concat(chunks).toString('utf8'), contentType: res.headers.get('content-type') ?? '' };
  }
  throw new FetchRefused('too_many_redirects', 'Too many redirects');
}
