// Only the orchestrator serves /internal/*, so only it needs the Scheduler settings.
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../services/shared/config.js';
import { internalCallerFor } from '../../services/runtime.js';

const cloudEnv = { ABMD_CORE_ISSUER: 'https://core.example', ABMD_CORE_JWKS_URI: 'https://core.example/.well-known/jwks.json', ABMD_CORE_EVENTS_URL: 'https://core.example/abmd/events', ABMD_INTAILLIUM_TENANT_ID: '11111111-1111-4111-8111-111111111111', ABMD_GCP_PROJECT_ID: 'aillium-abmd-dev' };

describe('internalCallerFor', () => {
  const cloud = loadConfig('gcp-dev', cloudEnv).config;

  it('gives api, ingestion and mcp no internal caller, even without Scheduler settings', () => {
    for (const role of ['api', 'ingestion', 'mcp'] as const) expect(internalCallerFor(cloud, [role], {})).toBeNull();
  });

  it('still refuses to start the orchestrator in the cloud without them', () => {
    expect(() => internalCallerFor(cloud, ['orchestrator'], {})).toThrow(/ABMD_INTERNAL_AUDIENCE/);
  });

  it('builds a caller for the orchestrator when they are set', () => {
    const env = { ABMD_INTERNAL_AUDIENCE: 'abmd-dev-orchestrator', ABMD_SCHEDULER_SERVICE_ACCOUNTS: 'scheduler@example.iam.gserviceaccount.com' };
    expect(internalCallerFor(cloud, ['orchestrator'], env)).not.toBeNull();
  });
});
