/**
 * Validate every environment file against the schema and the protection
 * rules. Cloud environments are checked with placeholder values for their
 * variables, so this needs no secrets and no Google Cloud access.
 */
import { loadConfig, modelProfileViolations } from '../services/shared/config.js';

const PLACEHOLDERS = {
  ABMD_CORE_ISSUER: 'https://core.example.invalid',
  ABMD_CORE_JWKS_URI: 'https://core.example.invalid/.well-known/abmd-jwks.json',
  ABMD_CORE_EVENTS_URL: 'https://core.example.invalid/api/business-monitor/events',
  ABMD_INTAILLIUM_TENANT_ID: '11111111-1111-4111-8111-111111111111',
  ABMD_GCP_PROJECT_ID: 'placeholder-project',
};

let failed = false;
for (const name of ['local', 'test', 'gcp-dev', 'gcp-staging', 'production']) {
  try {
    const { config } = loadConfig(name, name === 'local' || name === 'test' ? {} : PLACEHOLDERS);
    const enabledPaid = config.modelProfiles.filter((m) => m.enabled && m.paid).map((m) => m.profileId);
    const notes = config.modelProfiles.flatMap((m) => (m.enabled ? modelProfileViolations(m) : []));
    if (notes.length) throw new Error(notes.join('; '));
    process.stdout.write(`ok  ${name.padEnd(12)} store=${config.store} fixtures=${config.fixtureMode} mocks=${config.mockWorkersAllowed} paidEnabled=[${enabledPaid.join(',')}] tenants=${config.enabledTenants.length}\n`);
  } catch (error) {
    failed = true;
    process.stdout.write(`ERR ${name}: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}
process.exit(failed ? 1 : 0);
