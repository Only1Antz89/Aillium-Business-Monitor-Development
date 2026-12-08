# Cloud environment

## Deployment status (8 Dec 2026)

**No Google Cloud resources exist.** No project, bucket, dataset, service,
secret or billing budget has been created. No paid API is enabled. No live
AilliumOS data has been sent anywhere. Core and Portal changes are on a
branch, off by default, and not deployed to the VPS.

Staging is therefore not available. Gemini can build and test locally
against in-memory stores, fixtures and recorded HTTP fixtures. Anything that
needs real BigQuery ML, Vertex AI or external APIs waits for Antz to
authorise `gcp-dev`.

## Environments

| Env | Config | Store | Mocks | Fixture data | Notes |
|---|---|---|---|---|---|
| `local` | `config/environments/local.json` | memory | allowed | yes | `npm run dev` |
| `test` | `test.json` | memory | allowed | yes | vitest, acceptance |
| `gcp-dev` | `gcp-dev.json` | GCP | allowed | yes, labelled | confirmation `deploy abmd dev` |
| `gcp-staging` | `gcp-staging.json` | GCP | no | no | `deploy abmd staging` |
| `production` | `production.json` | GCP | no | no | `deploy abmd production` |

Region `europe-west2`; BigQuery location `europe-west2`; model endpoint
location `eu` required, no substitution.

## Planned resources (Terraform module `infrastructure/terraform/modules/abmd`)

- Cloud Run v2: `abmd-<env>-api`, `-ingestion`, `-mcp`, `-orchestrator`
  (internal ingress), custom audiences `abmd-<env>-<service>`, scale to zero.
- Cloud Scheduler: daily cycle, month-close check, resume, outbox (paused at
  creation).
- BigQuery: `abmd_<env>` (platform tables) and `abmd_intelligence_<env>`
  (Gemini ML).
- Firestore database `abmd-<env>`; GCS buckets `<project>-abmd-<env>-evidence`,
  `-reports`, `-snapshots` with lifecycle rules.
- Pub/Sub topics `abmd-<env>-*`, report-ready push subscription to Core with
  OIDC, dead-letter topic.
- Service accounts: api, ingestion, mcp, orchestrator, scheduler, push, core.
- Workload Identity pool/provider for Core (JWKS uploaded).
- Secret Manager containers (names only): `abmd-gsc-oauth-client`.
- Artifact Registry `abmd-<env>`; Monitoring alerts; optional billing budget.

## Secret and variable names (never values)

ABMD services: `ABMD_ENV`, `ABMD_ROLE`, `ABMD_GCP_PROJECT_ID`,
`ABMD_VERTEX_LOCATION`, `ABMD_CORE_ISSUER`, `ABMD_CORE_JWKS_URI`,
`ABMD_CORE_EVENTS_URL`, `ABMD_INTAILLIUM_TENANT_ID`, `ABMD_INTERNAL_AUDIENCE`,
`ABMD_SCHEDULER_SERVICE_ACCOUNTS`, `ABMD_LOG_LEVEL`; local only:
`ABMD_CORE_JWKS_JSON`, `ABMD_LOCAL_INTERNAL_KEY`, `ABMD_CONFIG_DIR`.

Core: `BUSINESS_MONITOR_ENABLED`, `ABMD_TENANT_ID`, `ABMD_API_URL`,
`ABMD_API_AUDIENCE`, `ABMD_INGESTION_URL`, `ABMD_INGESTION_AUDIENCE`,
`ABMD_ASSERTION_ISSUER`, `ABMD_ASSERTION_AUDIENCE`, `ABMD_SIGNING_KEY`
(secret, VPS env only), `ABMD_SIGNING_KEY_ID`, `ABMD_WIF_PROVIDER`,
`ABMD_CORE_CALLER_SA`, `ABMD_EVENTS_AUDIENCE`, `ABMD_PUSH_SA_EMAIL`,
`ABMD_REQUESTER_USER_ID`. Portal build: `VITE_BUSINESS_DEV_ENABLED`.

## Dependencies

Node 22, TypeScript (ESM, NodeNext), zod 4, express 5, jose 6,
google-auth-library, `@google-cloud/{bigquery,firestore,pubsub,storage}`,
vitest. Terraform ≥ 1.9 with `hashicorp/google ~> 8.12`.
