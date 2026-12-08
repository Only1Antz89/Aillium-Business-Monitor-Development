/**
 * Production evidence normalisation worker (`evidence_normalization`).
 * Deduplicates by canonical URL + content hash, normalises UTC timestamps
 * and sanitises titles/classifications.
 *
 * OWNER: Gemini
 */
import type { ImplementationRef } from '../../contracts/src/common.js';
import type { ExternalEvidence } from '../../contracts/src/entities.js';
import type { IntelligenceWorker } from '../interfaces/index.js';
import { canonicalizeUrl, sanitizeUntrustedText, toUtcIsoOrNull } from './http.js';
import type { ExternalEvidenceDraft } from './sources.js';

export const EVIDENCE_NORMALIZATION_IMPL: ImplementationRef = {
  kind: 'production',
  id: 'abmd.gemini.evidence_normalization',
  version: '1.0.0',
};

export const evidenceNormalizationWorker: IntelligenceWorker<'evidence_normalization'> = {
  jobType: 'evidence_normalization',
  implementation: EVIDENCE_NORMALIZATION_IMPL,

  async run(ctx) {
    const raw = (await ctx.records.list<ExternalEvidence>('external_evidence', {
      limit: 500,
      orderBy: { field: 'retrievedAt', direction: 'asc' },
    })).items;

    if (!raw.length) {
      return { status: 'succeeded', output: { evidence: [] } };
    }

    const seenKeys = new Set<string>();
    const normalized: ExternalEvidenceDraft[] = [];

    for (const item of raw) {
      if (ctx.signal.aborted) {
        return { status: 'failed', error: { code: 'aborted', message: 'Evidence normalisation aborted', retryable: true } };
      }

      const normUrl = item.url ? canonicalizeUrl(item.url) : null;
      const normTitle = sanitizeUntrustedText(item.title, 480) || 'External evidence';
      const normPublished = toUtcIsoOrNull(item.publishedAt);
      const normRetrieved = toUtcIsoOrNull(item.retrievedAt) ?? ctx.now().toISOString();
      const normRetention = toUtcIsoOrNull(item.retentionUntil) ?? new Date(ctx.now().getTime() + 30 * 86_400_000).toISOString();
      const normClassification = item.classification
        ? {
            labels: [...new Set(item.classification.labels.map((l) => l.trim().toLowerCase()).filter(Boolean))].slice(0, 20),
            relevance: Math.min(1, Math.max(0, item.classification.relevance)),
            summary: sanitizeUntrustedText(item.classification.summary, 1900),
          }
        : null;

      const dedupeKey = `${normUrl ?? 'no-url'}::${item.contentHash ?? normTitle.toLowerCase()}`;
      if (seenKeys.has(dedupeKey)) {
        continue;
      }
      seenKeys.add(dedupeKey);

      const changed =
        normUrl !== item.url ||
        normTitle !== item.title ||
        normPublished !== item.publishedAt ||
        normRetrieved !== item.retrievedAt ||
        normRetention !== item.retentionUntil ||
        JSON.stringify(normClassification) !== JSON.stringify(item.classification);

      if (changed) {
        normalized.push({
          entity: 'external_evidence',
          id: item.id,
          sourceId: item.sourceId,
          category: item.category,
          title: normTitle,
          url: normUrl,
          publishedAt: normPublished,
          retrievedAt: normRetrieved,
          contentUri: item.contentUri,
          contentHash: item.contentHash,
          untrusted: true,
          licence: item.licence,
          retentionUntil: normRetention,
          classification: normClassification,
          implementation: EVIDENCE_NORMALIZATION_IMPL,
        });
      }
    }

    return {
      status: 'succeeded',
      output: { evidence: normalized.slice(0, 5000) },
    };
  },
};
