# ABMD architecture

## Components

```text
                AilliumOS VPS (unchanged roles)                         Google Cloud (europe-west2 / EU)
 ┌───────────────────────────────────────────────┐        ┌──────────────────────────────────────────────────┐
 │ Portal  Business Dev app ──► Core /business-dev│──────► │ abmd-api (Cloud Run)  /v1 reads + admin writes   │
 │                                 (allowlist)    │  (1)   │ abmd-mcp (Cloud Run)  read-only MCP              │
 │ Core  daily export 03:15 ──────────────────────│──────► │ abmd-ingestion (Cloud Run) /v1/ingest/*          │
 │       department summaries (request threads)   │        │ abmd-orchestrator (Cloud Run, internal only)     │
 │       /business-monitor/events ◄───────────────│◄────── │   ◄── Cloud Scheduler (daily, month close,       │
 │       /.well-known/abmd-jwks.json              │  (2)   │        resume, outbox)                           │
 └───────────────────────────────────────────────┘        │ Firestore (run state, idempotency, budgets)      │
                                                           │ BigQuery abmd_<env> (append-only revisions)      │
                                                           │ BigQuery abmd_intelligence_<env> (Gemini ML)     │
                                                           │ GCS evidence / reports / snapshots (write-once)  │
                                                           │ Pub/Sub topics + report-ready push → Core (2)    │
                                                           │ Secret Manager, Vertex AI, Monitoring, Budgets   │
                                                           └──────────────────────────────────────────────────┘
```

(1) Every call from Core carries two tokens. (2) Report-ready is a Pub/Sub
push signed by Google for the ABMD push service account.

One container image serves every role (`ABMD_ROLE`). Cloud Run scales to zero.
No Kubernetes, GPUs or always-on model servers.

## Identity

| Hop | Proof |
|---|---|
| Core → Cloud Run (IAM) | Google ID token in `X-Serverless-Authorization`, audience `abmd-<env>-<service>`. Core gets it without a key: Core signs a federation JWT, exchanges it at Google STS (Workload Identity Federation pool provider with Core's uploaded JWKS, condition `client == 'core'`), then calls IAM Credentials `generateIdToken` for the Core caller service account. |
| Core → ABMD (application) | Core-signed ES256 assertion in `Authorization: Bearer`, at most 10 minutes (Core uses 5), claims `tenant_id`, `abmd_scopes`, `client`, `principal_type`, `department_ids`, unique `jti`. Writes consume the `jti` once. ABMD takes the tenant only from this assertion. |
| Scheduler → orchestrator | Google OIDC token for the scheduler service account; orchestrator ingress is internal-only. |
| Pub/Sub → Core | Google OIDC token, audience = Core events URL, email = ABMD push service account, `email_verified`. |
| Portal → Core | The existing AilliumOS session. Core maps roles to ABMD scopes. |

Scopes: `abmd.read` (Business Dev readers), `abmd.admin` (business settings,
objectives, competitors, recommendation decisions), `abmd.operate` (pauses,
month close, budgets), `abmd.ingest` (Core's export service), `abmd.mcp`.
In Core: ADMIN/SUPER_ADMIN get read+admin+operate; members of the department
with canonical key `sales-business-development` get read; others get nothing.

## Data flow

1. **Daily (Core, 03:15 London):** sync departments; fetch the active KPI
   definitions; calculate each KPI for every period that closed (day; ISO
   week on Mondays; month on the 1st); stage the batch in Core's outbox
   (`BusinessMonitorDelivery`); send to `/v1/ingest/observations`. Rules
   without a source in AilliumOS send `missing` with a reason.
2. **Daily (ABMD, Scheduler):** daily cycle: observations check → external
   collection (due, licensed sources only) → intelligence processing
   (normalisation, classification, performance analysis) → dashboard summary
   → source freshness → material changes.
3. **Month close (ABMD):** month-end notice → wait for department summaries
   until deadline + grace → data cutoff → forecasting (+ backtesting, model
   selection) → adaptive learning → evidence pack (frozen, hashed) → strategic
   report (Claude Opus 5.5 via Vertex, budget-reserved) → verification
   (structural gate + Gemini analytical) with at most one correction attempt
   → publication → report-ready event.
4. **Department summaries (Core):** during working hours Core asks each
   active department agent once per month through an ordinary request thread
   ("report only"); the reply is parsed as commentary; contact details are
   redacted. Sales (human-supervised) and agent-less departments get a notice
   and submit through Business Dev. A reply that can't be read is sent as
   incomplete, not guessed at.
5. **Report ready:** Pub/Sub push → Core verifies → one AilliumOS notice per
   recipient per report version (admins and Sales & Business Development
   members), no report content, link only. Fixture/mock reports never alert.

## Storage model

- Records are append-only revisions keyed by id (`revision`, `recordedAt`,
  `recordedBy`, `changeReason`, `supersedesRevision`, `dataOrigin`). Reads
  take the latest revision, or the latest as of a cutoff.
- Objects are write-once (same bytes is idempotent, different bytes refused).
- Run state, idempotency keys, budget reservations and pauses are in
  Firestore transactions.

## Honest states

The API returns explicit states instead of empty charts:
`collecting_initial_data`, `insufficient_history`,
`awaiting_departmental_submissions`, `source_not_connected`,
`forecasting_not_configured`, `intelligence_unavailable`,
`awaiting_first_report`. KPI points carry a data-quality state (`missing`,
`zero`, `stale`, `provisional`, `verified`, `not_applicable`,
`insufficient_evidence`). There is no overall business-health percentage.

## Failure handling

- Worker errors `budget_exhausted`, `paused`, `unavailable`, `forbidden` block
  the run with a reason; timeouts fail the step and mark open model
  reservations `ambiguous` (treated as billed until reconciled).
- A new month-close run after a failure needs an explicit operator rerun.
- Every outbound event goes through an outbox, dispatched once per event id.
- Core's outbox retries ABMD outages on the next run and stops on rejections.
