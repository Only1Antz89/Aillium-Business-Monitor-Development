# Test results (8 Dec 2026, Stage 1)

All results below are from real runs in the build container on 8 Dec 2026.
Mock tests prove the platform's plumbing, contracts, security and failure
handling. **They do not prove forecasting, classification or reasoning
accuracy**: every intelligence worker in these runs is a labelled mock.

## Cloud service (this repository)

| Check | Result |
|---|---|
| `npm run typecheck` | pass |
| `npm run config:validate` | pass (production: gcp store, no fixtures, no mocks, no paid profile enabled, 1 tenant) |
| `npm run contracts:check` | pass (generated contracts up to date) |
| `npm run ownership:check` | pass (115 files) |
| `npm run build` | pass |
| `npm test` (vitest) | **105 passed, 0 failed** in 9 files |
| `npm run acceptance` | **21 of 21 steps pass** |
| `terraform fmt` / `terraform validate` | not run locally (downloading Terraform was not permitted here). **Pass in GitHub Actions** (Terraform 1.17.3, no backend, no credentials, nothing applied), run 48071640376 on `043991a`. The first run failed `fmt` on the env roots' output block; fixed in `043991a`. |
| Docker image build | **pass in GitHub Actions** (built, not pushed) |
| GitHub Actions `ci` overall | **success** on `043991a` (test, terraform, image jobs) |

Tests per file: contract 11, unit time 9, unit budget 8, unit config 7, unit
domain 15, unit store 10, integration api-security 33, e2e failures 11, e2e
acceptance 1 (the 21-step scenario).

Failure scenarios covered (`tests/e2e/failures.test.ts`): correction creates
v2 and republishes; verification keeps failing → blocked; `cannot_verify`;
budget exhausted; missing workers; non-live data cannot publish in a live
environment; pause and resume; operator rerun; month not ended; worker
timeout marks reservations ambiguous; invalid worker output rejected.

Security (`tests/integration/api-security.test.ts`, 33 tests): missing,
foreign-key, wrong issuer/audience, expired, over-long and scope-less
assertions; no stack traces in errors; caller-supplied tenant ids never
trusted (header, query, body); other businesses' runs invisible; reader,
ingestion and MCP identities limited to their scopes; write assertions
single-use; aggregate-only strict batches (unknown fields, emails in
references, value on a missing observation, idempotency conflicts, oversized
batches all rejected); MCP lists exactly 16 read-only tools and refuses
anything else; internal routes refuse callers without the internal
credential. Cross-department submission refusal is covered in acceptance
step 10. Rate limiting is implemented but has no dedicated test.

### Acceptance scenario output

| Step | Check | Result | Detail |
|---:|---|---|---|
| 1 | Configure the IntAillium fixture business profile | PASS | revision 1; unset fields reported as missing |
| 2 | Create and approve a business objective | PASS | objective obj_fe761614-0fab-4a8a-b9d4-2fd2784e4ede approved |
| 3 | KPI registry holds the six brief KPIs plus paid commitments | PASS | agent_workflow_success, demo_to_pilot_conversion, first_week_activation, monthly_recurring_revenue, paid_commitments, qualified_enquiries, week_four_usage |
| 4 | Sync departments from AilliumOS by stable id | PASS | 4 departments registered; repeat sync changed nothing |
| 5 | Ingest seven months of aggregate KPI observations | PASS | 49 observations accepted for M:2026-05..M:2026-11 |
| 6 | Ingest daily observations for the closing month | PASS | 30 daily qualified-enquiry observations accepted |
| 7 | Repeat ingestion is idempotent | PASS | 30 duplicates, 0 new records |
| 8 | A correction creates a new revision with a reason | PASS | revision 2 recorded; paid commitments shown as missing (never zero) |
| 9 | Month close starts and opens department submissions | PASS | run month-close:00000000-0000-4000-8000-00000000a1b1:M:2026-11 waiting: Waiting for 4 department submission(s) until 2026-12-06T23:59:59.000Z |
| 10 | Departments submit monthly summaries (Sales through a person) | PASS | dept_fixture_marketing=submitted, dept_fixture_finance=submitted, dept_fixture_sales=submitted; product left unsubmitted; cross-department submit refused |
| 11 | Repeat submission is idempotent; a person verifies one | PASS | duplicate detected; finance submission verified |
| 12 | Daily cycle runs the fixture source collector and classification (mock) | PASS | daily run daily:00000000-0000-4000-8000-00000000a1b1:D:2026-12-06 succeeded; external_collection=succeeded (mock) |
| 13 | After the grace period the missing department is unavailable and data is cut off | PASS | product=unavailable; cutoff 2026-12-07T07:00:00.000Z; run succeeded |
| 14 | Forecasting step ran with the mock forecaster | PASS | forecast state available, 18 predictions, labelled test data |
| 15 | Adaptive learning step ran (mock) | PASS | adaptive_learning=skipped |
| 16 | Evidence pack frozen with manifest and content hash | PASS | pack pack_1475e17b5e2f0380ee2d888a sha256 86458663ac6a… |
| 17 | Strategic report written by the mock strategy worker within budget | PASS | report rpt_f3733f3611aa56d5f015c2d4:v1; mock-strategy committed 23p, nothing left reserved |
| 18 | Structural and analytical verification both ready for the exact version | PASS | verified rpt_f3733f3611aa56d5f015c2d4:v1 |
| 19 | Report published through the gate | PASS | rpt_f3733f3611aa56d5f015c2d4 v1 published (flagged test data) |
| 20 | One report-ready event, delivered once | PASS | event report-ready:00000000-0000-4000-8000-00000000a1b1:rpt_f3733f3611aa56d5f015c2d4:v1; repeat dispatch, tick and trigger sent nothing new |
| 21 | Business Dev, REST and MCP read the report; a recommendation outcome is recorded for next month | PASS | recommendation accepted; outcome recorded and queued for the M:2026-12 cycle; MCP returned report rpt_f3733f3611aa56d5f015c2d4 and 1 outcome |

All 21 steps passed.

## AilliumOS Core (`intaillium/aillium-core`, branch `claude/project-thread-cf1q9g`)

| Check | Result |
|---|---|
| `npx tsc --noEmit` | pass |
| `npm run build` (nest build) | pass |
| `npx jest test/business-monitor.spec.ts` | **22 passed** (periods incl. clock change, KPI rules never zero for missing, export only closed periods once, outbox retry/give-up, flag off does nothing, summaries via request threads, Sales via people, redaction, human submission permissions, relay allowlist and scopes, JWKS public only, assertion claims, report-ready push verification, one notice per recipient per version, fixture/other-tenant events ignored) |
| `npx jest test/telegram-transport-retirement.spec.ts` (reads AppModule) | pass |
| Full Core jest suite | not run (large; only the module-level and new specs were run) |
| Database migration | written (additive table), **not applied** to any database |

## AilliumOS Portal (`intaillium/aillium-portal`, branch `claude/project-thread-cf1q9g`)

| Check | Result |
|---|---|
| `npx tsc -b` | pass |
| `npm run build` | pass |
| `test/business-dev.spec.tsx` | **8 passed** |
| `npm test` (full suite) | 516 of 518 pass. The 2 failures ("desktop bell offers clock and hand…", "Workplace helpers") fail identically without these changes. |
| `scripts/check-core-api-contract.mjs` | reports 2 existing missing routes (`/operating-mode/departments/:id/assist…`), unrelated to Business Dev |
| Visual check in a browser | not done |
