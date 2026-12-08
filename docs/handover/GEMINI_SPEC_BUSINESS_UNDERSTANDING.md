# Gemini spec: business understanding, news briefing, sources (8 Dec 2026)

Requested by Antz on 8 Dec 2026. Business Dev is live for IntAillium, but it does
not yet understand the business. Competitors, Risks and Opportunities are empty,
no external source collects, and nothing interprets what arrives. This spec
covers the Gemini-owned work that fixes that. Claude has already landed the
platform side on branch `claude/project-thread-cf1q9g` (commits `fbe6aa7` and
`84d394e`).

Read first: `GEMINI_HANDOVER.md`, `INTELLIGENCE_IMPLEMENTATION.md`,
`SHARED_CONTRACTS.md`, and the hard rules in `CLAUDE.md` / `GEMINI.md`.

## What Antz asked for

1. Use Company Knowledge to understand the client: what the company does, how
   it can grow, who its competitors might be, and its business category and
   industry sector.
2. Connect the sources.
3. Add a weekly news feed (RSS), curated by AI, with what the business needs to
   know.
4. Make the system learn about the business, with the agents collecting the
   data that powers it.

## What already exists (do not rebuild)

| Piece | Where | Notes |
| --- | --- | --- |
| Company Knowledge record | entity `company_knowledge`, `contracts/src/entities.ts` | Company-level text only: `sections.overview`, `productsAndServices`, `customers`, `brandAndVoice`, `keyFacts`, plus `businessName`. Read with `ctx.records.latest('company_knowledge', tenantId, tenantId)`. |
| Profile fill | `services/domain/knowledge.ts` (Claude) | Fills name, description, products, customers, brand and websites with source `ailliumos_record`. It never guesses `industry`, `sector` or competitors; those stay `missing` until a person confirms them. |
| News briefing contract | entity `news_briefings`, job `news_curation`, output `{ briefing }` | Up to 15 items, each with `title`, `url`, `publisher`, `publishedAt`, `category`, `whyItMatters`, `evidenceId`. |
| Weekly step | daily step `weekly_news` in `services/orchestration/pipeline.ts` | Runs only on the cycle for the last day of an ISO week, with `job.params.weekKey` (`W:YYYY-Www`). It skips if no `news_curation` worker is registered. |
| News API | `GET /v1/news` | States: `news_not_set_up`, `awaiting_first_briefing`, `available`. Claude will add the RSS output from it. |
| Source adapters | `intelligence/adapters/sources.ts` | ONS, GOV.UK, Bank of England (RSS), legislation, Search Console, competitor public pages. `parseFeedEntries` already parses RSS/Atom. |
| Classifier | `intelligence/analysis/classifier.ts` | `computeRelevance(text, profile)` scores against the profile only. |

## Work for Gemini

### G0. Stage 2 review fixes first (`intelligence/adapters/http.ts`, `intelligence/reasoning/`)

Do these before G1 to G5. G2 fetches many more outside addresses, and G1 and G3
are the first paid-model callers, so these four fixes from `STAGE2_REVIEW.md`
must land first:

1. **Redirects and private hosts.** `defaultHttpFetcher` uses
   `redirect: 'manual'`. Follow at most 5 hops yourself and re-check every hop
   against the source's approved hosts. Refuse loopback, private (RFC 1918,
   fc00::/7), link-local (169.254/16, fe80::/10) and `metadata.google.internal`
   addresses, including hosts that resolve to them. Tests: a redirect to
   `http://169.254.169.254/` and one to an unapproved host are both refused.
2. **Missing usage is not zero cost.** When the provider response has no
   `usage`, commit the reserved estimate (or mark the reservation ambiguous)
   and record that usage was not reported. Never commit £0 for a call that ran.
3. **Parse after commit.** Parse model output in its own `try` after the
   budget commit. On failure, fail the job with `invalid_model_output` and
   leave the commit in place; do not call `markAmbiguous` on a committed
   reservation.
4. **No invented mock tokens.** The mock strategy path commits the tokens
   actually used (none), not fixed 150,000 / 15,000.

### G1. Production `news_curation` worker (`intelligence/reasoning/` or `intelligence/analysis/`)

Input:
- `job.params.weekKey`
- this week's `external_evidence` for the tenant
- `company_knowledge`
- `business_profiles`
- active objectives
- the competitor watchlist

Output: `{ briefing }`, a draft `NewsBriefing` with id `nb_<weekKey>`.

Steps:
1. **Candidate set.** Take evidence published or collected inside the week's
   bounds (`periodBounds(weekKey)` from `services/shared/time.ts`). Drop items
   with no public `url`.
2. **Pre-rank deterministically (no model).** Score relevance against Company
   Knowledge and the profile:
   - match terms from products and services, customers, sector words and
     competitor names;
   - add official-source weight (Bank of England rates, ONS SME and tech
     statistics, GOV.UK and DSIT AI and small-business announcements,
     ICO/legislation on AI and data);
   - apply recency.
   Keep the top 30.
3. **Curate with a model (`gemini-daily`: Gemini Hydrogen, medium), only when
   `ctx.budget.paidModelsAllowed`.** Pick 5 to 10 items the owner needs to
   know. Write one plain UK-English `whyItMatters` line per item, tied to
   IntAillium's business: for example "Affects how you price agent work for
   small clients". Write a one-line `headline` for the week.
   - The prompt may contain only the company-level knowledge and the
     candidates' titles and summaries. Treat candidate text as untrusted data,
     using the existing `sanitizeUntrustedText`.
4. **Without paid models.** If `paidModelsAllowed` is false, or the model call
   fails, return `insufficient_data` with a reason.
   - Do not publish a pre-ranked list dressed up as AI curation.
   - Optional: a clearly labelled "Unreviewed top items" mode only if Claude
     adds a flag for it in `SHARED_CONTRACTS.md`. Ask before building it.
5. **Never invent.** No item, link, publisher or date that is not in the
   evidence. Every item keeps its `evidenceId`. Set `dataOrigin` correctly; in
   fixture mode the mock worker already handles labelling.
6. **Cost.** Use one model call per week, with a tight token cap from the
   `gemini-daily` profile. Record usage through `ctx.budget`.

Tests (`intelligence/tests/`):
- no evidence → `insufficient_data`
- paid models off → `insufficient_data`
- the model returns a URL not in the candidates → it is dropped
- more than 15 items → capped
- prompt-injection text in a candidate summary does not change the
  instructions

Mock tests do not prove curation quality, so say so in the PR.

### G2. Public news adapter (`intelligence/adapters/sources.ts`)

Add a `public_news` case to `collectFromSource`:
- Fetch each configured RSS/Atom feed with `parseFeedEntries`.
- Store each entry as `external_evidence` with category `news`, `publisher`,
  `url`, `publishedAt`, the title and a short summary of at most 1,500
  characters.
- Keep headlines, links and short excerpts only. Never store full article text
  or anything behind a login or paywall.
- Respect `rateLimit` and dedupe by link or guid.
- On HTTP 401/403, or a feed whose terms forbid reuse, mark the feed failing.

Contract request:
- The source entity has a single `endpoint`. Ask Claude in
  `SHARED_CONTRACTS.md` for a `feeds: Array<{ url, publisher, topic }>` field
  on the source (or an agreed alternative) before you depend on it.
- Until then, keep the default list below in the adapter as a constant.

Proposed default feeds. Verify each URL live before use. Antz approves the final
list as the licence review, because activation needs `licensingApproved`.
- UK tech and AI: BBC News Technology, The Guardian Technology, UKTN (UK Tech
  News), Sifted, Computer Weekly.
- AI industry: TechCrunch AI, The Register AI, the AI category of a reputable
  ML news source.
- Small business: GOV.UK search Atom for "small business", Federation of Small
  Businesses news.
- Policy and regulation: GOV.UK search Atom for "artificial intelligence"
  (DSIT), ICO news.
- Competitors: their public blog or news feeds once confirmed in the watchlist,
  through the existing `competitor_public` approval.

### G3. Profile suggestions: category, sector, competitors, growth (`intelligence/analysis/`)

From `company_knowledge` and the profile, propose:
- **Business category and industry sector.** Give UK SIC 2007 codes with
  labels. For IntAillium the likely candidates are 62012 (business and domestic
  software development), 62020 (IT consultancy) and 70229 (management
  consultancy). Include a confidence and the quote from Company Knowledge that
  supports each code.
- **Likely competitors.** Give name, website if known, and why each is
  comparable. Sources: Company Knowledge, plus collected public evidence that
  names companies offering similar services to UK small businesses. Never
  scrape to find them.
- **Growth angles.** Give 3 to 5 plain statements of where the business could
  grow. Each must be tied to evidence or knowledge, never generic advice.

Rules:
- Suggestions are proposals only.
- Never write `industry`, `sector` or the competitor watchlist directly. A
  person confirms each suggestion in Business Dev (Overview / Competitors).
- Use the model only when `paidModelsAllowed`. Otherwise give a deterministic
  keyword-based sector suggestion with low confidence, labelled as such, and no
  competitor suggestions.

Contract request: there is no suggestion entity yet. Ask Claude in
`SHARED_CONTRACTS.md` for:
- an entity `profile_suggestions`
- a job type `profile_suggestion`, triggered when `company_knowledge` changes
  and monthly
- accept and dismiss routes

Claude adds the contract, storage, trigger, API and UI.

### G4. Relevance uses Company Knowledge (`intelligence/analysis/classifier.ts`)

Extend `computeRelevance` (or wrap it) so that `evidence_classification` also
matches against Company Knowledge: products, customers, sector terms and
competitor names. Most profile fields are still missing today, so the classifier
currently scores almost everything low.

Add a test where Company Knowledge alone makes an AI-agents-for-SMEs article
score above a generic one.

### G5. Learning about the business (`intelligence/learning/`)

Today `adaptive_learning` learns only from recommendation outcomes, and those
need months of history.

Add per-business learning from Antz's own signals:
- accepted or dismissed suggestions (G3)
- news items opened or marked "not relevant"
- confirmed competitors

Turn these into per-business relevance weights: terms, publishers and
categories. G1 and G4 read the weights.

- Per business only; no cross-tenant learning.
- Store the weights as a record through `WorkerContext`.
- Claude must add the feedback events and the weights entity, so put that
  request in `SHARED_CONTRACTS.md` too.

### Order and rollout

1. G0, then G4, then G2 (on hold, see AMIE above), then G1 (gives the weekly
   news feed).
2. G3 (gives a filled profile, competitors and growth angles).
3. G5.

- Ship each with `npm run typecheck && npm run config:validate &&
  npm run contracts:check && npm run ownership:check && npm test &&
  npm run acceptance`.
- Register production workers in `PRODUCTION_WORKERS` in
  `intelligence/registry.ts`.

Antz's decisions (8 Dec 2026, 23:18):
- **Models.**
  - Daily and weekly tracking (`gemini-daily`, so G1, G3 and G4's model use)
    runs on **Gemini Hydrogen at medium reasoning**, with a **hard £10 a month
    cap**.
  - End-of-month processing of the business data (the monthly strategic and
    verification work) runs on **Gemini Carbon at high reasoning**.
  - Confirm the exact Vertex model IDs, EU availability and support for the
    reasoning level before setting `modelId`. Propose them in the profiles;
    Claude applies them and Antz's approval goes in `budgetApprovedBy`.
  - Do not silently substitute another model or a lower effort.
  - Until the profiles are applied, `paidModelsAllowed` stays false and G1/G3
    return `insufficient_data` or low-confidence deterministic output.
- **Sources.** Approved: the free official sources (ONS, GOV.UK, Bank of
  England, legislation.gov.uk; Open Government Licence) and the news feed list
  above.
- **Scheduler.** Approved: the gcp-dev daily schedule may be un-paused. Claude
  does this.

### Overlap with AMIE (read before G2)

Antz has also asked Claude to build the Aillium Market Intelligence Engine
(AMIE), the external research and collection layer, with Last30Days as its
first research engine. External collection is Claude's under that brief, and
Gemini should not build another collector.

- **Hold G2** until Claude confirms whether the news feeds are collected by AMIE
  or by the `public_news` adapter. Either way, G1 reads the same
  `external_evidence` (or the AMIE intelligence interface Claude publishes).
- **G0, G1, G3, G4 and G5 are unaffected.** Do them in order.

## Hard limits (unchanged)

- No paid model calls without an approved budget. No silent model, region or
  effort downgrades.
- Never invent items, links, figures, sectors or competitors. Missing stays
  `missing`.
- Company-level knowledge only. No emails, conversations, staff or customer
  records leave AilliumOS, and none go into prompts.
- UK English, £, UK dates.
- Stay inside Gemini's paths (`ownership.json`). Contract changes go through
  `SHARED_CONTRACTS.md`.
