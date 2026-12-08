# Gemini handover: ABMD Stage 2 (intelligence)

Prepared by Claude on 8 Dec 2026 at the end of Stage 1. Antz decides when you
start; this document does not mean you have started.

## Repositories

| Repo | Branch | Commit | What |
|---|---|---|---|
| github.com/Only1Antz89/Aillium-Business-Monitor-Development | `claude/project-thread-cf1q9g` | `043991a` or later (CI green) | The cloud service. **You work here.** |
| intaillium/aillium-core | `claude/project-thread-cf1q9g` | `af0b3c4` (on live `419a3e2`) | Core side. Read only for you. |
| intaillium/aillium-portal | `claude/project-thread-cf1q9g` | `52f4dca` (on live `32524c3`) | Business Dev app. Read only for you. |

Work on a branch of your own from `claude/project-thread-cf1q9g` and open PRs.

## Your scope

Everything under `intelligence/adapters`, `analysis`, `forecasting`,
`learning`, `reasoning`, `verification`, `tests`, plus registering workers in
`intelligence/registry.ts` (`PRODUCTION_WORKERS`) and your sections of
`docs/handover/INTELLIGENCE_IMPLEMENTATION.md`. Brief section 5: external
adapters, evidence classification, analyses, ML, forecasting, backtesting,
model selection, adaptive learning, evidence pack assembly, strategic
reasoning, the Claude Opus 5.5 monthly synthesis, report generation and
analytical verification.

Not yours (ask Claude through `SHARED_CONTRACTS.md`): contracts, services,
infrastructure, config, Core/Portal, tests outside `intelligence/tests`.

## How a worker plugs in

1. Implement `IntelligenceWorker<J>` (`intelligence/interfaces/index.ts`) for
   a job type `J` in `contracts/src/intelligence.ts` (`JOB_TYPES`). Return
   `{ status: 'succeeded', output }` where `output` matches `JOB_OUTPUTS[J]`,
   or `insufficient_data` with a reason, or `failed` with a code.
2. Set `implementation: { kind: 'production', id, version }`.
3. Add it to `PRODUCTION_WORKERS` in `intelligence/registry.ts`. A production
   worker replaces the mock; mocks are refused in production config.
4. The platform validates your output against the schema, adds envelope
   fields (`tenantId`, `revision`, `dataOrigin`, `recordedAt`...), stores it,
   and records which implementation produced it.

You get only `WorkerContext`: tenant-scoped read-only records up to
`job.dataCutoffAt`, write-once evidence objects, budget reservations, model
profiles, approved secrets, a logger, an abort signal and pause checks. You
cannot write records directly, see other tenants or execute business actions.

## Job types and where they run

| Step (pipeline) | Job type | Notes |
|---|---|---|
| Daily `external_collection` | `external_collection` | Only sources the platform says are due, active and licence-approved (`job.params.sourceIds`). Call `ctx.assertNotPaused(sourceId)` per source. |
| Daily `intelligence_processing` | `evidence_normalization` → `evidence_classification` → `performance_analysis` | Produce competitor events, brand observations, market signals, risks, opportunities and material changes. |
| Daily `weekly_news` (last day of each ISO week only) | `news_curation` | New 8 Dec (Antz's ask). `job.params.weekKey` (`W:YYYY-Www`). Read the week's `external_evidence` and the business's `company_knowledge` and `business_profiles`; pick 5 to 10 items the owner needs to know, each with a public `url`, `publisher`, `category` and one plain UK-English `whyItMatters` line. Output `{ briefing }` with id `nb_<weekKey>`. Use `gemini-daily` only when `paidModelsAllowed`; otherwise return `insufficient_data`. Never invent items or links. Shown in Business Dev and as an RSS feed. |
| Month close `forecasting` | `statistical_forecasting`, then `historical_backtesting`, `forecast_model_selection` | BigQuery ML in `abmd_intelligence_<env>` (location `europe-west2`). Return `insufficient_data` when history is too short; never invent a forecast. |
| Month close `adaptive_learning` | `adaptive_learning` | Learn from recommendation outcomes; previous month's outcomes are in `recommendation_outcomes`. |
| Month close `evidence_pack` | `evidence_pack_generation` | Freeze everything the report may use, with a manifest; platform hashes it. |
| Month close `strategic_report` | `strategic_reasoning` | Claude Opus 5.5 on Vertex via profile `claude-opus-monthly`. Every claim cites evidence ids from the pack. May be re-run once with `correctionRequirements`. |
| Month close `verification` | `report_verification` | Analytical layer (`layer: 'analytical'`). The structural gate is Claude's. Both must say `ready` for the exact report version and content hash. |

Company Knowledge (8 Dec): `ctx.records.latest('company_knowledge', tenantId, tenantId)` holds the business's own description, products, customers, brand and key facts. Use it for relevance, sector proposals and competitor suggestions. Proposals must be shown for a person to confirm; never write `industry`, `sector` or the competitor watchlist directly.

## Paid models

- Before every call: `ctx.models.assertCallable(profileId)` then
  `ctx.budget.reserve(profileId, stableKey, estimate)`. If `existing` comes
  back, do not call again unless it was released. Then `commit` actual usage,
  `release` only if the provider certainly did not run, `markAmbiguous` on
  timeout.
- Every paid profile is `enabled: false` with zero budget until Antz approves
  one. `job.paidModelsAllowed` tells you whether paid calls are allowed now.
- No silent fallback to another model, region or lower reasoning effort. Max
  effort stays off. If the required location isn't available, fail with a
  clear code; don't substitute.
- Verify current model ids, EU availability and pricing yourself (web search)
  before proposing profile values; put verified prices and dates in the
  profile (`pricing.verifiedAt`).

## Commands

```bash
npm ci && npm run typecheck && npm test && npm run acceptance
npm run ownership:check       # your files: OWNER: Gemini comment; imports limited
npx vitest run intelligence/tests
```

Fixtures: `fixtures/intaillium/` (labelled `[FIXTURE]`); mocks:
`intelligence/mocks/index.ts` show the exact output shapes. The acceptance
scenario (`tests/e2e/scenario.ts`) is the integration test your workers must
keep green when registered (add a variant that injects your worker).

## Read next

`INTELLIGENCE_IMPLEMENTATION.md` (per-component instructions),
`SHARED_CONTRACTS.md`, `CLOUD_ENVIRONMENT.md`, `TEST_RESULTS.md`,
`KNOWN_LIMITATIONS.md`, `GEMINI_PROMPT.md` (your standalone prompt).
