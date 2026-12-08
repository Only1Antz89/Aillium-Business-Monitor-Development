# Security and data protection

## Tenant isolation

- The tenant is taken only from the Core-signed assertion. A tenant id in a
  header, query or body is compared and refused if it differs; it never grants
  access (tests: `tests/integration/api-security.test.ts`).
- Every store query is tenant-scoped in code (memory and BigQuery builders);
  GCS objects live under a tenant prefix.
- Department-scoped principals can submit only for departments named in their
  assertion.
- Core sends only the configured IntAillium tenant; other tenants are not
  exported, and report-ready events for another tenant are ignored.

## Least privilege

Separate service accounts per role (api, ingestion, mcp, orchestrator,
scheduler, push, core caller). The MCP account has BigQuery read only. Only
the orchestrator can call Vertex AI or read secrets, and only secrets named on
active sources or model profiles (`WorkerSecrets`). No service account keys:
Core uses Workload Identity Federation.

## Secrets

- Secret Manager holds containers only (`abmd-gsc-oauth-client`); values are
  added by an operator, never by Terraform or committed.
- Core's ES256 signing key exists only in Core's environment on the VPS
  (`ABMD_SIGNING_KEY`). Its public half is served at
  `/.well-known/abmd-jwks.json` and uploaded to the WIF provider.
- The Business Dev app never sees cloud credentials or source credentials;
  source settings show secret names, not values.

## Data minimisation (UK GDPR)

- Exported from AilliumOS: aggregate KPI values per period, department ids,
  names and supervision mode, agent ids, and department summary commentary
  with emails and phone numbers redacted. Not exported: emails, conversations,
  contacts, per-person records, credentials.
- Ingestion bodies are strict schemas: unknown fields are rejected, source
  references must be opaque ids (no `@`).
- External evidence is limited to approved public sources with recorded
  licence terms; stored content is labelled untrusted and never executed or
  followed as instructions.
- Retention (production): evidence 400 days, reports 7 years, snapshots
  90 days (GCS lifecycle + config).
- Before live data: record the lawful basis (legitimate interests, with a
  short LIA) for processing business performance data and any personal data
  incidental in summaries; confirm Google Cloud and Vertex AI data-processing
  terms and EU/UK residency for the chosen model endpoints; add ABMD to the
  record of processing activities.

## Prompt-injection and AI controls

- The strategic model sees only the frozen evidence pack; external text is
  quoted data. Outputs are schema-validated; every report claim needs
  evidence ids; structural verification checks ids, hashes and versions;
  analytical verification (Gemini) checks support and contradictions.
- Recommendations are never executed. Accepting one records a decision only.
- Department agents get a report-only request and no new authority.

## Audit

Writes and reads of reports and evidence are audited with actor, tenant,
resource and outcome. Pipeline runs record every step, attempt and
implementation (mock/fixture/production).
