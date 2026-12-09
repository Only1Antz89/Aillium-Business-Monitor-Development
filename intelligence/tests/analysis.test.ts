/**
 * Tests for `evidence_classification` and `performance_analysis`.
 *
 * OWNER: Gemini
 */
import { describe, expect, it } from 'vitest';
import type { ModelProfile } from '../../contracts/src/config.js';
import type { CompanyKnowledge, EntityTable } from '../../contracts/src/entities.js';
import type { JobType, WorkerJob } from '../../contracts/src/intelligence.js';
import { sha256 } from '../../services/shared/hash.js';
import {
  computeRelevance,
  createEvidenceClassificationWorker,
  generateProfileSuggestions,
  performanceAnalysisWorker,
} from '../analysis/index.js';
import type { WorkerContext } from '../interfaces/index.js';
import type { VertexGeminiClient } from '../reasoning/index.js';

const TENANT = '00000000-0000-4000-8000-00000000a1b1';

function makeContext(opts: {
  jobType: JobType;
  paidModelsAllowed?: boolean;
  profiles?: ModelProfile[];
  records?: Partial<Record<EntityTable, Array<Record<string, unknown>>>>;
  objects?: Record<string, string>;
}): WorkerContext {
  const objMap = new Map<string, Buffer>(
    Object.entries(opts.objects ?? {}).map(([k, v]) => [k, Buffer.from(v)]),
  );
  const store = opts.records ?? {};
  const profiles = opts.profiles ?? [];
  const nowDate = new Date('2026-12-07T06:00:00.000Z');
  const job: WorkerJob = {
    jobId: 'job_analysis_1',
    jobType: opts.jobType,
    tenantId: TENANT,
    pipelineRunId: 'run_analysis_1',
    periodKey: 'M:2026-11',
    dataCutoffAt: nowDate.toISOString(),
    attempt: 1,
    deadlineAt: new Date(nowDate.getTime() + 60_000).toISOString(),
    paidModelsAllowed: opts.paidModelsAllowed ?? false,
    params: {},
  };
  return {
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
        const uri = `mem://${kind}/${name}`;
        objMap.set(uri, buf);
        return { uri, sha256: sha256(buf) };
      },
      async get(uri) {
        return objMap.get(uri) ?? null;
      },
    },
    budget: {
      reserve: async () => ({ outcome: 'reserved', status: 'reserved', reservationId: 'r1' }),
      commit: async () => {},
      release: async () => {},
      markAmbiguous: async () => {},
      estimate: (_id, i, o) => {
        const p = profiles.find((x) => x.profileId === _id);
        if (!p) return 0;
        return Math.ceil((i * p.pricing.inputPerMillionMinor + o * p.pricing.outputPerMillionMinor) / 1_000_000);
      },
    },
    models: {
      profileFor: (purpose) => {
        const p = profiles.find((x) => x.purpose === purpose && x.enabled);
        if (!p) throw new Error('none');
        return p;
      },
      assertCallable: (id) => {
        const p = profiles.find((x) => x.profileId === id && x.enabled);
        if (!p) throw new Error('disabled');
        return p;
      },
    },
    secrets: { get: async () => '' },
    log: { info() {}, warn() {}, error() {} },
  };
}

describe('evidence_classification worker', () => {
  it('returns empty arrays on an empty day without placeholders', async () => {
    const worker = createEvidenceClassificationWorker();
    const res = await worker.run(makeContext({ jobType: 'evidence_classification', records: {} }));
    expect(res).toEqual({
      status: 'succeeded',
      output: { evidence: [], competitorEvents: [], brandObservations: [], marketSignals: [] },
    });
  });

  it('classifies Search Console, competitor pricing moves and regulatory signals with evidence refs', async () => {
    const gscUri = 'mem://snapshots/gsc.json';
    const ctx = makeContext({
      jobType: 'evidence_classification',
      objects: {
        [gscUri]: JSON.stringify({
          totalImpressions: 1200,
          totalClicks: 85,
          averagePosition: 4.3,
          rows: [{ keys: ['intaillium software'] }, { keys: ['b2b ai uk'] }],
        }),
      },
      records: {
        competitor_registry: [
          { id: 'c1', competitorId: 'comp_acme', name: 'Acme AI', website: 'https://acme-ai.co.uk/pricing', aliases: ['Acme'], approvedSourceIds: ['competitor_public'], status: 'watching' },
        ],
        external_evidence: [
          {
            entity: 'external_evidence',
            id: 'ev_gsc',
            revision: 1,
            sourceId: 'google_search_console',
            category: 'search_console',
            title: 'Search Console summary',
            url: 'https://intaillium.co.uk',
            publishedAt: '2026-12-05T00:00:00.000Z',
            retrievedAt: '2026-12-06T04:00:00.000Z',
            contentUri: gscUri,
            contentHash: sha256('gsc'),
            untrusted: true,
            licence: 'Google',
            retentionUntil: '2027-12-06T04:00:00.000Z',
            classification: null,
          },
          {
            entity: 'external_evidence',
            id: 'ev_comp',
            revision: 1,
            sourceId: 'competitor_public',
            category: 'competitor_public',
            title: 'Acme AI introduces new enterprise pricing tier',
            url: 'https://acme-ai.co.uk/pricing',
            publishedAt: '2026-12-04T00:00:00.000Z',
            retrievedAt: '2026-12-06T04:00:00.000Z',
            contentUri: null,
            contentHash: sha256('comp'),
            untrusted: true,
            licence: 'Public',
            retentionUntil: '2027-12-06T04:00:00.000Z',
            classification: null,
          },
          {
            entity: 'external_evidence',
            id: 'ev_leg',
            revision: 1,
            sourceId: 'legislation_feeds',
            category: 'legislation_feed',
            title: 'UK AI statutory compliance notice for SMEs',
            url: 'https://www.legislation.gov.uk/uksi/2026/100',
            publishedAt: '2026-12-03T00:00:00.000Z',
            retrievedAt: '2026-12-06T04:00:00.000Z',
            contentUri: null,
            contentHash: sha256('leg'),
            untrusted: true,
            licence: 'OGL v3.0',
            retentionUntil: '2027-12-06T04:00:00.000Z',
            classification: null,
          },
        ],
      },
    });

    const worker = createEvidenceClassificationWorker();
    const res = await worker.run(ctx);
    expect(res.status).toBe('succeeded');
    if (res.status !== 'succeeded') return;

    expect(res.output.brandObservations).toHaveLength(4);
    expect(res.output.brandObservations.find((b) => b.metric === 'search_impressions')?.value).toBe(1200);
    expect(res.output.brandObservations.find((b) => b.metric === 'branded_search_queries')?.value).toBe(1);
    expect(res.output.competitorEvents).toHaveLength(1);
    expect(res.output.competitorEvents[0]!.eventType).toBe('pricing_change');
    expect(res.output.competitorEvents[0]!.materiality).toBe('high');
    expect(res.output.marketSignals).toHaveLength(1);
    expect(res.output.marketSignals[0]!.category).toBe('regulatory');

    // Reproducibility check
    const res2 = await worker.run(ctx);
    expect(res2).toEqual(res);
  });
});

describe('performance_analysis worker', () => {
  it('flags missing KPIs without treating as zero, detects declines/momentum and cites record ids', async () => {
    const ctx = makeContext({
      jobType: 'performance_analysis',
      records: {
        kpi_definitions: [
          { kpiId: 'qualified_enquiries', name: 'Qualified enquiries', direction: 'higher_is_better', percentChangeMeaningful: true },
          { kpiId: 'paid_commitments', name: 'Paid commitments', direction: 'higher_is_better', percentChangeMeaningful: false },
        ],
        kpi_observations: [
          {
            id: 'obs_qe_10',
            revision: 1,
            kpiId: 'qualified_enquiries',
            departmentId: null,
            period: { key: 'M:2026-10', granularity: 'month', startUtc: '2026-10-01T00:00:00.000Z', endUtc: '2026-11-01T00:00:00.000Z', timeZone: 'Europe/London' },
            valueStatus: 'reported',
            value: 20,
            coverage: { ratio: 1, note: null },
          },
          {
            id: 'obs_qe_11',
            revision: 1,
            kpiId: 'qualified_enquiries',
            departmentId: null,
            period: { key: 'M:2026-11', granularity: 'month', startUtc: '2026-11-01T00:00:00.000Z', endUtc: '2026-12-01T00:00:00.000Z', timeZone: 'Europe/London' },
            valueStatus: 'reported',
            value: 14,
            coverage: { ratio: 1, note: null },
          },
          {
            id: 'obs_pc_11',
            revision: 1,
            kpiId: 'paid_commitments',
            departmentId: null,
            period: { key: 'M:2026-11', granularity: 'month', startUtc: '2026-11-01T00:00:00.000Z', endUtc: '2026-12-01T00:00:00.000Z', timeZone: 'Europe/London' },
            valueStatus: 'missing',
            value: null,
            coverage: { ratio: null, note: 'Source not connected' },
          },
        ],
        competitor_events: [
          { id: 'ce_1', revision: 1, competitorId: 'comp_acme', eventType: 'pricing_change', summary: 'Launched aggressive SME tier', materiality: 'high', evidence: [{ kind: 'external_evidence', id: 'ev_comp', revision: 1 }] },
        ],
        department_summaries: [
          { id: 'sub_prod', revision: 1, departmentId: 'dept_product', period: 'M:2026-11', status: 'unavailable', unavailableReason: 'No submission', challenges: [] },
        ],
      },
    });

    const res = await performanceAnalysisWorker.run(ctx);
    expect(res.status).toBe('succeeded');
    if (res.status !== 'succeeded') return;

    const missingRisk = res.output.risks.find((r) => r.category === 'data_coverage');
    expect(missingRisk).toBeDefined();
    expect(missingRisk!.description).toContain('not zero');

    const declineRisk = res.output.risks.find((r) => r.category === 'kpi_performance');
    expect(declineRisk).toBeDefined();
    expect(declineRisk!.title).toContain('-30.0%');

    expect(res.output.materialChanges.some((m) => m.kind === 'kpi' && m.recordIds.includes('obs_qe_11'))).toBe(true);
    expect(res.output.materialChanges.some((m) => m.kind === 'competitor' && m.recordIds.includes('ce_1'))).toBe(true);
  });

  it('returns insufficient_data when no records are present', async () => {
    const res = await performanceAnalysisWorker.run(makeContext({ jobType: 'performance_analysis', records: {} }));
    expect(res.status).toBe('insufficient_data');
  });
});

describe('Company Knowledge relevance (G4) & profile suggestions (G3)', () => {
  const sampleKnowledge: CompanyKnowledge = {
    tenantId: TENANT,
    id: TENANT,
    revision: 1,
    schemaVersion: '1.0.0',
    dataOrigin: 'fixture',
    recordedAt: '2026-12-08T20:00:00.000Z',
    recordedBy: 'ingest',
    supersedesRevision: null,
    changeReason: null,
    entity: 'company_knowledge',
    businessId: TENANT,
    sourceRevision: 'hash-0001',
    businessName: 'IntAillium',
    sections: {
      overview: 'IntAillium builds AI operating systems and AI agents for UK small businesses.',
      productsAndServices: '- AI operating systems: unified automation layer\n- Agents & assistants: AI teammates for SME workflows',
      customers: 'Ambitious UK small businesses and SME teams seeking operational capacity.',
      brandAndVoice: 'Direct technical British English.',
      keyFacts: 'London, United Kingdom',
    },
    updatedInAilliumOsAt: '2026-12-08T20:00:00.000Z',
  };

  it('Company Knowledge alone scores an AI-agents-for-SMEs article above a generic article (G4)', () => {
    const agentsArticle = 'How UK SMEs are adopting AI agents and operating systems to automate workflows and boost team capacity.';
    const genericArticle = 'Global wheat harvest yields rose slightly in October amid mild weather across inland farms.';

    const agentsScore = computeRelevance(agentsArticle, null, { knowledge: sampleKnowledge });
    const genericScore = computeRelevance(genericArticle, null, { knowledge: sampleKnowledge });

    expect(agentsScore).toBeGreaterThan(genericScore);
    expect(agentsScore).toBeGreaterThanOrEqual(0.55);
    expect(genericScore).toBeLessThanOrEqual(0.25);
  });

  it('produces low-confidence UK SIC 2007 quotes and zero competitors when paid models are off (G3)', async () => {
    const ctx = makeContext({
      jobType: 'evidence_classification',
      paidModelsAllowed: false,
      records: { company_knowledge: [sampleKnowledge as unknown as Record<string, unknown>] },
    });
    const out = await generateProfileSuggestions(ctx);
    expect(out.mode).toBe('deterministic_low_confidence');
    expect(out.competitorSuggestions).toEqual([]);
    expect(out.sectorSuggestions.some((s) => s.sicCode === '62012')).toBe(true);
    expect(out.sectorSuggestions.every((s) => s.confidence <= 0.4 && s.supportingQuote.length > 0)).toBe(true);
    expect(out.growthAngles.length).toBeGreaterThanOrEqual(1);
  });

  it('uses Gemini Hydrogen when paid models are allowed and filters ungrounded competitor inventions (G3)', async () => {
    const hydrogen: ModelProfile = {
      profileId: 'gemini-daily',
      purpose: 'daily_classification',
      provider: 'vertex-gemini',
      modelId: 'gemini-4-hydrogen',
      endpointLocation: 'eu',
      requiredLocation: 'eu',
      reasoningEffort: 'medium',
      effortSupport: 'verified',
      maxInputTokens: 200_000,
      maxOutputTokens: 8_000,
      perExecutionBudgetMinor: 50,
      monthlyBudgetMinor: 1000,
      retry: { maxAttempts: 1, backoffSeconds: 30 },
      enabled: true,
      paid: true,
      budgetApprovedBy: 'Antz',
      allowMaxEffort: false,
      fallback: { policy: 'none', profileIds: [] },
      pricing: { inputPerMillionMinor: 132, outputPerMillionMinor: 660, verifiedAt: '2026-12-08T23:30:00.000Z' },
    };
    const mockGemini: VertexGeminiClient = {
      async generate() {
        return {
          text: JSON.stringify({
            sectorSuggestions: [
              { sicCode: '62012', sicLabel: 'Business and domestic software development', confidence: 0.9, supportingQuote: 'IntAillium builds AI operating systems and AI agents for UK small businesses.' },
            ],
            competitorSuggestions: [
              { name: 'AgentCo UK', website: 'https://agentco.co.uk', rationale: 'Named in UK SME automation report', evidenceId: 'ev_market_1' },
              { name: 'InventedCorp', website: 'https://invented.example', rationale: 'Not in evidence or knowledge', evidenceId: null },
            ],
            growthAngles: [
              { angle: 'Target UK SME operations teams needing automated workflow assistants.', basis: 'Customers section of Company Knowledge', evidenceId: null },
            ],
          }),
          usageReported: true,
          inputTokens: 1200,
          outputTokens: 400,
          finishReason: 'STOP',
        };
      },
    };
    const ctx = makeContext({
      jobType: 'evidence_classification',
      paidModelsAllowed: true,
      profiles: [hydrogen],
      records: {
        company_knowledge: [sampleKnowledge as unknown as Record<string, unknown>],
        external_evidence: [
          { id: 'ev_market_1', title: 'AgentCo UK launches SME automation platform', url: 'https://uktn.example/agentco', retrievedAt: '2026-12-08T04:00:00.000Z', classification: { labels: ['industry'], relevance: 0.8, summary: 'AgentCo UK offers AI agents to UK SMEs.' } },
        ],
      },
    });
    const out = await generateProfileSuggestions(ctx, { geminiClient: mockGemini, gcpProjectId: 'aillium-abmd-dev' });
    expect(out.mode).toBe('ai');
    expect(out.sectorSuggestions[0]!.sicCode).toBe('62012');
    expect(out.competitorSuggestions).toHaveLength(1);
    expect(out.competitorSuggestions[0]!.name).toBe('AgentCo UK');
    expect(out.growthAngles).toHaveLength(1);
  });
});
