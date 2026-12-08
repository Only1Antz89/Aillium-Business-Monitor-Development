/**
 * FIXTURE DATA. NOT REAL INTALLIUM BUSINESS INFORMATION.
 *
 * Synthetic, clearly labelled inputs for local development, tests and the
 * mock acceptance run. Every source reference starts with `fixture:`, every
 * commentary line starts with "[FIXTURE]", and the services stamp records
 * written in fixture mode with dataOrigin = "fixture". Numbers are invented
 * and deliberately round so nobody mistakes them for real figures.
 */
import type { z } from 'zod';
import type { DepartmentSubmissionInput, DepartmentSyncInput, ObservationInput } from '../../contracts/src/api.js';
import { dayKeysIn, periodBounds } from '../../services/shared/time.js';

export const FIXTURE_LABEL = 'FIXTURE: synthetic test data, not real IntAillium figures';
export const FIXTURE_TENANT_ID = '00000000-0000-4000-8000-00000000a1b1';
export const OTHER_TENANT_ID = '00000000-0000-4000-8000-00000000b2c2';

/** Stable ids as AilliumOS would send them. Names are display only. */
export const DEPARTMENTS = {
  sales: 'dept_fixture_sales',
  marketing: 'dept_fixture_marketing',
  product: 'dept_fixture_product',
  finance: 'dept_fixture_finance',
} as const;

export function departments(): z.infer<typeof DepartmentSyncInput> {
  return {
    departments: [
      // Sales stays human-supervised (Sales 2.0): its submission goes to a person.
      { departmentId: DEPARTMENTS.sales, displayName: 'Sales & Business Development', status: 'active', canonicalKey: 'sales-business-development', supervision: 'human_supervised', activeAgentIds: ['agent_fixture_sales'] },
      { departmentId: DEPARTMENTS.marketing, displayName: 'Marketing & Advertising', status: 'active', canonicalKey: 'marketing-advertising', supervision: 'autonomous', activeAgentIds: ['agent_fixture_marketing'] },
      { departmentId: DEPARTMENTS.product, displayName: 'Product', status: 'active', canonicalKey: null, supervision: 'autonomous', activeAgentIds: [] },
      { departmentId: DEPARTMENTS.finance, displayName: 'Finance', status: 'active', canonicalKey: 'finance', supervision: 'autonomous', activeAgentIds: ['agent_fixture_finance'] },
    ],
  };
}

type Obs = ObservationInput;

function base(kpiId: string, periodKey: string, availableAt: string, extra: Partial<Obs>): Obs {
  return {
    kpiId,
    definitionVersion: 1,
    departmentId: null,
    periodKey,
    valueStatus: 'reported',
    value: null,
    numerator: null,
    denominator: null,
    target: null,
    sourceSystem: 'fixture.ailliumos',
    sourceReference: `fixture:${kpiId}:${periodKey}`,
    coverage: { ratio: 1, note: null },
    cohort: null,
    verificationStatus: 'verified',
    eventTimestamp: periodBounds(periodKey).endUtc,
    availabilityTimestamp: availableAt,
    idempotencyKey: `fixture-${kpiId}-${periodKey}`,
    correction: null,
    ...extra,
  };
}

/**
 * Monthly observations for one month, as Core's daily export would send
 * them the day after month end. `now` decides cohort maturity.
 * Paid commitments are deliberately missing to prove missing is not zero.
 */
export function monthlyObservations(monthKey: string, index: number, now: Date): Obs[] {
  const bounds = periodBounds(monthKey);
  const availableAt = new Date(new Date(bounds.endUtc).getTime() + 2 * 3600_000).toISOString();
  const cohort = (days: number) => {
    const maturesAt = new Date(new Date(bounds.endUtc).getTime() + days * 86_400_000).toISOString();
    return { cohortKey: monthKey, matured: new Date(maturesAt) <= now, maturesAt };
  };
  const ratio = (n: number, d: number) => ({ numerator: n, denominator: d, value: n / d });
  return [
    base('qualified_enquiries', monthKey, availableAt, { value: 10 + index * 2 }),
    base('demo_to_pilot_conversion', monthKey, availableAt, { ...ratio(2, 5), cohort: cohort(30), verificationStatus: 'provisional' }),
    base('first_week_activation', monthKey, availableAt, { ...ratio(3, 4), cohort: cohort(7) }),
    base('week_four_usage', monthKey, availableAt, { ...ratio(2, 4), cohort: cohort(28) }),
    base('agent_workflow_success', monthKey, availableAt, { ...ratio(90 + index, 100) }),
    base('monthly_recurring_revenue', monthKey, availableAt, { value: 100_000 + index * 10_000 }),
    base('paid_commitments', monthKey, availableAt, { valueStatus: 'missing', value: null, verificationStatus: 'unverified', coverage: { ratio: null, note: 'Fixture: source not connected' } }),
  ];
}

/** Daily qualified enquiries for each day of a month. */
export function dailyEnquiries(monthKey: string): Obs[] {
  return dayKeysIn(monthKey).map((key, i) => {
    const { startUtc, endUtc } = periodBounds(key);
    return base('qualified_enquiries', key, new Date(new Date(endUtc).getTime() + 3600_000).toISOString(), { value: i % 3, eventTimestamp: startUtc });
  });
}

export function submission(departmentId: string, monthKey: string, kind: 'agent' | 'human' = 'agent', observationId: string | null = null): DepartmentSubmissionInput {
  return {
    departmentId,
    periodKey: monthKey,
    submittedBy: { type: kind, id: kind === 'agent' ? `agent_fixture_${departmentId}` : 'user_fixture_owner' },
    idempotencyKey: `fixture-submission-${departmentId}-${monthKey}`,
    objectives: [{ text: '[FIXTURE] Worked towards the quarterly pilot objective.', kind: 'agent_commentary', evidence: [] }],
    kpiPerformance: observationId
      ? [{ kpiId: 'qualified_enquiries', observationId, statement: { text: '[FIXTURE] Qualified enquiries as recorded in AilliumOS.', kind: 'verified_fact', evidence: [{ kind: 'kpi_observation', id: observationId }] } }]
      : [],
    achievements: [{ text: '[FIXTURE] Completed two customer demos.', kind: 'agent_commentary', evidence: [] }],
    missedTargets: [],
    challenges: [{ text: '[FIXTURE] Limited time for outreach.', kind: kind === 'agent' ? 'agent_commentary' : 'human_commentary', evidence: [] }],
    risks: [],
    opportunities: [],
    resourceConstraints: [],
    dependencies: [],
    suggestedImprovements: [],
    previousRecommendationOutcomes: [],
    unavailableReason: null,
  };
}
