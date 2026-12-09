/**
 * Production analytical report verification worker (`report_verification`).
 * Performs semantic and factual verification bound to `reportContentHash` and
 * `evidencePackHash`: checks manifest membership, missing-as-zero errors,
 * directional contradictions, department commentary masquerading as verified
 * fact, recommendation baseline consistency and data limitation disclosures.
 *
 * OWNER: Gemini
 */
import type { EvidenceRef, ImplementationRef } from '../../contracts/src/common.js';
import type { ModelProfile } from '../../contracts/src/config.js';
import type {
  KpiObservation,
  MonthlyEvidencePack,
  MonthlyReport,
  ReportVerification,
  StrategicRecommendation,
} from '../../contracts/src/entities.js';
import { deterministicId, hashOf, sha256 } from '../../services/shared/hash.js';
import type { IntelligenceWorker, WorkerContext } from '../interfaces/index.js';
import type { FrozenEvidencePackPayload } from '../reasoning/evidence-pack-worker.js';

export const REPORT_VERIFICATION_IMPL: ImplementationRef = {
  kind: 'production',
  id: 'abmd.gemini.report_verification',
  version: '1.0.0',
};

export interface VerificationLlmClient {
  verify(input: {
    profile: ModelProfile;
    report: MonthlyReport;
    pack: FrozenEvidencePackPayload;
    signal: AbortSignal;
  }): Promise<{
    unsupportedClaims: Array<{ path: string; claim: string; reason: string }>;
    contradictions: Array<{ path: string; detail: string; evidence: EvidenceRef[] }>;
    correctionRequirements: string[];
    inputTokens: number;
    outputTokens: number;
  }>;
}

export interface ReportVerificationDeps {
  llmClient?: VerificationLlmClient;
}

const CLAIM_SECTIONS = [
  'performance',
  'whatIsWorking',
  'whatIsNotWorking',
  'competitorComparison',
  'threats',
  'opportunities',
  'nextMonthOutlook',
  'adaptations',
  'newMarkets',
  'strategicChanges',
  'previousRecommendationReview',
] as const;

const TABLE_OF_KIND: Record<string, string> = {
  kpi_observation: 'kpi_observations',
  external_evidence: 'external_evidence',
  department_summary: 'department_summaries',
  recommendation_outcome: 'recommendation_outcomes',
  forecast_prediction: 'forecast_predictions',
  business_risk: 'business_risks',
  business_opportunity: 'business_opportunities',
  market_signal: 'market_signals',
  competitor_event: 'competitor_events',
  brand_observation: 'brand_observations',
  business_learning_record: 'business_learning_records',
};

const AMIE_ZERO_BASELINE = [
  /\b(?:up|increase[ds]?|rose|jump(?:ed)?|grew)\s+from\s+(?:0|zero)\b/i,
  /\bbaseline\s+of\s+(?:0|zero)\b/i,
  /\bprevious(?:ly)?\s+(?:0|zero)\s+per\s+week\b/i,
];
const UNQUALIFIED_FACT_ASSERTION = /\b(confirmed|verified fact|definitely|proven)\b/i;
const CLAIM_QUALIFIERS = /\b(speculat|unconfirmed|opinion|commentary|reportedly|alleged|rumour|prediction)\b/i;

export function createReportVerificationWorker(
  deps: ReportVerificationDeps = {},
): IntelligenceWorker<'report_verification'> {
  return {
    jobType: 'report_verification',
    implementation: REPORT_VERIFICATION_IMPL,

    async run(ctx: WorkerContext) {
      const params = ctx.job.params as { reportId?: string; reportVersion?: number };
      if (!params.reportId || typeof params.reportVersion !== 'number') {
        return {
          status: 'failed',
          error: { code: 'invalid_params', message: 'reportId and reportVersion are required', retryable: false },
        };
      }

      const history = await ctx.records.history<MonthlyReport>('monthly_reports', params.reportId);
      const report = history.filter((r) => r.reportVersion === params.reportVersion).at(-1);
      if (!report) {
        return {
          status: 'failed',
          error: { code: 'report_missing', message: `Report ${params.reportId} v${params.reportVersion} not found`, retryable: false },
        };
      }

      const pack = await ctx.records.latest<MonthlyEvidencePack>('monthly_evidence_packs', report.evidencePackId);
      const validationFailures: ReportVerification['validationFailures'] = [];
      const unsupportedClaims: ReportVerification['unsupportedClaims'] = [];
      const missingEvidence: ReportVerification['missingEvidence'] = [];
      const contradictions: ReportVerification['contradictions'] = [];
      const correctionRequirements: string[] = [];

      if (hashOf(report.content) !== report.contentHash) {
        validationFailures.push({ path: 'contentHash', message: 'Report contentHash does not match canonical content hash' });
      }
      if (!pack) {
        validationFailures.push({ path: 'evidencePackId', message: `Frozen evidence pack ${report.evidencePackId} not found` });
      } else if (pack.contentHash !== report.evidencePackHash) {
        validationFailures.push({ path: 'evidencePackHash', message: 'Report evidencePackHash does not match frozen pack' });
      }

      let packPayload: FrozenEvidencePackPayload | null = null;
      if (pack) {
        const bytes = await ctx.objects.get(pack.contentUri);
        if (!bytes) {
          validationFailures.push({ path: 'evidencePack.contentUri', message: 'Frozen evidence pack payload not found in object store' });
        } else if (sha256(bytes) !== pack.contentHash) {
          validationFailures.push({ path: 'evidencePack.contentHash', message: 'Frozen evidence pack payload SHA-256 mismatch' });
        } else {
          try {
            packPayload = JSON.parse(bytes.toString('utf8')) as FrozenEvidencePackPayload;
          } catch {
            validationFailures.push({ path: 'evidencePack.content', message: 'Frozen evidence pack payload is invalid JSON' });
          }
        }
      }

      if (validationFailures.length > 0 || !pack || !packPayload) {
        return {
          status: 'succeeded',
          output: {
            verification: {
              entity: 'report_verification',
              id: deterministicId('ver', params.reportId, params.reportVersion, 'analytical'),
              verificationId: deterministicId('ver', params.reportId, params.reportVersion, 'analytical'),
              reportId: params.reportId,
              reportVersion: params.reportVersion,
              reportContentHash: report.contentHash,
              evidencePackId: report.evidencePackId,
              evidencePackHash: report.evidencePackHash,
              verifiedAt: ctx.now().toISOString(),
              layer: 'analytical',
              outcome: 'cannot_verify',
              validationFailures,
              unsupportedClaims: [],
              missingEvidence: [],
              contradictions: [],
              correctionRequirements: [],
              implementation: REPORT_VERIFICATION_IMPL,
            },
          },
        };
      }

      const manifestMap = new Map<string, number>();
      for (const m of pack.manifest) {
        manifestMap.set(`${m.entity}:${m.id}`, m.revision);
      }

      const obsById = new Map<string, KpiObservation>(packPayload.kpiObservations.map((o) => [o.id, o]));
      const obsByObservationId = new Map<string, KpiObservation>(packPayload.kpiObservations.map((o) => [o.observationId, o]));
      const subById = new Map(packPayload.departmentSummaries.map((s) => [s.id, s]));
      const amieByEvId = new Map<string, NonNullable<FrozenEvidencePackPayload['amie']>['intelligence'][number]>();
      for (const item of packPayload.amie?.intelligence ?? []) {
        amieByEvId.set(item.evidenceId, item);
        amieByEvId.set(`ev_${item.id}`, item);
      }
      const insufficientTrendLabels = (packPayload.amie?.weeklyTrends ?? [])
        .flatMap((t) => t.rows)
        .filter((r) => r.direction === 'insufficient_history' || r.previousAverage === null)
        .map((r) => r.label.toLowerCase());

      const checkRefInManifest = (path: string, ev: EvidenceRef): boolean => {
        if (ev.kind === 'other' && ev.id === pack.id) return true;
        const table = TABLE_OF_KIND[ev.kind];
        if (!table) {
          missingEvidence.push({ path, reference: `${ev.kind}:${ev.id}` });
          return false;
        }
        const expectedRev = manifestMap.get(`${table}:${ev.id}`);
        if (expectedRev === undefined) {
          missingEvidence.push({ path, reference: `${ev.kind}:${ev.id}` });
          return false;
        }
        if (ev.revision !== undefined && ev.revision !== expectedRev) {
          missingEvidence.push({ path, reference: `${ev.kind}:${ev.id}@r${ev.revision}` });
          return false;
        }
        return true;
      };

      // Check every claim across all 11 report sections.
      for (const section of CLAIM_SECTIONS) {
        const claims = report.content[section];
        claims.forEach((claim, i) => {
          const path = `content.${section}.${i}`;
          if (!claim.evidence.length) {
            unsupportedClaims.push({ path, claim: claim.text, reason: 'Claim has no evidence references' });
            return;
          }

          let allResolved = true;
          for (const ev of claim.evidence) {
            if (!checkRefInManifest(path, ev)) allResolved = false;
          }
          if (!allResolved) return;

          const lower = claim.text.toLowerCase();

          // Check missing KPI treated as zero / fabricated value.
          const citedObs = claim.evidence
            .filter((e) => e.kind === 'kpi_observation')
            .map((e) => obsById.get(e.id))
            .filter((x): x is KpiObservation => Boolean(x));

          for (const obs of citedObs) {
            if (obs.valueStatus === 'missing') {
              const acknowledgesMissing = /\b(missing|unavailable|not connected|unmeasured)\b/.test(lower);
              const assertsZero = /\b(zero|0|nil)\b/.test(lower) && !/\bnot\b[\s\w]*\bzero\b/.test(lower);
              if (!acknowledgesMissing || assertsZero) {
                contradictions.push({
                  path,
                  detail: `Claim cites missing KPI observation ${obs.id} (${obs.kpiId}) without acknowledging missing status or substitutes zero.`,
                  evidence: [{ kind: 'kpi_observation', id: obs.id, revision: obs.revision }],
                });
              }
            }
          }

          // Check directional consistency when comparing two observations of the same KPI.
          if (citedObs.length >= 2) {
            const sameKpi = citedObs.filter((o) => o.kpiId === citedObs[0]!.kpiId && o.valueStatus === 'reported' && o.value !== null);
            if (sameKpi.length >= 2) {
              const sorted = [...sameKpi].sort((a, b) => a.period.startUtc.localeCompare(b.period.startUtc));
              const first = sorted[0]!;
              const last = sorted[sorted.length - 1]!;
              const delta = last.value! - first.value!;
              if (delta < 0 && /\b(improved|increased|rose|grew|upward)\b/.test(lower)) {
                contradictions.push({
                  path,
                  detail: `Claim describes ${first.kpiId} as increasing/improving, but values moved from ${first.value} to ${last.value}.`,
                  evidence: [
                    { kind: 'kpi_observation', id: first.id, revision: first.revision },
                    { kind: 'kpi_observation', id: last.id, revision: last.revision },
                  ],
                });
              } else if (delta > 0 && /\b(declined|decreased|fell|dropped|deteriorated)\b/.test(lower)) {
                contradictions.push({
                  path,
                  detail: `Claim describes ${first.kpiId} as declining/falling, but values moved from ${first.value} to ${last.value}.`,
                  evidence: [
                    { kind: 'kpi_observation', id: first.id, revision: first.revision },
                    { kind: 'kpi_observation', id: last.id, revision: last.revision },
                  ],
                });
              }
            }
          }

          // Check department commentary never masquerades as verified fact.
          const citedSubs = claim.evidence
            .filter((e) => e.kind === 'department_summary')
            .map((e) => subById.get(e.id))
            .filter((x): x is NonNullable<typeof x> => Boolean(x));

          for (const sub of citedSubs) {
            const statesUnavailable = sub.status === 'unavailable' && /\b(unavailable|did not submit)\b/.test(lower);
            const statesCommentary = /\b(commentary|unverified|reported)\b/.test(lower);
            if (sub.verifiedFacts.length === 0 && !statesUnavailable && !statesCommentary) {
              unsupportedClaims.push({
                path,
                claim: claim.text,
                reason: `Department summary ${sub.id} contains only unverified commentary, which cannot support a verified factual claim.`,
              });
            }
          }

          // Check AMIE claim-type honesty (speculation/opinion must not be asserted as confirmed/verified fact).
          for (const ev of claim.evidence) {
            if (ev.kind !== 'external_evidence') continue;
            const amieItem = amieByEvId.get(ev.id);
            if (!amieItem) continue;
            if (
              (amieItem.claimType === 'speculation' || amieItem.claimType === 'opinion') &&
              UNQUALIFIED_FACT_ASSERTION.test(lower) &&
              !CLAIM_QUALIFIERS.test(lower)
            ) {
              unsupportedClaims.push({
                path,
                claim: claim.text,
                reason: `AMIE finding ${ev.id} carries claimType "${amieItem.claimType}" and cannot be stated as a confirmed or verified fact.`,
              });
            }
          }

          // Check AMIE insufficient_history trends never represented as a baseline of 0.
          if (insufficientTrendLabels.length > 0 && AMIE_ZERO_BASELINE.some((re) => re.test(lower))) {
            const mentionsTrend =
              lower.includes('amie') ||
              lower.includes('trend') ||
              insufficientTrendLabels.some((lbl) => lbl.length >= 4 && lower.includes(lbl));
            if (mentionsTrend && !/\binsufficient[\s_]history\b/.test(lower)) {
              contradictions.push({
                path,
                detail: 'Claim treats an AMIE trend with insufficient_history as starting from a zero baseline.',
                evidence: claim.evidence.slice(0, 3),
              });
            }
          }
        });
      }

      // Check recommendations against the frozen pack.
      const recs = (await ctx.records.list<StrategicRecommendation>('strategic_recommendations', {
        where: { reportId: params.reportId },
        limit: 100,
      })).items.filter((r) => r.reportVersion === params.reportVersion);

      for (const rec of recs) {
        const path = `recommendations.${rec.recommendationId}`;
        if (!rec.evidence.length) {
          unsupportedClaims.push({ path, claim: rec.title, reason: 'Recommendation has no evidence references' });
        } else {
          for (const ev of rec.evidence) {
            checkRefInManifest(path, ev);
          }
        }
        if (rec.baseline.observationId) {
          const obs = obsByObservationId.get(rec.baseline.observationId);
          if (obs && obs.valueStatus === 'missing' && rec.baseline.value !== null) {
            contradictions.push({
              path: `${path}.baseline`,
              detail: `Recommendation baseline specifies numeric value ${rec.baseline.value} for missing observation ${obs.observationId}.`,
              evidence: [{ kind: 'kpi_observation', id: obs.id, revision: obs.revision }],
            });
          }
        }
      }

      // Check data limitations disclosure.
      if (packPayload.dataLimitations.length > 0 && report.content.dataLimitations.length === 0) {
        unsupportedClaims.push({
          path: 'content.dataLimitations',
          claim: '(empty)',
          reason: `Evidence pack records ${packPayload.dataLimitations.length} data limitation(s) that were omitted from the report.`,
        });
      }

      // Optional paid Vertex Gemini analytical check when enabled & approved.
      if (ctx.job.paidModelsAllowed && deps.llmClient) {
        let profileCfg: ModelProfile | null = null;
        try {
          profileCfg = ctx.models.assertCallable('gemini-verification');
        } catch {
          profileCfg = null;
        }
        if (profileCfg) {
          const key = `${ctx.job.jobId}:gemini-verification:v${params.reportVersion}`;
          const est = ctx.budget.estimate(profileCfg.profileId, 80_000, 4_000);
          const resv = await ctx.budget.reserve(profileCfg.profileId, key, est);
          if (resv.outcome === 'reserved' || resv.status === 'released') {
            let llmRes: Awaited<ReturnType<VerificationLlmClient['verify']>> | null = null;
            let certainlyDidNotRun = true;
            try {
              certainlyDidNotRun = false;
              llmRes = await deps.llmClient.verify({
                profile: profileCfg,
                report,
                pack: packPayload,
                signal: ctx.signal,
              });
              const hasUsage =
                typeof llmRes.inputTokens === 'number' &&
                Number.isFinite(llmRes.inputTokens) &&
                typeof llmRes.outputTokens === 'number' &&
                Number.isFinite(llmRes.outputTokens);
              await ctx.budget.commit(
                key,
                hasUsage
                  ? {
                      actualCostMinor: ctx.budget.estimate(profileCfg.profileId, llmRes.inputTokens, llmRes.outputTokens),
                      inputTokens: llmRes.inputTokens,
                      outputTokens: llmRes.outputTokens,
                    }
                  : { actualCostMinor: est },
              );
            } catch {
              if (certainlyDidNotRun) await ctx.budget.release(key);
              else await ctx.budget.markAmbiguous(key);
              return {
                status: 'succeeded',
                output: {
                  verification: {
                    entity: 'report_verification',
                    id: deterministicId('ver', params.reportId, params.reportVersion, 'analytical'),
                    verificationId: deterministicId('ver', params.reportId, params.reportVersion, 'analytical'),
                    reportId: params.reportId,
                    reportVersion: params.reportVersion,
                    reportContentHash: report.contentHash,
                    evidencePackId: report.evidencePackId,
                    evidencePackHash: report.evidencePackHash,
                    verifiedAt: ctx.now().toISOString(),
                    layer: 'analytical',
                    outcome: 'cannot_verify',
                    validationFailures: [{ path: 'verifier.llm', message: 'Verification model call failed or timed out' }],
                    unsupportedClaims: unsupportedClaims.slice(0, 200),
                    missingEvidence: missingEvidence.slice(0, 200),
                    contradictions: contradictions.slice(0, 200),
                    correctionRequirements: [],
                    implementation: REPORT_VERIFICATION_IMPL,
                  },
                },
              };
            }
            if (llmRes) {
              unsupportedClaims.push(...llmRes.unsupportedClaims);
              contradictions.push(...llmRes.contradictions);
              correctionRequirements.push(...llmRes.correctionRequirements);
            }
          }
        }
      }

      if (missingEvidence.length) {
        correctionRequirements.push(
          ...missingEvidence.map((m) => `Remove or replace ungrounded reference ${m.reference} at ${m.path} with an exact record from the frozen pack.`),
        );
      }
      if (unsupportedClaims.length) {
        correctionRequirements.push(
          ...unsupportedClaims.map((u) => `Support or remove claim at ${u.path}: ${u.reason}`),
        );
      }
      if (contradictions.length) {
        correctionRequirements.push(
          ...contradictions.map((c) => `Resolve contradiction at ${c.path}: ${c.detail}`),
        );
      }

      const hasIssues = missingEvidence.length > 0 || unsupportedClaims.length > 0 || contradictions.length > 0;
      const outcome: ReportVerification['outcome'] = hasIssues ? 'needs_correction' : 'ready';

      return {
        status: 'succeeded',
        output: {
          verification: {
            entity: 'report_verification',
            id: deterministicId('ver', params.reportId, params.reportVersion, 'analytical'),
            verificationId: deterministicId('ver', params.reportId, params.reportVersion, 'analytical'),
            reportId: params.reportId,
            reportVersion: params.reportVersion,
            reportContentHash: report.contentHash,
            evidencePackId: report.evidencePackId,
            evidencePackHash: report.evidencePackHash,
            verifiedAt: ctx.now().toISOString(),
            layer: 'analytical',
            outcome,
            validationFailures,
            unsupportedClaims: unsupportedClaims.slice(0, 200),
            missingEvidence: missingEvidence.slice(0, 200),
            contradictions: contradictions.slice(0, 200),
            correctionRequirements: [...new Set(correctionRequirements)].slice(0, 100),
            implementation: REPORT_VERIFICATION_IMPL,
          },
        },
      };
    },
  };
}

export const reportVerificationWorker = createReportVerificationWorker();
