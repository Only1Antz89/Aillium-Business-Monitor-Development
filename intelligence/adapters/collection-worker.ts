/**
 * Production external collection worker (`external_collection`).
 *
 * OWNER: Gemini
 */
import type { ImplementationRef } from '../../contracts/src/common.js';
import type { SourceRegistryEntry } from '../../contracts/src/entities.js';
import type { IntelligenceWorker, JobOutput } from '../interfaces/index.js';
import { defaultHttpFetcher, type HttpFetcher } from './http.js';
import { collectFromSource, type ExternalEvidenceDraft } from './sources.js';

export const EXTERNAL_COLLECTION_IMPL: ImplementationRef = {
  kind: 'production',
  id: 'abmd.gemini.external_collection',
  version: '1.0.0',
};

export interface ExternalCollectionDeps {
  fetcher?: HttpFetcher;
}

export function createExternalCollectionWorker(deps: ExternalCollectionDeps = {}): IntelligenceWorker<'external_collection'> {
  const fetcher = deps.fetcher ?? defaultHttpFetcher;

  return {
    jobType: 'external_collection',
    implementation: EXTERNAL_COLLECTION_IMPL,

    async run(ctx) {
      const sourcesList = (await ctx.records.list<SourceRegistryEntry>('source_registry', { limit: 200 })).items;
      const byId = new Map(sourcesList.map((s) => [s.sourceId, s]));
      const paramIds = Array.isArray(ctx.job.params.sourceIds)
        ? ctx.job.params.sourceIds.filter((x): x is string => typeof x === 'string')
        : null;

      const requestedIds = paramIds ?? sourcesList.filter((s) => s.status === 'active' && s.licensing.approvedForUse).map((s) => s.sourceId);
      const evidence: ExternalEvidenceDraft[] = [];
      const sourceHealth: JobOutput<'external_collection'>['sourceHealth'] = [];

      for (const sourceId of requestedIds) {
        if (ctx.signal.aborted) {
          return {
            status: 'failed',
            error: { code: 'aborted', message: 'External collection aborted at deadline', retryable: true },
          };
        }

        const refreshedAt = ctx.now().toISOString();
        const source = byId.get(sourceId);
        if (!source) {
          sourceHealth.push({ sourceId, ok: false, error: `Unknown source ${sourceId}`, refreshedAt });
          continue;
        }

        // Respect source-level pause controls before attempting collection.
        try {
          await ctx.assertNotPaused(sourceId);
        } catch (err) {
          sourceHealth.push({
            sourceId,
            ok: false,
            error: err instanceof Error ? err.message.slice(0, 900) : 'Source paused',
            refreshedAt,
          });
          continue;
        }

        if (source.status !== 'active' || !source.licensing.approvedForUse) {
          sourceHealth.push({
            sourceId,
            ok: false,
            error: `Source ${sourceId} is ${source.status} (licence approved=${source.licensing.approvedForUse})`,
            refreshedAt,
          });
          continue;
        }

        const remainingQuota = source.rateLimit.dailyQuota ?? 100;
        const retentionUntilIso = new Date(ctx.now().getTime() + source.retention.days * 86_400_000).toISOString();

        try {
          const outcome = await collectFromSource({
            ctx,
            source,
            fetcher,
            implementation: EXTERNAL_COLLECTION_IMPL,
            remainingQuota,
            nowIso: refreshedAt,
            retentionUntilIso,
          });
          evidence.push(...outcome.evidence);
          sourceHealth.push({
            sourceId,
            ok: outcome.ok,
            error: outcome.error,
            refreshedAt: ctx.now().toISOString(),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.log.warn('External source collection failed', { sourceId, error: msg });
          sourceHealth.push({
            sourceId,
            ok: false,
            error: msg.slice(0, 900),
            refreshedAt: ctx.now().toISOString(),
          });
        }
      }

      return {
        status: 'succeeded',
        output: {
          evidence: evidence.slice(0, 5000),
          sourceHealth: sourceHealth.slice(0, 200),
        },
      };
    },
  };
}

export const externalCollectionWorker = createExternalCollectionWorker();
