/**
 * Process wiring shared by every role, tests and the acceptance script.
 */
import type { JSONWebKeySet } from 'jose';
import { OAuth2Client } from 'google-auth-library';
import type { Request } from 'express';
import type { EnvironmentConfig } from '../contracts/src/config.js';
import type { WorkerRegistry } from '../intelligence/interfaces/index.js';
import { resolveWorkers, workerKinds } from '../intelligence/registry.js';
import { createApp, type InternalCaller, type ServiceRole } from './api/app.js';
import { seedSources } from './domain/business.js';
import { seedInitialKpis } from './domain/kpis.js';
import { createPlatform, type Platform } from './domain/platform.js';
import { Orchestrator } from './orchestration/pipeline.js';
import { EnvSecretAccessor, SecretManagerAccessor, type SecretAccessor } from './orchestration/secrets.js';
import { WorkerRunner } from './orchestration/worker-runner.js';
import type { Deliver } from './publication/delivery.js';
import { AssertionVerifier, type KeySource } from './shared/auth.js';
import { isCloud } from './shared/config.js';
import { Errors } from './shared/errors.js';
import { createGcpStores } from './shared/store/gcp.js';
import { createMemoryStores } from './shared/store/memory.js';
import { STATE, type Stores } from './shared/store/types.js';

export interface Runtime {
  p: Platform;
  workers: WorkerRegistry;
  runner: WorkerRunner;
  orchestrator: Orchestrator;
  verifier: AssertionVerifier;
}

export interface RuntimeOptions {
  stores?: Stores;
  keys?: KeySource;
  workers?: WorkerRegistry;
  secrets?: SecretAccessor;
  now?: () => Date;
  deliver?: Deliver;
}

export function storesFor(cfg: EnvironmentConfig): Stores {
  if (cfg.store === 'memory') return createMemoryStores();
  if (!cfg.gcp) throw new Error('gcp settings required for the gcp store');
  return createGcpStores({ ...cfg.gcp, maxBytesBilled: cfg.limits.bigQueryMaxBytesBilledPerQuery });
}

export function keySourceFor(cfg: EnvironmentConfig, env: NodeJS.ProcessEnv = process.env): KeySource {
  if (cfg.auth.coreJwksUri) return { jwksUri: cfg.auth.coreJwksUri };
  // Local and test only: a JWKS passed in directly (never in Google Cloud).
  if (!isCloud(cfg) && env.ABMD_CORE_JWKS_JSON) return { jwks: JSON.parse(env.ABMD_CORE_JWKS_JSON) as JSONWebKeySet };
  throw new Error('No Core JWKS configured');
}

export function createRuntime(cfg: EnvironmentConfig, opts: RuntimeOptions = {}): Runtime {
  const stores = opts.stores ?? storesFor(cfg);
  const p = createPlatform(cfg, stores, { now: opts.now });
  const workers = resolveWorkers(cfg, opts.workers);
  const secrets = opts.secrets ?? (cfg.store === 'gcp' && cfg.gcp ? new SecretManagerAccessor(cfg.gcp.projectId) : new EnvSecretAccessor());
  const runner = new WorkerRunner(p, workers, secrets);
  const orchestrator = new Orchestrator(p, runner, opts.deliver);
  const verifier = new AssertionVerifier(cfg, opts.keys ?? keySourceFor(cfg));
  return { p, workers, runner, orchestrator, verifier };
}

/** Seed the KPI catalogue and source registry, and record which workers are installed. Idempotent. */
export async function prepareTenants(rt: Runtime) {
  for (const t of rt.p.config.enabledTenants) {
    await seedInitialKpis(rt.p, t.tenantId);
    await seedSources(rt.p, t.tenantId);
    await rt.p.stores.state.runTransaction(async (tx) => {
      await tx.set(STATE.settings, `${t.tenantId}:workers`, { jobTypes: workerKinds(rt.workers), recordedAt: rt.p.now().toISOString() });
    });
  }
}

/**
 * Cloud Scheduler calls /internal/* with a Google-signed OIDC token. Cloud
 * Run IAM checks it first; this checks it again and pins the caller to the
 * scheduler service account.
 */
export class GoogleOidcCaller implements InternalCaller {
  private readonly client = new OAuth2Client();
  constructor(
    private readonly audience: string,
    private readonly allowedEmails: string[],
  ) {}
  async verify(req: Request) {
    const header = req.header('authorization') ?? '';
    if (!header.startsWith('Bearer ')) throw Errors.unauthenticated();
    try {
      const ticket = await this.client.verifyIdToken({ idToken: header.slice(7), audience: this.audience });
      const payload = ticket.getPayload();
      if (!payload?.email || !payload.email_verified || !this.allowedEmails.includes(payload.email)) throw new Error('caller');
      return payload.email;
    } catch {
      throw Errors.unauthenticated('Internal caller not allowed');
    }
  }
}

/** Local development and tests: a shared key header. Refused in Google Cloud. */
export class LocalKeyCaller implements InternalCaller {
  constructor(
    cfg: EnvironmentConfig,
    private readonly key: string,
  ) {
    if (isCloud(cfg)) throw new Error('LocalKeyCaller is for local and test only');
    if (key.length < 16) throw new Error('Local internal key too short');
  }
  async verify(req: Request) {
    if (req.header('x-abmd-internal-key') !== this.key) throw Errors.unauthenticated('Internal caller not allowed');
    return 'local';
  }
}

/**
 * Only the orchestrator serves /internal/*, so only it needs (and is given)
 * the Scheduler audience and caller list. Other roles get no internal caller.
 */
export function internalCallerFor(cfg: EnvironmentConfig, roles: ServiceRole[], env: NodeJS.ProcessEnv = process.env): InternalCaller | null {
  if (!roles.includes('orchestrator')) return null;
  if (isCloud(cfg)) {
    const audience = env.ABMD_INTERNAL_AUDIENCE;
    const emails = (env.ABMD_SCHEDULER_SERVICE_ACCOUNTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!audience || !emails.length) throw new Error('ABMD_INTERNAL_AUDIENCE and ABMD_SCHEDULER_SERVICE_ACCOUNTS are required');
    return new GoogleOidcCaller(audience, emails);
  }
  return env.ABMD_LOCAL_INTERNAL_KEY ? new LocalKeyCaller(cfg, env.ABMD_LOCAL_INTERNAL_KEY) : null;
}

export function appFor(rt: Runtime, roles: ServiceRole[], internal: InternalCaller | null = null, deliver?: Deliver, limits: { readsPerMinute?: number; writesPerMinute?: number } = {}, ready?: Promise<void>) {
  return createApp({ p: rt.p, roles, verifier: rt.verifier, orchestrator: roles.includes('api') || roles.includes('orchestrator') ? rt.orchestrator : null, internal, deliver, ...limits, ready });
}
