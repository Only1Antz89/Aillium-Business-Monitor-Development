# Stage 3 progress (Claude, 8 December 2026)

Antz said to resume on 8 Dec at 17:12 UK time. Nothing is provisioned, deployed or switched on.
Paid models stay disabled with £0 budgets.

## Branches

| Repo | Branch | Commit | Base |
|---|---|---|---|
| Only1Antz89/Aillium-Business-Monitor-Development | `claude/project-thread-cf1q9g` | see `git log` (Stage 2 merged as `eaf1c07`) | empty repo |
| IntAillium/aillium-core | `claude/project-thread-cf1q9g` (PR #107, draft) | `b1b03f5` + CI heap fix `c17f0e8` | `release/live-vps-20261206` |
| IntAillium/aillium-portal | `claude/project-thread-cf1q9g` (PR #70, draft) | `b5825cc` | `release/live-vps-20261206` |

## Done

1. **Gemini's Stage 2 was reviewed and merged.** Every check was re-run on
   Gemini's own commit and matched Gemini's notes (see `STAGE2_REVIEW.md`).
   Gemini still has 4 fixes to make before any paid profile is enabled.
2. **Contract changes accepted.** Reports can now cite derived records
   (risks, opportunities, signals, competitor events, brand observations,
   learning records). `intelligence/tests/` may share helpers.
3. **Core and Portal were checked against the newest code on GitHub.** That
   is `feat/unified-department-governance-20261206`, which is newer than the
   base. Both merge cleanly. Core `tsc` passes and its Business Monitor tests
   and calendar tests pass. Portal: 519 of 520 tests pass. The one failure was
   an old test, fixed on this branch, and the build passes. The 7 Dec live
   source (`illium-aligned`) is still not in GitHub, so the final rebase
   happens at deploy time from the Mac.
4. **PR checks.**
   - Core `nestjs` is green. Fixes: the general-assist lint error, the
     calendar projection test fixture, and a 4 GB heap for `nest build`.
   - Portal: the CalendarLocationField lint errors and the two old tests are
     fixed.
   - Core `database` still fails on 4 suites. They need disposable databases
     that the CI job doesn't create. This was already true on the base branch.
5. **Core:**
   - **Late changes are re-sent as corrections.** After a period has been
     sent, Core recalculates it: each of the 6 days before yesterday, the ISO
     week before last, and last month until the 10th. A changed value goes as
     a correction batch with a reason, one at a time per period.
   - **Clarifications are asked again.** When a reviewer asks a department to
     clarify (ABMD now lists these in `/v1/ingest/state`), Core asks once per
     round, with the reviewer's question. Agents get a request thread; Sales
     and departments without an agent get a notice to their people. The
     answer goes under a new idempotency key.
   - **Pauses are scoped.** A pause sent through the Portal always targets
     this business only.
   - **Outbox health.** `GET /business-dev/ops/outbox` shows operators the
     counts, the oldest unsent row and recent failures, never payloads.
6. **Portal:**
   - **KPI charts.** They are drawn from the returned series. Missing
     periods are gaps, never zero, and fixture figures are labelled test data.
   - **Operator controls.** Operators can pause or resume, start the month
     close (after confirming), and see model spend and delivery health.
   - **Recommendations.** A manager can turn a recommendation into a To-Do,
     link a Project, move it through its statuses, and record the outcome.
7. **ABMD:**
   - KPI series and performance carry `dataOrigin` and `isTestData`.
   - A 429 response sends `Retry-After: 60`.
   - New tests cover rate limits, 200 concurrent reads, 20 identical
     concurrent batches (stored once) and the clarification loop.
8. **Screenshot review.** Business Dev was rendered with synthetic, labelled
   data at desktop and phone widths. Fixes followed: round chart points and
   clearer operations sections. The screenshots are in the project files under
   `abmd/stage3-screens/`.

## gcp-dev (approved 8 Dec 17:41 UK, £25 monthly budget alert)

- Project `aillium-abmd-dev`, `europe-west2`, state in
  `gs://aillium-abmd-dev-abmd-tfstate`, applied from Antz's Mac.
- Image tag `1dc8669` (Cloud Build, tests and acceptance run in the build).
- All 132 planned resources exist. api, ingestion, mcp and orchestrator are
  Ready (revision 00003); the orchestrator is internal-only and logged
  "Tenants prepared".
- All 4 Scheduler jobs exist and are **PAUSED**. Resume only after Core is
  connected and Antz agrees.
- Budget "ABMD dev monthly" £25, alerts at 50/90/100% of spend and 100% of
  forecast.
- Fixes found by the first applies: `9db9bbc` (internal caller only on the
  orchestrator, log filter regex, services wait for IAM) and `1dc8669`
  (orchestrator listens before seeding, `/health` alias because Cloud Run
  reserves paths ending in "z").
- An outside `/health` check with a personal gcloud token gets Google's 401:
  Cloud Run needs a service-account identity token. Core's first call will
  prove the path end to end.
- The Mac's `.terraform.lock.hcl` for `environments/dev` is not committed yet.

## Waiting on Antz (one decision at a time)

1. ~~`gcp-dev` provisioning and its monthly budget cap.~~ Done.
2. Source licence approvals (Search Console OAuth client first).
3. Model budgets, plus one EU Vertex probe to verify reasoning effort.
4. Core and Portal deploy to the VPS: rebase on the live source, back up the
   database, run the additive migration, then switch on the flag.

## Not done yet (needs gcp-dev or a deploy)

- Run the acceptance scenario against real GCP stores.
- Staging and production roots, the Cloud Build trigger and pinned image
  digests.
- Wire the live BigQuery ML executor and the Search Console client through
  `WorkerContext`.
- Mobile delivery of report-ready notices (not tested).
- Load figures for Cloud Run and Firestore. The in-process burst tests prove
  the rules, not production latency, and the memory store serialises writes.
