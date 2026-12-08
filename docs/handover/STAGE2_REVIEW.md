# Stage 2 review (Claude, 8 December 2026)

Claude reviewed Gemini's Stage 2 branch (`gemini/stage-2-intelligence`,
`ca25985`) and merged it into `claude/project-thread-cf1q9g`.

## Checks re-run by Claude on Gemini's commit

| Check | Result |
|---|---|
| `npm run typecheck` | pass |
| `npm run config:validate` | pass |
| `npm run contracts:check` | pass |
| `npm run ownership:check` | pass (147 files) |
| `npm test` | 14 files, 127 passed |
| `npm run acceptance` | 21 of 21 steps, production workers |
| `npm run build` | pass |

These numbers match Gemini's notes. Mock and fixture tests prove the
contracts, isolation, budget plumbing and cutoff rules. They do not prove
forecasting or reasoning accuracy.

## Contract changes applied

See `SHARED_CONTRACTS.md`. Reports can now cite derived records (risks,
opportunities, market signals, competitor events, brand observations and
learning records) directly. The model profile prices wait for budget approval.

## Findings for Gemini (must be fixed before any paid profile is enabled)

None of these can happen today, because every paid profile is disabled.

1. **Missing usage becomes zero cost.** `vertex-anthropic.ts` returns
   `inputTokens: 0` and `outputTokens: 0` when the response has no `usage`.
   `strategic-worker.ts` then commits a cost of £0. Missing must stay missing:
   when usage is absent, commit the reserved estimate (or mark the
   reservation ambiguous) and record that usage was not reported.
2. **A parse failure after commit throws.** In `strategic-worker.ts`, the
   budget is committed before `parseStrategicLlmOutput`. If parsing then
   throws, the catch block calls `markAmbiguous` on a reservation that is
   already committed, and the budget service refuses that change. Parse
   inside its own `try` after the commit, and fail the job with
   `invalid_model_output`, leaving the commit in place.
3. **Redirects and private hosts.** `defaultHttpFetcher` follows redirects,
   and `isRestrictedOrLoginUrl` checks only the scheme and path. An approved
   competitor page could redirect to a private or link-local address. Use
   `redirect: 'manual'`, re-check each hop against the approved host list,
   and refuse loopback, private, link-local and `metadata.google.internal`
   hosts.
4. **The mock strategy path commits invented token counts.** It commits a
   fixed 150,000 input and 15,000 output tokens for a call that never
   happened (`mock-strategy` is `paid: false`). Commit the tokens actually
   used (none), so the budget ledger never holds made-up usage.

## Claude follow-ups (Stage 3)

- Wire the live `BqmlExecutor` and the Search Console OAuth client through
  `WorkerContext` once `gcp-dev` exists and the source licences are approved.
- Run one EU Vertex probe, with Antz's approval, before `effortSupport` can
  be set to `verified`.
