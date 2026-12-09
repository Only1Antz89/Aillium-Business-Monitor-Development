/**
 * BigQuery physical layout for the logical entities.
 *
 * OWNER: Claude. Every table stores the full record as JSON in `payload`
 * plus promoted columns used for partitioning, clustering, filtering and
 * BigQuery ML. Gemini adds analytical tables in its own dataset
 * (`abmd_intelligence_<env>`) rather than changing these; see
 * docs/handover/SHARED_CONTRACTS.md, "Schema extension".
 */
import type { EntityTable } from './entities.js';

export type BqType = 'STRING' | 'INT64' | 'FLOAT64' | 'BOOL' | 'TIMESTAMP' | 'DATE' | 'JSON';

export interface PromotedColumn {
  name: string;
  /** Dotted path into the record. */
  path: string;
  type: BqType;
  description: string;
}

export interface TableSpec {
  table: EntityTable;
  description: string;
  /** Partition column (TIMESTAMP or DATE) and granularity. */
  partition: { column: string; type: 'DAY' | 'MONTH' };
  /** Up to four clustering columns; tenant_id always first. */
  clustering: string[];
  promoted: PromotedColumn[];
}

export const ENVELOPE_COLUMNS: Array<{ name: string; type: BqType; mode: 'REQUIRED' | 'NULLABLE'; description: string }> = [
  { name: 'tenant_id', type: 'STRING', mode: 'REQUIRED', description: 'AilliumOS tenant UUID. Every query filters on it.' },
  { name: 'record_id', type: 'STRING', mode: 'REQUIRED', description: 'Stable record identifier.' },
  { name: 'revision', type: 'INT64', mode: 'REQUIRED', description: 'Append-only revision number, from 1.' },
  { name: 'schema_version', type: 'STRING', mode: 'REQUIRED', description: 'Contract schema version the record was written with.' },
  { name: 'data_origin', type: 'STRING', mode: 'REQUIRED', description: 'live, fixture or mock. Only live is real intelligence.' },
  { name: 'recorded_at', type: 'TIMESTAMP', mode: 'REQUIRED', description: 'UTC time the revision was stored. Used as the data cutoff.' },
  { name: 'recorded_by', type: 'STRING', mode: 'REQUIRED', description: 'Service or user that wrote the revision.' },
  { name: 'supersedes_revision', type: 'INT64', mode: 'NULLABLE', description: 'Revision this one corrects.' },
  { name: 'change_reason', type: 'STRING', mode: 'NULLABLE', description: 'Why the revision was written.' },
  { name: 'payload', type: 'JSON', mode: 'REQUIRED', description: 'Full record, validated against the JSON Schema of the same name.' },
];

const c = (name: string, path: string, type: BqType, description: string): PromotedColumn => ({ name, path, type, description });

const DEFAULT = (table: EntityTable, description: string, promoted: PromotedColumn[] = [], clustering: string[] = ['tenant_id', 'record_id']): TableSpec => ({
  table,
  description,
  partition: { column: 'recorded_at', type: 'DAY' },
  clustering,
  promoted,
});

export const TABLE_SPECS: TableSpec[] = [
  DEFAULT('business_profiles', 'Versioned business intelligence profile per business.', [c('business_id', 'businessId', 'STRING', 'Stable business id')]),
  DEFAULT('company_knowledge', 'Company Knowledge from AilliumOS (company-level text only), versioned.', [c('business_id', 'businessId', 'STRING', 'Stable business id'), c('source_revision', 'sourceRevision', 'STRING', 'Core content hash')]),
  DEFAULT('business_objectives', 'Business objectives and their revisions.', [
    c('status', 'status', 'STRING', 'Objective status'),
    c('approved', 'approval.approved', 'BOOL', 'Only approved objectives reach intelligence'),
    c('responsible_department_id', 'responsibleDepartmentId', 'STRING', 'AilliumOS department id'),
  ]),
  DEFAULT('department_registry', 'AilliumOS departments synced by id.', [c('department_id', 'departmentId', 'STRING', 'AilliumOS department id'), c('status', 'status', 'STRING', 'active or archived')]),
  DEFAULT('kpi_definitions', 'Versioned KPI definitions.', [c('kpi_id', 'kpiId', 'STRING', 'KPI id'), c('definition_version', 'definitionVersion', 'INT64', 'Definition version'), c('status', 'status', 'STRING', 'active or retired')]),
  {
    table: 'kpi_observations',
    description: 'Daily aggregate KPI observations with revisions. Feed for BigQuery ML.',
    partition: { column: 'period_start', type: 'MONTH' },
    clustering: ['tenant_id', 'kpi_id', 'period_granularity', 'department_id'],
    promoted: [
      c('observation_id', 'observationId', 'STRING', 'Stable observation id'),
      c('kpi_id', 'kpiId', 'STRING', 'KPI id'),
      c('definition_version', 'definitionVersion', 'INT64', 'Definition version used'),
      c('department_id', 'departmentId', 'STRING', 'Department id, null for business-wide'),
      c('period_key', 'period.key', 'STRING', 'London period key'),
      c('period_granularity', 'period.granularity', 'STRING', 'day, week or month'),
      c('period_start', 'period.startUtc', 'TIMESTAMP', 'UTC start of the London period'),
      c('period_end', 'period.endUtc', 'TIMESTAMP', 'UTC end (exclusive) of the London period'),
      c('value_status', 'valueStatus', 'STRING', 'reported, missing, not_applicable, insufficient_evidence'),
      c('value', 'value', 'FLOAT64', 'Value; NULL when missing (never zero-filled)'),
      c('numerator', 'numerator', 'FLOAT64', 'Numerator for ratios'),
      c('denominator', 'denominator', 'FLOAT64', 'Denominator for ratios'),
      c('verification_status', 'verificationStatus', 'STRING', 'verified, provisional, unverified'),
      c('data_quality_status', 'dataQualityStatus', 'STRING', 'Display state'),
      c('availability_timestamp', 'availabilityTimestamp', 'TIMESTAMP', 'When the source made the value available'),
    ],
  },
  DEFAULT('department_summaries', 'Monthly department intelligence submissions.', [c('department_id', 'departmentId', 'STRING', 'Department id'), c('period_key', 'period', 'STRING', 'Month key'), c('status', 'status', 'STRING', 'Submission status')], ['tenant_id', 'period_key', 'department_id']),
  DEFAULT('department_notes', 'Daily department working notes (activity, agent or person) that build the monthly summary.', [c('department_id', 'departmentId', 'STRING', 'Department id'), c('period_key', 'period', 'STRING', 'Month key'), c('note_date', 'noteDate', 'DATE', 'Day'), c('source', 'source', 'STRING', 'activity, agent or human')], ['tenant_id', 'period_key', 'department_id']),
  DEFAULT('source_registry', 'External intelligence source configuration.', [c('source_id', 'sourceId', 'STRING', 'Source id'), c('category', 'category', 'STRING', 'Category'), c('status', 'status', 'STRING', 'Source status')]),
  DEFAULT('external_evidence', 'Untrusted external evidence records.', [c('source_id', 'sourceId', 'STRING', 'Source id'), c('category', 'category', 'STRING', 'Category'), c('published_at', 'publishedAt', 'TIMESTAMP', 'Publisher time')], ['tenant_id', 'source_id', 'category']),
  DEFAULT('competitor_registry', 'Competitor watchlist.', [c('competitor_id', 'competitorId', 'STRING', 'Competitor id'), c('status', 'status', 'STRING', 'watching or archived')]),
  DEFAULT('competitor_events', 'Competitor developments.', [c('competitor_id', 'competitorId', 'STRING', 'Competitor id'), c('event_type', 'eventType', 'STRING', 'Event type')], ['tenant_id', 'competitor_id']),
  DEFAULT('brand_observations', 'Search and brand visibility observations.', [c('source_id', 'sourceId', 'STRING', 'Source id'), c('metric', 'metric', 'STRING', 'Metric'), c('period_key', 'period.key', 'STRING', 'Period'), c('value', 'value', 'FLOAT64', 'Value, NULL when missing')], ['tenant_id', 'metric', 'period_key']),
  DEFAULT('market_signals', 'Economic, regulatory, consumer and industry signals.', [c('category', 'category', 'STRING', 'Category')], ['tenant_id', 'category']),
  DEFAULT('news_briefings', 'Weekly curated news briefing per business.', [c('week_key', 'weekKey', 'STRING', 'ISO week key')]),
  DEFAULT('business_risks', 'Detected business risks.', [c('status', 'status', 'STRING', 'Status')]),
  DEFAULT('business_opportunities', 'Detected business opportunities.', [c('status', 'status', 'STRING', 'Status')]),
  DEFAULT('forecast_runs', 'Forecast executions.', [c('run_id', 'runId', 'STRING', 'Run id'), c('pipeline_run_id', 'pipelineRunId', 'STRING', 'Pipeline run')]),
  DEFAULT('forecast_predictions', 'Forecast values with intervals.', [c('run_id', 'runId', 'STRING', 'Run id'), c('kpi_id', 'kpiId', 'STRING', 'KPI'), c('period_key', 'period.key', 'STRING', 'Period')], ['tenant_id', 'kpi_id', 'run_id']),
  DEFAULT('forecast_evaluations', 'Backtest accuracy measures.', [c('model_version_id', 'modelVersionId', 'STRING', 'Model version'), c('kpi_id', 'kpiId', 'STRING', 'KPI')], ['tenant_id', 'kpi_id']),
  DEFAULT('forecast_model_versions', 'Forecast model versions and roles.', [c('model_version_id', 'modelVersionId', 'STRING', 'Model version'), c('role', 'role', 'STRING', 'Role')]),
  DEFAULT('monthly_evidence_packs', 'Frozen monthly evidence packs (content in Cloud Storage).', [c('period_key', 'period', 'STRING', 'Month'), c('content_hash', 'contentHash', 'STRING', 'sha256')], ['tenant_id', 'period_key']),
  DEFAULT('monthly_reports', 'Monthly reports and versions.', [c('report_id', 'reportId', 'STRING', 'Report'), c('report_version', 'reportVersion', 'INT64', 'Version'), c('period_key', 'period', 'STRING', 'Month'), c('status', 'status', 'STRING', 'Status')], ['tenant_id', 'period_key', 'report_id']),
  DEFAULT('report_verifications', 'Structural and analytical verification results.', [c('report_id', 'reportId', 'STRING', 'Report'), c('report_version', 'reportVersion', 'INT64', 'Version'), c('layer', 'layer', 'STRING', 'structural or analytical'), c('outcome', 'outcome', 'STRING', 'ready, needs_correction, cannot_verify')], ['tenant_id', 'report_id']),
  DEFAULT('strategic_recommendations', 'Recommendations and lifecycle.', [c('report_id', 'reportId', 'STRING', 'Report'), c('status', 'status', 'STRING', 'Lifecycle status'), c('action', 'action', 'STRING', 'continue/change/test/stop')], ['tenant_id', 'report_id']),
  DEFAULT('recommendation_outcomes', 'Recorded outcomes and feedback.', [c('recommendation_id', 'recommendationId', 'STRING', 'Recommendation'), c('available_from_period', 'availableFromPeriod', 'STRING', 'First cycle that uses it')], ['tenant_id', 'recommendation_id']),
  DEFAULT('business_learning_records', 'Adaptive learning records (Gemini).'),
  DEFAULT('pipeline_runs', 'Daily and month-close run history.', [c('kind', 'kind', 'STRING', 'Run kind'), c('period_key', 'period', 'STRING', 'Period'), c('status', 'status', 'STRING', 'Status')], ['tenant_id', 'kind', 'period_key']),
  DEFAULT('model_usage_ledger', 'Model usage and spend ledger.', [c('budget_month', 'budgetMonth', 'STRING', 'YYYY-MM'), c('status', 'status', 'STRING', 'Reservation status'), c('estimated_cost_minor', 'estimatedCostMinor', 'INT64', 'Estimate, pence'), c('actual_cost_minor', 'actualCostMinor', 'INT64', 'Actual, pence')], ['tenant_id', 'budget_month']),
  DEFAULT('report_publication_state', 'Published report versions.', [c('report_id', 'reportId', 'STRING', 'Report'), c('report_version', 'reportVersion', 'INT64', 'Version')]),
  DEFAULT('amie_research_profiles', 'AMIE research profile per business: competitors, topics, schedules, limits.', [c('profile_id', 'profileId', 'STRING', 'Profile id')]),
  DEFAULT('amie_providers', 'AMIE provider registry: access, rights, limits, health.', [c('provider_id', 'providerId', 'STRING', 'Provider id'), c('engine', 'engine', 'STRING', 'last30days, rss or nvd'), c('enabled', 'enabled', 'BOOL', 'Enabled')]),
  DEFAULT('amie_intelligence', 'AMIE intelligence records (interface amie.v1). Untrusted external text.', [
    c('area', 'area', 'STRING', 'Research area'),
    c('provider_id', 'providerId', 'STRING', 'Provider'),
    c('cluster_id', 'clusterId', 'STRING', 'Event cluster'),
    c('filter_status', 'filter.status', 'STRING', 'accepted, downranked or rejected'),
    c('relevance_score', 'relevance.score', 'FLOAT64', 'Relevance 0-1'),
    c('published_at', 'publishedAt', 'TIMESTAMP', 'Publisher time'),
    c('first_seen_at', 'firstSeenAt', 'TIMESTAMP', 'First collected'),
    c('last_seen_at', 'lastSeenAt', 'TIMESTAMP', 'Last collected'),
    c('content_hash', 'contentHash', 'STRING', 'sha256 of normalised text'),
  ], ['tenant_id', 'area', 'cluster_id']),
  DEFAULT('amie_clusters', 'AMIE event clusters: one development across sources.', [c('area', 'area', 'STRING', 'Research area'), c('first_seen_at', 'firstSeenAt', 'TIMESTAMP', 'First seen'), c('independent_sources', 'independentSources', 'INT64', 'Distinct publishers')], ['tenant_id', 'area']),
  DEFAULT('amie_runs', 'AMIE collection runs and per-provider results.', [c('kind', 'kind', 'STRING', 'daily, weekly or manual'), c('status', 'status', 'STRING', 'Run status')], ['tenant_id', 'kind']),
  DEFAULT('amie_weekly_trends', 'AMIE weekly trend comparisons.', [c('week_key', 'weekKey', 'STRING', 'ISO week key')]),
  DEFAULT('amie_alerts', 'AMIE material findings raised before the monthly report.', [c('kind', 'kind', 'STRING', 'Alert kind'), c('status', 'status', 'STRING', 'new, delivered or dismissed'), c('cluster_id', 'clusterId', 'STRING', 'Cluster')]),
  DEFAULT('amie_links', 'Links from findings to opportunities, decisions, projects and outcomes.', [c('subject_id', 'subject.id', 'STRING', 'Finding or cluster'), c('target_kind', 'target.kind', 'STRING', 'What it was linked to')]),
  {
    table: 'audit_events',
    description: 'Security and operational audit trail.',
    partition: { column: 'recorded_at', type: 'DAY' },
    clustering: ['tenant_id', 'action'],
    promoted: [c('action', 'action', 'STRING', 'Action'), c('outcome', 'outcome', 'STRING', 'Outcome'), c('actor_id', 'actor.id', 'STRING', 'Actor')],
  },
];

export function tableSpec(table: EntityTable): TableSpec {
  const spec = TABLE_SPECS.find((s) => s.table === table);
  if (!spec) throw new Error(`No table spec for ${table}`);
  return spec;
}

/** BigQuery JSON schema (as used by Terraform `google_bigquery_table.schema`). */
export function bigQuerySchema(spec: TableSpec) {
  const promotedNames = new Set(spec.promoted.map((p) => p.name));
  return [
    ...ENVELOPE_COLUMNS.filter((col) => !promotedNames.has(col.name)),
    ...spec.promoted.map((p) => ({ name: p.name, type: p.type, mode: 'NULLABLE' as const, description: p.description })),
  ];
}
