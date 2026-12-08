/**
 * The six initial IntAillium KPIs from the ABMD Stage 1 brief (section 10),
 * plus paid commitments shown beside MRR (never counted as MRR).
 *
 * These are definitions, not data. Calculation rules are implemented
 * deterministically in AilliumOS Core (src/business-monitor/kpi-rules.ts);
 * no language model ever computes a KPI value. New KPIs are added through
 * the KPI registry API, not by editing code.
 */
import type { KpiDefinitionInput } from '../../contracts/src/api.js';

export const BRIEF_APPROVAL = 'Antz (ABMD Stage 1 brief, 8 Dec 2026)';

export const INITIAL_KPIS: Array<{ kpiId: string } & Omit<KpiDefinitionInput, 'expectedRevision' | 'changeReason'>> = [
  {
    kpiId: 'qualified_enquiries',
    name: 'Qualified enquiries',
    description:
      'Unique organisations meeting approved target customer and use-case criteria. Excludes duplicate organisations, spam, automated promotional messages and irrelevant enquiries.',
    unit: 'count',
    direction: 'higher_is_better',
    calculation: {
      type: 'count',
      rule: 'core.crm.qualified_organisations.v1',
      params: {
        dedupeBy: 'organisation',
        exclude: ['duplicate_organisation', 'spam', 'automated_promotion', 'irrelevant'],
        // Criteria come from the approved business profile (target customers, use cases).
        criteriaSource: 'business_profile.targetCustomerProfiles',
      },
    },
    ownerDepartmentIds: [],
    sourceSystems: ['ailliumos.crm'],
    granularities: ['day', 'week', 'month'],
    freshnessSlaHours: 36,
    percentChangeMeaningful: true,
    status: 'active',
  },
  {
    kpiId: 'demo_to_pilot_conversion',
    name: 'Demo-to-pilot conversion',
    description:
      'Completed demonstrations that result in a pilot within 30 days. Only matured cohorts (demo at least 30 days ago) count in the final rate; immature cohorts are shown separately.',
    unit: 'ratio',
    direction: 'higher_is_better',
    calculation: { type: 'cohort_ratio', rule: 'core.sales.demo_to_pilot.v1', params: { windowDays: 30, cohortBy: 'demo_completed_month' }, maturityDays: 30 },
    ownerDepartmentIds: [],
    sourceSystems: ['ailliumos.crm'],
    granularities: ['month'],
    freshnessSlaHours: 36,
    percentChangeMeaningful: false,
    status: 'active',
  },
  {
    kpiId: 'first_week_activation',
    name: 'First-week activation',
    description: 'Pilot workspaces completing a meaningful, verified workflow within seven days of starting.',
    unit: 'ratio',
    direction: 'higher_is_better',
    calculation: {
      type: 'cohort_ratio',
      rule: 'core.product.first_week_activation.v1',
      params: {
        windowDays: 7,
        meaningfulWorkflows: {
          version: 1,
          status: 'provisional_needs_owner_approval',
          definitions: [
            { id: 'verified_agent_task', description: 'An agent task in the pilot workspace completed with a verified outcome.' },
            { id: 'approved_agent_action', description: 'An agent action the pilot approved and that then completed.' },
          ],
        },
      },
      maturityDays: 7,
    },
    ownerDepartmentIds: [],
    sourceSystems: ['ailliumos.tenants', 'ailliumos.tasks'],
    granularities: ['month'],
    freshnessSlaHours: 36,
    percentChangeMeaningful: false,
    status: 'active',
  },
  {
    kpiId: 'week_four_usage',
    name: 'Week-four usage',
    description:
      'Activated pilot workspaces completing another meaningful workflow during their fourth week (days 22 to 28). Workspaces that have not reached day 28 are excluded.',
    unit: 'ratio',
    direction: 'higher_is_better',
    calculation: { type: 'cohort_ratio', rule: 'core.product.week_four_usage.v1', params: { weekStartDay: 22, weekEndDay: 28, meaningfulWorkflowsVersion: 1 }, maturityDays: 28 },
    ownerDepartmentIds: [],
    sourceSystems: ['ailliumos.tenants', 'ailliumos.tasks'],
    granularities: ['month'],
    freshnessSlaHours: 36,
    percentChangeMeaningful: false,
    status: 'active',
  },
  {
    kpiId: 'agent_workflow_success',
    name: 'Agent workflow success',
    description:
      'Eligible agent runs that reached a verified intended outcome without unplanned manual correction. Required human approval is not a failure. Pending, blocked, cancelled, incomplete and failed runs are reported separately.',
    unit: 'ratio',
    direction: 'higher_is_better',
    calculation: {
      type: 'ratio',
      rule: 'core.agents.workflow_success.v1',
      params: {
        numerator: 'verified_without_unplanned_correction',
        denominator: 'eligible_finished_runs',
        excludedFromDenominator: ['pending', 'blocked', 'cancelled'],
        countedAsUnsuccessful: ['incomplete', 'failed', 'manually_corrected'],
        approvalIsFailure: false,
      },
    },
    ownerDepartmentIds: [],
    sourceSystems: ['ailliumos.tasks'],
    granularities: ['day', 'week', 'month'],
    freshnessSlaHours: 36,
    percentChangeMeaningful: true,
    status: 'active',
  },
  {
    kpiId: 'monthly_recurring_revenue',
    name: 'Monthly recurring revenue',
    description: 'Active, paid recurring subscription revenue in pence. Excludes one-off fees, unpaid commitments and speculative revenue.',
    unit: 'gbp_minor',
    direction: 'higher_is_better',
    calculation: { type: 'sum', rule: 'core.finance.active_paid_recurring.v1', params: { exclude: ['one_off', 'unpaid', 'speculative', 'commitment'] } },
    ownerDepartmentIds: [],
    sourceSystems: ['ailliumos.finance'],
    granularities: ['day', 'month'],
    freshnessSlaHours: 48,
    percentChangeMeaningful: true,
    status: 'active',
  },
  {
    kpiId: 'paid_commitments',
    name: 'Paid commitments (not MRR)',
    description: 'Signed, paid commitments shown separately while IntAillium is pre-revenue. Never added to MRR.',
    unit: 'gbp_minor',
    direction: 'higher_is_better',
    calculation: { type: 'sum', rule: 'core.finance.paid_commitments.v1', params: { countsAsMrr: false } },
    ownerDepartmentIds: [],
    sourceSystems: ['ailliumos.crm', 'ailliumos.finance'],
    granularities: ['month'],
    freshnessSlaHours: 48,
    percentChangeMeaningful: false,
    status: 'active',
  },
];
