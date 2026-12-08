# Instructions for AI developers (Claude, Gemini)

This repository is shared by two AI developers with a fixed split. Read
`README.md`, then your handover document:

- Gemini: `docs/handover/GEMINI_HANDOVER.md`
- Claude: `docs/handover/RESUME_CLAUDE.md`

## Hard rules

1. **No billable resources, deploys, paid API calls or live data uploads**
   without Antz's explicit written go-ahead for that specific step. Terraform
   roots refuse to apply without a typed confirmation variable.
2. Stay inside your paths (`ownership.json`). Run `npm run ownership:check`.
   To change a shared contract, propose it in `docs/handover/SHARED_CONTRACTS.md`.
3. Gemini code reaches storage, budgets, models and secrets only through
   `WorkerContext`. Never import `services/` (except `services/shared/hash.ts`
   and `services/shared/time.ts`).
4. Never show fixture, mock or synthetic data as genuine. Every record carries
   `dataOrigin`; the UI labels anything that is not `live`.
5. Never substitute zero for missing information. Missing is `missing`.
6. No silent model, region or reasoning-effort downgrades. Maximum effort stays
   disabled. Paid model profiles stay `enabled: false` until a budget is
   approved (`budgetApprovedBy`).
7. Never publish a report that has not passed both structural and analytical
   verification for that exact version.
8. Never trust a caller-supplied tenant id. The tenant comes from the signed
   Core assertion.
9. Do not export raw emails, conversations, employee-level records or
   credentials from AilliumOS. Aggregates and opaque ids only.
10. UK English in user-facing text, £ and UK dates, Europe/London periods,
    UTC storage.

## Before you push

```bash
npm run typecheck && npm run config:validate && npm run contracts:check \
  && npm run ownership:check && npm test && npm run acceptance
```

Do not claim mock tests prove forecasting or reasoning accuracy.
