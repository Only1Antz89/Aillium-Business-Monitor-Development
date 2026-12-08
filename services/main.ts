/**
 * Entry point. One image, one role per Cloud Run service:
 *
 *   node dist/services/main.js api           Business Dev REST (abmd.read/admin/operate)
 *   node dist/services/main.js ingestion     Core export and submissions (abmd.ingest)
 *   node dist/services/main.js mcp           Read-only MCP server (abmd.mcp)
 *   node dist/services/main.js orchestrator  Scheduler targets, pipelines, outbox
 *   node dist/services/main.js all           Local development only
 *   node dist/services/main.js amie-job      Market intelligence Cloud Run job (runs once, exits)
 *
 * Environment: ABMD_ENV (local|test|gcp-dev|gcp-staging|production), PORT.
 */
import type { ServiceRole } from './api/app.js';
import { appFor, createRuntime, internalCallerFor, prepareTenants } from './runtime.js';
import { isCloud, loadConfig } from './shared/config.js';
import { createLogger } from './shared/logger.js';
import { runAmieJob } from './amie/job.js';

const ROLES: Record<string, ServiceRole[]> = {
  api: ['api'],
  ingestion: ['ingestion'],
  mcp: ['mcp'],
  orchestrator: ['orchestrator'],
  all: ['api', 'ingestion', 'mcp', 'orchestrator'],
};

async function main() {
  const roleArg = process.argv[2] ?? process.env.ABMD_ROLE ?? 'all';
  if (roleArg === 'amie-job') {
    const { config } = loadConfig(process.env.ABMD_ENV ?? 'local');
    const rt = createRuntime(config);
    const result = await runAmieJob(rt.p);
    process.exit(result.failed > 0 && result.ok === 0 ? 1 : 0);
  }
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
