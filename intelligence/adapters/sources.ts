/**
 * Per-source external intelligence adapters (Search Console, ONS, GOV.UK,
 * Bank of England, legislation.gov.uk, approved competitor public pages,
 * and offline fixture source).
 *
 * OWNER: Gemini
 */
import type { CompetitorRegistryEntry, ExternalEvidence, SourceRegistryEntry } from '../../contracts/src/entities.js';
import type { ImplementationRef } from '../../contracts/src/common.js';
import type { WorkerContext } from '../interfaces/index.js';
import { canonicalJson, deterministicId, sha256 } from '../../services/shared/hash.js';
import {
  canonicalizeUrl,
  isAllowedByRobots,
  isRestrictedOrLoginUrl,
  sanitizeUntrustedText,
  toUtcIsoOrNull,
  type HttpFetcher,
} from './http.js';

export type ExternalEvidenceDraft = Omit<
  ExternalEvidence,
  'tenantId' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'
>;

export interface SourceCollectionOutcome {
  evidence: ExternalEvidenceDraft[];
  ok: boolean;
  error: string | null;
}

export interface SourceAdapterContext {
  ctx: WorkerContext;
  source: SourceRegistryEntry;
  fetcher: HttpFetcher;
  implementation: ImplementationRef;
  remainingQuota: number;
  nowIso: string;
  retentionUntilIso: string;
}

async function persistSnapshotIfAllowed(
  ctx: WorkerContext,
  source: SourceRegistryEntry,
  key: string,
  payload: string | Buffer,
  contentType: string,
): Promise<{ contentUri: string | null; contentHash: string }> {
  const hash = sha256(payload);
  if (!source.retention.snapshotAllowed) {
    return { contentUri: null, contentHash: hash };
  }
  const put = await ctx.objects.put('snapshots', `${source.sourceId}/${key}`, payload, contentType);
  return { contentUri: put.uri, contentHash: put.sha256 };
}

function buildEvidence(
  source: SourceRegistryEntry,
  implementation: ImplementationRef,
  retrievedAt: string,
  retentionUntil: string,
  fields: {
    idSuffix: string;
    title: string;
    url: string | null;
    publishedAt: string | null;
    contentUri: string | null;
    contentHash: string | null;
    labels?: string[];
    summary?: string;
  },
): ExternalEvidenceDraft {
  const canonicalUrl = fields.url ? canonicalizeUrl(fields.url) : null;
  return {
    entity: 'external_evidence',
    id: deterministicId('ev', source.sourceId, fields.idSuffix),
    sourceId: source.sourceId,
    category: source.category,
    title: sanitizeUntrustedText(fields.title, 480) || `${source.publisher} update`,
    url: canonicalUrl,
    publishedAt: toUtcIsoOrNull(fields.publishedAt),
    retrievedAt,
    contentUri: fields.contentUri,
    contentHash: fields.contentHash,
    untrusted: true,
    licence: source.licensing.terms.slice(0, 300),
    retentionUntil,
    classification: fields.summary
      ? {
          labels: (fields.labels ?? []).slice(0, 20),
          relevance: 0.5,
          summary: sanitizeUntrustedText(fields.summary, 1900),
        }
      : null,
    implementation,
  };
}

function hostsFromUrls(...urls: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const raw of urls) {
    if (!raw) continue;
    try {
      const host = new URL(raw).hostname.toLowerCase();
      if (host && !out.includes(host)) out.push(host);
    } catch {
      // Ignore invalid URL
    }
  }
  return out;
}

/** Google Search Console adapter (uses approved secret `abmd-gsc-oauth-client`). */
async function collectGoogleSearchConsole(input: SourceAdapterContext): Promise<SourceCollectionOutcome> {
  const { ctx, source, fetcher, implementation, nowIso, retentionUntilIso } = input;
  if (!source.authSecretRef) {
    return { evidence: [], ok: false, error: 'Google Search Console requires authSecretRef' };
  }
  const secretRaw = await ctx.secrets.get(source.authSecretRef);
  let token: string;
  let siteUrl: string;
  try {
    const parsed = JSON.parse(secretRaw) as { accessToken?: string; access_token?: string; siteUrl?: string };
    token = parsed.accessToken ?? parsed.access_token ?? '';
    siteUrl = parsed.siteUrl ?? '';
  } catch {
    token = secretRaw.trim();
    siteUrl = String(ctx.job.params.gscSiteUrl ?? '');
  }
  if (!token) return { evidence: [], ok: false, error: 'Missing Search Console access token in secret' };
  if (!siteUrl) {
    const profile = await ctx.records.latest<{ brand?: { status: string; value?: { websites?: string[] } | null } }>(
      'business_profiles',
      ctx.job.tenantId,
    );
    siteUrl = profile?.brand?.status === 'configured' ? (profile.brand.value?.websites?.[0] ?? '') : '';
  }
  if (!siteUrl) return { evidence: [], ok: false, error: 'No verified website configured for Search Console' };

  const base = (source.endpoint ?? 'https://searchconsole.googleapis.com/').replace(/\/+$/, '');
  const apiUrl = `${base}/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
  const endDate = ctx.job.dataCutoffAt.slice(0, 10);
  const startDate = new Date(new Date(ctx.job.dataCutoffAt).getTime() - 28 * 86_400_000).toISOString().slice(0, 10);
  const res = await fetcher(apiUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ startDate, endDate, dimensions: ['query', 'date'], rowLimit: 100 }),
    signal: ctx.signal,
    allowedHosts: hostsFromUrls(apiUrl),
  });
  if (!res.ok) {
    return { evidence: [], ok: false, error: `Search Console HTTP ${res.status}` };
  }
  const body = await res.text();
  const parsed = JSON.parse(body) as {
    rows?: Array<{ keys?: string[]; clicks?: number; impressions?: number; ctr?: number; position?: number }>;
  };
  const rows = parsed.rows ?? [];
  const totalImpressions = rows.reduce((sum, r) => sum + (r.impressions ?? 0), 0);
  const totalClicks = rows.reduce((sum, r) => sum + (r.clicks ?? 0), 0);
  const weightedPos = totalImpressions > 0
    ? rows.reduce((sum, r) => sum + (r.position ?? 0) * (r.impressions ?? 0), 0) / totalImpressions
    : null;

  const summaryPayload = canonicalJson({
    source: 'google_search_console',
    siteUrl,
    startDate,
    endDate,
    totalImpressions,
    totalClicks,
    averagePosition: weightedPos === null ? null : Number(weightedPos.toFixed(2)),
    rows: rows.slice(0, 100),
  });
  const snap = await persistSnapshotIfAllowed(ctx, source, `${ctx.job.periodKey.replace(':', '-')}-${ctx.job.jobId}.json`, summaryPayload, 'application/json');
  const posText = weightedPos === null ? 'n/a' : weightedPos.toFixed(1);
  return {
    evidence: [
      buildEvidence(source, implementation, nowIso, retentionUntilIso, {
        idSuffix: `${ctx.job.periodKey}:${siteUrl}`,
        title: `Search Console summary (${startDate} to ${endDate}): ${totalImpressions} impressions, ${totalClicks} clicks`,
        url: siteUrl,
        publishedAt: `${endDate}T00:00:00.000Z`,
        contentUri: snap.contentUri,
        contentHash: snap.contentHash,
        labels: ['search_console', 'brand_visibility'],
        summary: `Impressions: ${totalImpressions}; Clicks: ${totalClicks}; Avg position: ${posText}; Queries: ${rows.length}.`,
      }),
    ],
    ok: true,
    error: null,
  };
}

/** Office for National Statistics (ONS) API adapter (OGL v3.0). */
async function collectOns(input: SourceAdapterContext): Promise<SourceCollectionOutcome> {
  const { ctx, source, fetcher, implementation, nowIso, retentionUntilIso, remainingQuota } = input;
  const base = (source.endpoint ?? 'https://api.beta.ons.gov.uk/v1').replace(/\/+$/, '');
  const url = base.endsWith('/datasets') ? base : `${base}/datasets?limit=20`;
  const res = await fetcher(url, { signal: ctx.signal, allowedHosts: hostsFromUrls(url) });
  if (!res.ok) return { evidence: [], ok: false, error: `ONS API HTTP ${res.status}` };
  const raw = await res.text();
  const parsed = JSON.parse(raw) as {
    items?: Array<{ id?: string; title?: string; description?: string; links?: { self?: { href?: string }; latest_version?: { href?: string } }; next_release?: string }>;
  };
  const items = (parsed.items ?? []).slice(0, Math.min(20, remainingQuota));
  const snap = await persistSnapshotIfAllowed(ctx, source, `${ctx.job.periodKey.replace(':', '-')}-datasets.json`, raw, 'application/json');
  const evidence = items.map((item, idx) =>
    buildEvidence(source, implementation, nowIso, retentionUntilIso, {
      idSuffix: item.id ?? `ons-${idx}`,
      title: item.title ?? `ONS dataset ${item.id ?? idx}`,
      url: item.links?.latest_version?.href ?? item.links?.self?.href ?? `${base}/datasets/${item.id ?? ''}`,
      publishedAt: toUtcIsoOrNull(item.next_release ?? null),
      contentUri: snap.contentUri,
      contentHash: sha256(canonicalJson(item)),
      labels: ['official_statistics', 'ons', 'ogl_v3'],
      summary: item.description ?? item.title ?? 'ONS official statistics dataset.',
    }),
  );
  return { evidence, ok: true, error: null };
}

/** GOV.UK Search API adapter (OGL v3.0). */
async function collectGovUk(input: SourceAdapterContext): Promise<SourceCollectionOutcome> {
  const { ctx, source, fetcher, implementation, nowIso, retentionUntilIso, remainingQuota } = input;
  const endpoint = source.endpoint ?? 'https://www.gov.uk/api/search.json';
  const url = endpoint.includes('?') ? endpoint : `${endpoint}?q=artificial+intelligence+business&count=15&order=-public_timestamp`;
  const res = await fetcher(url, { signal: ctx.signal, allowedHosts: hostsFromUrls(url) });
  if (!res.ok) return { evidence: [], ok: false, error: `GOV.UK API HTTP ${res.status}` };
  const raw = await res.text();
  const parsed = JSON.parse(raw) as {
    results?: Array<{ title?: string; description?: string; link?: string; public_timestamp?: string; content_id?: string; organising_department?: string }>;
  };
  const results = (parsed.results ?? []).slice(0, Math.min(25, remainingQuota));
  const snap = await persistSnapshotIfAllowed(ctx, source, `${ctx.job.periodKey.replace(':', '-')}-search.json`, raw, 'application/json');
  const evidence = results.map((item, idx) => {
    const fullUrl = item.link?.startsWith('http') ? item.link : item.link ? `https://www.gov.uk${item.link}` : null;
    return buildEvidence(source, implementation, nowIso, retentionUntilIso, {
      idSuffix: item.content_id ?? item.link ?? `govuk-${idx}`,
      title: item.title ?? 'GOV.UK publication',
      url: fullUrl,
      publishedAt: toUtcIsoOrNull(item.public_timestamp),
      contentUri: snap.contentUri,
      contentHash: sha256(canonicalJson(item)),
      labels: ['government_publication', 'gov_uk', 'ogl_v3'],
      summary: item.description ?? item.title ?? 'GOV.UK official publication.',
    });
  });
  return { evidence, ok: true, error: null };
}

/** Parse simple Atom/RSS XML items cleanly without external XML libraries. */
function parseFeedEntries(xml: string): Array<{ id: string; title: string; link: string | null; publishedAt: string | null; summary: string }> {
  const entries: Array<{ id: string; title: string; link: string | null; publishedAt: string | null; summary: string }> = [];
  const itemMatches = xml.match(/<(entry|item)\b[\s\S]*?<\/\1>/gi) ?? [];
  for (const [idx, block] of itemMatches.entries()) {
    const tag = (name: string) => {
      const m = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(block);
      return m ? m[1]!.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '';
    };
    const atomLink = /<link\b[^>]*href=["']([^"']+)["'][^>]*>/i.exec(block)?.[1] ?? null;
    const link = tag('link') || atomLink;
    const title = sanitizeUntrustedText(tag('title'), 400);
    const id = tag('id') || tag('guid') || link || `entry-${idx}`;
    const publishedAt = toUtcIsoOrNull(tag('updated') || tag('published') || tag('pubDate') || tag('dc:date'));
    const summary = sanitizeUntrustedText(tag('summary') || tag('description') || tag('content') || title, 1500);
    if (title || link) {
      entries.push({ id, title: title || 'Feed entry', link: link || null, publishedAt, summary });
    }
  }
  return entries;
}

/** Bank of England feed/JSON adapter. */
async function collectBankOfEngland(input: SourceAdapterContext): Promise<SourceCollectionOutcome> {
  const { ctx, source, fetcher, implementation, nowIso, retentionUntilIso, remainingQuota } = input;
  const url = source.endpoint ?? 'https://www.bankofengland.co.uk/rss/publications';
  const res = await fetcher(url, { signal: ctx.signal, allowedHosts: hostsFromUrls(url) });
  if (!res.ok) return { evidence: [], ok: false, error: `Bank of England HTTP ${res.status}` };
  const raw = await res.text();
  const snap = await persistSnapshotIfAllowed(ctx, source, `${ctx.job.periodKey.replace(':', '-')}-boe.txt`, raw, res.headers['content-type'] ?? 'application/xml');

  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const json = JSON.parse(trimmed) as { items?: Array<{ id?: string; title?: string; url?: string; publishedAt?: string; summary?: string }> };
    const items = (json.items ?? []).slice(0, Math.min(20, remainingQuota));
    return {
      evidence: items.map((item, i) =>
        buildEvidence(source, implementation, nowIso, retentionUntilIso, {
          idSuffix: item.id ?? `boe-${i}`,
          title: item.title ?? 'Bank of England release',
          url: item.url ?? url,
          publishedAt: item.publishedAt ?? null,
          contentUri: snap.contentUri,
          contentHash: sha256(canonicalJson(item)),
          labels: ['central_bank', 'bank_of_england', 'monetary_policy'],
          summary: item.summary ?? item.title ?? 'Bank of England publication.',
        }),
      ),
      ok: true,
      error: null,
    };
  }

  const entries = parseFeedEntries(raw).slice(0, Math.min(20, remainingQuota));
  return {
    evidence: entries.map((entry) =>
      buildEvidence(source, implementation, nowIso, retentionUntilIso, {
        idSuffix: entry.id,
        title: entry.title,
        url: entry.link ?? url,
        publishedAt: entry.publishedAt,
        contentUri: snap.contentUri,
        contentHash: sha256(canonicalJson(entry)),
        labels: ['central_bank', 'bank_of_england', 'monetary_policy'],
        summary: entry.summary,
      }),
    ),
    ok: true,
    error: null,
  };
}

/** UK Legislation Atom/JSON adapter (legislation.gov.uk). */
async function collectLegislation(input: SourceAdapterContext): Promise<SourceCollectionOutcome> {
  const { ctx, source, fetcher, implementation, nowIso, retentionUntilIso, remainingQuota } = input;
  const url = source.endpoint ?? 'https://www.legislation.gov.uk/new/data.feed';
  const res = await fetcher(url, { signal: ctx.signal, allowedHosts: hostsFromUrls(url) });
  if (!res.ok) return { evidence: [], ok: false, error: `Legislation feed HTTP ${res.status}` };
  const raw = await res.text();
  const snap = await persistSnapshotIfAllowed(ctx, source, `${ctx.job.periodKey.replace(':', '-')}-legislation.xml`, raw, res.headers['content-type'] ?? 'application/atom+xml');

  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    const json = JSON.parse(trimmed) as { items?: Array<{ id?: string; title?: string; url?: string; publishedAt?: string; summary?: string }> };
    const items = (json.items ?? []).slice(0, Math.min(20, remainingQuota));
    return {
      evidence: items.map((item, i) =>
        buildEvidence(source, implementation, nowIso, retentionUntilIso, {
          idSuffix: item.id ?? `leg-${i}`,
          title: item.title ?? 'UK Legislation update',
          url: item.url ?? url,
          publishedAt: item.publishedAt ?? null,
          contentUri: snap.contentUri,
          contentHash: sha256(canonicalJson(item)),
          labels: ['legislation_feed', 'regulatory', 'uk_law'],
          summary: item.summary ?? item.title ?? 'UK legislation update.',
        }),
      ),
      ok: true,
      error: null,
    };
  }

  const entries = parseFeedEntries(raw).slice(0, Math.min(20, remainingQuota));
  return {
    evidence: entries.map((entry) =>
      buildEvidence(source, implementation, nowIso, retentionUntilIso, {
        idSuffix: entry.id,
        title: entry.title,
        url: entry.link ?? url,
        publishedAt: entry.publishedAt,
        contentUri: snap.contentUri,
        contentHash: sha256(canonicalJson(entry)),
        labels: ['legislation_feed', 'regulatory', 'uk_law'],
        summary: entry.summary,
      }),
    ),
    ok: true,
    error: null,
  };
}

/**
 * Approved public competitor pages adapter.
 * Respects `competitor_registry` (`watching` + `approvedSourceIds`), refuses
 * login/restricted URLs, and verifies `robots.txt` before fetching page content.
 */
async function collectCompetitorPublic(input: SourceAdapterContext): Promise<SourceCollectionOutcome> {
  const { ctx, source, fetcher, implementation, nowIso, retentionUntilIso, remainingQuota } = input;
  const competitors = (await ctx.records.list<CompetitorRegistryEntry>('competitor_registry', {
    where: { status: 'watching' },
    limit: 200,
  })).items;

  const approved = competitors.filter(
    (c) => c.website && c.approvedSourceIds.includes(source.sourceId),
  );
  if (!approved.length) {
    return { evidence: [], ok: true, error: null };
  }

  const evidence: ExternalEvidenceDraft[] = [];
  const errors: string[] = [];
  let callsUsed = 0;

  for (const comp of approved) {
    if (ctx.signal.aborted) break;
    if (callsUsed + 2 > remainingQuota) {
      errors.push(`${comp.competitorId}: daily quota reached`);
      break;
    }
    const rawWebsite = comp.website!;
    if (isRestrictedOrLoginUrl(rawWebsite)) {
      errors.push(`${comp.competitorId}: refused login or restricted URL`);
      continue;
    }
    const targetUrl = canonicalizeUrl(rawWebsite);
    if (!targetUrl) {
      errors.push(`${comp.competitorId}: invalid URL`);
      continue;
    }

    const parsedUrl = new URL(targetUrl);
    const allowedHosts = hostsFromUrls(targetUrl);
    const robotsUrl = `${parsedUrl.origin}/robots.txt`;
    callsUsed += 1;
    let robotsAllowed = true;
    try {
      const robotsRes = await fetcher(robotsUrl, { signal: ctx.signal, allowedHosts });
      if (robotsRes.ok) {
        const robotsBody = await robotsRes.text();
        robotsAllowed = isAllowedByRobots(robotsBody, parsedUrl.pathname + parsedUrl.search);
      }
    } catch {
      // Unreachable robots.txt: fail closed for competitor pages if configured, or proceed cautiously.
      robotsAllowed = false;
    }

    if (!robotsAllowed) {
      errors.push(`${comp.competitorId}: disallowed by robots.txt`);
      continue;
    }

    callsUsed += 1;
    const pageRes = await fetcher(targetUrl, { signal: ctx.signal, allowedHosts });
    if (pageRes.status === 401 || pageRes.status === 403) {
      errors.push(`${comp.competitorId}: authentication/access restricted (HTTP ${pageRes.status})`);
      continue;
    }
    if (!pageRes.ok) {
      errors.push(`${comp.competitorId}: HTTP ${pageRes.status}`);
      continue;
    }
    const html = await pageRes.text();
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const pageTitle = sanitizeUntrustedText(titleMatch?.[1] ?? comp.name, 200);
    const excerpt = sanitizeUntrustedText(html, 1200);
    const snap = await persistSnapshotIfAllowed(
      ctx,
      source,
      `${comp.competitorId}-${ctx.job.periodKey.replace(':', '-')}.html`,
      html,
      pageRes.headers['content-type'] ?? 'text/html',
    );
    evidence.push(
      buildEvidence(source, implementation, nowIso, retentionUntilIso, {
        idSuffix: `${comp.competitorId}:${targetUrl}:${snap.contentHash.slice(0, 12)}`,
        title: `${comp.name}: ${pageTitle}`,
        url: targetUrl,
        publishedAt: null,
        contentUri: snap.contentUri,
        contentHash: snap.contentHash,
        labels: ['competitor_public', comp.competitorId],
        summary: excerpt || `Public page retrieved for ${comp.name}.`,
      }),
    );
  }

  return {
    evidence,
    ok: evidence.length > 0 || errors.length === 0,
    error: errors.length ? errors.join('; ').slice(0, 900) : null,
  };
}

/** Offline fixture adapter (used only in local, test, gcp-dev when fixture_source is active). */
async function collectFixtureSource(input: SourceAdapterContext): Promise<SourceCollectionOutcome> {
  const { ctx, source, implementation, nowIso, retentionUntilIso } = input;
  const body = canonicalJson({
    fixture: true,
    sourceId: source.sourceId,
    periodKey: ctx.job.periodKey,
    dataCutoffAt: ctx.job.dataCutoffAt,
    note: 'Labelled offline fixture external evidence. Not live market data.',
  });
  const snap = await persistSnapshotIfAllowed(
    ctx,
    source,
    `${ctx.job.periodKey.replace(':', '-')}-${ctx.job.jobId}.json`,
    body,
    'application/json',
  );
  return {
    evidence: [
      buildEvidence(source, implementation, nowIso, retentionUntilIso, {
        idSuffix: `${ctx.job.jobId}:fixture`,
        title: '[FIXTURE] UK B2B AI adoption outlook update',
        url: null,
        publishedAt: ctx.job.dataCutoffAt,
        contentUri: snap.contentUri,
        contentHash: snap.contentHash,
        labels: ['fixture', 'industry', 'uk_b2b_ai'],
        summary: '[FIXTURE] Synthetic industry update for offline pipeline testing. Not real intelligence.',
      }),
    ],
    ok: true,
    error: null,
  };
}

export async function collectFromSource(input: SourceAdapterContext): Promise<SourceCollectionOutcome> {
  switch (input.source.sourceId) {
    case 'google_search_console':
      return collectGoogleSearchConsole(input);
    case 'ons':
      return collectOns(input);
    case 'gov_uk_publications':
      return collectGovUk(input);
    case 'bank_of_england':
      return collectBankOfEngland(input);
    case 'legislation_feeds':
      return collectLegislation(input);
    case 'competitor_public':
      return collectCompetitorPublic(input);
    case 'fixture_source':
      return collectFixtureSource(input);
    default:
      return {
        evidence: [],
        ok: false,
        error: `Source ${input.source.sourceId} (${input.source.category}) has no connected feed yet`,
      };
  }
}
