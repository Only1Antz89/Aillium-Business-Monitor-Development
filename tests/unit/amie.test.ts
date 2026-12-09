/** AMIE building blocks: URLs, hashes, filtering, scoring, feeds, the safe fetcher and the Last30Days boundary. */
import { describe, expect, it } from 'vitest';
import type { ResearchProfile } from '../../contracts/src/amie.js';
import { ENGINES, last30daysArgs, last30daysEnv, nvdBaseScore, parseFeed, type RawFinding } from '../../services/amie/engines.js';
import { registryUpdate } from '../../services/amie/engine.js';
import { allowedHostsFor } from '../../services/amie/registry.js';
import { FetchRefused, isPrivateAddress, safeFetchText } from '../../services/amie/fetch.js';
import { claimType, finalStatus, prefilter, score } from '../../services/amie/quality.js';
import { DEFAULT_PROVIDERS } from '../../services/amie/registry.js';
import { canonicalUrl, contentHash, hamming, simhash, titleSimilarity } from '../../services/amie/text.js';

const profile = {
  profileId: 'rp_default', name: 'Test', enabled: true,
  competitors: [{ competitorId: 'cmp_notion', name: 'Notion', aliases: ['Notion AI'], website: null, enabled: true }],
  topics: [{ topicId: 't_agents', area: 'technology', query: 'autonomous AI agents', keywords: ['agents', 'agentic'], enabled: true }],
  dependencies: ['PostgreSQL'], excludeTerms: ['casino'], windowDays: 7,
  schedule: { dailyHourLocal: 5, weeklyDay: 'sunday' }, alerts: { enabled: true, maxPerDay: 3, minScore: 0.5 }, budget: { dailyMinor: 50, monthlyMinor: 500 }, retentionDays: 400,
} as unknown as ResearchProfile;

const finding = (o: Partial<RawFinding> = {}): RawFinding => ({ providerId: 'rss-x', url: 'https://example.org/a', title: 'Notion launches AI agents for teams', text: 'Notion announced agents that automate work.', publisher: 'Example', publishedAt: '2026-12-08T08:00:00.000Z', engagement: null, topicId: null, facts: {}, ...o });

describe('AMIE text', () => {
  it('canonicalises URLs: https, no www, no tracking, no fragment, sorted query', () => {
    expect(canonicalUrl('http://WWW.Example.org/a/?utm_source=x&b=2&a=1#top')).toBe('https://example.org/a?a=1&b=2');
    expect(canonicalUrl('https://example.org/a/')).toBe(canonicalUrl('https://example.org/a?fbclid=123'));
    expect(canonicalUrl('javascript:alert(1)')).toBeNull();
    expect(canonicalUrl('https://user:pw@example.org/')).toBeNull();
  });

  it('gives identical content the same hash and near-identical content a close SimHash', () => {
    expect(contentHash('Notion launches agents', 'x')).toBe(contentHash('  NOTION launches agents!', 'x'));
    const a = simhash('Notion launches AI agents for teams that automate work across docs and projects');
    const b = simhash('Notion launches AI agents for teams that automate work across docs and projects today');
    const c = simhash('Bank of England holds interest rates at four per cent');
    expect(hamming(a, b)).toBeLessThan(hamming(a, c));
    expect(titleSimilarity('Notion launches AI agents', 'Notion launches new AI agents')).toBeGreaterThan(0.5);
  });
});

describe('AMIE filtering and scoring', () => {
  it('rejects offers, affiliate posts and engagement bait, and excluded terms', () => {
    expect(prefilter(finding({ title: 'Get 50% off Notion today with promo code' }), profile).status).toBe('rejected');
    expect(prefilter(finding({ title: "You won't believe what Notion did" }), profile).reasons).toContain('engagement_bait');
    expect(prefilter(finding({ text: 'Best casino agents' }), profile).reasons[0]).toMatch(/^excluded_term/);
    expect(prefilter(finding({ title: 'Please consider adding my tool to this list' }), profile).status).toBe('downranked');
  });

  it('scores business relevance from the profile and never from popularity', () => {
    const base = { provider: { credibility: 'primary' as const, areas: ['competitor' as const] }, profile, knowledgeTerms: [], objectives: [], now: new Date('2026-12-08T09:00:00Z'), isNewDevelopment: true, independentSources: 1 };
    const quiet = score({ ...base, finding: finding() });
    const viral = score({ ...base, finding: finding({ engagement: { points: 100000, comments: 5000 } }) });
    expect(viral.score).toBe(quiet.score);
    expect(quiet.factors.popularity).toBe(0);
    expect(quiet.area).toBe('competitor');
    expect(quiet.entities).toContain('Notion');
    const irrelevant = score({ ...base, finding: finding({ title: 'Local bakery wins award', text: 'Cakes.' }) });
    expect(irrelevant.score).toBeLessThan(0.1);
    expect(finalStatus({ status: 'accepted', reasons: [] }, irrelevant.score).status).toBe('rejected');
    const corroborated = score({ ...base, finding: finding(), independentSources: 3 });
    expect(corroborated.score).toBeGreaterThan(quiet.score);
  });

  it('tells facts, claims, opinions, speculation and predictions apart', () => {
    expect(claimType(finding({ title: 'Notion releases agents', text: '' }), 'primary')).toBe('fact');
    expect(claimType(finding({ title: 'Notion says agents are popular', text: '' }), 'community')).toBe('reported_claim');
    expect(claimType(finding({ title: 'Notion might add agents', text: '' }), 'community')).toBe('speculation');
    expect(claimType(finding({ title: 'Agents will replace apps by 2028', text: '' }), 'community')).toBe('prediction');
    expect(claimType(finding({ title: 'Why you should stop using Notion', text: '' }), 'community')).toBe('opinion');
  });
});

describe('AMIE providers', () => {
  it('keeps every lane whose terms do not allow this use switched off, with a reason', () => {
    for (const p of DEFAULT_PROVIDERS) {
      if (p.enabled) expect(['permitted', 'permitted_with_attribution']).toContain(p.commercialUse);
      else expect(p.disabledReason).toBeTruthy();
      expect(p.trainingAllowed).toBe(false);
      if (p.pricing.model === 'paid') expect(p.enabled).toBe(false);
    }
    const reddit = DEFAULT_PROVIDERS.find((p) => p.providerId === 'l30-reddit')!;
    expect(reddit.enabled).toBe(false);
  });

  it('reads RSS and Atom without processing DTDs or entities', () => {
    const rss = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><channel><item><title>Hello &amp; welcome &xxe;</title><link>https://example.org/1</link><pubDate>Mon, 07 Dec 2026 10:00:00 GMT</pubDate><description><![CDATA[<p>Body</p>]]></description></item></channel></rss>`;
    const atom = `<feed><entry><title>Atom item</title><link rel="alternate" href="https://example.org/2"/><updated>2026-12-07T09:00:00Z</updated><summary>Sum</summary></entry></feed>`;
    const a = parseFeed(rss);
    expect(a[0]).toMatchObject({ title: 'Hello & welcome &xxe;', url: 'https://example.org/1', summary: 'Body', publishedAt: '2026-12-07T10:00:00.000Z' });
    expect(parseFeed(atom)[0]).toMatchObject({ title: 'Atom item', url: 'https://example.org/2' });
  });

  it('keeps each article\'s own https thumbnail and nothing else', () => {
    const item = (extra: string) => parseFeed(`<rss><channel><item><title>T</title><link>https://example.org/a</link>${extra}</item></channel></rss>`)[0].imageUrl;
    expect(item('<media:thumbnail width="240" url="https://img.example.org/a.jpg"/>')).toBe('https://img.example.org/a.jpg');
    expect(item('<media:content medium="image" url="https://img.example.org/b.png"/>')).toBe('https://img.example.org/b.png');
    expect(item('<enclosure type="image/jpeg" length="1" url="https://img.example.org/c.jpg"/>')).toBe('https://img.example.org/c.jpg');
    expect(item('<description><![CDATA[<p><img src="https://img.example.org/d.webp?w=600&amp;h=400"></p>]]></description>')).toBe('https://img.example.org/d.webp?w=600&h=400');
    expect(item('<media:thumbnail url="http://img.example.org/insecure.jpg"/>')).toBeNull();
    expect(item('<media:thumbnail url="javascript:alert(1)"/>')).toBeNull();
    expect(item('')).toBeNull();
  });

  it('runs Last30Days with no keys, no cookies, local scoring and only the enabled lanes', () => {
    const env = last30daysEnv('/tmp/h', { PATH: '/bin', OPENAI_API_KEY: 'x', XAI_API_KEY: 'y', GOOGLE_APPLICATION_CREDENTIALS: '/k.json', CLAUDECODE: '1' });
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(env).not.toHaveProperty('XAI_API_KEY');
    expect(env).not.toHaveProperty('GOOGLE_APPLICATION_CREDENTIALS');
    expect(env).not.toHaveProperty('CLAUDECODE');
    expect(env).toMatchObject({ HOME: '/tmp/h', LAST30DAYS_REASONING_PROVIDER: 'local', LAST30DAYS_ENGINE: 'python', LAST30DAYS_AUTO_CAPTURE: 'off' });
    const args = last30daysArgs('/s.py', profile.topics[0], ['hackernews', 'github'], 7);
    expect(args).toEqual(['/s.py', 'autonomous AI agents', '--search', 'hackernews,github', '--emit=json', '--no-browser-cookies', '--quick', '--days', '7']);
  });

  it('maps Last30Days JSON to findings and isolates a failing topic', async () => {
    const providers = DEFAULT_PROVIDERS.filter((p) => p.providerId === 'l30-hackernews' || p.providerId === 'l30-github').map((p) => ({ ...p, tenantId: 't', id: p.providerId })) as never;
    const prof = { ...profile, topics: [...profile.topics, { topicId: 't_oss', area: 'open_source', query: 'open source agents', keywords: [], enabled: true }] } as ResearchProfile;
    let n = 0;
    const r = await ENGINES.last30days(providers, prof, {
      now: () => new Date('2026-12-08T09:00:00Z'),
      runLast30Days: async () => {
        n += 1;
        if (n === 2) throw new Error('boom');
        return JSON.stringify({ schema_version: '1.4', results: [{ source: 'hackernews', url: 'https://news.ycombinator.com/item?id=1', title: 'Agents everywhere', summary: 'x', published_at: '2026-12-07', engagement: { points: 10 } }, { source: 'reddit', url: 'https://reddit.com/x', title: 'Not enabled' }] });
      },
    });
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ providerId: 'l30-hackernews', topicId: 't_agents', publishedAt: '2026-12-07T00:00:00.000Z', engagement: { points: 10 } });
    expect(r.results.find((x) => x.providerId === 'l30-hackernews')!.status).toBe('succeeded');
  });
});

describe('AMIE safe fetcher', () => {
  const ok = async () => ['93.184.216.34'];
  const res = (status: number, headers: Record<string, string> = {}, body = '') => new Response(body, { status, headers });

  it('recognises private, loopback, link-local and metadata addresses', () => {
    for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.5.5', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) expect(isPrivateAddress(ip)).toBe(true);
    expect(isPrivateAddress('93.184.216.34')).toBe(false);
  });

  it('refuses http, unapproved hosts, metadata hosts and names resolving to private addresses', async () => {
    await expect(safeFetchText('http://example.org/feed', { allowedHosts: ['example.org'], resolve: ok })).rejects.toMatchObject({ code: 'not_https' });
    await expect(safeFetchText('https://evil.test/feed', { allowedHosts: ['example.org'], resolve: ok })).rejects.toMatchObject({ code: 'host_not_allowed' });
    await expect(safeFetchText('https://metadata.google.internal/x', { allowedHosts: ['metadata.google.internal'], resolve: ok })).rejects.toMatchObject({ code: 'blocked_host' });
    await expect(safeFetchText('https://example.org/feed', { allowedHosts: ['example.org'], resolve: async () => ['10.1.2.3'] })).rejects.toMatchObject({ code: 'private_address' });
  });

  it('re-checks every redirect hop', async () => {
    const fetchImpl = (async (url: string) => (url.includes('example.org') ? res(302, { location: 'https://169.254.169.254/latest' }) : res(200, {}, 'secret'))) as unknown as typeof fetch;
    await expect(safeFetchText('https://example.org/feed', { allowedHosts: ['example.org'], resolve: ok, fetchImpl })).rejects.toBeInstanceOf(FetchRefused);
    const toOther = (async () => res(301, { location: 'https://other.test/' })) as unknown as typeof fetch;
    await expect(safeFetchText('https://example.org/feed', { allowedHosts: ['example.org'], resolve: ok, fetchImpl: toOther })).rejects.toMatchObject({ code: 'host_not_allowed' });
  });

  it('stops oversized bodies', async () => {
    const big = (async () => res(200, {}, 'x'.repeat(5000))) as unknown as typeof fetch;
    await expect(safeFetchText('https://example.org/feed', { allowedHosts: ['example.org'], resolve: ok, fetchImpl: big, maxBytes: 1000 })).rejects.toMatchObject({ code: 'too_large' });
  });
});

describe('AMIE after the first gcp-dev run (9 Dec)', () => {
  const nvd = DEFAULT_PROVIDERS.filter((p) => p.providerId === 'nvd').map((p) => ({ ...p, tenantId: 't', id: p.providerId })) as never;
  const net = (body: string) => ({ now: () => new Date('2026-12-09T09:00:00Z'), resolve: async () => ['93.184.216.34'], sleep: async () => {}, fetchImpl: (async () => new Response(body, { status: 200 })) as unknown as typeof fetch });

  it('reads NVD CVEs one by one, takes the highest score of any CVSS version and skips odd entries', async () => {
    const body = JSON.stringify({ resultsPerPage: 3, vulnerabilities: [
      { cve: { id: 'CVE-2026-1111', published: '2026-12-08T10:00:00.000', descriptions: [{ lang: 'en', value: 'Overflow in PostgreSQL' }], metrics: { cvssMetricV40: [{ cvssData: { baseScore: 9.1, version: '4.0' } }], cvssMetricV31: [{ cvssData: { baseScore: 7.5 } }] } } },
      { cve: { id: 'CVE-2026-2222', published: '2026-12-08T11:00:00.000', descriptions: [], metrics: { cvssMetricV31: [{ source: 'x' }] } } },
      { cve: { id: 'not-a-cve' } },
      { unexpected: true },
    ] });
    const r = await ENGINES.nvd(nvd, profile, net(body));
    expect(r.findings.map((f) => f.title)).toEqual(['CVE-2026-1111 (CVSS 9.1): PostgreSQL', 'CVE-2026-2222: PostgreSQL']);
    expect(r.results[0].status).toBe('succeeded');
    expect(nvdBaseScore(undefined)).toBeNull();
  });

  it('says what NVD sent when it is not JSON', async () => {
    const r = await ENGINES.nvd(nvd, profile, net('<html>Request rejected</html>'));
    expect(r.results[0]).toMatchObject({ status: 'failed' });
    expect(r.results[0].reason).toContain('Not JSON');
  });

  it('follows GitHub changelog redirects and switches off feeds that failed', () => {
    const gh = DEFAULT_PROVIDERS.find((p) => p.providerId === 'rss-github-changelog')!;
    expect(allowedHostsFor(gh)).toContain('blog.github.com');
    for (const id of ['rss-fsb', 'rss-ico', 'rss-zoho-blog', 'rss-clickup-blog']) {
      const p = DEFAULT_PROVIDERS.find((x) => x.providerId === id)!;
      expect(p.enabled).toBe(false);
      expect(p.disabledReason).toMatch(/9 Dec 2026/);
    }
  });

  it('keeps stored providers in step with the registry, but keeps a person\'s on/off choice', () => {
    const seed = DEFAULT_PROVIDERS.find((p) => p.providerId === 'rss-ncsc')!;
    const stored = { ...seed, entity: 'amie_provider', target: 'https://www.ncsc.gov.uk/old.xml', enabled: false, disabledReason: 'Switched off in Business Dev', tenantId: 't', id: seed.providerId, revision: 4, schemaVersion: '1', dataOrigin: 'live', recordedAt: '2026-12-09T08:00:00Z', recordedBy: 'user:u1', supersedesRevision: 3, changeReason: 'x' } as never;
    const byPerson = registryUpdate(stored, seed, true)!;
    expect(byPerson.target).toBe(seed.target);
    expect(byPerson.enabled).toBe(false);
    const byRegistry = registryUpdate(stored, seed, false)!;
    expect(byRegistry.enabled).toBe(true);
    const same = registryUpdate({ ...(stored as object), target: seed.target, enabled: true, disabledReason: null } as never, seed, true);
    expect(same).toBeNull();
    // The store hands nested objects back with their keys in another order; that is not a change.
    const sortKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().reverse().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])])) : v;
    expect(registryUpdate(sortKeys({ ...(stored as object), target: seed.target, enabled: true, disabledReason: null }) as never, seed, true)).toBeNull();
    const paid = DEFAULT_PROVIDERS.find((p) => p.providerId === 'l30-x')!;
    expect(registryUpdate({ ...(paid as object), enabled: true, entity: 'amie_provider', tenantId: 't', id: paid.providerId, revision: 2, recordedBy: 'user:u1', health: paid.health } as never, paid, true)!.enabled).toBe(false);
  });


});
