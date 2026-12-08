# Aillium Business Monitor & Development (ABMD)

ABMD is the cloud business-intelligence service behind the **Business Dev**
app in AilliumOS. It collects aggregate KPIs and monthly department summaries
from AilliumOS, gathers approved public market evidence, forecasts, writes a
verified monthly strategy report, and serves it to AilliumOS through a
versioned REST API and a read-only MCP server.

Heavy processing runs in Google Cloud (UK/EU regions), not on the AilliumOS
VPS. In this release only the IntAillium business is onboarded.

> **Status (8 Dec 2026): Stage 1 complete in code. Nothing is deployed.**
> No Google Cloud resources exist, no paid APIs are enabled and no live data
> has been uploaded. Intelligence workers are labelled mocks until Gemini's
> Stage 2. See `docs/handover/`.

## Who builds what

| Area | Owner |
|---|---|
| Infrastructure (Terraform), CI/CD, IAM, secrets, storage, ingestion, orchestration, REST API, MCP, publication gate, AilliumOS Core and Portal integration, contracts | Claude |
| External adapters, evidence classification, analysis, forecasting (BigQuery ML), backtesting, model selection, adaptive learning, evidence packs, Claude Opus 5.5 monthly synthesis, analytical verification | Gemini |

Ownership is enforced by `ownership.json` and `npm run ownership:check`.

## Repository map

```text
contracts/src/          Shared zod contracts (entities, API, events, config, intelligence jobs)
contracts/generated/    JSON Schema, OpenAPI 3.1 and MCP tool schemas (generated, checked in CI)
services/
  api/                  REST API (/v1) and ingestion routes, auth, rate limits, audit
  mcp/                  Read-only MCP server (16 tools), stateless JSON-RPC
  orchestration/        Daily cycle and month-close pipelines, worker runner, scheduler
  publication/          Publication gate and report-ready outbox
  domain/               Business profile, objectives, KPIs, departments, insights
  shared/               Config, auth, stores (memory + GCP), budget, time, hashing
  main.ts runtime.ts    Entry point: ABMD_ROLE=api|ingestion|mcp|orchestrator|all
intelligence/
  interfaces/           IntelligenceWorker + WorkerContext (Claude)
  mocks/                Labelled mock workers (Claude)
  registry.ts           Worker resolution (shared: Gemini registers production workers)
  adapters/ analysis/ forecasting/ learning/ reasoning/ verification/ tests/   Gemini
config/environments/    local, test, gcp-dev, gcp-staging, production
fixtures/intaillium/    Labelled fixture business (never shown as real)
infrastructure/terraform/  Module + dev/staging/prod roots (not applied)
tests/                  unit, contract, integration (security), e2e (21-step acceptance)
docs/                   architecture, operations, handover
```

Related repositories (branch `claude/project-thread-cf1q9g`):

- `intaillium/aillium-core`: `src/business-monitor/` (daily export, department
  summaries, Business Dev relay, report-ready alerts, signing key JWKS).
- `intaillium/aillium-portal`: `src/os/apps/business-dev/` (Business Dev app).

## Commands

```bash
npm ci
npm run typecheck
npm test                 # 105 tests
npm run acceptance       # 21-step mock end-to-end scenario, prints a table
npm run contracts:check  # generated schemas up to date
npm run ownership:check  # Claude/Gemini boundaries
npm run config:validate
npm run dev              # local, in-memory, all roles on :8080 (fixture mode)
npm run build && node dist/services/main.js api
```

Node 22+. Local runs use in-memory stores and never call Google Cloud.

## Read next

- `docs/architecture/ARCHITECTURE.md`: components, data flow, identity
- `docs/operations/DEPLOYMENT.md`: deploy and rollback (not yet authorised)
- `docs/operations/SECURITY.md`: tenant isolation, data protection, UK GDPR
- `docs/handover/GEMINI_HANDOVER.md`: start here if you are Gemini
- `docs/handover/RESUME_CLAUDE.md`: start here if you are Claude resuming Stage 3
