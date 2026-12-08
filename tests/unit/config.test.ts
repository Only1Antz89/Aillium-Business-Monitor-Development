/** Environment protection and model profile rules. */
import { describe, expect, it } from 'vitest';
import { loadConfig, modelProfileViolations, protectionViolations } from '../../services/shared/config.js';

const cloudEnv = { ABMD_CORE_ISSUER: 'https://core.example', ABMD_CORE_JWKS_URI: 'https://core.example/.well-known/jwks.json', ABMD_CORE_EVENTS_URL: 'https://core.example/abmd/events', ABMD_INTAILLIUM_TENANT_ID: '11111111-1111-4111-8111-111111111111', ABMD_GCP_PROJECT_ID: 'aillium-abmd-dev' };

describe('environment configuration', () => {
  it('loads every environment', () => {
    for (const name of ['local', 'test']) expect(loadConfig(name, {}).config.name).toBe(name);
    for (const name of ['gcp-dev', 'gcp-staging', 'production']) expect(loadConfig(name, cloudEnv).config.name).toBe(name);
  });

  it('fails loudly when a cloud environment is missing variables', () => {
    expect(() => loadConfig('production', {})).toThrow(/missing environment variables/);
  });

  it('keeps production free of fixtures, mocks and non-live publication', () => {
    const { config } = loadConfig('production', cloudEnv);
    expect(config.fixtureMode).toBe(false);
    expect(config.mockWorkersAllowed).toBe(false);
    expect(config.allowNonLiveReportPublication).toBe(false);
    expect(config.store).toBe('gcp');
    expect(config.gcp?.region).toBe('europe-west2');
  });

  it('has every paid model disabled with no budget, and max effort off', () => {
    for (const name of ['gcp-dev', 'gcp-staging', 'production']) {
      for (const m of loadConfig(name, cloudEnv).config.modelProfiles) {
        if (m.paid) {
          // Paid profiles stay off until a real EU call verifies the model and effort.
          expect(m.enabled).toBe(false);
          // The only approved budgets are Antz's 8 Dec approvals on gcp-dev (Hydrogen £10, Carbon £10).
          if (name === 'gcp-dev' && ['gemini-daily', 'gemini-monthly', 'gemini-verification'].includes(m.profileId)) expect(m.budgetApprovedBy).toMatch(/^Antz/);
          else expect(m.budgetApprovedBy).toBeNull();
        }
        expect(m.allowMaxEffort).toBe(false);
      }
    }
  });

  it('places Opus 5.5 on the EU multi-region endpoint at extra-high effort, unverified', () => {
    const opus = loadConfig('production', cloudEnv).config.modelProfiles.find((m) => m.profileId === 'claude-opus-monthly')!;
    expect(opus).toMatchObject({ modelId: 'claude-opus-5-5', endpointLocation: 'eu', requiredLocation: 'eu', reasoningEffort: 'xhigh', effortSupport: 'unverified' });
    expect(opus.fallback.policy).toBe('none');
  });

  it('refuses fixtures or mocks in production and memory stores in the cloud', () => {
    const { config } = loadConfig('production', cloudEnv);
    expect(protectionViolations({ ...config, fixtureMode: true })).not.toHaveLength(0);
    expect(protectionViolations({ ...config, mockWorkersAllowed: true })).not.toHaveLength(0);
    expect(protectionViolations({ ...config, allowNonLiveReportPublication: true })).not.toHaveLength(0);
    expect(protectionViolations({ ...config, store: 'memory' })).not.toHaveLength(0);
    expect(protectionViolations(config)).toEqual([]);
  });

  it('refuses silent region changes, max effort, and paid calls without an approved budget', () => {
    const opus = loadConfig('production', cloudEnv).config.modelProfiles.find((m) => m.profileId === 'claude-opus-monthly')!;
    expect(modelProfileViolations({ ...opus, endpointLocation: 'us-east5' }).join()).toMatch(/differs/);
    expect(modelProfileViolations({ ...opus, reasoningEffort: 'max' }).join()).toMatch(/max/i);
    expect(modelProfileViolations({ ...opus, enabled: true }).join()).toMatch(/budget|approved/i);
    expect(modelProfileViolations({ ...opus, enabled: true, budgetApprovedBy: 'Antz', perExecutionBudgetMinor: 1000, monthlyBudgetMinor: 5000, pricing: { ...opus.pricing, verifiedAt: '2026-12-08T00:00:00Z' } }).join()).toMatch(/effort/);
  });
});
