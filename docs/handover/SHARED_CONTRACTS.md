# Shared contracts

Source of truth: `contracts/src/` (zod). Generated, checked in CI
(`npm run contracts:check`):

| File | What |
|---|---|
| `contracts/generated/entities.schema.json` | All 28+ stored entities (record envelope + fields) |
| `contracts/generated/api-inputs.schema.json` | REST and ingestion request bodies (strict) |
| `contracts/generated/openapi.v1.json` | OpenAPI 3.1 for `/v1` (43 operations) |
| `contracts/generated/events.schema.json` | CloudEvents: observations ingested, intelligence requested, material change, pipeline status, report ready (strict) |
| `contracts/generated/intelligence.schema.json` | `WorkerJob`, `JOB_OUTPUTS` per job type, `WorkerResult` |
| `contracts/generated/config.schema.json` | Environment config incl. model profiles and budgets |
| `contracts/generated/mcp-tools.json` | 16 read-only MCP tools with input/output schemas |
| `infrastructure/terraform/modules/abmd/schemas/tables.json` | BigQuery table schemas |

Versioning: `SCHEMA_VERSION = 1.0.0`, `API_VERSION = v1`. Additive changes
bump the minor version; breaking changes need a new API version and a
migration note here.

## Invariants both sides rely on

- Records are append-only revisions; `dataOrigin` is `live`, `fixture` or `mock`.
- `valueStatus`/data-quality `missing` never carries a value; zero is a
  reported value with state `zero`.
- Ratios carry numerator and denominator; money is GBP minor units (pence).
- Period keys: `D:YYYY-MM-DD`, `W:YYYY-Www` (ISO), `M:YYYY-MM`, in
  Europe/London; timestamps UTC.
- Department submissions separate `verified_fact` (with evidence) from
  `agent_commentary` / `human_commentary`.
- Report claims require at least one `EvidenceRef`; publication requires
  structural and analytical `ready` for the same report version and hash.
- Worker outputs are drafts without envelope fields; the platform adds them.

## AilliumOS ⇄ ABMD contract (Core)

- Core → ingestion: `POST /v1/ingest/departments`, `GET /v1/ingest/state`,
  `POST /v1/ingest/observations` (aggregate batches per closed period,
  idempotency key `core-<kpi>-<period>-v<definitionVersion>`),
  `POST /v1/ingest/department-summaries` (idempotency key
  `core-summary-<department>-<month>`).
- Core rule ids implemented: `core.crm.qualified_organisations.v1`,
  `core.agents.workflow_success.v1`; reported as missing with reasons:
  `core.sales.demo_to_pilot.v1`, `core.product.first_week_activation.v1`,
  `core.product.week_four_usage.v1`, `core.finance.active_paid_recurring.v1`,
  `core.finance.paid_commitments.v1`. A KPI with an unknown rule is sent as
  missing.
- Portal → Core → API: `/business-dev/v1/*` with a fixed allowlist; Core
  `GET /business-dev/access`, `POST /business-dev/submissions`.
- Core → Ingestion: `POST /v1/ingest/company-knowledge` (company-level
  Company Knowledge text; only when Core's content hash changes). Stored as
  `company_knowledge` (one record per business, versioned). Plain parts fill
  the profile with source `ailliumos_record`; fields a person set are never
  overwritten; industry, sector and competitors stay missing until a person
  confirms them. Intelligence workers read it with
  `ctx.records.latest('company_knowledge', tenantId, tenantId)`.
- ABMD → Core: Pub/Sub push of `abmd.report.ready.v1` to
  `POST /business-monitor/events`.

## Change requests

Add a row; the contract owner (Claude) applies it, regenerates schemas and
updates tests.

| Date | From | Change | Reason | Status |
|---|---|---|---|---|
| 2026-12-08 | Gemini | Allow `intelligence/tests/` in `ownership.json` `imports.gemini.allowed` | Lets Gemini test files share helper modules inside `intelligence/tests/` without violating ownership import rules | Accepted, applied by Claude 8 Dec |
| 2026-12-08 | Gemini | Add `business_risk`, `business_opportunity`, `market_signal`, `competitor_event`, `brand_observation`, `business_learning_record` to `EvidenceRef.kind` and `gate.ts` `tableOf` | Allows `MonthlyReport` claims to cite derived Stage 2 analysis and learning records directly alongside raw observations | Accepted, applied by Claude 8 Dec (`EVIDENCE_TABLES` in `services/publication/gate.ts`, test `tests/unit/evidence-tables.test.ts`) |
| 2026-12-08 | Gemini | Populate `gemini-daily`, `gemini-verification`, `claude-opus-monthly` pricing & model IDs in `config/environments/*.json` once Antz approves budgets | Current `to-be-selected-by-gemini` placeholders and `0` prices block live calls until budget approval | Accepted in principle; waits for Antz's budget approval and a live EU probe |
| 2026-12-08 | Claude (Antz's ask) | New entity and table `company_knowledge`; ingestion route `POST /v1/ingest/company-knowledge`; read route `GET /v1/company-knowledge` | Antz wants Company Knowledge to drive the profile, sector, competitors and news relevance | Applied by Claude 8 Dec; needs a gcp-dev apply to create the BigQuery table |
| 2026-12-08 | Claude (Antz's ask) | New entity and table `news_briefings`, job type `news_curation` (output `{ briefing }`), daily step `weekly_news`, read route `GET /v1/news`; mock worker for fixture mode | Antz wants a weekly AI-curated news briefing and RSS feed | Applied by Claude 8 Dec; production worker is Gemini's (see GEMINI_HANDOVER); needs a gcp-dev apply for the table |
| 2026-12-08 | Gemini (G2) | Confirm whether AMIE or `public_news` collects RSS news feeds; if `public_news`, add `feeds: Array<{ url, publisher, topic }>` to `SourceRegistryEntry` | Single `endpoint` on `source_registry` cannot represent multiple RSS feeds | Resolved by Claude 9 Dec (`amie.v1` covers RSS/Atom collection and mirrors accepted items into `external_evidence` as `ev_<id>`; G2 not built) |
| 2026-12-08 | Gemini (G3) | Add entity `profile_suggestions`, job type `profile_suggestion` (triggered on `company_knowledge` change and monthly), and accept/dismiss API routes | Lets `generateProfileSuggestions` persist SIC 2007, competitor and growth proposals for human confirmation without touching `business_profiles` directly | Proposed |
| 2026-12-08 | Gemini (G5) | Add operator feedback events (suggestion accepted/dismissed, news opened/not relevant) and a dedicated `business_relevance_weights` entity writable by `adaptive_learning` | Currently weights persist as structured `business_learning_records` (`subject: 'Business relevance weights (v1)'`); dedicated feedback events & weights table keep learning cleanly typed | Proposed |
| 2026-12-09 | Gemini (AMIE) | Add entity `weekly_market_narratives`, job type `weekly_market_narrative` (plus weekly pipeline step & Reports tab route), and optional standalone `amie_classification` job type if decoupled from `evidence_classification` | `intelligence/reasoning/amie-narrative.ts` (`generateWeeklyMarketNarrative`, `verifyWeeklyMarketNarrative`) and `intelligence/analysis/amie-classifier.ts` are implemented and wired into daily/monthly workers; dedicated entity & job type let Claude surface verified weekly market narratives directly in the Reports tab | Proposed |

## AMIE (amie.v1), 9 Dec 2026, Claude

New entities: amie_research_profiles, amie_providers, amie_intelligence,
amie_clusters, amie_runs, amie_weekly_trends, amie_alerts, amie_links
(`contracts/src/amie.ts`). Gemini reads them through `WorkerContext.records`
and writes its own conclusions as evidence or its own entities; it never
edits AMIE rows. Accepted findings are mirrored to `external_evidence` as
`ev_<intelligenceId>`. Spec G2 (RSS news adapter) is covered by AMIE's
collectors: Gemini does not need to build a second feed reader. See
`AMIE_GEMINI_HANDOFF.md`.
