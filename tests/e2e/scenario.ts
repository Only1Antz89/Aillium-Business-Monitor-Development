/**
 * The 21-step mock acceptance run (brief section 29), shared by the e2e
 * test and `npm run acceptance`. Every input is labelled fixture data and
 * every intelligence step is a labelled mock worker. A pass proves the
 * platform plumbing (ingestion, storage, orchestration, budgets,
 * verification gate, publication, delivery, read surfaces). It proves
 * nothing about forecasting or analysis quality.
 */
import { DEPARTMENTS, FIXTURE_TENANT_ID, dailyEnquiries, departments, monthlyObservations, submission } from '../../fixtures/intaillium/index.js';
import { outcomesForCycle } from '../../services/domain/recommendations.js';
import { monthCloseRunId } from '../../services/orchestration/pipeline.js';
import { previousMonthKey } from '../../services/shared/time.js';
import type { Harness } from '../helpers.js';

export interface StepResult {
  step: number;
  name: string;
  ok: boolean;
  detail: string;
}

export const CLOSE_MONTH = 'M:2026-11';

class Check extends Error {}
function check(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Check(message);
}

export async function mcp(h: Harness, method: string, params: Record<string, unknown> = {}, tenantId?: string) {
  const token = await h.signer.sign({ scopes: ['abmd.mcp'], client: 'mcp-client', tenantId });
  const res = await fetch(`${h.url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { status: res.status, body: (await res.json()) as any };
}

const ADMIN = ['abmd.read', 'abmd.admin'] as const;
const INGEST = ['abmd.ingest'] as const;

/** Run all 21 steps. The harness clock should start on 1 Dec 2026, 08:00 UTC. */
export async function runAcceptance(h: Harness): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const ctx: Record<string, any> = {};
  const step = async (n: number, name: string, fn: () => Promise<string>) => {
    try {
      results.push({ step: n, name, ok: true, detail: await fn() });
    } catch (error) {
      results.push({ step: n, name, ok: false, detail: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  };

  try {
    await step(1, 'Configure the IntAillium fixture business profile', async () => {
      const r = await h.call('PUT', '/v1/profile', { scopes: [...ADMIN], body: { expectedRevision: 0, changeReason: 'Fixture profile for acceptance', businessName: { status: 'configured', value: 'IntAillium (FIXTURE)' }, maturity: { status: 'configured', value: 'early_validation' } } });
      check(r.status === 200, `profile update ${r.status} ${JSON.stringify(r.body)}`);
      const g = await h.call('GET', '/v1/profile');
      check(g.body.profile.businessName.value === 'IntAillium (FIXTURE)', 'profile not stored');
      check(g.body.profile.targetCustomerProfiles.status === 'missing', 'unset fields must stay missing');
      return `revision ${r.body.revision}; unset fields reported as missing`;
    });

    await step(2, 'Create and approve a business objective', async () => {
      const r = await h.call('POST', '/v1/objectives', { scopes: [...ADMIN], body: { expectedRevision: 0, changeReason: 'Fixture objective', title: '[FIXTURE] Reach three paying pilots', description: 'Fixture objective', horizon: 'short_term', responsibleDepartmentId: DEPARTMENTS.sales, responsibleOwnerUserId: null, startDate: '2026-12-01', targetDate: '2027-03-31', kpiTargets: [{ kpiId: 'paid_commitments', targetValue: 3, unit: 'pilots', byDate: '2027-03-31' }], priority: 'high', status: 'active', dependencies: [], reviewFrequency: 'monthly', ailliumProjectId: null, approve: true } });
      check(r.status === 201, `objective ${r.status} ${JSON.stringify(r.body)}`);
      ctx.objectiveId = r.body.id;
      return `objective ${r.body.id} approved`;
    });

    await step(3, 'KPI registry holds the six brief KPIs plus paid commitments', async () => {
      const r = await h.call('GET', '/v1/kpis');
      const ids = r.body.kpis.map((k: { kpiId: string }) => k.kpiId).sort();
      check(ids.length === 7, `expected 7 KPIs, got ${ids.join(',')}`);
      const mrr = r.body.kpis.find((k: { kpiId: string }) => k.kpiId === 'monthly_recurring_revenue');
      check(mrr.unit === 'gbp_minor', 'MRR in pence');
      return ids.join(', ');
    });

    await step(4, 'Sync departments from AilliumOS by stable id', async () => {
      const r = await h.call('POST', '/v1/ingest/departments', { scopes: [...INGEST], kind: 'service', body: departments() });
      check(r.status === 200 && r.body.changed === 4, `sync ${r.status} ${JSON.stringify(r.body)}`);
      const again = await h.call('POST', '/v1/ingest/departments', { scopes: [...INGEST], kind: 'service', body: departments() });
      check(again.body.changed === 0, 'repeat sync must change nothing');
      return '4 departments registered; repeat sync changed nothing';
    });

    await step(5, 'Ingest seven months of aggregate KPI observations', async () => {
      let month = CLOSE_MONTH;
      const months: string[] = [];
      for (let i = 0; i < 7; i++) {
        months.unshift(month);
        month = previousMonthKey(month);
      }
      let accepted = 0;
      for (const [i, m] of months.entries()) {
        const r = await h.call('POST', '/v1/ingest/observations', { scopes: [...INGEST], kind: 'service', body: { batchId: `fixture_batch_${m.replace(':', '_')}`, granularity: 'aggregate', observations: monthlyObservations(m, i, h.clock.now()) } });
        check(r.status === 200, `ingest ${m}: ${r.status} ${JSON.stringify(r.body).slice(0, 500)}`);
        accepted += r.body.accepted;
        if (m === CLOSE_MONTH) ctx.enquiriesObservation = r.body.results[0].observationId;
      }
      ctx.months = months;
      return `${accepted} observations accepted for ${months[0]}..${months.at(-1)}`;
    });

    await step(6, 'Ingest daily observations for the closing month', async () => {
      const r = await h.call('POST', '/v1/ingest/observations', { scopes: [...INGEST], kind: 'service', body: { batchId: 'fixture_daily_2026_11', granularity: 'aggregate', observations: dailyEnquiries(CLOSE_MONTH) } });
      check(r.status === 200 && r.body.accepted === 30, `daily ingest ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
      return '30 daily qualified-enquiry observations accepted';
    });

    await step(7, 'Repeat ingestion is idempotent', async () => {
      const r = await h.call('POST', '/v1/ingest/observations', { scopes: [...INGEST], kind: 'service', body: { batchId: 'fixture_daily_2026_11_retry', granularity: 'aggregate', observations: dailyEnquiries(CLOSE_MONTH) } });
      check(r.status === 200 && r.body.duplicates === 30 && r.body.accepted === 0, `repeat ${JSON.stringify(r.body).slice(0, 300)}`);
      return '30 duplicates, 0 new records';
    });

    await step(8, 'A correction creates a new revision with a reason', async () => {
      const [first] = monthlyObservations(CLOSE_MONTH, 6, h.clock.now());
      const corrected = { ...first!, value: first!.value! + 1, idempotencyKey: 'fixture-correction-enquiries-2026-11', correction: { reason: 'Fixture: late CRM qualification' } };
      const r = await h.call('POST', '/v1/ingest/observations', { scopes: [...INGEST], kind: 'service', body: { batchId: 'fixture_correction', granularity: 'aggregate', observations: [corrected] } });
      check(r.status === 200 && r.body.corrections === 1 && r.body.results[0].revision === 2, `correction ${JSON.stringify(r.body).slice(0, 300)}`);
      const s = await h.call('GET', `/v1/kpis/paid_commitments/series?granularity=month&from=${ctx.months[0]}&to=${CLOSE_MONTH}`);
      check(s.body.points.every((pt: { state: string; value: number | null }) => pt.state === 'missing' && pt.value === null), 'missing values must stay missing, not zero');
      return 'revision 2 recorded; paid commitments shown as missing (never zero)';
    });

    await step(9, 'Month close starts and opens department submissions', async () => {
      const r = await h.call('POST', '/v1/ops/month-close', { scopes: ['abmd.operate'], body: { periodKey: CLOSE_MONTH, operatorRerun: false } });
      check(r.status === 202 && r.body.runId === monthCloseRunId(FIXTURE_TENANT_ID, CLOSE_MONTH), `start ${JSON.stringify(r.body)}`);
      const run = await h.rt.orchestrator.tick(r.body.runId);
      check(run.status === 'waiting', `expected waiting, got ${run.status}`);
      ctx.runId = r.body.runId;
      const dup = await h.call('POST', '/v1/ops/month-close', { scopes: ['abmd.operate'], body: { periodKey: CLOSE_MONTH, operatorRerun: false } });
      check(dup.body.created === false && dup.body.runId === r.body.runId, 'duplicate start must find the same run');
      return `run ${r.body.runId} waiting: ${run.context.waitingFor}`;
    });

    await step(10, 'Departments submit monthly summaries (Sales through a person)', async () => {
      const out = [];
      for (const [dept, kind] of [[DEPARTMENTS.marketing, 'agent'], [DEPARTMENTS.finance, 'agent'], [DEPARTMENTS.sales, 'human']] as const) {
        const r = await h.call('POST', '/v1/ingest/department-summaries', { scopes: [...INGEST], kind: kind === 'agent' ? 'service' : 'user', departmentIds: [dept], body: submission(dept, CLOSE_MONTH, kind, ctx.enquiriesObservation) });
        check(r.status === 200 && r.body.status === 'submitted', `${dept}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
        out.push(`${dept}=${r.body.status}`);
      }
      const wrong = await h.call('POST', '/v1/ingest/department-summaries', { scopes: [...INGEST], kind: 'service', departmentIds: [DEPARTMENTS.marketing], body: submission(DEPARTMENTS.product, CLOSE_MONTH) });
      check(wrong.status === 403, 'an agent cannot submit for another department');
      return `${out.join(', ')}; product left unsubmitted; cross-department submit refused`;
    });

    await step(11, 'Repeat submission is idempotent; a person verifies one', async () => {
      const r = await h.call('POST', '/v1/ingest/department-summaries', { scopes: [...INGEST], kind: 'service', departmentIds: [DEPARTMENTS.marketing], body: submission(DEPARTMENTS.marketing, CLOSE_MONTH, 'agent', ctx.enquiriesObservation) });
      check(r.body.outcome === 'duplicate', 'repeat must be a duplicate');
      const subs = await h.call('GET', `/v1/submissions?period=${CLOSE_MONTH}`);
      const finance = subs.body.items.find((s: { departmentId: string }) => s.departmentId === DEPARTMENTS.finance);
      const v = await h.call('POST', `/v1/submissions/${finance.id}/review`, { scopes: [...ADMIN], body: { action: 'verify', note: null, expectedRevision: finance.revision } });
      check(v.status === 200 && v.body.status === 'verified', `verify ${JSON.stringify(v.body).slice(0, 200)}`);
      return 'duplicate detected; finance submission verified';
    });

    await step(12, 'Daily cycle runs the fixture source collector and classification (mock)', async () => {
      h.clock.set('2026-12-07T05:00:00Z');
      const r = await h.internal('/internal/daily');
      check(r.status === 200, `daily ${r.status}`);
      const run = await h.rt.orchestrator.getRun(r.body.result[0].runId);
      check(run?.status === 'succeeded', `daily run ${run?.status} ${JSON.stringify(run?.steps.filter((s) => s.status !== 'succeeded'))}`);
      const ext = run!.steps.find((s) => s.name === 'external_collection');
      check(ext?.implementation?.kind === 'production' || ext?.implementation?.kind === 'mock', `collector kind ${ext?.implementation?.kind}`);
      return `daily run ${run!.runId} succeeded; external_collection=${ext!.status} (${ext!.implementation!.kind})`;
    });

    await step(13, 'After the grace period the missing department is unavailable and data is cut off', async () => {
      h.clock.set('2026-12-07T07:00:00Z');
      const run = await h.rt.orchestrator.tick(ctx.runId);
      const subs = await h.call('GET', `/v1/submissions?period=${CLOSE_MONTH}`);
      const product = subs.body.items.find((s: { departmentId: string }) => s.departmentId === DEPARTMENTS.product);
      check(product.status === 'unavailable', `product ${product.status}`);
      check(run.dataCutoffAt === '2026-12-07T07:00:00.000Z', 'data cutoff recorded');
      ctx.run = run;
      return `product=${product.status}; cutoff ${run.dataCutoffAt}; run ${run.status}`;
    });

    const stepOf = (name: string) => ctx.run.steps.find((s: { name: string }) => s.name === name);

    await step(14, 'Forecasting step ran with the mock forecaster', async () => {
      const s = stepOf('forecasting');
      check(s.status === 'succeeded' && (s.implementation?.kind === 'production' || s.implementation?.kind === 'mock'), `forecasting ${JSON.stringify(s)}`);
      const f = await h.call('GET', '/v1/forecasts');
      check(f.body.isTestData === true, 'fixture forecast must be labelled test data');
      return `forecast state ${f.body.state}, ${f.body.predictions.length} predictions, labelled test data`;
    });

    await step(15, 'Adaptive learning step ran (mock)', async () => {
      const s = stepOf('adaptive_learning');
      check(['succeeded', 'skipped'].includes(s.status), `adaptive ${JSON.stringify(s)}`);
      return `adaptive_learning=${s.status}`;
    });

    await step(16, 'Evidence pack frozen with manifest and content hash', async () => {
      const s = stepOf('evidence_pack');
      check(s.status === 'succeeded', `pack ${JSON.stringify(s)}`);
      check(ctx.run.context.evidencePackHash?.length === 64, 'pack hash recorded');
      return `pack ${ctx.run.context.evidencePackId} sha256 ${ctx.run.context.evidencePackHash.slice(0, 12)}…`;
    });

    await step(17, 'Strategic report written by the mock strategy worker within budget', async () => {
      const s = stepOf('strategic_report');
      check(s.status === 'succeeded', `report ${JSON.stringify(s)}`);
      const b = await h.call('GET', '/v1/ops/budget?month=M:2026-12', { scopes: ['abmd.operate'] });
      const mock = b.body.profiles.find((x: { profileId: string }) => x.profileId === 'mock-strategy');
      check(mock.totals.committedMinor > 0 && mock.totals.reservedMinor === 0, `budget ${JSON.stringify(mock.totals)}`);
      return `report ${s.outputRef}; mock-strategy committed ${mock.totals.committedMinor}p, nothing left reserved`;
    });

    await step(18, 'Structural and analytical verification both ready for the exact version', async () => {
      const s = stepOf('verification');
      check(s.status === 'succeeded', `verification ${JSON.stringify(s)}`);
      return `verified ${s.outputRef}`;
    });

    await step(19, 'Report published through the gate', async () => {
      check(ctx.run.status === 'succeeded', `run ${ctx.run.status}: ${JSON.stringify(ctx.run.steps.filter((s: { status: string }) => s.status !== 'succeeded'))}`);
      const latest = await h.call('GET', '/v1/reports/latest');
      check(latest.body.state === 'available' && latest.body.report.status === 'published', 'latest report published');
      check(latest.body.isTestData === true, 'mock report flagged as test data');
      ctx.reportId = latest.body.report.reportId;
      ctx.reportVersion = latest.body.report.reportVersion;
      return `${ctx.reportId} v${ctx.reportVersion} published (flagged test data)`;
    });

    await step(20, 'One report-ready event, delivered once', async () => {
      check(h.delivered.length === 1, `delivered ${h.delivered.length}`);
      const ev = h.delivered[0]!.event as any;
      check(ev.type === 'abmd.report.ready.v1' || String(ev.type).includes('report'), `type ${ev.type}`);
      check(!JSON.stringify(ev).includes('executiveSummary'), 'event carries no report content');
      await h.internal('/internal/outbox');
      await h.rt.orchestrator.tick(ctx.runId);
      const again = await h.call('POST', '/v1/ops/month-close', { scopes: ['abmd.operate'], body: { periodKey: CLOSE_MONTH, operatorRerun: false } });
      check(again.body.created === false, 'repeat trigger after success finds the same run');
      check(h.delivered.length === 1, 'repeat dispatch and repeat trigger deliver nothing new');
      return `event ${ev.id}; repeat dispatch, tick and trigger sent nothing new`;
    });

    await step(21, 'Business Dev, REST and MCP read the report; a recommendation outcome is recorded for next month', async () => {
      const strategy = await h.call('GET', '/v1/strategy');
      const rec = [...strategy.body.continue, ...strategy.body.test][0];
      check(rec, 'recommendations visible from the published report');
      const st = await h.call('POST', `/v1/recommendations/${rec.recommendationId}/status`, { scopes: [...ADMIN], body: { status: 'accepted', note: 'Fixture acceptance', expectedRevision: rec.revision } });
      check(st.status === 200, `status ${st.status} ${JSON.stringify(st.body).slice(0, 200)}`);
      const oc = await h.call('POST', `/v1/recommendations/${rec.recommendationId}/outcomes`, { scopes: [...ADMIN], body: { idempotencyKey: 'fixture-outcome-1', statusAfter: 'in_progress', implemented: 'partly', useful: 'partly', actualOutcome: '[FIXTURE] Tried it', userFeedback: null, outcomeEvidence: [] } });
      check(oc.status === 201, `outcome ${oc.status} ${JSON.stringify(oc.body).slice(0, 300)}`);
      const m1 = await mcp(h, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'acceptance', version: '1' } });
      check(m1.body.result.protocolVersion === '2025-06-18', 'MCP initialize');
      const list = await mcp(h, 'tools/list');
      check(list.body.result.tools.length === 16, `MCP tools ${list.body.result.tools.length}`);
      const rep = await mcp(h, 'tools/call', { name: 'get_latest_monthly_report', arguments: {} });
      check(rep.body.result.isError === false && rep.body.result.structuredContent.report.reportId === ctx.reportId, 'MCP latest report');
      const out = await mcp(h, 'tools/call', { name: 'get_recommendation_outcomes', arguments: {} });
      check(out.body.result.structuredContent.outcomes.length === 1, 'MCP outcomes');
      const next = await outcomesForCycle(h.rt.p, FIXTURE_TENANT_ID, 'M:2026-12', '2027-01-07T07:00:00.000Z');
      check(next.length === 1, 'outcome feeds the next monthly cycle');
      return `recommendation accepted; outcome recorded and queued for the M:2026-12 cycle; MCP returned report ${ctx.reportId} and 1 outcome`;
    });
  } catch (error) {
    if (!(error instanceof Check) && results.at(-1)?.ok !== false) results.push({ step: results.length + 1, name: 'unexpected error', ok: false, detail: String(error) });
  }
  return results;
}
