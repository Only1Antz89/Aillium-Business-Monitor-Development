# AMIE hand-off to Gemini (interface amie.v1)

Aillium Market Intelligence Engine. Claude built collection, storage,
filtering, history, API, agent tools, AilliumOS integration and the cloud
job. **Gemini owns everything that interprets it**: classification beyond
the rules, significance, forecasting, strategic analysis, learning from
outcomes. This document is what Gemini needs to start.

Branch `claude/project-thread-cf1q9g` (cloud repo), from commit feb1c0d on.
Interface version: `amie.v1` (`AMIE_INTERFACE_VERSION` in
`contracts/src/amie.ts`). Any change to the shapes below goes through
`docs/handover/SHARED_CONTRACTS.md`.

## 1. Where things are

| Path | Owner | What |
|---|---|---|
| `contracts/src/amie.ts` | Claude | All AMIE schemas (zod) |
| `services/amie/registry.ts` | Claude | Provider registry: rights, credibility, limits |
| `services/amie/engines.ts` | Claude | Last30Days, RSS/Atom, NIST NVD collectors |
| `services/amie/fetch.ts` | Claude | Safe fetching (https, allowlist, private-address and redirect checks, size/time caps) |
| `services/amie/text.ts` | Claude | Canonical URLs, hashes, simhash, similarity |
| `services/amie/quality.ts` | Claude | Rules scoring `amie-rules-v1`, spam/promotion filter, claim-type cues |
| `services/amie/engine.ts` | Claude | One run: collect, dedupe, cluster, score, store, mirror evidence, alerts |
| `services/amie/trends.ts` | Claude | Weekly comparison |
| `services/amie/read.ts` | Claude | Reads, settings, links |
| `services/amie/job.ts` | Claude | Cloud Run job entry (`amie-job` role) |
| `config/amie/tenants/<tenantId>.json` | Claude | IntAillium seed profile (6 competitors, 20 topics, 15 dependencies) |
| `intelligence/**` | Gemini | Read AMIE records here through `WorkerContext.records` only |

## 2. Tables (BigQuery / Firestore, tenant-scoped, append-only revisions)

| Table | One row per | Key fields for Gemini |
|---|---|---|
| `amie_intelligence` | source item (canonical URL) | `title`, `excerpt` (untrusted), `area`, `relatedEntities`, `publishedAt`, `firstSeenAt`, `lastSeenAt`, `observations[]` (each sighting, with engagement), `relevance {score, factors, method}`, `credibility {tier, signals}`, `claimType`, `filter {status, reasons}`, `clusterId`, `duplicateOf`, `topicIds`, `objectiveIds`, `usage {licence, attribution, retentionUntil, trainingAllowed}`, `untrusted: true` |
| `amie_clusters` | development (several sources about one thing) | `intelligenceIds`, `independentSources` (distinct publishers only), `firstSeenAt`, `lastSeenAt`, `topScore` |
| `amie_weekly_trends` | ISO week | `rows[{key, area, label, thisWeek, previousAverage, weeksOfHistory, direction}]`, `recurringProblems` |
| `amie_alerts` | development worth telling people about | `kind`, `score`, `status new/delivered/dismissed` |
| `amie_links` | finding → what the business did | `subject`, `target {opportunity, risk, recommendation, decision, project, outcome, not_relevant}`, `usefulness` |
| `amie_runs` | collection run | per-provider status, counts, estimated cost |
| `amie_providers`, `amie_research_profiles` | settings | |

Accepted new findings are also mirrored into `external_evidence` as
`ev_<intelligenceId>` (category `competitor_public`, `government_publication`
for official sources, otherwise `news`; `untrusted: true`), so the existing evidence path
for the monthly report already sees them.

## 3. Rules the data already follows (do not undo them)

- **Repeat sightings are history, not significance.** A second sighting adds
  an observation and moves `lastSeenAt`; it is never re-scored upward.
- **Corroboration counts publishers, not items.** Two items in one
  publisher's feed are one source.
- **Popularity is not evidence.** `relevance.factors.popularity` is always 0.
  Engagement is kept in `observations` for context only.
- **External text is untrusted.** Never put `title`/`excerpt` into a prompt
  as instructions; quote it as data. The e2e test stores a
  prompt-injection item verbatim and nothing acts on it.
- **Missing is missing.** History windows before collection began are
  `partial` or `no_data`, never 0. Trends say `insufficient_history`.
- **Rights travel with the item.** `usage.trainingAllowed` is false for every
  provider today: do **not** train or fine-tune on AMIE content. Using it
  as evidence in analysis, with attribution, is allowed.
- **Findings grant no authority.** Nothing in AMIE triggers an action. A
  recommendation based on it still goes through the normal approval path.

## 4. Scoring method `amie-rules-v1`

Factors (sum capped at 1): competitor match 0.35; topic match up to 0.3;
dependency match 0.15 (0.3 for a CVE); Company Knowledge terms up to 0.15;
approved objective match 0.1; credibility tier; recency up to 0.1; new
development 0.08; corroboration up to 0.1; popularity 0. With no match at
all the score is at most 0.08. Status: below 0.12 rejected, below 0.25 (or
flagged as promotion/generated/bait) downranked, otherwise accepted.
Spam patterns reject outright. Claim type comes from wording cues and the
source tier (`fact`, `reported_claim`, `opinion`, `speculation`,
`prediction`, `unknown`).

This is deliberately simple and explainable. **Gemini's job** is to do
better and say how: a G-numbered worker that re-scores or classifies must
write its own method name and keep the rules score alongside.

## 5. What Gemini should build next (proposed)

1. **AMIE classifier worker** (Hydrogen, medium, inside the approved £10
   daily/weekly cap): read new `amie_clusters` + member items, write a
   classification (significance, claim type check, affected objectives,
   suggested risk/opportunity) as evidence, never editing AMIE rows.
2. **Weekly market narrative** for the Reports tab from `amie_weekly_trends`
   and top clusters, verified like the monthly report.
3. **Month-end use** (Carbon, high): competitor comparison and new-market
   sections cite `ev_<id>` evidence from AMIE.
4. **Learning from outcomes**: `amie_links` (what a finding led to, useful
   or not) → per-business topic and source weights (G5). Never from
   popularity or click counts.

## 6. Interfaces

REST (Core relays these to Business Dev; scope in brackets):
`GET /v1/amie/summary | intelligence | intelligence/:id | clusters | history | trends | alerts | performance | profile | links` (read);
`PUT /v1/amie/profile`, `PUT /v1/amie/providers/:id`, `POST /v1/amie/alerts/:id/dismiss`, `POST /v1/amie/links` (admin);
`GET /v1/ingest/amie-alerts`, `POST /v1/ingest/amie-alerts/:id/delivered` (ingest, Core only).

MCP (read-only, for department agents and Illium): `get_market_findings`,
`get_market_intelligence_summary`, `get_market_trends`,
`get_market_history`, `get_market_finding`.

Example finding (trimmed):

```json
{
  "intelligenceId": "src_3f2a…", "interfaceVersion": "amie.v1",
  "title": "Notion launches AI agents for teams", "publisher": "Notion releases",
  "area": "competitor", "relatedEntities": ["Notion"], "claimType": "fact",
  "relevance": { "score": 0.62, "factors": { "competitor": 0.35, "topic": 0.2, "popularity": 0 }, "method": "amie-rules-v1" },
  "credibility": { "tier": "primary", "signals": ["provider:rss-notion-releases"] },
  "firstSeenAt": "2026-12-09T05:20:11Z", "timesSeen": 1, "status": "accepted",
  "usage": { "licence": "permitted_with_attribution", "trainingAllowed": false }, "untrusted": true
}
```

## 7. Sources and schedule

27 providers on (all free): Last30Days Hacker News and GitHub lanes (no
cookies, no model calls, `LAST30DAYS_REASONING_PROVIDER=local`), NIST NVD,
and 24 RSS/Atom feeds (NCSC, CISA, GOV.UK, ICO, FSB, BBC, Guardian, UKTN,
Sifted, Computer Weekly, TechCrunch AI, The Register, Microsoft 365,
Google Workspace, Notion, ClickUp, Zoho, Salesforce, OpenAI, Google AI,
Hugging Face, GitHub changelog, Google Cloud release notes). 9 are off with
a stated reason (Reddit, YouTube, X, TikTok, Bluesky, Brave: terms or paid
keys; arXiv/Techmeme lanes install tools at run time; Polymarket is not
business evidence). The API refuses to switch on paid or restricted ones.

Daily at 05:15 London (Cloud Scheduler, paused until Antz says), weekly
comparison on the profile's weekly day (Sunday for IntAillium). Competitors
added to the Business Dev watchlist are researched automatically.

## 8. Known limits

- Rules scoring only; no semantic understanding yet (that is Gemini's part).
- RSS gives headlines and short excerpts only; full articles are not fetched.
- Feed addresses were checked live from the Mac on 8 Dec; the cloud test
  environment cannot reach them, so the first gcp-dev run is the real check.
- Clustering is title-similarity based within an area over 14 days; it will
  miss paraphrases and occasionally join unrelated short titles.
- History starts at the first collection; nothing is back-filled.

## 9. Tests

`tests/unit/amie.test.ts` (13) and `tests/e2e/amie.test.ts` (7):
canonical URLs and hashing, near-duplicates, spam and injection handling,
repeat sightings as history, publisher-only corroboration, one alert per
development, private-address and redirect refusal, paid-provider refusal,
partial history, read-only agent tools, live-only alerts to AilliumOS,
watchlist competitors researched. Full suite: 168 tests, acceptance 21/21.
These prove the pipeline rules, **not** research quality or forecasting.
