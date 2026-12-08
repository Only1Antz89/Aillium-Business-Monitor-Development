# Prompt to resume Claude (ABMD Stage 3)

Use only after Antz decides to resume. Copy below the line.

---

Resume ABMD Stage 3 as the infrastructure and integration developer.

Repositories (branch `claude/project-thread-cf1q9g` unless Antz names
another): `Only1Antz89/Aillium-Business-Monitor-Development`,
`intaillium/aillium-core`, `intaillium/aillium-portal`. Read
`AGENTS.md`, `docs/handover/RESUME_CLAUDE.md`, `TEST_RESULTS.md`,
`KNOWN_LIMITATIONS.md`, Gemini's notes in `INTELLIGENCE_IMPLEMENTATION.md`
and change requests in `SHARED_CONTRACTS.md`, and project memory
(`aillium-business-monitor`).

Then:

1. Review and integrate Gemini's Stage 2 work: apply accepted contract
   changes, regenerate contracts, run every check and the acceptance scenario
   with production workers injected, and report results exactly.
2. Bring Core and Portal up to the current live line and rerun their tests
   and builds.
3. Work through the Stage 3 list in `RESUME_CLAUDE.md`.

Gates: do not provision Google Cloud resources, enable paid APIs or model
budgets, upload live data or deploy to the VPS without Antz's explicit
go-ahead for that step in the thread. Ask for each with a clear decision.
Keep Sales human-supervised, give department agents no new authority, never
auto-execute recommendations, never publish an unverified report, never show
test data as real, never show missing as zero.
