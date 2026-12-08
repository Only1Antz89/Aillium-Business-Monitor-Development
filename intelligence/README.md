# intelligence/

The intelligence layer of ABMD. **Gemini builds the real implementations here.**
Claude built the worker contract, the mock workers and the registry.

| Path | Owner | What goes here |
|---|---|---|
| `interfaces/` | Claude | `IntelligenceWorker`, `WorkerContext` (records, objects, budget, models, secrets, log). Read-only for Gemini; ask for changes. |
| `mocks/` | Claude | Labelled mock workers for every job type. Never real intelligence. |
| `registry.ts` | Shared | Gemini adds production workers to `PRODUCTION_WORKERS`. A production worker replaces the mock for its job type. |
| `adapters/` | Gemini | External source adapters (Search Console, ONS, GOV.UK, approved competitor pages). `external_collection`, `evidence_normalization`. |
| `analysis/` | Gemini | Evidence classification, market, competitor, brand, economic, regulatory and trend analysis. `evidence_classification`, `performance_analysis`. |
| `forecasting/` | Gemini | BigQuery ML forecasting, backtesting, model selection. `statistical_forecasting`, `historical_backtesting`, `forecast_model_selection`. |
| `learning/` | Gemini | Adaptive learning from recommendation outcomes. `adaptive_learning`. |
| `reasoning/` | Gemini | Evidence pack assembly, Claude Opus 5.5 monthly synthesis, report generation. `evidence_pack_generation`, `strategic_reasoning`. |
| `verification/` | Gemini | Analytical and semantic report verification. `report_verification`. |
| `tests/` | Gemini | Tests for the above. |

Rules (checked by `npm run ownership:check`):

- Gemini code imports only `contracts/src/`, `intelligence/interfaces/`, its own
  folders, and the pure helpers `services/shared/hash.ts` and `services/shared/time.ts`.
  Storage, budgets, models and secrets come through `WorkerContext`.
- Every Gemini source file carries an `OWNER: Gemini` comment.
- Platform code never imports a Gemini implementation except through `registry.ts`.

Start with `docs/handover/GEMINI_HANDOVER.md` and `docs/handover/INTELLIGENCE_IMPLEMENTATION.md`.
