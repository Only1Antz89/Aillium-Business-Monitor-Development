/**
 * Production evidence pack generation worker (`evidence_pack_generation`).
 * Freezes all tenant-scoped evidence available at `job.dataCutoffAt` into
 * an immutable canonical JSON pack with a complete manifest and SHA-256 hash.
 *
 * OWNER: Gemini
 */
import type {
  AmieAlert,
  ClaimType,
  CredibilityTier,
  IntelligenceCluster,
  IntelligenceLink,
  IntelligenceRecord,
  ResearchArea,
  WeeklyTrends,
} from '../../contracts/src/amie.js';
import type { ImplementationRef } from '../../contracts/src/common.js';
import type {
  BusinessObjective,
  BusinessProfile,
  CompetitorRegistryEntry,
  DepartmentRegistryEntry,
  DepartmentSummary,
  ExternalEvidence,
  ForecastEvaluation,
  ForecastModelVersion,
  ForecastPrediction,
  ForecastRun,
  KpiDefinition,
  KpiObservation,
  MarketSignal,
  MonthlyEvidencePack,
  RecommendationOutcome,
  SourceRegistryEntry,
  StrategicRecommendation,
} from '../../contracts/src/entities.js';
import { canonicalJson, deterministicId } from '../../services/shared/hash.js';
import { nextMonthKey } from '../../services/shared/time.js';
import { sanitizeUntrustedText } from '../adapters/http.js';
import type { IntelligenceWorker, WorkerContext } from '../interfaces/index.js';

export const EVIDENCE_PACK_IMPL: ImplementationRef = {
  kind: 'production',
  id: 'abmd.gemini.evidence_pack_generation',
  version: '1.0.0',
};

type GenericEntity = { id: string; revision: number; [k: string]: unknown };

export interface FrozenEvidencePackPayload {
  tenantId: string;
  pipelineRunId: string;
  period: string;
  dataCutoffAt: string;
  generatedAt: string;
  businessProfile: BusinessProfile | null;
  approvedObjectives: BusinessObjective[];
  kpiDefinitions: KpiDefinition[];
  kpiObservations: KpiObservation[];
  departments: DepartmentRegistryEntry[];
  departmentSummaries: Array<{
    id: string;
    revision: number;
    departmentId: string;
    period: string;
    status: string;
    submittedAt: string | null;
    verifiedFacts: Array<{ section: string; text: string; evidence: unknown[] }>;
    commentary: Array<{ section: string; kind: string; text: string; untrustedCommentary: true }>;
    unavailableReason: string | null;
  }>;
  externalSources: SourceRegistryEntry[];
  externalEvidence: ExternalEvidence[];
  competitors: CompetitorRegistryEntry[];
  competitorEvents: GenericEntity[];
  brandObservations: GenericEntity[];
  marketSignals: MarketSignal[];
  businessRisks: GenericEntity[];
  businessOpportunities: GenericEntity[];
  forecastRuns: ForecastRun[];
  forecastPredictions: ForecastPrediction[];
  forecastEvaluations: ForecastEvaluation[];
  forecastModelVersions: ForecastModelVersion[];
  previousRecommendations: StrategicRecommendation[];
  recommendationOutcomes: RecommendationOutcome[];
  learningRecords: GenericEntity[];
  amie?: {
    interfaceVersion: 'amie.v1';
    clusters: IntelligenceCluster[];
    intelligence: Array<{
      id: string;
      evidenceId: string;
      title: string;
      excerpt: string;
      publisher: string;
      area: ResearchArea;
      relatedEntities: string[];
      claimType: ClaimType;
      credibilityTier: CredibilityTier;
      rulesScore: number;
      rulesMethod: string;
      clusterId: string;
      independentSources: number;
      usage: IntelligenceRecord['usage'];
      untrusted: true;
    }>;
    weeklyTrends: WeeklyTrends[];
    alerts: AmieAlert[];
    links: IntelligenceLink[];
  };
  dataLimitations: string[];
  manifest: Array<{ entity: string; id: string; revision: number }>;
}

function splitDepartmentSummary(sub: DepartmentSummary) {
  const verifiedFacts: Array<{ section: string; text: string; evidence: unknown[] }> = [];
  const commentary: Array<{ section: string; kind: string; text: string; untrustedCommentary: true }> = [];

  const sections = [
    'objectives',
    'achievements',
    'missedTargets',
    'challenges',
    'risks',
    'opportunities',
    'resourceConstraints',
    'dependencies',
    'suggestedImprovements',
    'previousRecommendationOutcomes',
  ] as const;

  for (const sec of sections) {
    for (const item of sub[sec]) {
      if (item.kind === 'verified_fact' && item.evidence.length > 0) {
        verifiedFacts.push({ section: sec, text: item.text, evidence: item.evidence });
      } else {
        commentary.push({ section: sec, kind: item.kind, text: item.text, untrustedCommentary: true });
      }
    }
  }
  for (const kp of sub.kpiPerformance) {
    if (kp.statement.kind === 'verified_fact' && kp.statement.evidence.length > 0) {
      verifiedFacts.push({ section: `kpiPerformance:${kp.kpiId}`, text: kp.statement.text, evidence: kp.statement.evidence });
    } else {
      commentary.push({
        section: `kpiPerformance:${kp.kpiId}`,
        kind: kp.statement.kind,
        text: kp.statement.text,
        untrustedCommentary: true,
      });
    }
  }

  return {
    id: sub.id,
    revision: sub.revision,
    departmentId: sub.departmentId,
    period: sub.period,
    status: sub.status,
    submittedAt: sub.submittedAt,
    verifiedFacts,
    commentary,
    unavailableReason: sub.unavailableReason,
  };
}

function buildDataLimitations(input: {
  profile: BusinessProfile | null;
  kpiDefinitions: KpiDefinition[];
  kpiObservations: KpiObservation[];
  departments: DepartmentRegistryEntry[];
  summaries: DepartmentSummary[];
  sources: SourceRegistryEntry[];
  forecastRuns: ForecastRun[];
  amieWeeklyTrends: WeeklyTrends[];
  periodKey: string;
}): string[] {
  const limitations: string[] = [];

  if (!input.profile) {
    limitations.push('Business profile has not been configured yet.');
  } else {
    const profileKeys = [
      'businessName',
      'industry',
      'sector',
      'businessModel',
      'geographicMarkets',
      'targetCustomerProfiles',
      'financialConstraints',
      'operationalConstraints',
    ] as const;
    const missingProfile = profileKeys.filter((k) => input.profile![k].status === 'missing');
    if (missingProfile.length) {
      limitations.push(`Unset business profile fields remain missing: ${missingProfile.join(', ')}.`);
    }
  }

  const periodObs = input.kpiObservations.filter((o) => o.period.key === input.periodKey && o.departmentId === null);
  for (const kpi of input.kpiDefinitions) {
    if (kpi.status !== 'active') continue;
    const obs = periodObs.find((o) => o.kpiId === kpi.kpiId);
    if (!obs || obs.valueStatus === 'missing') {
      limitations.push(`KPI "${kpi.name}" (${kpi.kpiId}) is missing for ${input.periodKey} (not substituted with zero).`);
    } else if (obs.verificationStatus === 'provisional') {
      limitations.push(`KPI "${kpi.name}" (${kpi.kpiId}) for ${input.periodKey} is provisional (${obs.cohort && !obs.cohort.matured ? 'immature cohort' : 'subject to post-close correction'}).`);
    }
  }

  const unavailableDepts = input.summaries.filter((s) => s.status === 'unavailable' || s.status === 'awaiting_submission');
  for (const sub of unavailableDepts) {
    limitations.push(`Department "${sub.departmentId}" summary for ${input.periodKey} is ${sub.status}.`);
  }
  const activeDepts = input.departments.filter((d) => d.status === 'active' && d.participation.submissionRequired);
  if (activeDepts.length > 0 && input.summaries.length === 0) {
    limitations.push(`No department summaries were available for ${input.periodKey} at cutoff.`);
  }

  const inactiveSources = input.sources.filter((s) => s.status !== 'active' || !s.licensing.approvedForUse);
  if (inactiveSources.length === input.sources.length && input.sources.length > 0) {
    limitations.push('All external intelligence sources are currently not connected or awaiting licence approval.');
  } else if (inactiveSources.length > 0) {
    limitations.push(`${inactiveSources.length} external source(s) are not active or lack licence approval.`);
  }

  const latestForecast = input.forecastRuns.at(-1);
  if (!latestForecast || latestForecast.dataSufficiency !== 'sufficient') {
    limitations.push(
      latestForecast
        ? `Statistical forecast sufficiency is ${latestForecast.dataSufficiency} (${latestForecast.kpiIds.length} KPI(s) had sufficient monthly history).`
        : 'No completed statistical forecast run was available at cutoff.',
    );
  }

  const insufficientTrendRows = input.amieWeeklyTrends.flatMap((t) => t.rows).filter(
    (r) => r.direction === 'insufficient_history' || r.previousAverage === null,
  );
  if (insufficientTrendRows.length > 0) {
    limitations.push(
      `AMIE market trends contain ${insufficientTrendRows.length} row(s) with insufficient_history (missing history is not zero).`,
    );
  }

  return limitations.slice(0, 50);
}

export const evidencePackGenerationWorker: IntelligenceWorker<'evidence_pack_generation'> = {
  jobType: 'evidence_pack_generation',
  implementation: EVIDENCE_PACK_IMPL,

  async run(ctx: WorkerContext) {
    const cycleCutoffPeriod = nextMonthKey(ctx.job.periodKey);

    const [
      businessProfile,
      objectivesAll,
      kpiDefinitions,
      kpiObservations,
      departments,
      departmentSummaries,
      externalSources,
      externalEvidence,
      competitors,
      competitorEvents,
      brandObservations,
      marketSignals,
      businessRisks,
      businessOpportunities,
      forecastRuns,
      forecastPredictions,
      forecastEvaluations,
      forecastModelVersions,
      previousRecommendations,
      outcomesAll,
      learningRecords,
      amieClusters,
      amieIntelAll,
      amieWeeklyTrends,
      amieAlerts,
      amieLinks,
    ] = await Promise.all([
      ctx.records.latest<BusinessProfile>('business_profiles', ctx.job.tenantId),
      ctx.records.list<BusinessObjective>('business_objectives', { limit: 200 }).then((r) => r.items),
      ctx.records.list<KpiDefinition>('kpi_definitions', { limit: 200 }).then((r) => r.items),
      ctx.records.list<KpiObservation>('kpi_observations', { limit: 1500, orderBy: { field: 'period.startUtc', direction: 'asc' } }).then((r) => r.items),
      ctx.records.list<DepartmentRegistryEntry>('department_registry', { limit: 200 }).then((r) => r.items),
      ctx.records.list<DepartmentSummary>('department_summaries', { where: { period: ctx.job.periodKey }, limit: 200 }).then((r) => r.items),
      ctx.records.list<SourceRegistryEntry>('source_registry', { limit: 200 }).then((r) => r.items),
      ctx.records.list<ExternalEvidence>('external_evidence', { limit: 1000 }).then((r) => r.items),
      ctx.records.list<CompetitorRegistryEntry>('competitor_registry', { limit: 200 }).then((r) => r.items),
      ctx.records.list<GenericEntity>('competitor_events', { limit: 500 }).then((r) => r.items),
      ctx.records.list<GenericEntity>('brand_observations', { limit: 500 }).then((r) => r.items),
      ctx.records.list<MarketSignal>('market_signals', { limit: 500 }).then((r) => r.items),
      ctx.records.list<GenericEntity>('business_risks', { limit: 200 }).then((r) => r.items),
      ctx.records.list<GenericEntity>('business_opportunities', { limit: 200 }).then((r) => r.items),
      ctx.records.list<ForecastRun>('forecast_runs', { limit: 50 }).then((r) => r.items),
      ctx.records.list<ForecastPrediction>('forecast_predictions', { limit: 1000 }).then((r) => r.items),
      ctx.records.list<ForecastEvaluation>('forecast_evaluations', { limit: 1000 }).then((r) => r.items),
      ctx.records.list<ForecastModelVersion>('forecast_model_versions', { limit: 200 }).then((r) => r.items),
      ctx.records.list<StrategicRecommendation>('strategic_recommendations', { limit: 500 }).then((r) => r.items),
      ctx.records.list<RecommendationOutcome>('recommendation_outcomes', { limit: 500 }).then((r) => r.items),
      ctx.records.list<GenericEntity>('business_learning_records', { limit: 500 }).then((r) => r.items),
      ctx.records.list<IntelligenceCluster>('amie_clusters', { limit: 300 }).then((r) => r.items),
      ctx.records.list<IntelligenceRecord>('amie_intelligence', { limit: 1000 }).then((r) => r.items),
      ctx.records.list<WeeklyTrends>('amie_weekly_trends', { limit: 50 }).then((r) => r.items),
      ctx.records.list<AmieAlert>('amie_alerts', { limit: 200 }).then((r) => r.items),
      ctx.records.list<IntelligenceLink>('amie_links', { limit: 500 }).then((r) => r.items),
    ]);

    const approvedObjectives = objectivesAll.filter((o) => o.approval.approved);
    const recommendationOutcomes = outcomesAll.filter((o) => o.availableFromPeriod <= cycleCutoffPeriod);
    const acceptedAmieIntel = amieIntelAll.filter((r) => r.filter.status === 'accepted');
    const amieClusterById = new Map(amieClusters.map((c) => [c.id, c]));

    const manifest: Array<{ entity: string; id: string; revision: number }> = [];
    const pushManifest = (entity: string, rows: Array<{ id: string; revision: number }>) => {
      for (const r of rows) manifest.push({ entity, id: r.id, revision: r.revision });
    };

    if (businessProfile) manifest.push({ entity: 'business_profiles', id: businessProfile.id, revision: businessProfile.revision });
    pushManifest('business_objectives', approvedObjectives);
    pushManifest('kpi_definitions', kpiDefinitions);
    pushManifest('kpi_observations', kpiObservations);
    pushManifest('department_registry', departments);
    pushManifest('department_summaries', departmentSummaries);
    pushManifest('external_evidence', externalEvidence);
    pushManifest('competitor_registry', competitors);
    pushManifest('competitor_events', competitorEvents);
    pushManifest('brand_observations', brandObservations);
    pushManifest('market_signals', marketSignals);
    pushManifest('business_risks', businessRisks);
    pushManifest('business_opportunities', businessOpportunities);
    pushManifest('forecast_runs', forecastRuns);
    pushManifest('forecast_predictions', forecastPredictions);
    pushManifest('forecast_evaluations', forecastEvaluations);
    pushManifest('forecast_model_versions', forecastModelVersions);
    pushManifest('strategic_recommendations', previousRecommendations);
    pushManifest('recommendation_outcomes', recommendationOutcomes);
    pushManifest('business_learning_records', learningRecords);
    pushManifest('amie_clusters', amieClusters);
    pushManifest('amie_weekly_trends', amieWeeklyTrends);
    pushManifest('amie_alerts', amieAlerts);
    pushManifest('amie_links', amieLinks);

    const dataLimitations = buildDataLimitations({
      profile: businessProfile,
      kpiDefinitions,
      kpiObservations,
      departments,
      summaries: departmentSummaries,
      sources: externalSources,
      forecastRuns,
      amieWeeklyTrends,
      periodKey: ctx.job.periodKey,
    });

    const payload: FrozenEvidencePackPayload = {
      tenantId: ctx.job.tenantId,
      pipelineRunId: ctx.job.pipelineRunId,
      period: ctx.job.periodKey,
      dataCutoffAt: ctx.job.dataCutoffAt,
      generatedAt: ctx.now().toISOString(),
      businessProfile,
      approvedObjectives,
      kpiDefinitions,
      kpiObservations,
      departments,
      departmentSummaries: departmentSummaries.map(splitDepartmentSummary),
      externalSources,
      externalEvidence,
      competitors,
      competitorEvents,
      brandObservations,
      marketSignals,
      businessRisks,
      businessOpportunities,
      forecastRuns,
      forecastPredictions,
      forecastEvaluations,
      forecastModelVersions,
      previousRecommendations,
      recommendationOutcomes,
      learningRecords,
      amie: {
        interfaceVersion: 'amie.v1',
        clusters: amieClusters,
        intelligence: acceptedAmieIntel.map((r) => ({
          id: r.id,
          evidenceId: `ev_${r.id}`,
          title: sanitizeUntrustedText(r.title, 300),
          excerpt: sanitizeUntrustedText(r.excerpt, 600),
          publisher: r.publisher,
          area: r.area,
          relatedEntities: r.relatedEntities,
          claimType: r.claimType,
          credibilityTier: r.credibility.tier,
          rulesScore: r.relevance.score,
          rulesMethod: r.relevance.method,
          clusterId: r.clusterId,
          independentSources: amieClusterById.get(r.clusterId)?.independentSources ?? 1,
          usage: r.usage,
          untrusted: true,
        })),
        weeklyTrends: amieWeeklyTrends,
        alerts: amieAlerts,
        links: amieLinks,
      },
      dataLimitations,
      manifest: manifest.slice(0, 20000),
    };

    const { uri, sha256 } = await ctx.objects.put(
      'reports',
      `evidence-packs/${ctx.job.periodKey.replace(':', '-')}/${ctx.job.jobId}.json`,
      canonicalJson(payload),
      'application/json',
    );

    const id = deterministicId('pack', ctx.job.tenantId, ctx.job.pipelineRunId);
    const evidencePack: Omit<
      MonthlyEvidencePack,
      'tenantId' | 'revision' | 'schemaVersion' | 'dataOrigin' | 'recordedAt' | 'recordedBy' | 'supersedesRevision' | 'changeReason'
    > = {
      entity: 'monthly_evidence_pack',
      id,
      evidencePackId: id,
      pipelineRunId: ctx.job.pipelineRunId,
      period: ctx.job.periodKey,
      dataCutoffAt: ctx.job.dataCutoffAt,
      manifest: payload.manifest,
      contentUri: uri,
      contentHash: sha256,
      status: 'frozen',
      implementation: EVIDENCE_PACK_IMPL,
    };

    return {
      status: 'succeeded',
      output: { evidencePack },
    };
  },
};
