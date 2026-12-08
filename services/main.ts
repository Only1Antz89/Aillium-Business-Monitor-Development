/**
 * Entry point. One image, one role per Cloud Run service:
 *
 *   node dist/services/main.js api           Business Dev REST (abmd.read/admin/operate)
 *   node dist/services/main.js ingestion     Core export and submissions (abmd.ingest)
 *   node dist/services/main.js mcp           Read-only MCP server (abmd.mcp)
 *   node dist/services/main.js orchestrator  Scheduler targets, pipelines, outbox
 *   node dist/services/main.js all           Local development only
 *   node dist/services/main.js amie-daily    AMIE collection (Cloud Run Job; runs once and exits)
 *   node dist/services/main.js amie-weekly   AMIE weekly trends (Cloud Run Job)
 *
 * Environment: ABMD_ENV (local|test|gcp-dev|gcp-staging|production), PORT.
 */
import type { ServiceRole } from './api/app.js';
import { amieDepsFromEnv, runCollection, runWeeklyTrends } from './amie/engine.js';
import { createPlatform } from './domain/platform.js';
import { appFor, createRuntime, internalCallerFor, prepareTenants, storesFor } from './runtime.js';
import { isCloud, loadConfig } from './shared/config.js';
import { createLogger } from './shared/logger.js';

const ROLES: Record<string, ServiceRole[]> = {
  api: ['api'],
  ingestion: ['ingestion'],
  mcp: ['mcp'],
  orchestrator: ['orchestrator'],
  all: ['api', 'ingestion', 'mcp', 'orchestrator'],
};

/** AMIE runs as a Cloud Run Job: no HTTP server, one pass over enabled tenants, then exit. */
async function amieJob(kind: 'amie-daily' | 'amie-weekly') {
  const { config } = loadConfig(process.env.ABMD_ENV ?? 'local');
  const log = createLogger({ service: `abmd-${kind}`, env: config.name });
  const p = createPlatform(config, storesFor(config));
  const deps = amieDepsFromEnv();
  let failed = false;
  for (const t of config.enabledTenants) {
    try {
      const r = kind === 'amie-daily' ? await runCollection(p, t.tenantId, 'daily', deps) : await runWeeklyTrends(p, t.tenantId, deps);
      log.info('AMIE run finished', { tenant: t.label, runId: r.runId, status: r.status, totals: r.totals, notes: r.notes });
      if (r.status === 'failed') failed = true;
    } catch (error) {
      failed = true;
      log.error('AMIE run failed', { tenant: t.label, error: error instanceof Error ? error.message : String(error) });
    }
  }
  process.exit(failed ? 1 : 0);
}

async function main() {
  const roleArg = process.argv[2] ?? process.env.ABMD_ROLE ?? 'all';
  if (roleArg === 'amie-daily' || roleArg === 'amie-weekly') return amieJob(roleArg);
  const roles = ROLES[roleArg];
  if (!roles) throw new Error(`Unknown role ${roleArg}`);
  const { config, missingVariables } = loadConfig(process.env.ABMD_ENV ?? 'local');
  const log = createLogger({ service: `abmd-${roleArg}`, env: config.name });
  if (roleArg === 'all' && isCloud(config)) throw new Error('Role "all" is for local development only');
  if (missingVariables.length) log.warn('Configuration variables not set (local only)', { missingVariables });

  const rt = createRuntime(config);
  // In-memory stores are seeded before listening (local and tests). In the
  // cloud the orchestrator seeds BigQuery/Firestore after it starts listening:
  // seeding takes ~20 s, longer than Cloud Run's start-up check allows.
  // Internal calls wait for it; a seeding failure stops the instance.
  let ready: Promise<void> | undefined;
  if (config.store === 'memory') await prepareTenants(rt);
  else if (roles.includes('orchestrator')) {
    ready = prepareTenants(rt);
    ready.then(
      () => log.info('Tenants prepared'),
      (error: unknown) => {
        log.error('Tenant preparation failed', { error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      },
    );
  }
  const app = appFor(rt, roles, internalCallerFor(config, roles), undefined, {}, ready);
  const port = Number(process.env.PORT ?? 8080);
  const server = app.listen(port, () => log.info('Listening', { port, roles, fixtureMode: config.fixtureMode }));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((error) => {
  process.stderr.write(JSON.stringify({ severity: 'CRITICAL', message: 'Startup failed', error: error instanceof Error ? error.message : String(error) }) + '\n');
  process.exit(1);
});
