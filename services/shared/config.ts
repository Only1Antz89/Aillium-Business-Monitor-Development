/**
 * Environment configuration: config/environments/<name>.json with ${VAR}
 * substitution from the process environment, validated against the
 * EnvironmentConfig contract and the platform's protection rules.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EnvironmentConfig, EnvironmentName, type ModelProfile } from '../../contracts/src/config.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** config/ sits at the repository root; compiled code runs from dist/. */
export function configDir(env: NodeJS.ProcessEnv) {
  const candidates = [env.ABMD_CONFIG_DIR, join(ROOT, 'config'), join(ROOT, '..', 'config')].filter((x): x is string => Boolean(x));
  return candidates.find((c) => existsSync(join(c, 'environments'))) ?? candidates[0]!;
}

export const FIXTURE_TENANT_ID = '00000000-0000-4000-8000-00000000a1b1';

function substitute(raw: string, env: NodeJS.ProcessEnv, missing: Set<string>) {
  return raw.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => {
    const value = env[name];
    if (value === undefined || value === '') {
      missing.add(name);
      return `__UNSET_${name}__`;
    }
    return value;
  });
}

/** Problems that make a configuration unsafe to run. Empty means valid. */
export function protectionViolations(cfg: EnvironmentConfig): string[] {
  const problems: string[] = [];
  const cloud = cfg.name.startsWith('gcp-') || cfg.name === 'production';
  if (cloud && cfg.store !== 'gcp') problems.push('Cloud environments must use the gcp store');
  if (cloud && !cfg.gcp) problems.push('Cloud environments need gcp settings');
  if (!cloud && cfg.store === 'gcp') problems.push('Local and test environments must not use the gcp store');
  if ((cfg.name === 'gcp-staging' || cfg.name === 'production') && cfg.fixtureMode) problems.push('Fixture mode is forbidden in staging and production');
  if (cfg.name === 'production' && cfg.mockWorkersAllowed) problems.push('Mock workers are forbidden in production');
  if (cloud && cfg.allowNonLiveReportPublication) problems.push('Only local and test may publish reports built from fixture or mock data');
  if (cfg.fixtureMode && cfg.protection.allowLiveData) problems.push('Fixture mode and live data cannot be combined');
  if (cfg.enabledTenants.length > 1) problems.push('Only IntAillium may be enabled in this release');
  for (const p of cfg.modelProfiles) problems.push(...modelProfileViolations(p));
  const ids = new Set<string>();
  for (const p of cfg.modelProfiles) {
    if (ids.has(p.profileId)) problems.push(`Duplicate model profile ${p.profileId}`);
    ids.add(p.profileId);
  }
  return problems;
}

/** Rules from brief section 16: no silent downgrades, paid calls need a budget. */
export function modelProfileViolations(p: ModelProfile): string[] {
  const out: string[] = [];
  const name = `Model profile ${p.profileId}`;
  if (p.endpointLocation !== p.requiredLocation) out.push(`${name}: endpoint ${p.endpointLocation} differs from required ${p.requiredLocation}`);
  if (p.reasoningEffort === 'max' && !p.allowMaxEffort) out.push(`${name}: max effort is disabled by default`);
  if (p.enabled && p.paid) {
    if (!p.budgetApprovedBy) out.push(`${name}: paid profile enabled without a budget approval`);
    if (p.perExecutionBudgetMinor <= 0 || p.monthlyBudgetMinor <= 0) out.push(`${name}: paid profile enabled without budgets`);
    if (!p.pricing.verifiedAt) out.push(`${name}: paid profile enabled with unverified pricing`);
    if (p.reasoningEffort && p.effortSupport === 'unverified') out.push(`${name}: effort ${p.reasoningEffort} not verified on this endpoint`);
  }
  if (p.fallback.policy === 'none' && p.fallback.profileIds.length) out.push(`${name}: fallback profiles listed while policy is none`);
  if (p.provider === 'mock' && p.paid) out.push(`${name}: mock profiles cannot be paid`);
  return out;
}

export interface LoadedConfig {
  config: EnvironmentConfig;
  /** Variables referenced but not set. Fatal outside local/test. */
  missingVariables: string[];
}

export function loadConfig(name: string = process.env.ABMD_ENV ?? 'local', env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const envName = EnvironmentName.parse(name);
  const raw = readFileSync(join(configDir(process.env), 'environments', `${envName}.json`), 'utf8');
  const missing = new Set<string>();
  const substituted = substitute(raw, env, missing);
  const cloud = envName.startsWith('gcp-') || envName === 'production';
  if (cloud && missing.size) throw new Error(`Configuration ${envName} is missing environment variables: ${[...missing].sort().join(', ')}`);
  const parsed = EnvironmentConfig.parse(JSON.parse(substituted));
  const problems = protectionViolations(parsed);
  if (problems.length) throw new Error(`Configuration ${envName} is not safe to run:\n- ${problems.join('\n- ')}`);
  return { config: parsed, missingVariables: [...missing] };
}

export function isCloud(cfg: EnvironmentConfig) {
  return cfg.name.startsWith('gcp-') || cfg.name === 'production';
}
