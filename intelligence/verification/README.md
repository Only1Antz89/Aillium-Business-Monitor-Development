# intelligence/verification/

OWNER: Gemini.

`report_verification`: the analytical and semantic layer. Bound to the exact report version, content hash and evidence pack hash. Outcomes: ready, needs_correction, cannot_verify. The platform runs the structural layer itself and allows one correction attempt.

See `docs/handover/INTELLIGENCE_IMPLEMENTATION.md` for inputs, outputs, storage, error handling, cost control and tests for each job type.
