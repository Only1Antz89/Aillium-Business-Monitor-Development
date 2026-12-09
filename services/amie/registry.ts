/**
 * Default AMIE provider registry. Each entry says how a source is reached,
 * what its terms allow, how long findings may be kept and whether it is on.
 *
 * Nothing here is business-specific: what to look for comes from the
 * tenant's research profile. A provider is enabled only when its terms allow
 * keeping a headline, link and short excerpt for internal business research,
 * and Antz approved it (8 Dec 2026, "use free official sources and news
 * feeds list"). Disabled entries say why, so the choice is visible in
 * Business Dev and can be revisited.
 */
import type { AmieProvider, ResearchArea } from '../../contracts/src/amie.js';

export type ProviderSeed = Omit<AmieProvider, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason' | 'entity'>;

const APPROVAL = 'Antz, 8 Dec 2026 23:18 UK (free official sources and news feeds)';
const never = { status: 'never_run' as const, lastSuccessAt: null, lastAttemptAt: null, lastError: null, consecutiveFailures: 0 };
const off = { ...never, status: 'disabled' as const };

function l30(lane: string, name: string, areas: ResearchArea[], o: Partial<ProviderSeed>): ProviderSeed {
  return {
    providerId: `l30-${lane}`,
    name: `${name} (via Last30Days)`,
    engine: 'last30days',
    target: lane,
    accessMethod: 'Last30Days v4.9.0 headless, keyless lane, local scoring only',
    credibility: 'community',
    commercialUse: 'unknown',
    termsUrl: null,
    attribution: null,
    retentionDays: 400,
    trainingAllowed: false,
    apiLimits: { requestsPerRun: 20, minSecondsBetweenRuns: 3600 },
    pricing: { model: 'free', note: 'No key, no charge' },
    credentialsRef: null,
    areas,
    enabled: false,
    disabledReason: null,
    approvedBy: null,
    health: off,
    ...o,
  };
}

function rss(id: string, name: string, url: string, areas: ResearchArea[], o: Partial<ProviderSeed> = {}): ProviderSeed {
  return {
    providerId: `rss-${id}`,
    name,
    engine: 'rss',
    target: url,
    accessMethod: 'Public RSS/Atom feed: headline, link and a short excerpt only',
    credibility: 'established_publication',
    commercialUse: 'permitted_with_attribution',
    termsUrl: null,
    attribution: name,
    retentionDays: 400,
    trainingAllowed: false,
    apiLimits: { requestsPerRun: 1, minSecondsBetweenRuns: 3600 },
    pricing: { model: 'free', note: 'Public feed, no charge' },
    credentialsRef: null,
    areas,
    enabled: true,
    disabledReason: null,
    approvedBy: APPROVAL,
    health: never,
    ...o,
  };
}

export const DEFAULT_PROVIDERS: ProviderSeed[] = [
  // ── Last30Days lanes ──
  l30('hackernews', 'Hacker News', ['technology', 'open_source', 'market', 'competitor', 'marketing', 'risk'], {
    enabled: true,
    commercialUse: 'permitted_with_attribution',
    termsUrl: 'https://github.com/HackerNews/API',
    attribution: 'Hacker News',
    approvedBy: APPROVAL,
    health: never,
  }),
  l30('github', 'GitHub', ['open_source', 'technology', 'competitor'], {
    enabled: true,
    credibility: 'primary',
    commercialUse: 'permitted_with_attribution',
    termsUrl: 'https://docs.github.com/en/site-policy/github-terms/github-terms-of-service',
    attribution: 'GitHub (each repository under its own licence)',
    approvedBy: APPROVAL,
    health: never,
  }),
  l30('reddit', 'Reddit', ['market', 'marketing', 'competitor'], { disabledReason: "Reddit's Data API terms need a separate agreement for commercial use." }),
  l30('youtube', 'YouTube', ['market', 'marketing'], { disabledReason: "YouTube's terms do not allow downloading through yt-dlp." }),
  l30('x', 'X (Twitter)', ['market', 'marketing', 'competitor'], { disabledReason: 'Needs a paid API key.', pricing: { model: 'paid', note: 'X API is paid' } }),
  l30('arxiv', 'arXiv', ['technology'], { disabledReason: 'The lane installs an extra command-line tool at run time; a direct arXiv provider is planned instead.' }),
  l30('techmeme', 'Techmeme', ['technology', 'market'], { disabledReason: 'The lane installs an extra command-line tool at run time, and reuse terms are not published.' }),
  l30('polymarket', 'Polymarket', ['market'], { disabledReason: 'Prediction-market odds are not business evidence for this use.' }),
  l30('bluesky', 'Bluesky', ['marketing', 'market'], { disabledReason: 'Needs an account app password; not approved.' }),
  l30('tiktok', 'TikTok and Instagram', ['marketing'], { disabledReason: 'Needs a paid ScrapeCreators key or yt-dlp; terms do not allow it.' }),
  l30('brave', 'Brave Search', ['market', 'competitor'], { disabledReason: 'Needs an API key; the free tier is not licensed for this use.', pricing: { model: 'free_tier', note: '2,000 queries a month free with a key' } }),

  // ── Official and public-sector sources ──
  {
    providerId: 'nvd',
    name: 'NIST National Vulnerability Database',
    engine: 'nvd',
    target: 'https://services.nvd.nist.gov/rest/json/cves/2.0',
    accessMethod: 'Public REST API, no key (5 requests per 30 seconds)',
    credibility: 'official',
    commercialUse: 'permitted_with_attribution',
    termsUrl: 'https://nvd.nist.gov/developers/terms-of-use',
    attribution: 'This product uses the NVD API but is not endorsed or certified by the NVD.',
    retentionDays: null,
    trainingAllowed: false,
    apiLimits: { requestsPerRun: 15, minSecondsBetweenRuns: 3600 },
    pricing: { model: 'free', note: 'Public API, no charge' },
    credentialsRef: null,
    areas: ['risk', 'technology'],
    enabled: true,
    disabledReason: null,
    approvedBy: APPROVAL,
    health: never,
  },
  rss('ncsc', 'NCSC news', 'https://www.ncsc.gov.uk/api/1/services/v1/all-rss-feed.xml', ['risk'], { credibility: 'official', attribution: 'National Cyber Security Centre (Open Government Licence)', commercialUse: 'permitted_with_attribution' }),
  rss('govuk-ai', 'GOV.UK: artificial intelligence', 'https://www.gov.uk/search/news-and-communications.atom?keywords=artificial+intelligence', ['risk', 'market'], { credibility: 'official', attribution: 'GOV.UK (Open Government Licence v3.0)' }),
  rss('govuk-smallbusiness', 'GOV.UK: small business', 'https://www.gov.uk/search/news-and-communications.atom?keywords=small+business', ['market', 'risk'], { credibility: 'official', attribution: 'GOV.UK (Open Government Licence v3.0)' }),
  rss('ico', 'ICO news', 'https://ico.org.uk/rss/news', ['risk'], { credibility: 'official', attribution: "Information Commissioner's Office (Open Government Licence)", enabled: false, disabledReason: 'Feed address returned 404 on 9 Dec 2026; needs a current address before it is switched back on.' }),

  // ── News (approved feed list) ──
  rss('bbc-tech', 'BBC News Technology', 'https://feeds.bbci.co.uk/news/technology/rss.xml', ['technology', 'market']),
  rss('guardian-tech', 'The Guardian Technology', 'https://www.theguardian.com/uk/technology/rss', ['technology', 'market']),
  rss('uktn', 'UKTN (UK Tech News)', 'https://www.uktech.news/feed', ['market', 'competitor']),
  rss('sifted', 'Sifted', 'https://sifted.eu/feed', ['market', 'competitor']),
  rss('computerweekly', 'Computer Weekly', 'https://www.computerweekly.com/rss/All-Computer-Weekly-content.xml', ['technology', 'risk']),
  rss('techcrunch-ai', 'TechCrunch AI', 'https://techcrunch.com/category/artificial-intelligence/feed/', ['technology', 'competitor']),
  rss('register-ai', 'The Register AI/ML', 'https://www.theregister.com/software/ai_ml/headlines.atom', ['technology', 'risk']),
  rss('fsb', 'Federation of Small Businesses', 'https://www.fsb.org.uk/rss', ['market'], { enabled: false, disabledReason: 'Feed address returned 404 on 9 Dec 2026; needs a current address before it is switched back on.' }),

  // ── Official announcements and changelogs (primary sources) ──
  rss('ms365-blog', 'Microsoft 365 blog', 'https://www.microsoft.com/en-us/microsoft-365/blog/feed/', ['competitor'], { credibility: 'primary' }),
  rss('workspace-updates', 'Google Workspace updates', 'https://feeds.feedburner.com/GoogleAppsUpdates', ['competitor'], { credibility: 'primary' }),
  rss('notion-releases', 'Notion releases', 'https://www.notion.com/releases/rss.xml', ['competitor'], { credibility: 'primary' }),
  rss('clickup-blog', 'ClickUp blog', 'https://clickup.com/blog/feed/', ['competitor'], { credibility: 'primary', enabled: false, disabledReason: 'The feed came back empty on 9 Dec 2026; needs a working address.' }),
  rss('zoho-blog', 'Zoho blog', 'https://www.zoho.com/blog/feed', ['competitor'], { credibility: 'primary', enabled: false, disabledReason: 'The site refused automated requests (403) on 9 Dec 2026.' }),
  rss('salesforce-news', 'Salesforce news', 'https://www.salesforce.com/news/feed/', ['competitor'], { credibility: 'primary' }),
  rss('openai-news', 'OpenAI news', 'https://openai.com/news/rss.xml', ['technology'], { credibility: 'primary' }),
  rss('google-ai', 'Google AI blog', 'https://blog.google/technology/ai/rss/', ['technology'], { credibility: 'primary' }),
  rss('huggingface', 'Hugging Face blog', 'https://huggingface.co/blog/feed.xml', ['technology', 'open_source'], { credibility: 'primary' }),
  rss('cisa-advisories', 'CISA cybersecurity advisories', 'https://www.cisa.gov/cybersecurity-advisories/all.xml', ['risk', 'technology'], { credibility: 'official', attribution: 'US Cybersecurity and Infrastructure Security Agency (public domain)' }),
  rss('gcp-release-notes', 'Google Cloud release notes', 'https://docs.cloud.google.com/feeds/gcp-release-notes.xml', ['technology'], { credibility: 'primary' }),
  rss('github-changelog', 'GitHub changelog', 'https://github.blog/changelog/feed/', ['technology'], { credibility: 'primary' }),
];

/** Hosts each provider may contact (redirects included). */
export function allowedHostsFor(p: Pick<AmieProvider, 'engine' | 'target'>): string[] {
  if (p.engine === 'last30days') return [];
  const host = new URL(p.target).hostname.replace(/^www\./, '');
  const extra: Record<string, string[]> = {
    'feeds.bbci.co.uk': ['bbc.co.uk', 'bbci.co.uk'],
    'feeds.feedburner.com': ['feedproxy.google.com'],
    'github.blog': ['blog.github.com'],
    'docs.cloud.google.com': ['cloud.google.com'],
    'notion.com': ['notion.so'],
  };
  return [host, ...(extra[host] ?? [])];
}
