/**
 * Shared verification interface and publication gate (brief sections 23, 24).
 *
 * A report is published only when, for the exact report id, version and
 * content hash:
 *   1. the platform's structural check (this file) says `ready`, and
 *   2. the analytical verifier (Gemini's report_verification worker) says
 *      `ready` against the same frozen evidence pack.
 * Passing the JSON Schema alone is never enough. A changed report is a new
 * version and must be verified again. One correction attempt is allowed
 * per run; more needs an operator-initiated run.
 */
import { MonthlyReport, type MonthlyEvidencePack, type ReportVerification, type StrategicRecommendation } from '../../contracts/src/entities.js';
import { reportReadyEventId, EVENT_TYPES, ReportReadyEvent } from '../../contracts/src/events.js';
import { writeCtx, type Platform } from '../domain/platform.js';
import { Errors, zodDetails } from '../shared/errors.js';
import { deterministicId, hashOf, sha256 } from '../shared/hash.js';
import { writeRevision } from '../shared/records.js';
import { STATE } from '../shared/store/types.js';
import type { EvidenceRef } from '../../contracts/src/common.js';
import type { EntityTable } from '../../contracts/src/entities.js';

/**
 * Where a report claim's evidence must be found in the frozen pack manifest.
 * `source_record` and `report` cannot back a claim; `other` only for the pack itself.
 */
export const EVIDENCE_TABLES: Partial<Record<EvidenceRef['kind'], EntityTable>> = {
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

type Stored<X> = X & { tenantId: string };
const CLAIM_SECTIONS = ['performance', 'whatIsWorking', 'whatIsNotWorking', 'competitorComparison', 'threats', 'opportunities', 'nextMonthOutlook', 'adaptations', 'newMarkets', 'strategicChanges', 'previousRecommendationReview'] as const;

export async function reportVersion(p: Platform, tenantId: string, reportId: string, version: number) {
  const history = await p.stores.records.history<Stored<MonthlyReport>>('monthly_reports', tenantId, reportId);
  return history.filter((r) => r.reportVersion === version).at(-1) ?? null;
}

/** The platform's structural check. Writes a `structural` verification record. */
export async function structuralCheck(p: Platform, tenantId: string, reportId: string, version: number) {
  const failures: Array<{ path: string; message: string }> = [];
  const missing: Array<{ path: string; reference: string }> = [];
  const report = await reportVersion(p, tenantId, reportId, version);
  if (!report) throw Errors.notFound('Report version');

  const parsed = MonthlyReport.safeParse(report);
  if (!parsed.success) failures.push(...zodDetails(parsed.error));
  if (report.tenantId !== tenantId) failures.push({ path: 'tenantId', message: 'Report belongs to another business' });
  if (hashOf(report.content) !== report.contentHash) failures.push({ path: 'contentHash', message: 'Content hash does not match the content' });

  const pack = await p.stores.records.latest<Stored<MonthlyEvidencePack>>('monthly_evidence_packs', tenantId, report.evidencePackId);
  if (!pack) failures.push({ path: 'evidencePackId', message: 'Evidence pack not found for this business' });
  else {
    if (pack.contentHash !== report.evidencePackHash) failures.push({ path: 'evidencePackHash', message: 'Report was written against a different evidence pack' });
    if (pack.period !== report.period) failures.push({ path: 'period', message: 'Evidence pack is for another period' });
    const body = await p.stores.objects.get(pack.contentUri, tenantId);
    if (!body) failures.push({ path: 'evidencePack.contentUri', message: 'Frozen evidence pack content is missing' });
    else if (sha256(body) !== pack.contentHash) failures.push({ path: 'evidencePack.contentHash', message: 'Frozen evidence pack content was altered' });
    const inPack = new Set(pack.manifest.map((m) => `${m.entity}:${m.id}`));
    const tableOf: Partial<Record<EvidenceRef['kind'], EntityTable>> = EVIDENCE_TABLES;
    for (const section of CLAIM_SECTIONS) {
      report.content[section].forEach((claim, i) => {
        for (const ev of claim.evidence) {
          if (ev.kind === 'other' && ev.id === pack.id) continue;
          const table = tableOf[ev.kind];
          if (!table || !inPack.has(`${table}:${ev.id}`)) missing.push({ path: `content.${section}.${i}`, reference: `${ev.kind}:${ev.id}` });
        }
      });
    }
  }
  const recs = (await p.stores.records.list<Stored<StrategicRecommendation>>('strategic_recommendations', tenantId, { where: { reportId }, limit: 100 })).items.filter((r) => r.reportVersion === version);
  for (const id of report.content.recommendationIds) if (!recs.some((r) => r.recommendationId === id)) failures.push({ path: 'content.recommendationIds', message: `Recommendation ${id} not stored with this report version` });

  // Mock or fixture content is never publishable outside local/test.
  const nonLive = report.dataOrigin !== 'live' || report.implementation.kind !== 'production';
  if (nonLive && !p.config.allowNonLiveReportPublication) failures.push({ path: 'implementation', message: 'Reports from mock or fixture workers cannot be published in this environment' });

  const outcome = failures.length ? 'cannot_verify' : missing.length ? 'needs_correction' : 'ready';
  const id = deterministicId('ver', tenantId, reportId, version, 'structural');
  const written = await writeRevision(p.stores.records, 'report_verifications', writeCtx(p, tenantId, 'abmd-publication-gate', report.dataOrigin), id, {
    entity: 'report_verification',
    verificationId: id,
    reportId,
    reportVersion: version,
    reportContentHash: report.contentHash,
    evidencePackId: report.evidencePackId,
    evidencePackHash: report.evidencePackHash,
    verifiedAt: p.now().toISOString(),
    layer: 'structural',
    outcome,
    validationFailures: failures.slice(0, 200),
    unsupportedClaims: [],
    missingEvidence: missing.slice(0, 200),
    contradictions: [],
    correctionRequirements: missing.length ? ['Cite only records contained in the frozen evidence pack.'] : [],
    implementation: { kind: 'production', id: 'abmd.publication-gate', version: '1' },
  }, { changeReason: 'structural check' });
  return written as unknown as Stored<ReportVerification>;
}

async function verificationFor(p: Platform, tenantId: string, report: MonthlyReport, layer: 'structural' | 'analytical') {
  const rows = (await p.stores.records.list<Stored<ReportVerification>>('report_verifications', tenantId, { where: { reportId: report.reportId, reportVersion: report.reportVersion, layer }, limit: 20 })).items;
  // Bound to the exact content hash and evidence pack hash.
  return rows.filter((v) => v.reportContentHash === report.contentHash && v.evidencePackHash === report.evidencePackHash).sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt))[0] ?? null;
}

export async function publicationDecision(p: Platform, tenantId: string, reportId: string, version: number) {
  const report = await reportVersion(p, tenantId, reportId, version);
  if (!report) throw Errors.notFound('Report version');
  const structural = await verificationFor(p, tenantId, report, 'structural');
  const analytical = await verificationFor(p, tenantId, report, 'analytical');
  const reasons: string[] = [];
  if (!structural) reasons.push('No structural check for this exact version');
  else if (structural.outcome !== 'ready') {
    const why = [...structural.validationFailures.map((f) => f.message), ...structural.missingEvidence.map((m) => `missing evidence ${m.reference}`)].slice(0, 3);
    reasons.push(`Structural check: ${structural.outcome}${why.length ? ` (${why.join('; ')})` : ''}`);
  }
  if (!analytical) reasons.push('No analytical verification for this exact version');
  else if (analytical.outcome !== 'ready') reasons.push(`Analytical verification: ${analytical.outcome}`);
  else if (analytical.implementation.kind !== 'production' && !p.config.allowNonLiveReportPublication) reasons.push('Analytical verification came from a mock verifier');
  return { report, structural, analytical, publishable: reasons.length === 0, reasons };
}

/**
 * Publish a verified report version and queue exactly one report-ready
 * event for it. Publishing the same version again is a no-op.
 */
export async function publishReport(p: Platform, tenantId: string, reportId: string, version: number, actor = 'abmd-publication-gate') {
  const decision = await publicationDecision(p, tenantId, reportId, version);
  if (!decision.publishable) throw Errors.conflict(`Report cannot be published: ${decision.reasons.join('; ')}`);
  const report = decision.report;
  const eventId = reportReadyEventId(tenantId, reportId, version);
  const pubKey = `${tenantId}:${reportId}:v${version}`;
  const now = p.now().toISOString();
  const portalPath = `/business-dev/reports/${encodeURIComponent(reportId)}?version=${version}`;
  const event = ReportReadyEvent.parse({
    specversion: '1.0', id: eventId, type: EVENT_TYPES.reportReady, source: `abmd/${p.config.name}`, time: now, tenantid: tenantId,
    dataorigin: report.dataOrigin, datacontenttype: 'application/json',
    data: { reportId, reportVersion: version, period: report.period, publishedAt: now, portalPath: portalPath.split('?')[0] },
  });
  const created = await p.stores.state.runTransaction(async (tx) => {
    if (await tx.get(STATE.publication, pubKey)) return false;
    await tx.create(STATE.publication, pubKey, { reportId, version, publishedAt: now, eventId });
    // Transactional outbox: the event exists if and only if the publication does.
    await tx.create(STATE.outbox, eventId, { event, topic: 'report-ready', attempts: 0, deliveredAt: null, lastError: null });
    return true;
  });
  if (!created) return { published: false as const, reason: 'already_published', eventId };
  const { tenantId: _t, id: _i, revision, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = report;
  await writeRevision(p.stores.records, 'monthly_reports', writeCtx(p, tenantId, actor, report.dataOrigin), reportId, { ...body, status: 'published' }, { changeReason: `published version ${version}` });
  // Earlier published versions are superseded.
  await writeRevision(p.stores.records, 'report_publication_state', writeCtx(p, tenantId, actor, report.dataOrigin), `${reportId}:v${version}`, {
    entity: 'report_publication', reportId, reportVersion: version, state: 'published', publishedAt: now, eventId, eventDeliveredAt: null,
  });
  await p.audit.record({ tenantId, actor: { type: 'service', id: actor }, action: 'report.published', resource: { type: 'monthly_report', id: `${reportId}:v${version}` }, outcome: 'succeeded', detail: { eventId }, dataOrigin: report.dataOrigin });
  return { published: true as const, eventId, portalPath };
}
