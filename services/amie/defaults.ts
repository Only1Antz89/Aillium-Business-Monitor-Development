/**
 * AMIE defaults: the provider registry and the first research profile.
 *
 * The engine itself is generic. Business-specific choices live in research
 * profiles (data, editable by an admin). The IntAillium profile below is only
 * the seed written when IntAillium has no profile yet.
 */
import type { ResearchFeed, ResearchProfile, ResearchProvider, ResearchTopic } from '../../contracts/src/amie.js';

export const LAST30DAYS_PIN = { repository: 'https://github.com/mvanhorn/last30days-skill', commit: '7b4eb89f74979945734c6c8601ef25f78e5ce476' };

type ProviderSeed = Omit<ResearchProvider, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason' | 'entity' | 'health' | 'lastAttemptAt' | 'lastSuccessAt' | 'lastError'>;

const P = (s: ProviderSeed): ProviderSeed => s;
const off = { enabled: false } as const;

/** Every provider AMIE knows about, enabled or not, with the reason. */
export const DEFAULT_PROVIDERS: ProviderSeed[] = [
  P({ providerId: 'l30_hackernews', engine: 'last30days', name: 'Hacker News (via Last30Days)', areas: ['technology', 'open_source', 'market', 'competitor', 'risk'], availability: 'available', accessMethod: 'Last30Days keyless HN Algolia search', commercialUse: 'permitted_with_attribution', usageNote: 'Public API. Titles, links and short excerpts only; link back to the item.', attribution: 'Hacker News (news.ycombinator.com)', retention: { days: 400, excerptOnly: true }, apiLimits: 'Polite use; one query per topic per day', pricing: { model: 'free', note: 'No key' }, credentials: { required: false, secretRef: null }, enabled: true, disabledReason: null, pinned: LAST30DAYS_PIN }),
  P({ providerId: 'l30_github', engine: 'last30days', name: 'GitHub issues, PRs and releases (via Last30Days)', areas: ['technology', 'open_source', 'competitor'], availability: 'available', accessMethod: 'Last30Days keyless GitHub REST search', commercialUse: 'permitted_with_attribution', usageNote: 'Public repository metadata under the GitHub Terms; no code is downloaded or run.', attribution: 'GitHub', retention: { days: 400, excerptOnly: true }, apiLimits: 'Unauthenticated: 10 searches a minute', pricing: { model: 'free', note: 'No key' }, credentials: { required: false, secretRef: null }, enabled: true, disabledReason: null, pinned: LAST30DAYS_PIN }),
  P({ providerId: 'github_repos', engine: 'github_repos', name: 'GitHub repository discovery', areas: ['open_source'], availability: 'available', accessMethod: 'GitHub REST repository search (direct)', commercialUse: 'permitted_with_attribution', usageNote: 'Public repository metadata only. Discovered code is never installed or executed.', attribution: 'GitHub', retention: { days: 730, excerptOnly: true }, apiLimits: 'Unauthenticated: 10 searches a minute', pricing: { model: 'free', note: 'No key' }, credentials: { required: false, secretRef: null }, enabled: true, disabledReason: null, pinned: null }),
  P({ providerId: 'arxiv', engine: 'arxiv', name: 'arXiv', areas: ['technology'], availability: 'available', accessMethod: 'arXiv API (Atom), direct', commercialUse: 'permitted_with_attribution', usageNote: 'Metadata is CC0. Abstract excerpts with a link to the paper.', attribution: 'Thank you to arXiv for use of its open access interoperability.', retention: { days: 1095, excerptOnly: true }, apiLimits: 'One request every 3 seconds', pricing: { model: 'free', note: 'No key' }, credentials: { required: false, secretRef: null }, enabled: true, disabledReason: null, pinned: null }),
  P({ providerId: 'rss_official', engine: 'rss', name: 'Official and regulatory feeds', areas: ['risk', 'market'], availability: 'available', accessMethod: 'Approved RSS/Atom feeds (GOV.UK, NCSC, CISA)', commercialUse: 'permitted_with_attribution', usageNote: 'Open Government Licence v3.0 (UK) and US public-domain publications.', attribution: 'Publisher named on each item; contains public sector information licensed under the Open Government Licence v3.0', retention: { days: 1095, excerptOnly: false }, apiLimits: 'One fetch per feed per day', pricing: { model: 'free', note: 'No key' }, credentials: { required: false, secretRef: null }, enabled: true, disabledReason: null, pinned: null }),
  P({ providerId: 'rss_company', engine: 'rss', name: 'Company announcements and changelogs', areas: ['competitor', 'technology'], availability: 'available', accessMethod: 'Official company blog, release and changelog feeds', commercialUse: 'permitted_with_attribution', usageNote: 'Feeds published by the companies for syndication. Headline, link and a short excerpt; the original is linked.', attribution: 'Company named on each item', retention: { days: 730, excerptOnly: true }, apiLimits: 'One fetch per feed per day', pricing: { model: 'free', note: 'No key' }, credentials: { required: false, secretRef: null }, enabled: true, disabledReason: null, pinned: null }),
  P({ providerId: 'rss_media', engine: 'rss', name: 'Industry publications (headlines)', areas: ['market', 'marketing', 'technology', 'competitor'], availability: 'available', accessMethod: 'Publisher RSS feeds approved by Antz on 8 Dec 2026', commercialUse: 'unclear', usageNote: 'Publisher feeds; terms vary. Headline and link only, no article text. BBC feeds are excluded (personal, non-commercial terms).', attribution: 'Publisher named on each item', retention: { days: 400, excerptOnly: true }, apiLimits: 'One fetch per feed per day', pricing: { model: 'free', note: 'No key' }, credentials: { required: false, secretRef: null }, enabled: true, disabledReason: null, pinned: null }),
  // Last30Days sources not enabled, with reasons.
  P({ providerId: 'l30_reddit', engine: 'last30days', name: 'Reddit (via Last30Days)', areas: ['market', 'marketing'], availability: 'available', accessMethod: 'Keyless reddit.com search', commercialUse: 'restricted', usageNote: 'Reddit Data API terms restrict commercial use without an agreement.', attribution: 'Reddit', retention: { days: 30, excerptOnly: true }, apiLimits: 'About 1 request a second', pricing: { model: 'paid', note: 'Commercial access needs a Reddit agreement' }, credentials: { required: false, secretRef: null }, ...off, disabledReason: 'Commercial use not permitted without a Reddit data agreement', pinned: LAST30DAYS_PIN }),
  P({ providerId: 'l30_youtube', engine: 'last30days', name: 'YouTube and podcasts (via Last30Days)', areas: ['market', 'marketing'], availability: 'requires_tooling', accessMethod: 'yt-dlp', commercialUse: 'prohibited', usageNote: 'YouTube Terms forbid downloading or scraping outside the official API.', attribution: 'YouTube', retention: { days: 30, excerptOnly: true }, apiLimits: 'n/a', pricing: { model: 'free', note: 'Official API needs a key' }, credentials: { required: false, secretRef: null }, ...off, disabledReason: 'Access method not permitted by YouTube Terms', pinned: LAST30DAYS_PIN }),
  P({ providerId: 'l30_arxiv_cli', engine: 'last30days', name: 'arXiv / Techmeme / News RSS CLIs (via Last30Days)', areas: ['technology', 'market'], availability: 'requires_tooling', accessMethod: 'Third-party CLIs installed at run time with npx', commercialUse: 'unclear', usageNote: 'Installs unpinned third-party binaries at run time; replaced by the direct arXiv and RSS providers.', attribution: 'n/a', retention: { days: 30, excerptOnly: true }, apiLimits: 'n/a', pricing: { model: 'free', note: '' }, credentials: { required: false, secretRef: null }, ...off, disabledReason: 'Run-time installs of unpinned binaries are not allowed; direct providers cover arXiv and feeds', pinned: LAST30DAYS_PIN }),
  P({ providerId: 'l30_web_search', engine: 'last30days', name: 'Web search (Brave/Exa/Serper)', areas: ['market', 'competitor'], availability: 'requires_credentials', accessMethod: 'Search API key', commercialUse: 'unclear', usageNote: 'Needs an account and API key; Brave has a free tier with its own terms.', attribution: 'Provider', retention: { days: 30, excerptOnly: true }, apiLimits: 'Free tier limits', pricing: { model: 'free_tier', note: 'Account needed' }, credentials: { required: true, secretRef: null }, ...off, disabledReason: 'Needs an account and key: awaiting approval', pinned: LAST30DAYS_PIN }),
  P({ providerId: 'l30_social', engine: 'last30days', name: 'X, TikTok, Instagram, LinkedIn, Threads, Bluesky', areas: ['marketing', 'market'], availability: 'requires_credentials', accessMethod: 'Paid APIs, ScrapeCreators or browser cookies', commercialUse: 'restricted', usageNote: 'Paid keys, scraping services or logged-in cookies; terms restrict commercial reuse.', attribution: 'Platform', retention: { days: 30, excerptOnly: true }, apiLimits: 'Varies', pricing: { model: 'paid', note: 'Paid APIs or credits' }, credentials: { required: true, secretRef: null }, ...off, disabledReason: 'Paid, credentialed or cookie-based access; not approved', pinned: LAST30DAYS_PIN }),
  P({ providerId: 'l30_polymarket', engine: 'last30days', name: 'Polymarket (via Last30Days)', areas: ['market'], availability: 'not_relevant', accessMethod: 'Public API', commercialUse: 'unclear', usageNote: 'Prediction-market odds; not relevant to this business.', attribution: 'Polymarket', retention: { days: 30, excerptOnly: true }, apiLimits: 'n/a', pricing: { model: 'free', note: '' }, credentials: { required: false, secretRef: null }, ...off, disabledReason: 'Not relevant', pinned: LAST30DAYS_PIN }),
  P({ providerId: 'l30_patents', engine: 'last30days', name: 'US patents (via Last30Days)', areas: ['competitor', 'technology'], availability: 'available', accessMethod: 'USPTO Public Search', commercialUse: 'permitted_with_attribution', usageNote: 'Public patent records. Runs only for company-name topics and is slow; enable when competitor patent tracking is wanted.', attribution: 'USPTO', retention: { days: 1095, excerptOnly: true }, apiLimits: 'Polite use', pricing: { model: 'free', note: '' }, credentials: { required: false, secretRef: null }, ...off, disabledReason: 'Off until competitor patent tracking is wanted', pinned: LAST30DAYS_PIN }),
];

const T = (topicId: string, area: ResearchTopic['area'], query: string, label: string): ResearchTopic => ({ topicId, area, query, label });
const F = (url: string, publisher: string, area: ResearchFeed['area'], topic: string, credibility: ResearchFeed['credibility']): ResearchFeed => ({ url, publisher, area, topic, credibility });

type ProfileSeed = Omit<ResearchProfile, 'tenantId' | 'id' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason' | 'entity'>;

/** IntAillium's first research profile (Antz's AMIE brief, 8 Dec 2026). */
export const INTAILLIUM_PROFILE: ProfileSeed = {
  profileId: 'rp_default',
  name: 'IntAillium market intelligence',
  enabled: true,
  topics: [
    T('cmp_copilot', 'competitor', 'Microsoft Copilot business', 'Microsoft Copilot'),
    T('cmp_workspace', 'competitor', 'Google Workspace Gemini', 'Google Workspace'),
    T('cmp_notion', 'competitor', 'Notion AI', 'Notion'),
    T('cmp_clickup', 'competitor', 'ClickUp AI', 'ClickUp'),
    T('cmp_zoho', 'competitor', 'Zoho Zia AI', 'Zoho'),
    T('cmp_salesforce', 'competitor', 'Salesforce Agentforce', 'Salesforce'),
    T('cmp_ainative', 'competitor', 'AI-native business operating system startup', 'AI-native business platforms'),
    T('tech_agents', 'technology', 'autonomous AI agents', 'Autonomous agents'),
    T('tech_orchestration', 'technology', 'agent orchestration framework', 'Agent orchestration'),
    T('tech_memory', 'technology', 'LLM agent memory', 'AI memory systems'),
    T('tech_inference', 'technology', 'LLM inference cost pricing', 'Inference efficiency and pricing'),
    T('tech_models', 'technology', 'new open-weight model release', 'New AI models'),
    T('tech_automation', 'technology', 'business process automation AI', 'Business automation'),
    T('oss_agents', 'open_source', 'ai agent framework', 'Agent frameworks'),
    T('oss_workflow', 'open_source', 'workflow automation self-hosted', 'Workflow automation'),
    T('oss_rag', 'open_source', 'rag knowledge base', 'Knowledge and retrieval'),
    T('oss_local_llm', 'open_source', 'local llm inference server', 'Local inference'),
    T('mkt_smb_ai', 'market', 'small business AI adoption', 'SMB AI adoption'),
    T('mkt_frustration', 'market', 'small business software frustration', 'Software frustrations'),
    T('mkt_admin', 'market', 'small business admin automation', 'Admin automation demand'),
    T('mkt_positioning', 'marketing', 'AI assistant for small business marketing', 'AI positioning for SMBs'),
    T('risk_ai_security', 'risk', 'AI agent security vulnerability prompt injection', 'Agent security'),
    T('risk_api_changes', 'risk', 'API pricing change deprecation LLM', 'API and pricing changes'),
  ],
  competitors: [
    { name: 'Microsoft Copilot', aliases: ['Microsoft 365 Copilot', 'Copilot'], website: 'https://www.microsoft.com/microsoft-365/copilot', feeds: ['https://www.microsoft.com/en-us/microsoft-365/blog/feed/'] },
    { name: 'Google Workspace', aliases: ['Gemini for Workspace', 'Google Workspace'], website: 'https://workspace.google.com', feeds: ['https://feeds.feedburner.com/GoogleAppsUpdates'] },
    { name: 'Notion', aliases: ['Notion AI'], website: 'https://www.notion.com', feeds: ['https://www.notion.com/releases/rss.xml'] },
    { name: 'ClickUp', aliases: ['ClickUp Brain'], website: 'https://clickup.com', feeds: [] },
    { name: 'Zoho', aliases: ['Zoho Zia', 'Zoho One'], website: 'https://www.zoho.com', feeds: ['https://www.zoho.com/blog/feed'] },
    { name: 'Salesforce', aliases: ['Agentforce', 'Slack AI'], website: 'https://www.salesforce.com', feeds: ['https://www.salesforce.com/news/feed/'] },
  ],
  feeds: [
    F('https://www.gov.uk/search/news-and-communications.atom?keywords=artificial%20intelligence', 'GOV.UK', 'risk', 'UK AI policy', 'official'),
    F('https://www.gov.uk/search/news-and-communications.atom?keywords=small%20business', 'GOV.UK', 'market', 'UK small business', 'official'),
    F('https://www.ncsc.gov.uk/api/1/services/v1/all-rss-feed.xml', 'NCSC', 'risk', 'Cyber security (UK)', 'official'),
    F('https://www.cisa.gov/cybersecurity-advisories/all.xml', 'CISA', 'risk', 'Security advisories', 'official'),
    F('https://openai.com/news/rss.xml', 'OpenAI', 'technology', 'Model releases and pricing', 'primary'),
    F('https://blog.google/technology/ai/rss/', 'Google', 'technology', 'Model releases', 'primary'),
    F('https://blog.github.com/changelog/feed/', 'GitHub', 'technology', 'Developer platform changes', 'primary'),
    F('https://huggingface.co/blog/feed.xml', 'Hugging Face', 'technology', 'Open models', 'primary'),
    F('https://aws.amazon.com/about-aws/whats-new/recent/feed/', 'AWS', 'technology', 'Cloud and AI services', 'primary'),
    F('https://docs.cloud.google.com/feeds/gcp-release-notes.xml', 'Google Cloud', 'risk', 'Supplier changes (Google Cloud)', 'primary'),
    F('https://www.theregister.com/software/ai_ml/headlines.atom', 'The Register', 'technology', 'AI industry', 'established_media'),
    F('https://techcrunch.com/category/artificial-intelligence/feed/', 'TechCrunch', 'market', 'AI industry', 'established_media'),
    F('https://www.uktech.news/feed', 'UKTN', 'market', 'UK tech', 'established_media'),
    F('https://sifted.eu/feed', 'Sifted', 'market', 'European startups', 'established_media'),
    F('https://www.computerweekly.com/rss/All-Computer-Weekly-content.xml', 'Computer Weekly', 'technology', 'UK enterprise IT', 'established_media'),
    F('https://www.theguardian.com/uk/technology/rss', 'The Guardian', 'market', 'UK technology', 'established_media'),
  ],
  existingCapabilities: [
    'chat with AI agents', 'team messaging (Connect)', 'email (Mail)', 'video meetings (LiveKit)', 'calendar and meeting scheduling', 'co-work agent workspace',
    'AI agents per department', 'sales outreach and CRM', 'finance (FreeAgent)', 'workflow automation (n8n)', 'browser automation agent (OpenClaw)',
    'local LLM inference (Ollama)', 'company knowledge base', 'support guide and release notes', 'business monitor and KPIs', 'documents and office apps',
  ],
  dependencies: [
    'Node.js', 'NestJS', 'Prisma', 'PostgreSQL', 'React', 'Vite', 'nginx', 'Caddy', 'Docker', 'LiveKit', 'n8n', 'Ollama', 'OpenClaw', 'Chromium', 'Squid',
    'CoreDNS', 'jose', 'zod', 'Express', 'Google Cloud Run', 'BigQuery', 'Firestore', 'Vertex AI', 'Gemini', 'Claude', 'Lark', 'FreeAgent', 'Stripe',
  ],
  limits: { maxTopicsPerRun: 30, maxItemsPerQuery: 20, perQueryTimeoutSeconds: 150, dailyBudgetMinor: 0, monthlyBudgetMinor: 0 },
  retentionDays: 400,
  thresholds: { accept: 0.5, downrank: 0.3, alert: 0.62 },
  notifications: { alerts: true, maxAlertsPerDay: 3 },
};
