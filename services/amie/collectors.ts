/**
 * AMIE research collectors. Each engine turns research topics into raw
 * items. Engines are replaceable: the rest of AMIE only sees RawItem.
 *
 * - last30days: the pinned Last30Days engine, run headless as a subprocess
 *   with no reasoning provider (deterministic), no config file, no browser
 *   cookies, no persistence and the Python engine only (no binary download).
 * - rss: approved RSS/Atom feeds (official, company and publication feeds).
 * - arxiv: arXiv API (metadata only).
 * - github_repos: GitHub repository search (public metadata only).
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CredibilityTier, IntelligenceArea, ResearchFeed, ResearchTopic } from '../../contracts/src/amie.js';
import { safeFetch } from './fetch.js';
import { cleanUntrusted, hostOf, sha256Hex, toUtc } from './text.js';

export interface RawItem {
  providerId: string;
  originId: string;
  url: string;
  title: string;
  summary: string;
  publisher: string;
  publishedAt: string | null;
  counters: Record<string, number>;
  area: IntelligenceArea;
  topicId: string | null;
  topicLabel: string | null;
  credibilityHint: CredibilityTier | null;
  repo?: {
    fullName: string;
    licence: string | null;
    pushedAt: string | null;
    archived: boolean | null;
    homepage: string | null;
    description: string | null;
  };
}

export interface CollectResult {
  providerId: string;
  items: RawItem[];
  queries: number;
  errors: string[];
  durationMs: number;
}

export interface CollectContext {
  now: Date;
  days: number;
  maxItemsPerQuery: number;
  perQueryTimeoutSeconds: number;
  fetchImpl?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
  /** Test seam for the Last30Days subprocess. */
  runLast30Days?: (topic: string, sources: string[], ctx: CollectContext) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
}

const sleepDefault = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Last30Days ──────────────────────────────────────────────────────────────

/** Last30Days sources AMIE may ask for, keyed by AMIE provider id. */
export const LAST30DAYS_SOURCES: Record<string, string> = {
  l30_hackernews: 'hackernews',
  l30_github: 'github',
};

export async function runLast30DaysProcess(topic: string, sources: string[], ctx: CollectContext): Promise<unknown> {
  const dir = process.env.AMIE_LAST30DAYS_DIR ?? '/opt/last30days/scripts';
  const python = process.env.AMIE_PYTHON ?? 'python3';
  const home = await mkdtemp(join(tmpdir(), 'l30-'));
  try {
    const args = [
      join(dir, 'last30days.py'),
      topic,
      '--search', sources.join(','),
      '--emit', 'json',
      '--days', String(Math.min(Math.max(ctx.days, 1), 30)),
      '--quick',
      '--no-browser-cookies',
      '--no-research-persistence',
      '--research-only',
      '--max-per-source', String(Math.min(Math.max(ctx.maxItemsPerQuery, 1), 50)),
    ];
    // A clean environment: nothing from this process (no credentials) leaks in.
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: home,
      LANG: 'C.UTF-8',
      LAST30DAYS_ENGINE: 'python',
      LAST30DAYS_REASONING_PROVIDER: 'local',
      LAST30DAYS_CONFIG_DIR: '',
      LAST30DAYS_MEMORY_DIR: '',
      LAST30DAYS_REDDIT_KEYLESS_RATE: '0',
      PYTHONDONTWRITEBYTECODE: '1',
    };
    return await new Promise((resolve, reject) => {
      const child = spawn(python, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      const limit = 8_000_000;
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8');
        if (out.length > limit) child.kill('SIGKILL');
      });
      child.stderr.on('data', (d: Buffer) => {
        err = (err + d.toString('utf8')).slice(-4000);
      });
      const timer = setTimeout(() => child.kill('SIGKILL'), ctx.perQueryTimeoutSeconds * 1000);
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error(`Last30Days exited ${code}: ${err.replace(/\s+/g, ' ').slice(-240)}`));
        try {
          resolve(JSON.parse(out));
        } catch {
          reject(new Error('Last30Days returned output that is not JSON'));
        }
      });
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

interface L30Result {
  url?: string;
  title?: string;
  summary?: string;
  source?: string;
  published_at?: string;
  engagement?: Record<string, unknown>;
  candidate_id?: string;
}

export async function collectLast30Days(providerIds: string[], topics: ResearchTopic[], ctx: CollectContext): Promise<CollectResult[]> {
  const sources = providerIds.map((p) => LAST30DAYS_SOURCES[p]).filter((s): s is string => Boolean(s));
  const bySource = new Map<string, CollectResult>(providerIds.map((p) => [LAST30DAYS_SOURCES[p] ?? p, { providerId: p, items: [], queries: 0, errors: [], durationMs: 0 }]));
  if (!sources.length) return [...bySource.values()];
  const run = ctx.runLast30Days ?? runLast30DaysProcess;
  for (const topic of topics) {
    const started = Date.now();
    type L30Out = { results?: L30Result[]; source_status?: Record<string, unknown> } | null;
    let out: L30Out;
    try {
      out = (await run(topic.query, sources, ctx)) as L30Out;
    } catch (e) {
      for (const r of bySource.values()) {
        r.queries++;
        r.errors.push(`${topic.topicId}: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
      }
      continue;
    }
    const took = Date.now() - started;
    for (const r of bySource.values()) {
      r.queries++;
      r.durationMs += Math.round(took / bySource.size);
    }
    const perSource = new Map<string, number>();
    for (const res of out?.results ?? []) {
      const src = String(res.source ?? '');
      const target = bySource.get(src);
      if (!target || !res.url || !res.title) continue;
      const n = perSource.get(src) ?? 0;
      if (n >= ctx.maxItemsPerQuery) continue;
      perSource.set(src, n + 1);
      const counters: Record<string, number> = {};
      for (const [k, v] of Object.entries(res.engagement ?? {})) if (typeof v === 'number' && Number.isFinite(v)) counters[k.slice(0, 40)] = v;
      target.items.push({
        providerId: target.providerId,
        originId: `${src}:${sha256Hex(res.url).slice(0, 24)}`,
        url: res.url,
        title: cleanUntrusted(res.title, 500),
        summary: cleanUntrusted(res.summary ?? '', 1500),
        publisher: src === 'github' ? 'GitHub' : hostOf(res.url) || src,
        publishedAt: toUtc(res.published_at ?? null, ctx.now),
        counters,
        area: topic.area,
        topicId: topic.topicId,
        topicLabel: topic.label,
        credibilityHint: src === 'github' ? 'primary' : 'community',
      });
    }
  }
  return [...bySource.values()];
}

// ── RSS / Atom ──────────────────────────────────────────────────────────────

export function parseFeed(xml: string): Array<{ title: string; link: string | null; publishedAt: string | null; summary: string }> {
  const out: Array<{ title: string; link: string | null; publishedAt: string | null; summary: string }> = [];
  const blocks = xml.match(/<(entry|item)\b[\s\S]*?<\/\1>/gi) ?? [];
  for (const block of blocks.slice(0, 200)) {
    const tag = (name: string) => {
      const m = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(block);
      return m ? m[1]!.trim() : '';
    };
    const atomLink = /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i.exec(block)?.[1] ?? /<link\b[^>]*href=["']([^"']+)["']/i.exec(block)?.[1] ?? null;
    const rssLink = cleanUntrusted(tag('link'), 2000);
    out.push({
      title: tag('title'),
      link: rssLink && /^https?:/i.test(rssLink) ? rssLink : atomLink,
      publishedAt: tag('pubDate') || tag('published') || tag('updated') || tag('dc:date') || null,
      summary: tag('description') || tag('summary') || tag('content') || '',
    });
  }
  return out;
}

export async function collectFeeds(providerId: string, feeds: ResearchFeed[], ctx: CollectContext): Promise<CollectResult> {
  const r: CollectResult = { providerId, items: [], queries: 0, errors: [], durationMs: 0 };
  const since = ctx.now.getTime() - ctx.days * 86400_000;
  for (const feed of feeds) {
    const started = Date.now();
    r.queries++;
    try {
      const res = await safeFetch(feed.url, { fetchImpl: ctx.fetchImpl, resolve: ctx.resolve, accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml', timeoutMs: 20_000 });
      if (res.status === 401 || res.status === 403) throw new Error(`HTTP ${res.status} (access restricted; feed not used)`);
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      let n = 0;
      for (const e of parseFeed(res.body)) {
        if (!e.link || n >= ctx.maxItemsPerQuery) continue;
        const publishedAt = toUtc(e.publishedAt, ctx.now);
        if (publishedAt && new Date(publishedAt).getTime() < since) continue;
        n++;
        r.items.push({
          providerId,
          originId: `rss:${sha256Hex(e.link).slice(0, 24)}`,
          url: e.link,
          title: cleanUntrusted(e.title, 500),
          summary: cleanUntrusted(e.summary, 1500),
          publisher: feed.publisher,
          publishedAt,
          counters: {},
          area: feed.area,
          topicId: null,
          topicLabel: feed.topic,
          credibilityHint: feed.credibility,
        });
      }
    } catch (e) {
      r.errors.push(`${feed.publisher}: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
    }
    r.durationMs += Date.now() - started;
  }
  return r;
}

// ── arXiv ───────────────────────────────────────────────────────────────────

export async function collectArxiv(providerId: string, topics: ResearchTopic[], ctx: CollectContext): Promise<CollectResult> {
  const r: CollectResult = { providerId, items: [], queries: 0, errors: [], durationMs: 0 };
  const since = ctx.now.getTime() - ctx.days * 86400_000;
  const sleep = ctx.sleep ?? sleepDefault;
  for (const [i, topic] of topics.entries()) {
    if (i > 0) await sleep(3100); // arXiv asks for at most one request every 3 seconds.
    const started = Date.now();
    r.queries++;
    const q = topic.query.replace(/["()]/g, ' ').trim().split(/\s+/).slice(0, 8).map((w) => `all:${encodeURIComponent(w)}`).join('+AND+');
    const url = `https://export.arxiv.org/api/query?search_query=${q}&sortBy=submittedDate&sortOrder=descending&max_results=${Math.min(ctx.maxItemsPerQuery, 50)}`;
    try {
      const res = await safeFetch(url, { fetchImpl: ctx.fetchImpl, resolve: ctx.resolve, accept: 'application/atom+xml', timeoutMs: 30_000 });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      for (const e of parseFeed(res.body)) {
        const publishedAt = toUtc(e.publishedAt, ctx.now);
        if (!e.link || (publishedAt && new Date(publishedAt).getTime() < since)) continue;
        const link = e.link.replace(/^http:/, 'https:');
        r.items.push({
          providerId,
          originId: `arxiv:${link.split('/abs/')[1] ?? sha256Hex(link).slice(0, 24)}`,
          url: link,
          title: cleanUntrusted(e.title, 500),
          summary: cleanUntrusted(e.summary, 1500),
          publisher: 'arXiv',
          publishedAt,
          counters: {},
          area: topic.area,
          topicId: topic.topicId,
          topicLabel: topic.label,
          credibilityHint: 'research',
        });
      }
    } catch (e) {
      r.errors.push(`${topic.topicId}: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
    }
    r.durationMs += Date.now() - started;
  }
  return r;
}

// ── GitHub repository search ────────────────────────────────────────────────

interface GhRepo {
  full_name: string;
  html_url: string;
  description: string | null;
  license: { spdx_id: string | null } | null;
  pushed_at: string | null;
  created_at: string | null;
  archived: boolean;
  homepage: string | null;
  stargazers_count: number;
  forks_count: number;
  open_issues_count: number;
  fork: boolean;
}

export async function collectGithubRepos(providerId: string, topics: ResearchTopic[], ctx: CollectContext): Promise<CollectResult> {
  const r: CollectResult = { providerId, items: [], queries: 0, errors: [], durationMs: 0 };
  const sleep = ctx.sleep ?? sleepDefault;
  const pushedSince = new Date(ctx.now.getTime() - ctx.days * 86400_000).toISOString().slice(0, 10);
  for (const [i, topic] of topics.entries()) {
    if (i > 0) await sleep(7000); // Unauthenticated search allows 10 requests a minute.
    const started = Date.now();
    r.queries++;
    const q = encodeURIComponent(`${topic.query} pushed:>=${pushedSince} fork:false archived:false`);
    const url = `https://api.github.com/search/repositories?q=${q}&sort=updated&order=desc&per_page=${Math.min(ctx.maxItemsPerQuery, 30)}`;
    try {
      const res = await safeFetch(url, { fetchImpl: ctx.fetchImpl, resolve: ctx.resolve, accept: 'application/vnd.github+json', headers: { 'x-github-api-version': '2022-11-28' } });
      if (res.status === 403 || res.status === 429) throw new Error(`GitHub rate limit (HTTP ${res.status})`);
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const body = JSON.parse(res.body) as { items?: GhRepo[] };
      for (const repo of body.items ?? []) {
        if (!repo.html_url || repo.fork) continue;
        r.items.push({
          providerId,
          originId: `github:${repo.full_name.toLowerCase()}`,
          url: repo.html_url,
          title: cleanUntrusted(`${repo.full_name}: ${repo.description ?? 'no description'}`, 500),
          summary: cleanUntrusted(repo.description ?? '', 1500),
          publisher: 'GitHub',
          publishedAt: toUtc(repo.pushed_at, ctx.now),
          counters: { stars: repo.stargazers_count, forks: repo.forks_count, openIssues: repo.open_issues_count },
          area: 'open_source',
          topicId: topic.topicId,
          topicLabel: topic.label,
          credibilityHint: 'primary',
          repo: {
            fullName: repo.full_name,
            licence: repo.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION' ? repo.license.spdx_id : null,
            pushedAt: toUtc(repo.pushed_at, ctx.now),
            archived: repo.archived,
            homepage: repo.homepage || null,
            description: repo.description,
          },
        });
      }
    } catch (e) {
      r.errors.push(`${topic.topicId}: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
    }
    r.durationMs += Date.now() - started;
  }
  return r;
}
