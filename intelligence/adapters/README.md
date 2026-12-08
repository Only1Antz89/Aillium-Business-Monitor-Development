# intelligence/adapters/

OWNER: Gemini.

External source adapters for the job types `external_collection` and `evidence_normalization`. Initial sources (prepared in the source registry, none active): Google Search Console (secret `abmd-gsc-oauth-client`), ONS, GOV.UK publications, approved competitor public pages. Store raw snapshots through `ctx.objects.put('snapshots', ...)` and return `ExternalEvidence` drafts; every external record is `untrusted: true`. No purchased feeds, no restricted scraping, no live calls without Antz's authorisation.

See `docs/handover/INTELLIGENCE_IMPLEMENTATION.md` for inputs, outputs, storage, error handling, cost control and tests for each job type.
