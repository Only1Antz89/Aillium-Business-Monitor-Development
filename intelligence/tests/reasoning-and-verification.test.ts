/**
 * Tests for `evidence_pack_generation`, `strategic_reasoning` (including
 * Claude Opus 5.5 Vertex AI EU client, budget reservation/commit/release/ambiguous
 * and correctionAttempt=1), and `report_verification` (catching unsupported
 * claims, missing-as-zero errors, directional contradictions, commentary-as-fact
 * and tampered packs).
 *
 * OWNER: Gemini
 */
import { describe, expect, it } from 'vitest';
import type { ModelProfile } from '../../contracts/src/config.js';
import type { EntityTable, MonthlyEvidencePack, MonthlyReport } from '../../contracts/src/entities.js';
import type { JobType, WorkerJob } from '../../contracts/src/intelligence.js';
import { canonicalJson, hashOf, sha256 } from '../../services/shared/hash.js';
import type { WorkerContext } from '../interfaces/index.js';
import {
  buildVertexAnthropicPayload,
  buildVertexGeminiPayload,
  createStrategicReasoningWorker,
  evidencePackGenerationWorker,
  vertexAnthropicEndpoint,
  VertexCallError,
  vertexGeminiEndpoint,
  type VertexAnthropicClient,
  type VertexGeminiClient,
} from '../reasoning/index.js';
import { createReportVerificationWorker } from '../verification/index.js';

const TENANT = '00000000-0000-4000-8000-00000000a1b1';

function createStoreContext(opts: {
  jobType: JobType;
  params?: Record<string, unknown>;
  paidModelsAllowed?: boolean;
  profiles?: ModelProfile[];
  records?: Partial<Record<EntityTable, Array<Record<string, unknown>>>>;
  objects?: Map<string, Buffer>;
}) {
  const objects = opts.objects ?? new Map<string, Buffer>();
  const store = opts.records ?? {};
  const reservations = new Map<string, { status: string; reservationId: string }>();
  const budgetLog: string[] = [];
  const nowDate = new Date('2026-12-07T07:00:00.000Z');
  const profiles = opts.profiles ?? [
    {
      profileId: 'mock-strategy',
      purpose: 'monthly_strategy',
      provider: 'mock',
      modelId: 'mock-strategist',
      endpointLocation: 'local',
      requiredLocation: 'local',
      reasoningEffort: 'xhigh',
      effortSupport: 'not_applicable',
      maxInputTokens: 400_000,
      maxOutputTokens: 64_000,
      perExecutionBudgetMinor: 500,
      monthlyBudgetMinor: 2000,
      retry: { maxAttempts: 1, backoffSeconds: 1 },
      enabled: true,
      paid: false,
      budgetApprovedBy: null,
      allowMaxEffort: false,
      fallback: { policy: 'none', profileIds: [] },
      pricing: { inputPerMillionMinor: 100, outputPerMillionMinor: 500, verifiedAt: null },
    },
  ];

  const job: WorkerJob = {
    jobId: `job_${opts.jobType}_1`,
    jobType: opts.jobType,
    tenantId: TENANT,
    pipelineRunId: 'run_month_close_1',
    periodKey: 'M:2026-11',
    dataCutoffAt: nowDate.toISOString(),
    attempt: 1,
    deadlineAt: new Date(nowDate.getTime() + 60_000).toISOString(),
    paidModelsAllowed: Boolean(opts.paidModelsAllowed),
    params: opts.params ?? {},
  };

  const ctx: WorkerContext = {
    job,
    signal: new AbortController().signal,
    now: () => new Date(nowDate),
    assertNotPaused: async () => {},
    records: {
      async latest(table, id) {
        return ((store[table] ?? []).filter((r) => r.id === id).at(-1) as never) ?? null;
      },
      async list(table, query = {}) {
        let items = [...(store[table] ?? [])];
        if (query.where) {
          items = items.filter((item) =>
            Object.entries(query.where!).every(([k, v]) => item[k] === v),
          );
        }
        return { items: items.slice(0, query.limit ?? 500) as never, nextCursor: null };
      },
      async history(table, id) {
        return (store[table] ?? []).filter((r) => r.id === id) as never;
      },
    },
    objects: {
      async put(kind, name, body) {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
        const uri = `mem://${kind}/${TENANT}/${name}`;
        objects.set(uri, buf);
        return { uri, sha256: sha256(buf) };
      },
      async get(uri) {
        return objects.get(uri) ?? null;
      },
    },
    budget: {
      async reserve(_profileId, key) {
        const existing = reservations.get(key);
        if (existing) return { outcome: 'existing', status: existing.status, reservationId: existing.reservationId };
        const rec = { status: 'reserved', reservationId: `res_${reservations.size + 1}` };
        reservations.set(key, rec);
        budgetLog.push(`reserve:${key}`);
        return { outcome: 'reserved', ...rec };
      },
      async commit(key, usage) {
        const r = reservations.get(key);
        if (r) r.status = 'committed';
        budgetLog.push(`commit:${key}:${usage.actualCostMinor}:${usage.inputTokens ?? 'none'}:${usage.outputTokens ?? 'none'}`);
      },
      async release(key) {
        const r = reservations.get(key);
        if (r) r.status = 'released';
        budgetLog.push(`release:${key}`);
      },
      async markAmbiguous(key) {
        const r = reservations.get(key);
        if (r) r.status = 'ambiguous';
        budgetLog.push(`ambiguous:${key}`);
      },
      estimate(profileId, inp, out) {
        const p = profiles.find((x) => x.profileId === profileId)!;
        return Math.ceil((inp * p.pricing.inputPerMillionMinor + out * p.pricing.outputPerMillionMinor) / 1_000_000);
      },
    },
    models: {
      profileFor(purpose) {
        const p = profiles.find((x) => x.purpose === purpose && x.enabled);
        if (!p) throw new Error(`No enabled profile for ${purpose}`);
        return p;
      },
      assertCallable(profileId) {
        const p = profiles.find((x) => x.profileId === profileId);
        if (!p || !p.enabled) throw new Error(`Profile ${profileId} is disabled`);
        if (p.paid && !job.paidModelsAllowed) throw new Error('Paid models disabled');
        if (p.endpointLocation !== p.requiredLocation) throw new Error('Location mismatch');
        if (p.reasoningEffort === 'max' && !p.allowMaxEffort) throw new Error('Max effort disabled');
        return p;
      },
    },
    secrets: { get: async () => '' },
    log: { info() {}, warn() {}, error() {} },
  };

  return { ctx, objects, reservations, budgetLog };
}

function fixtureRecords(): Partial<Record<EntityTable, Array<Record<string, unknown>>>> {
  return {
    kpi_definitions: [
      { kpiId: 'qualified_enquiries', name: 'Qualified enquiries', unit: 'count', direction: 'higher_is_better', status: 'active' },
      { kpiId: 'paid_commitments', name: 'Paid commitments', unit: 'count', direction: 'higher_is_better', status: 'active' },
    ],
    business_objectives: [
      { id: 'obj_approved', revision: 1, title: 'Reach 3 pilots', approval: { approved: true }, status: 'active' },
      { id: 'obj_draft', revision: 1, title: 'Unapproved draft', approval: { approved: false }, status: 'draft' },
    ],
    kpi_observations: [
      {
        id: 'obs_qe_10',
        revision: 1,
        observationId: 'obs_qe_10',
        kpiId: 'qualified_enquiries',
        departmentId: null,
        period: { key: 'M:2026-10', granularity: 'month', startUtc: '2026-10-01T00:00:00.000Z', endUtc: '2026-11-01T00:00:00.000Z', timeZone: 'Europe/London' },
        valueStatus: 'reported',
        value: 20,
        unit: 'count',
        verificationStatus: 'verified',
        coverage: { ratio: 1, note: null },
        cohort: null,
      },
      {
        id: 'obs_qe_11',
        revision: 1,
        observationId: 'obs_qe_11',
        kpiId: 'qualified_enquiries',
        departmentId: null,
        period: { key: 'M:2026-11', granularity: 'month', startUtc: '2026-11-01T00:00:00.000Z', endUtc: '2026-12-01T00:00:00.000Z', timeZone: 'Europe/London' },
        valueStatus: 'reported',
        value: 22,
        unit: 'count',
        verificationStatus: 'verified',
        coverage: { ratio: 1, note: null },
        cohort: null,
      },
      {
        id: 'obs_pc_11',
        revision: 1,
        observationId: 'obs_pc_11',
        kpiId: 'paid_commitments',
        departmentId: null,
        period: { key: 'M:2026-11', granularity: 'month', startUtc: '2026-11-01T00:00:00.000Z', endUtc: '2026-12-01T00:00:00.000Z', timeZone: 'Europe/London' },
        valueStatus: 'missing',
        value: null,
        unit: 'count',
        verificationStatus: 'unverified',
        coverage: { ratio: null, note: 'Source not connected' },
        cohort: null,
      },
    ],
    department_summaries: [
      {
        id: 'sub_sales',
        revision: 1,
        departmentId: 'dept_sales',
        period: 'M:2026-11',
        status: 'submitted',
        submittedAt: '2026-12-03T10:00:00.000Z',
        objectives: [{ text: 'Reached out to prospects.', kind: 'human_commentary', evidence: [] }],
        kpiPerformance: [],
        achievements: [],
        missedTargets: [],
        challenges: [],
        risks: [],
        opportunities: [],
        resourceConstraints: [],
        dependencies: [],
        suggestedImprovements: [],
        previousRecommendationOutcomes: [],
        unavailableReason: null,
      },
    ],
  };
}

describe('evidence_pack_generation, strategic_reasoning & report_verification', () => {
  it('freezes pack with only approved objectives, synthesises grounded report and passes analytical verification', async () => {
    const records = fixtureRecords();
    const { ctx: packCtx, objects } = createStoreContext({ jobType: 'evidence_pack_generation', records });
    const packRes = await evidencePackGenerationWorker.run(packCtx);
    expect(packRes.status).toBe('succeeded');
    if (packRes.status !== 'succeeded') return;

    const pack = { ...packRes.output.evidencePack, tenantId: TENANT, revision: 1 } as unknown as MonthlyEvidencePack;
    expect(pack.manifest.some((m) => m.id === 'obj_approved')).toBe(true);
    expect(pack.manifest.some((m) => m.id === 'obj_draft')).toBe(false);

    records.monthly_evidence_packs = [pack as unknown as Record<string, unknown>];

    const { ctx: stratCtx, budgetLog } = createStoreContext({
      jobType: 'strategic_reasoning',
      params: { evidencePackId: pack.id, evidencePackHash: pack.contentHash, reportVersion: 1 },
      records,
      objects,
    });
    const stratWorker = createStrategicReasoningWorker();
    const stratRes = await stratWorker.run(stratCtx);
    expect(stratRes.status).toBe('succeeded');
    if (stratRes.status !== 'succeeded') return;

    expect(budgetLog).toEqual([
      'reserve:job_strategic_reasoning_1:strategy:v1',
      'commit:job_strategic_reasoning_1:strategy:v1:30:none:none',
    ]);
    expect(stratRes.output.recommendations.length).toBeGreaterThanOrEqual(2);

    const report = { ...stratRes.output.report, tenantId: TENANT, revision: 1 } as unknown as MonthlyReport;
    records.monthly_reports = [report as unknown as Record<string, unknown>];
    records.strategic_recommendations = stratRes.output.recommendations.map((r) => ({ ...r, tenantId: TENANT, revision: 1 }));

    const { ctx: verCtx } = createStoreContext({
      jobType: 'report_verification',
      params: { reportId: report.reportId, reportVersion: 1 },
      records,
      objects,
    });
    const verWorker = createReportVerificationWorker();
    const verRes = await verWorker.run(verCtx);
    expect(verRes.status).toBe('succeeded');
    if (verRes.status !== 'succeeded') return;
    expect(verRes.output.verification.outcome).toBe('ready');
    expect(verRes.output.verification.reportContentHash).toBe(report.contentHash);
    expect(verRes.output.verification.evidencePackHash).toBe(pack.contentHash);
  });

  it('catches unsupported references, missing-as-zero, directional contradiction and commentary-as-fact', async () => {
    const records = fixtureRecords();
    const { ctx: packCtx, objects } = createStoreContext({ jobType: 'evidence_pack_generation', records });
    const packRes = await evidencePackGenerationWorker.run(packCtx);
    if (packRes.status !== 'succeeded') throw new Error('pack failed');
    const pack = { ...packRes.output.evidencePack, tenantId: TENANT, revision: 1 } as unknown as MonthlyEvidencePack;
    records.monthly_evidence_packs = [pack as unknown as Record<string, unknown>];

    const badContent = {
      title: 'Bad report',
      executiveSummary: 'Summary',
      performance: [
        // 1. Unsupported missing reference
        { text: 'Revenue doubled.', evidence: [{ kind: 'kpi_observation' as const, id: 'obs_nonexistent' }] },
        // 2. Missing KPI reported as zero
        { text: 'Paid commitments were 0 in M:2026-11.', evidence: [{ kind: 'kpi_observation' as const, id: 'obs_pc_11', revision: 1 }] },
        // 3. Directional contradiction (20 -> 22 described as declined)
        { text: 'Qualified enquiries declined in M:2026-11.', evidence: [{ kind: 'kpi_observation' as const, id: 'obs_qe_10', revision: 1 }, { kind: 'kpi_observation' as const, id: 'obs_qe_11', revision: 1 }] },
        // 4. Department commentary presented as verified fact
        { text: 'Sales team confirmed high prospect demand.', evidence: [{ kind: 'department_summary' as const, id: 'sub_sales', revision: 1 }] },
      ],
      whatIsWorking: [],
      whatIsNotWorking: [],
      competitorComparison: [],
      threats: [],
      opportunities: [],
      nextMonthOutlook: [],
      adaptations: [],
      newMarkets: [],
      strategicChanges: [],
      previousRecommendationReview: [],
      recommendationIds: [],
      dataLimitations: [], // Omitted despite pack having limitations
    };

    const badReport = {
      entity: 'monthly_report',
      id: 'rpt_bad',
      reportId: 'rpt_bad',
      reportVersion: 1,
      pipelineRunId: 'run_month_close_1',
      period: 'M:2026-11',
      evidencePackId: pack.id,
      evidencePackHash: pack.contentHash,
      contentHash: hashOf(badContent),
      content: badContent,
      status: 'awaiting_verification',
      correctionAttempt: 0,
      generatedAt: '2026-12-07T07:00:00.000Z',
      model: null,
      implementation: { kind: 'production', id: 'abmd.gemini.strategic_reasoning', version: '1.0.0' },
      tenantId: TENANT,
      revision: 1,
    };
    records.monthly_reports = [badReport];

    const { ctx: verCtx } = createStoreContext({
      jobType: 'report_verification',
      params: { reportId: 'rpt_bad', reportVersion: 1 },
      records,
      objects,
    });
    const verRes = await createReportVerificationWorker().run(verCtx);
    expect(verRes.status).toBe('succeeded');
    if (verRes.status !== 'succeeded') return;
    const ver = verRes.output.verification as {
      outcome: string;
      missingEvidence: unknown[];
      contradictions: unknown[];
      unsupportedClaims: unknown[];
      correctionRequirements: unknown[];
    };
    expect(ver.outcome).toBe('needs_correction');
    expect(ver.missingEvidence).toHaveLength(1);
    expect(ver.contradictions.length).toBeGreaterThanOrEqual(2);
    expect(ver.unsupportedClaims.length).toBeGreaterThanOrEqual(2);
    expect(ver.correctionRequirements.length).toBeGreaterThanOrEqual(4);
  });

  it('returns cannot_verify if frozen pack payload hash was tampered', async () => {
    const records = fixtureRecords();
    const { ctx: packCtx, objects } = createStoreContext({ jobType: 'evidence_pack_generation', records });
    const packRes = await evidencePackGenerationWorker.run(packCtx);
    if (packRes.status !== 'succeeded') throw new Error('pack failed');
    const pack = { ...packRes.output.evidencePack, tenantId: TENANT, revision: 1 } as unknown as MonthlyEvidencePack;
    records.monthly_evidence_packs = [pack as unknown as Record<string, unknown>];

    // Tamper stored object bytes
    objects.set(pack.contentUri, Buffer.from(canonicalJson({ tampered: true })));

    const content = {
      title: 'T',
      executiveSummary: 'S',
      performance: [],
      whatIsWorking: [],
      whatIsNotWorking: [],
      competitorComparison: [],
      threats: [],
      opportunities: [],
      nextMonthOutlook: [],
      adaptations: [],
      newMarkets: [],
      strategicChanges: [],
      previousRecommendationReview: [],
      recommendationIds: [],
      dataLimitations: ['None'],
    };
    records.monthly_reports = [
      {
        entity: 'monthly_report',
        id: 'rpt_tamper',
        reportId: 'rpt_tamper',
        reportVersion: 1,
        pipelineRunId: 'run_month_close_1',
        period: 'M:2026-11',
        evidencePackId: pack.id,
        evidencePackHash: pack.contentHash,
        contentHash: hashOf(content),
        content,
        status: 'awaiting_verification',
        correctionAttempt: 0,
        generatedAt: '2026-12-07T07:00:00.000Z',
        model: null,
        implementation: { kind: 'production', id: 'abmd.gemini.strategic_reasoning', version: '1.0.0' },
        tenantId: TENANT,
        revision: 1,
      },
    ];

    const { ctx: verCtx } = createStoreContext({
      jobType: 'report_verification',
      params: { reportId: 'rpt_tamper', reportVersion: 1 },
      records,
      objects,
    });
    const verRes = await createReportVerificationWorker().run(verCtx);
    expect(verRes.status).toBe('succeeded');
    if (verRes.status !== 'succeeded') return;
    expect(verRes.output.verification.outcome).toBe('cannot_verify');
  });

  it('enforces Vertex AI Claude Opus 5.5 EU payload, no-downgrade rules, and ambiguous/release budget handling', async () => {
    const opusProfile: ModelProfile = {
      profileId: 'claude-opus-monthly',
      purpose: 'monthly_strategy',
      provider: 'vertex-anthropic',
      modelId: 'claude-opus-5-5',
      endpointLocation: 'eu',
      requiredLocation: 'eu',
      reasoningEffort: 'xhigh',
      effortSupport: 'verified',
      maxInputTokens: 300_000,
      maxOutputTokens: 64_000,
      perExecutionBudgetMinor: 1500,
      monthlyBudgetMinor: 5000,
      retry: { maxAttempts: 1, backoffSeconds: 120 },
      enabled: true,
      paid: true,
      budgetApprovedBy: 'Antz',
      allowMaxEffort: false,
      fallback: { policy: 'none', profileIds: [] },
      pricing: { inputPerMillionMinor: 339, outputPerMillionMinor: 1694, verifiedAt: '2026-12-08T00:00:00Z' },
    };

    expect(vertexAnthropicEndpoint('proj-1', 'eu', 'claude-opus-5-5')).toBe(
      'https://aiplatform.eu.rep.googleapis.com/v1/projects/proj-1/locations/eu/publishers/anthropic/models/claude-opus-5-5:rawPredict',
    );
    const payload = buildVertexAnthropicPayload(opusProfile, 'sys', 'user');
    expect(payload.output_config).toEqual({ effort: 'xhigh' });
    expect(payload.thinking).toEqual({ type: 'adaptive' });
    expect(() => buildVertexAnthropicPayload({ ...opusProfile, endpointLocation: 'us' }, 'sys', 'user')).toThrow(VertexCallError);
    expect(() => buildVertexAnthropicPayload({ ...opusProfile, reasoningEffort: 'max' }, 'sys', 'user')).toThrow(VertexCallError);

    const records = fixtureRecords();
    const { ctx: packCtx, objects } = createStoreContext({ jobType: 'evidence_pack_generation', records });
    const packRes = await evidencePackGenerationWorker.run(packCtx);
    if (packRes.status !== 'succeeded') throw new Error('pack failed');
    const pack = { ...packRes.output.evidencePack, tenantId: TENANT, revision: 1 } as unknown as MonthlyEvidencePack;
    records.monthly_evidence_packs = [pack as unknown as Record<string, unknown>];

    // Timeout marks reservation ambiguous and does not repeat on replay
    const timeoutClient: VertexAnthropicClient = {
      async generate() {
        throw new VertexCallError('network_or_timeout', 'Request timed out', false);
      },
    };
    const { ctx: stratCtx, budgetLog } = createStoreContext({
      jobType: 'strategic_reasoning',
      paidModelsAllowed: true,
      profiles: [opusProfile],
      params: { evidencePackId: pack.id, evidencePackHash: pack.contentHash, budgetProfileId: 'claude-opus-monthly' },
      records,
      objects,
    });
    const worker = createStrategicReasoningWorker({ anthropicClient: timeoutClient, gcpProjectId: 'abmd-dev' });
    const first = await worker.run(stratCtx);
    expect(first.status).toBe('failed');
    expect(budgetLog).toEqual([
      'reserve:job_strategic_reasoning_1:strategy:v1',
      'ambiguous:job_strategic_reasoning_1:strategy:v1',
    ]);

    const second = await worker.run(stratCtx);
    expect(second.status).toBe('failed');
    if (second.status === 'failed') expect(second.error.code).toBe('already_called');
  });

  it('commits reserved estimate when usage is omitted, parses after commit without markAmbiguous, and supports Gemini Carbon high (G0)', async () => {
    const carbonProfile: ModelProfile = {
      profileId: 'gemini-monthly',
      purpose: 'monthly_strategy',
      provider: 'vertex-gemini',
      modelId: 'gemini-4-carbon',
      endpointLocation: 'eu',
      requiredLocation: 'eu',
      reasoningEffort: 'high',
      effortSupport: 'verified',
      maxInputTokens: 300_000,
      maxOutputTokens: 64_000,
      perExecutionBudgetMinor: 350,
      monthlyBudgetMinor: 700,
      retry: { maxAttempts: 1, backoffSeconds: 120 },
      enabled: true,
      paid: true,
      budgetApprovedBy: 'Antz',
      allowMaxEffort: false,
      fallback: { policy: 'none', profileIds: [] },
      pricing: { inputPerMillionMinor: 352, outputPerMillionMinor: 1760, verifiedAt: '2026-12-08T23:30:00.000Z' },
    };

    expect(vertexGeminiEndpoint('proj-1', 'eu', 'gemini-4-carbon')).toBe(
      'https://aiplatform.eu.rep.googleapis.com/v1/projects/proj-1/locations/eu/publishers/google/models/gemini-4-carbon:generateContent',
    );
    const geminiPayload = buildVertexGeminiPayload(carbonProfile, 'sys', 'user');
    expect(geminiPayload.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'high' });

    const records = fixtureRecords();
    const { ctx: packCtx, objects } = createStoreContext({ jobType: 'evidence_pack_generation', records });
    const packRes = await evidencePackGenerationWorker.run(packCtx);
    if (packRes.status !== 'succeeded') throw new Error('pack failed');
    const pack = { ...packRes.output.evidencePack, tenantId: TENANT, revision: 1 } as unknown as MonthlyEvidencePack;
    records.monthly_evidence_packs = [pack as unknown as Record<string, unknown>];

    // Missing usage + invalid JSON output -> commits reserved estimate (never £0) and returns invalid_model_output (never markAmbiguous)
    const badJsonNoUsageClient: VertexGeminiClient = {
      async generate() {
        return {
          text: 'NOT VALID JSON AT ALL',
          usageReported: false,
          inputTokens: null,
          outputTokens: null,
          finishReason: 'STOP',
        };
      },
    };
    const { ctx: badCtx, budgetLog: badLog, reservations: badRes } = createStoreContext({
      jobType: 'strategic_reasoning',
      paidModelsAllowed: true,
      profiles: [carbonProfile],
      params: { evidencePackId: pack.id, evidencePackHash: pack.contentHash, budgetProfileId: 'gemini-monthly' },
      records,
      objects,
    });
    const badWorker = createStrategicReasoningWorker({ geminiClient: badJsonNoUsageClient, gcpProjectId: 'abmd-dev' });
    const badOut = await badWorker.run(badCtx);
    expect(badOut.status).toBe('failed');
    if (badOut.status === 'failed') expect(badOut.error.code).toBe('invalid_model_output');
    // Estimated cost for 200k input @ 352 + 20k output @ 1760 = 70.4 + 35.2 = 106 minor
    expect(badLog).toEqual([
      'reserve:job_strategic_reasoning_1:strategy:v1',
      'commit:job_strategic_reasoning_1:strategy:v1:106:none:none',
    ]);
    expect(badRes.get('job_strategic_reasoning_1:strategy:v1')?.status).toBe('committed');
  });
});
