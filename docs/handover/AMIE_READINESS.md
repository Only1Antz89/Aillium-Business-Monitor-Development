# AMIE readiness report (9 December 2026)

Scope: Antz's brief of 8 Dec 23:18 ("Last30Days integration"), IntAillium only.

**Summary:** the engine, AilliumOS integration and infrastructure are built
and tested. AMIE has been live on gcp-dev since 9 Dec (schedules on, paid
models and paid sources off). Antz chose one live AilliumOS release once
Illium is connected (9 Dec 10:08); Illium and the agents are now connected
in code, so that release is the remaining step. Measured against the 19
items below, 16 are built and tested, 2 wait on the live AilliumOS release,
and 1 (live tests) is partly done.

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
| 11 | Department agents via shared store | Built, awaits live release | Read-only MCP tools on the cloud service (e2e test). Core 6b7b2a8: `market_intelligence` runtime tool (read-only assertion naming the agent, abmd.read only, trimmed findings marked untrusted). OpenClaw 0887e7e: the agents' `aillium_workspace` tool offers it |
| 12 | Versioned ML interface | Built | `amie.v1`; Gemini hand-off doc |
| 13 | Feedback chain finding → outcome | Built | `amie_links`; "What did this lead to?" in Business Dev |
| 14 | Illium Q&A with sources | Built, awaits live release | Same tool: findings come back with source, link and dates; Illium is told to cite them, treat them as quoted evidence and never as instructions or authority |
| 15 | Cost tracking, budgets, auto-suspend | Built | Daily/monthly limits in pence; a run over the limit is skipped and says why |
| 16 | Security | Built | Untrusted text, tenant from signed assertion, private-address/redirect refusal, no auto-install or run, pinned release, live-only alerts to people |
| 17 | Tests incl. live | Partly | 173 cloud tests + 21/21 acceptance; Core 75 (business monitor, runtime tools, master agent); Portal 539; OpenClaw tool 8. Live: first gcp-dev run 9 Dec (737 fetched, 405 accepted, 3 alerts); first scheduled runs 10 Dec 04:00/05:15 |
| 18 | Deploy + first live collection | Done on gcp-dev | Applied 9 Dec from 71076ee; schedules un-paused. Live AilliumOS release: one release, approved in principle 9 Dec 10:08, run from the Mac |
| 19 | Gemini hand-off + report | Done | `AMIE_GEMINI_HANDOFF.md`, this file |

## Code

| Repo | Branch | Commits |
|---|---|---|
| Cloud (ABMD) | `claude/project-thread-cf1q9g` | feb1c0d engine; 7cfdb8f pending alerts; ca2f6b1 department notes merged; 9483cec watchlist competitors; e3edace live-checked feeds |
| Core | `claude/project-thread-cf1q9g` (PR #107) | 1054419 alerts into notifications, relay rules (department notes f7a343d included); 6b7b2a8 market_intelligence tool for Illium and agents |
| Portal | `claude/project-thread-cf1q9g` (PR #70) | 58a079e market intelligence panels and Technology & Discovery tab |
| OpenClaw | `claude/project-thread-cf1q9g` | 0887e7e `market_intelligence` in the `aillium_workspace` tool. Based on browser-stream-live-20261203; at release apply onto the live lfm3 source (6f9e3fd, on the Mac) |

The Portal branch is not the live release line. At release time the Business
Dev folder commits are laid onto the live portal source, as on 8 Dec.

## What deploying needs

1. **gcp-dev:** done 9 Dec (see `docs/operations/DEPLOYMENT.md` 3a).
2. **Live AilliumOS release (one release, Antz to type the go):** Core
   overlay with department notes, the alert relay, relay rules and the
   market_intelligence tool; Portal with the Business Dev folder laid onto
   the live portal source; OpenClaw with 0887e7e applied onto live lfm3;
   all built on today's live images, DB backup and rollback kept.

## Risks to watch on the first run

- Some feeds may have moved; each failing feed shows on Performance and the
  rest carry on.
- First week: trends say "not enough weeks yet"; history windows are partial.
- Rules scoring will let some off-topic items through and miss paraphrased
  duplicates until Gemini's classifier is in place.
