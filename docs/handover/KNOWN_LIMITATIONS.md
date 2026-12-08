# Known limitations and blockers (end of Stage 1)

## Blockers for live use (need Antz)

1. **No cloud environment.** Nothing is provisioned. `gcp-dev` needs Antz's
   go-ahead, a billing account and a budget (`DEPLOYMENT.md` §0–3).
2. **Terraform validated only in CI.** `terraform fmt` and `validate` pass in
   GitHub Actions; `plan` has never run (it needs a project and credentials).
3. **No paid model budget.** Every paid profile is disabled with £0 budget.
   Claude Opus 5.5 availability, EU endpoint location, reasoning-effort support
   and prices on Vertex AI are unverified (`effortSupport: unverified`).
4. **Core and Portal not deployed.** Branches are off by default. Deploying
   needs a Core release built on the current live line (the 7 Dec
   illium-aligned deploy source is not in GitHub; these branches are based on
   `release/live-vps-20261206`), a DB backup and the additive migration.
5. **Source licences not approved.** All external sources are
   `not_connected`/`awaiting_authorisation` with `approvedForUse: false`.
   Search Console needs an OAuth client and property access.
6. **Data protection.** LIA / lawful basis and processor terms not yet recorded.

## Functional gaps (by design for Stage 1)

- All intelligence is mock (Gemini Stage 2). Business Dev will show
  "intelligence unavailable" states until production workers are registered.
- KPIs with no AilliumOS source are sent as missing: demo-to-pilot
  conversion (no demo/pilot stages), first-week activation and week-four usage
  (no customer businesses onboarded; definitions await owner approval),
  monthly recurring revenue (no subscription billing), paid commitments.
- `qualified_enquiries` uses lead status at export time (a lead qualified
  after its day is not re-sent; corrections need a Stage 3 re-export path).
- `agent_workflow_success` can't see manual corrections after completion;
  marked provisional.
- Department summaries: one per department per month; a second human
  submission is refused (409). Agent replies that aren't valid JSON are sent
  as incomplete with a reason.
- Only the summary request owner (first admin or `ABMD_REQUESTER_USER_ID`)
  starts agent requests; if that person lacks access to a department, that
  department's request fails and is retried.
- Business Dev launcher is admin-only behind `VITE_BUSINESS_DEV_ENABLED`;
  Sales & Business Development members reach it from their notices (or the
  URL). No charts yet: tables and figures only (no fake charts).
- Notifications use the existing notification centre; mobile push delivery
  of these notices has **not** been tested.
- Pauses and month-close controls exist in the API (operate scope) but have no
  Portal UI.
- No dedicated rate-limit test; no browser screenshot review of Business Dev.
- Full Core jest suite was not run (only the new spec and the AppModule spec).

## Pre-existing issues seen (not caused by ABMD)

- Portal tests "desktop bell offers clock and hand…" and "Workplace helpers"
  fail on the base branch.
- Portal API contract check lists two missing Core routes under
  `/operating-mode/departments/:id/assist`.
