# AMIE readiness report (9 December 2026)

Scope: Antz's brief of 8 Dec 23:18 ("Last30Days integration"), IntAillium only.

**Summary:** the engine, AilliumOS integration and infrastructure are built
and tested. Nothing has been deployed yet: gcp-dev is waiting for the Mac,
and the live AilliumOS release needs a separate go-ahead. Measured against
the 19 items below, 14 are built and tested, 2 are built and wait on
deployment, 2 are partly done (agents and Illium reaching the tools from
inside AilliumOS; live tests in the cloud), and 1 waits on the deploy itself.

## Scorecard

| # | Brief item | State | Evidence |
|---|---|---|---|
| 1 | Last30Days as a replaceable engine | Built | Pinned v4.9.0 commit f23d180, hash-checked in the image; engine behind `ENGINES` map; headless run verified 8 Dec |
| 2 | Provider registry with rights | Built | 36 providers, 27 on (all free), 9 off with reasons; API refuses paid/restricted |
| 3 | Free-first sources | Built | No paid key, no model call in AMIE; cost shown in £ |
| 4 | Deterministic filtering | Built | `amie-rules-v1`, spam/promotion/injection tests |
| 5 | Daily, weekly, monthly, alerts | Built, not deployed | Daily job + weekly comparison; monthly via evidence mirror; alerts capped 3/day |
| 6 | History beyond 30 days | Built | Canonical URL, content hash, simhash, clusters, first/last seen, 30–365 day windows marked partial |
| 7 | Corroboration without inflation | Built | Repeat sightings never re-scored; only distinct publishers corroborate (e2e test) |
| 8 | Relevance, popularity not evidence | Built | Popularity factor fixed at 0 (unit + UI test) |
| 9 | Fact/opinion/claim/speculation/prediction labels | Built | `claimType` on every finding, shown in Business Dev |
| 10 | Business Dev tabs | Built, not deployed | Overview, Market Intelligence, Competitors, Technology & Discovery (new), Reports, Settings, Performance; 29 Business Dev tests |
| 11 | Department agents via shared store | Partly | 5 read-only MCP tools on the cloud service (e2e test). Core does not yet connect its agents to them |
| 12 | Versioned ML interface | Built | `amie.v1`; Gemini hand-off doc |
| 13 | Feedback chain finding → outcome | Built | `amie_links`; "What did this lead to?" in Business Dev |
| 14 | Illium Q&A with sources | Partly | The tools return source links and dates; wiring Illium and department agents in Core to the ABMD tools (abmd.mcp scope) is the next piece |
| 15 | Cost tracking, budgets, auto-suspend | Built | Daily/monthly limits in pence; a run over the limit is skipped and says why |
| 16 | Security | Built | Untrusted text, tenant from signed assertion, private-address/redirect refusal, no auto-install or run, pinned release, live-only alerts to people |
| 17 | Tests incl. live | Partly | 168 cloud tests + 21/21 acceptance; Core 46; Portal 539. Live: Last30Days run 8 Dec; feeds checked live from the Mac 8 Dec; first cloud run pending |
| 18 | Deploy + first live collection | Waiting | Approved for gcp-dev 9 Dec 07:10; needs the Mac. Live release: separate decision |
| 19 | Gemini hand-off + report | Done | `AMIE_GEMINI_HANDOFF.md`, this file |

## Code

| Repo | Branch | Commits |
|---|---|---|
| Cloud (ABMD) | `claude/project-thread-cf1q9g` | feb1c0d engine; 7cfdb8f pending alerts; ca2f6b1 department notes merged; 9483cec watchlist competitors; e3edace live-checked feeds |
| Core | `claude/project-thread-cf1q9g` (PR #107) | 1054419 alerts into notifications, relay rules (department notes f7a343d included) |
| Portal | `claude/project-thread-cf1q9g` (PR #70) | 58a079e market intelligence panels and Technology & Discovery tab |

The Portal branch is not the live release line. At release time the Business
Dev folder commits are laid onto the live portal source, as on 8 Dec.

## What deploying needs

1. **gcp-dev (approved):** from the Mac, build both images from
   `claude/project-thread-cf1q9g`, set `image` and `amie_image`, apply
   (adds 8 tables, the AMIE job and a paused schedule), run the job once by
   hand, check `/v1/amie/performance`. Steps: `docs/operations/DEPLOYMENT.md` 3a.
2. **Live AilliumOS release (needs Antz):** Core overlay with the alert
   relay and relay rules; Portal build with the new panels; both built on
   today's live images; rollback kept.

## Risks to watch on the first run

- Some feeds may have moved; each failing feed shows on Performance and the
  rest carry on.
- First week: trends say "not enough weeks yet"; history windows are partial.
- Rules scoring will let some off-topic items through and miss paraphrased
  duplicates until Gemini's classifier is in place.
