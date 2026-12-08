/**
 * Run one AMIE collection locally against the real public sources, with
 * in-memory storage, and print what it found. Nothing is stored anywhere.
 *
 *   AMIE_LAST30DAYS_DIR=/path/to/last30days/skills/last30days/scripts \
 *   AMIE_PYTHON=python3.12 npx tsx scripts/amie-local-run.ts [--topics N] [--no-l30]
 */
import { storesFor } from '../services/runtime.js';
import { createPlatform } from '../services/domain/platform.js';
import { loadConfig } from '../services/shared/config.js';
import { ensureSeeds, getProfile, listProviders, runCollection, runWeeklyTrends } from '../services/amie/engine.js';
import type { MarketIntelligence, ResearchRun } from '../contracts/src/amie.js';
import { writeRevision } from '../services/shared/records.js';
import { writeCtx } from '../services/domain/platform.js';

process.env.ABMD_LOG_LEVEL = 'silent';

async function main() {
  const args = process.argv.slice(2);
  const topicsArg = args.indexOf('--topics');
  const maxTopics = topicsArg >= 0 ? Number(args[topicsArg + 1]) : 6;
  const { config } = loadConfig('local');
  const rt = { p: createPlatform(config, storesFor(config)) };
  const tenantId = config.enabledTenants[0]!.tenantId;
  await ensureSeeds(rt.p, tenantId);
  const profile = (await getProfile(rt.p, tenantId))!;
  const { tenantId: _t, id, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...body } = profile;
  // Keep the smoke run short: a few topics of each area.
  const byArea = new Map<string, number>();
  body.topics = body.topics.filter((t) => {
    const n = byArea.get(t.area) ?? 0;
    byArea.set(t.area, n + 1);
    return n < Math.max(1, Math.ceil(maxTopics / 6));
  });
  await writeRevision(rt.p.stores.records, 'research_profiles', writeCtx(rt.p, tenantId, 'local'), id, body);
  if (args.includes('--no-l30')) {
    for (const pr of await listProviders(rt.p, tenantId)) {
      if (pr.engine !== 'last30days' || !pr.enabled) continue;
      const { tenantId: _a, id: pid, revision: _b, schemaVersion: _e, dataOrigin: _f, recordedAt: _g, recordedBy: _h, supersedesRevision: _i, changeReason: _j, ...pb } = pr;
      await writeRevision(rt.p.stores.records, 'research_providers', writeCtx(rt.p, tenantId, 'local'), pid, { ...pb, enabled: false, disabledReason: 'off for this local run' });
    }
  }
  const t0 = Date.now();
  const summary = await runCollection(rt.p, tenantId, 'manual', { enabled: true });
  const run = (await rt.p.stores.records.list<ResearchRun & { tenantId: string; id: string }>('research_runs', tenantId, { limit: 5 })).items[0];
  const items = (await rt.p.stores.records.list<MarketIntelligence & { tenantId: string; id: string }>('market_intelligence', tenantId, { limit: 5000 })).items;
  console.log(JSON.stringify({ seconds: Math.round((Date.now() - t0) / 1000), summary, providers: run?.providers }, null, 1));
  const counts: Record<string, number> = {};
  for (const i of items) counts[`${i.area}/${i.status}`] = (counts[`${i.area}/${i.status}`] ?? 0) + 1;
  console.log(counts);
  const top = items.filter((i) => i.status === 'accepted').sort((a, b) => b.relevance.score - a.relevance.score).slice(0, 25);
  for (const i of top) console.log(`${i.relevance.score.toFixed(2)} ${i.materiality.padEnd(6)} ${i.area.padEnd(11)} ${i.claimType.padEnd(14)} ${i.credibility.tier.padEnd(17)} ${i.alert.raised ? 'ALERT ' : ''}${i.publisher.slice(0, 18).padEnd(18)} ${i.title.slice(0, 90)}`);
  const rejected = items.filter((i) => i.status === 'rejected').slice(0, 8);
  console.log('--- rejected sample');
  for (const i of rejected) console.log(`${i.relevance.score.toFixed(2)} ${i.quality.flags.join(',')} ${i.title.slice(0, 90)}`);
  const evid = (await rt.p.stores.records.list('external_evidence', tenantId, { limit: 5000 })).items.filter((e) => String(e.id).startsWith('ev_amie_')).length;
  console.log('evidence records', evid);
  console.log(JSON.stringify(await runWeeklyTrends(rt.p, tenantId, { enabled: true })));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
