/**
 * Research engines behind AMIE providers. Each turns a provider plus the
 * research profile into raw findings. Engines are replaceable: the rest of
 * AMIE sees only `RawFinding`.
 *
 * Last30Days runs as a pinned, headless child process with a clean
 * environment: no API keys, no browser cookies, local scoring only
 * (LAST30DAYS_REASONING_PROVIDER=local), no native binary download
 * (LAST30DAYS_ENGINE=python), no saved briefs. Only enabled lanes are passed.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { AmieProvider, ResearchProfile, ResearchTopic } from '../../contracts/src/amie.js';
import { allowedHostsFor } from './registry.js';
import { safeFetchText } from './fetch.js';
import { excerpt } from './text.js';

export interface RawFinding {
  providerId: string;
  url: string;
  title: string;
  text: string;
  publisher: string | null;
  publishedAt: string | null;
  engagement: Record<string, number> | null;
  /** Topic that produced it, when the engine searched by topic. */
  topicId: string | null;
  /** Extra facts the engine knows (e.g. CVSS score). */
  facts: Record<string, string | number>;
  /** Thumbnail URL the feed published for the item, https only. */
  imageUrl?: string | null;
}

export interface EngineResult {
  findings: RawFinding[];
  results: Array<{ providerId: string; status: 'succeeded' | 'failed' | 'skipped'; reason: string | null; fetched: number; durationMs: number }>;
}

export interface EngineDeps {
  now: () => Date;
  fetchImpl?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
  /** Runs Last30Days; replaced in tests. */
  runLast30Days?: (args: string[], timeoutMs: number) => Promise<string>;
  last30daysScript?: string;
  sleep?: (ms: number) => Promise<void>;
}

const iso = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  const d = new Date(raw.length === 10 ? `${raw}T00:00:00Z` : raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().replace(/\.\d{3}Z$/, '.000Z');
};

// ── Last30Days ─────────────────────────────────────────────────────────────

/** The fields AMIE relies on from Last30Days `--emit=json` (schema 1.x). */
const L30Output = z.object({
  schema_version: z.string().regex(/^1\./),
  results: z.array(
    z.object({
      source: z.string(),
      url: z.string().nullable().optional(),
      title: z.string().nullable().optional(),
      summary: z.string().nullable().optional(),
      published_at: z.string().nullable().optional(),
      engagement: z.record(z.string(), z.unknown()).nullable().optional(),
    }).passthrough(),
  ),
  source_status: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

const SAFE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

export function last30daysEnv(home: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of SAFE_ENV_KEYS) if (base[k]) env[k] = base[k];
  return {
    ...env,
    HOME: home,
    LAST30DAYS_REASONING_PROVIDER: 'local',
    LAST30DAYS_ENGINE: 'python',
    LAST30DAYS_AUTO_CAPTURE: 'off',
    LAST30DAYS_NO_REPORT_CHECKLIST: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };
}

export function last30daysArgs(script: string, topic: ResearchTopic, lanes: string[], windowDays: number): string[] {
  return [script, topic.query, '--search', lanes.join(','), '--emit=json', '--no-browser-cookies', '--quick', '--days', String(windowDays)];
}

async function defaultRunLast30Days(args: string[], timeoutMs: number, home: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.AMIE_PYTHON ?? 'python3', args, { env: last30daysEnv(home), cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => {
      out += d;
      if (out.length > 5_000_000) child.kill('SIGKILL');
    });
    child.stderr.on('data', (d) => {
      err = (err + d).slice(-2000);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`Last30Days exited ${code}: ${err.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300)}`));
    });
  });
}

async function collectLast30Days(providers: AmieProvider[], profile: ResearchProfile, deps: EngineDeps): Promise<EngineResult> {
  const byLane = new Map(providers.map((p) => [p.target, p]));
  const lanes = [...byLane.keys()];
  const counts = new Map<string, number>(providers.map((p) => [p.providerId, 0]));
  const failures = new Map<string, string>();
  const findings: RawFinding[] = [];
  const started = Date.now();
  const script = deps.last30daysScript ?? process.env.AMIE_LAST30DAYS_SCRIPT ?? '/opt/last30days/skills/last30days/scripts/last30days.py';
  const maxTopics = Math.min(...providers.map((p) => p.apiLimits.requestsPerRun));
  const topics = profile.topics.filter((t) => t.enabled && providers.some((p) => p.areas.includes(t.area))).slice(0, maxTopics);
  const home = await mkdtemp(join(tmpdir(), 'amie-l30-'));
  try {
    for (const topic of topics) {
      const topicLanes = lanes.filter((l) => byLane.get(l)!.areas.includes(topic.area));
      if (!topicLanes.length) continue;
      try {
        const args = last30daysArgs(script, topic, topicLanes, profile.windowDays);
        const raw = deps.runLast30Days ? await deps.runLast30Days(args, 240_000) : await defaultRunLast30Days(args, 240_000, home);
        const parsed = L30Output.parse(JSON.parse(raw));
        for (const r of parsed.results) {
          const p = byLane.get(r.source);
          if (!p || !r.url || !r.title) continue;
          const engagement: Record<string, number> = {};
          for (const [k, v] of Object.entries(r.engagement ?? {})) if (typeof v === 'number' && Number.isFinite(v)) engagement[k.slice(0, 40)] = v;
          findings.push({
            providerId: p.providerId,
            url: r.url,
            title: r.title,
            text: r.summary ?? '',
            publisher: null,
            publishedAt: iso(r.published_at),
            engagement: Object.keys(engagement).length ? engagement : null,
            topicId: topic.topicId,
            facts: {},
          });
          counts.set(p.providerId, (counts.get(p.providerId) ?? 0) + 1);
        }
      } catch (e) {
        // One topic failing never stops the others; the lane is marked failing only if nothing worked.
        for (const l of topicLanes) failures.set(byLane.get(l)!.providerId, (e as Error).message.slice(0, 300));
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
  const durationMs = Date.now() - started;
  return {
    findings,
    results: providers.map((p) => {
      const fetched = counts.get(p.providerId) ?? 0;
      const failed = failures.get(p.providerId);
      if (!topics.some((t) => p.areas.includes(t.area))) return { providerId: p.providerId, status: 'skipped', reason: 'No enabled topic in this provider’s areas', fetched: 0, durationMs: 0 };
      return failed && fetched === 0
        ? { providerId: p.providerId, status: 'failed', reason: failed, fetched, durationMs }
        : { providerId: p.providerId, status: 'succeeded', reason: failed ? `Some topics failed: ${failed}` : null, fetched, durationMs };
    }),
  };
}

// ── RSS / Atom ────────────────────────────────────────────────────────────

const decode = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) < 0x110000 ? Number(n) : 32))
    .replace(/&amp;/g, '&');

function tag(block: string, name: string): string | null {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block);
  return m ? decode(m[1]).trim() : null;
}

/** Only plain https picture links survive: no data:, javascript: or http. */
export function safeImageUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = decode(raw).trim();
  if (v.length > 1000 || /[\s"'<>]/.test(v)) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
}

/** The item's own thumbnail: media:thumbnail, media:content (image), an image enclosure, or the first picture in its HTML. */
export function feedImage(block: string): string | null {
  const attr = (re: RegExp) => {
    const m = re.exec(block);
    return m ? safeImageUrl(m[1]) : null;
  };
  return (
    attr(/<media:thumbnail[^>]*\surl=["']([^"']+)["']/i) ??
    attr(/<media:content(?=[^>]*(?:medium=["']image["']|type=["']image\/))[^>]*\surl=["']([^"']+)["']/i) ??
    attr(/<enclosure(?=[^>]*type=["']image\/)[^>]*\surl=["']([^"']+)["']/i) ??
    attr(/<media:content[^>]*\surl=["']([^"']+\.(?:jpe?g|png|webp|gif)(?:\?[^"']*)?)["']/i) ??
    attr(/&lt;img[^&]*?src=(?:&quot;|["'])([^"'&]+)/i) ??
    attr(/<img[^>]*\ssrc=["']([^"']+)["']/i)
  );
}

/** Minimal RSS 2.0 / Atom reader. Regex only: no DTDs or external entities are ever processed. */
export function parseFeed(xml: string): Array<{ title: string; url: string; summary: string; publishedAt: string | null; imageUrl: string | null }> {
  const out: Array<{ title: string; url: string; summary: string; publishedAt: string | null; imageUrl: string | null }> = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>|<entry[\s>][\s\S]*?<\/entry>/gi) ?? [];
  for (const b of blocks.slice(0, 100)) {
    const title = tag(b, 'title');
    let url = tag(b, 'link');
    if (!url || !/^https?:/i.test(url)) {
      const alt = /<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i.exec(b) ?? /<link[^>]*href=["']([^"']+)["']/i.exec(b);
      url = alt ? decode(alt[1]) : null;
    }
    if (!title || !url) continue;
    const summary = tag(b, 'description') ?? tag(b, 'summary') ?? tag(b, 'content') ?? '';
    const date = tag(b, 'pubDate') ?? tag(b, 'published') ?? tag(b, 'updated') ?? tag(b, 'dc:date');
    out.push({ title: excerpt(title, 480), url: url.trim(), summary: excerpt(summary, 900), publishedAt: iso(date), imageUrl: feedImage(b) });
  }
  return out;
}

async function collectRss(providers: AmieProvider[], _profile: ResearchProfile, deps: EngineDeps): Promise<EngineResult> {
  const findings: RawFinding[] = [];
  const results: EngineResult['results'] = [];
  for (const p of providers) {
    const started = Date.now();
    try {
      const res = await safeFetchText(p.target, { allowedHosts: allowedHostsFor(p), fetchImpl: deps.fetchImpl, resolve: deps.resolve });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const items = parseFeed(res.text);
      for (const it of items) {
        findings.push({ providerId: p.providerId, url: it.url, title: it.title, text: it.summary, publisher: p.name, publishedAt: it.publishedAt, engagement: null, topicId: null, facts: {}, imageUrl: it.imageUrl });
      }
      results.push({ providerId: p.providerId, status: 'succeeded', reason: items.length ? null : 'Feed had no items', fetched: items.length, durationMs: Date.now() - started });
    } catch (e) {
      results.push({ providerId: p.providerId, status: 'failed', reason: (e as Error).message.slice(0, 300), fetched: 0, durationMs: Date.now() - started });
    }
  }
  return { findings, results };
}

// ── NVD ───────────────────────────────────────────────────────────────────

// NVD changes optional fields from time to time: read each CVE on its own and
// skip the ones that do not parse, instead of failing the whole response.
const NvdCve = z.object({
  id: z.string().regex(/^CVE-\d{4}-\d{3,}$/),
  published: z.string().optional(),
  descriptions: z.array(z.object({ lang: z.string(), value: z.string() }).passthrough()).optional(),
  metrics: z.record(z.string(), z.unknown()).optional(),
}).passthrough();
const NvdResponse = z.object({ vulnerabilities: z.array(z.unknown()) }).passthrough();

/** Highest CVSS base score in any metric version NVD reports (v2, v3.x, v4). */
export function nvdBaseScore(metrics: Record<string, unknown> | undefined): number | null {
  let best: number | null = null;
  for (const list of Object.values(metrics ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const m of list) {
      const score = (m as { cvssData?: { baseScore?: unknown } })?.cvssData?.baseScore;
      if (typeof score === 'number' && Number.isFinite(score)) best = best === null ? score : Math.max(best, score);
    }
  }
  return best;
}

async function collectNvd(providers: AmieProvider[], profile: ResearchProfile, deps: EngineDeps): Promise<EngineResult> {
  const p = providers[0];
  const started = Date.now();
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const end = deps.now();
  const start = new Date(end.getTime() - Math.min(profile.windowDays, 7) * 86400_000);
  const findings: RawFinding[] = [];
  const errors: string[] = [];
  const deps_ = profile.dependencies.slice(0, p.apiLimits.requestsPerRun);
  for (const [i, dep] of deps_.entries()) {
    if (i > 0) await sleep(6500); // NVD: 5 requests per rolling 30 seconds without a key.
    const nvdDate = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, '.000Z');
    const url = `${p.target}?keywordSearch=${encodeURIComponent(dep)}&pubStartDate=${nvdDate(start)}&pubEndDate=${nvdDate(end)}&resultsPerPage=50`;
    try {
      const res = await safeFetchText(url, { allowedHosts: allowedHostsFor(p), fetchImpl: deps.fetchImpl, resolve: deps.resolve, accept: 'application/json' });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      let json: unknown;
      try {
        json = JSON.parse(res.text);
      } catch {
        throw new Error(`Not JSON (starts ${JSON.stringify(res.text.slice(0, 40))})`);
      }
      const data = NvdResponse.safeParse(json);
      if (!data.success) throw new Error(`Unexpected NVD shape: ${data.error.issues.map((x) => `${x.path.join('.')} ${x.message}`).join(', ').slice(0, 100)}`);
      for (const raw of data.data.vulnerabilities) {
        const parsed = NvdCve.safeParse((raw as { cve?: unknown })?.cve);
        if (!parsed.success) continue;
        const cve = parsed.data;
        const score = nvdBaseScore(cve.metrics);
        const desc = cve.descriptions?.find((d) => d.lang === 'en')?.value ?? '';
        findings.push({
          providerId: p.providerId,
          url: `https://nvd.nist.gov/vuln/detail/${encodeURIComponent(cve.id)}`,
          title: `${cve.id}${score !== null ? ` (CVSS ${score})` : ''}: ${dep}`,
          text: desc,
          publisher: 'NIST NVD',
          publishedAt: iso(cve.published ? `${cve.published.replace(/Z?$/, 'Z')}` : null),
          engagement: null,
          topicId: null,
          facts: { cveId: cve.id, dependency: dep, ...(score !== null ? { cvss: score } : {}) },
        });
      }
    } catch (e) {
      errors.push(`${dep}: ${(e as Error).message.slice(0, 120)}`);
    }
  }
  const status = !deps_.length ? 'skipped' : errors.length === deps_.length ? 'failed' : 'succeeded';
  return {
    findings,
    results: [{ providerId: p.providerId, status, reason: !deps_.length ? 'No dependencies listed in the research profile' : errors.length ? errors.join('; ').slice(0, 500) : null, fetched: findings.length, durationMs: Date.now() - started }],
  };
}

export const ENGINES: Record<AmieProvider['engine'], (providers: AmieProvider[], profile: ResearchProfile, deps: EngineDeps) => Promise<EngineResult>> = {
  last30days: collectLast30Days,
  rss: collectRss,
  nvd: collectNvd,
};
