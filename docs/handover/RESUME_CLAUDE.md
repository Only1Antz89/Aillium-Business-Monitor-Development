# Resuming Claude (Stage 3)

**Stage 3 starts only when Antz says "resume".** Until then Claude makes no
changes beyond answering questions.

## Where Stage 1 left things (8 Dec 2026)

| Repo | Branch | Commit | Base |
|---|---|---|---|
| Only1Antz89/Aillium-Business-Monitor-Development | `claude/project-thread-cf1q9g` | `043991a` (CI green), plus this docs update | empty repo |
| intaillium/aillium-core | `claude/project-thread-cf1q9g` | `af0b3c4` | `419a3e2` = `release/live-vps-20261206` |
| intaillium/aillium-portal | `claude/project-thread-cf1q9g` | `52f4dca` | `32524c3` = `release/live-vps-20261206` |

Nothing is deployed or provisioned. See `CLOUD_ENVIRONMENT.md`,
`KNOWN_LIMITATIONS.md`, `TEST_RESULTS.md`.

## First steps when resumed

1. Read Gemini's merged work and `INTELLIGENCE_IMPLEMENTATION.md` "Gemini
   notes" and `SHARED_CONTRACTS.md` change requests. Apply accepted contract
   changes, regenerate (`npm run contracts:generate`), keep tests green.
2. Run the full checks (`AGENTS.md` "Before you push") and the acceptance
   scenario with Gemini's production workers injected.
3. Check CI on all three branches (Terraform validate result especially).
4. Rebase Core/Portal onto whatever is live then (check memory and the live
   VPS images; the live line moves often), rerun Core `tsc`, build and the
   Business Monitor spec, Portal tests and build.
5. Ask Antz, one decision at a time, for: `gcp-dev` provisioning and budget;
   source licence approvals; model budget approvals; Core/Portal deploy.

## Stage 3 work list (Claude's side)

- Provision `gcp-dev` per `DEPLOYMENT.md` once authorised; run the
  acceptance scenario against real GCP stores with fixture data.
- Staging and production roots; Cloud Build trigger; image digests pinned.
- Core: re-export/correction path for late changes (send `correction` with a
  reason), more KPI rules when sources exist (billing, onboarding,
  demo/pilot stages), department summary resubmission, metrics on the outbox.
- Portal: charts from real series (no fake data), pause/month-close
  controls for operators, recommendation → Project/To-Do linking
  (`/v1/recommendations/:id/link-work`), outcome recording UI.
- Verify mobile delivery of report-ready notices before claiming it.
- Dedicated rate-limit and load tests; screenshot review of Business Dev.

## Claude Stage 3 prompt

See `CLAUDE_STAGE3_PROMPT.md`.
