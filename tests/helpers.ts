/** Test harness: test config, in-memory stores, a fake Core signing key, a running app. */
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import type { EnvironmentConfig } from '../contracts/src/config.js';
import type { WorkerRegistry } from '../intelligence/interfaces/index.js';
import type { ServiceRole } from '../services/api/app.js';
import { appFor, createRuntime, LocalKeyCaller, prepareTenants, type Runtime } from '../services/runtime.js';
import type { Scope } from '../services/shared/auth.js';
import { loadConfig } from '../services/shared/config.js';
import type { Deliver } from '../services/publication/delivery.js';
import { FIXTURE_TENANT_ID } from '../fixtures/intaillium/index.js';

process.env.ABMD_LOG_LEVEL = 'silent';

export const INTERNAL_KEY = 'test-internal-key-0123456789';

export class Clock {
  constructor(public t: Date) {}
  now = () => new Date(this.t);
  set(iso: string) {
    this.t = new Date(iso);
  }
  advanceHours(h: number) {
    this.t = new Date(this.t.getTime() + h * 3600_000);
  }
}

export interface Signer {
  sign(opts?: { tenantId?: string; scopes?: Scope[]; sub?: string; client?: 'core' | 'mcp-client'; kind?: 'user' | 'service'; departmentIds?: string[]; lifetime?: number; issuer?: string; audience?: string; iat?: number }): Promise<string>;
  jwk: JWK;
}

export async function makeSigner(cfg: EnvironmentConfig, clock: Clock): Promise<Signer> {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'ES256', use: 'sig' };
  return {
    jwk,
    async sign(o = {}) {
      const iat = o.iat ?? Math.floor(clock.t.getTime() / 1000);
      return new SignJWT({
        tenant_id: o.tenantId ?? FIXTURE_TENANT_ID,
        abmd_scopes: o.scopes ?? ['abmd.read'],
        client: o.client ?? 'core',
        principal_type: o.kind ?? 'user',
        department_ids: o.departmentIds ?? [],
      })
        .setProtectedHeader({ alg: 'ES256', kid: 'test-key' })
        .setIssuer(o.issuer ?? cfg.auth.coreIssuer)
        .setAudience(o.audience ?? cfg.auth.audience)
        .setSubject(o.sub ?? 'user_fixture_owner')
        .setIssuedAt(iat)
        .setExpirationTime(iat + (o.lifetime ?? 300))
        .setJti(randomUUID())
        .sign(privateKey);
    },
  };
}

export interface Harness {
  cfg: EnvironmentConfig;
  clock: Clock;
  rt: Runtime;
  signer: Signer;
  url: string;
  delivered: Array<{ topic: string; event: { id: string; [k: string]: unknown } }>;
  call(method: string, path: string, opts?: { token?: string; scopes?: Scope[]; body?: unknown; headers?: Record<string, string>; kind?: 'user' | 'service'; departmentIds?: string[]; tenantId?: string }): Promise<{ status: number; body: any }>;
  internal(path: string): Promise<{ status: number; body: any }>;
  close(): Promise<void>;
}

/**
 * Start every role in one process against memory stores. The clock is
 * real-time for JWT validation unless tests move it; `jose` checks tokens
 * against the system clock, so tokens are signed at real time.
 */
export async function startHarness(opts: { start?: string; roles?: ServiceRole[]; workers?: WorkerRegistry; mutate?: (cfg: EnvironmentConfig) => void; limits?: { readsPerMinute?: number; writesPerMinute?: number }; ready?: Promise<void> } = {}): Promise<Harness> {
  const { config } = loadConfig('test', {});
  const cfg = structuredClone(config);
  opts.mutate?.(cfg);
  const clock = new Clock(new Date(opts.start ?? '2026-12-08T09:00:00Z'));
  const signer = await makeSigner(cfg, new Clock(new Date()));
  const delivered: Harness['delivered'] = [];
  const deliver: Deliver = async (topic, event) => {
    delivered.push({ topic, event });
  };
  const rt = createRuntime(cfg, { keys: { jwks: { keys: [signer.jwk] } }, workers: opts.workers, now: clock.now, deliver });
  await prepareTenants(rt);
  const app = appFor(rt, opts.roles ?? ['api', 'ingestion', 'mcp', 'orchestrator'], new LocalKeyCaller(cfg, INTERNAL_KEY), deliver, opts.limits, opts.ready);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const call: Harness['call'] = async (method, path, o = {}) => {
    const token = o.token ?? (await signer.sign({ scopes: o.scopes, kind: o.kind, departmentIds: o.departmentIds, tenantId: o.tenantId }));
    const res = await fetch(url + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(o.headers ?? {}) },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const internal: Harness['internal'] = async (path) => {
    const res = await fetch(url + path, { method: 'POST', headers: { 'x-abmd-internal-key': INTERNAL_KEY } });
    return { status: res.status, body: await res.json() };
  };
  return { cfg, clock, rt, signer, url, delivered, call, internal, close: () => new Promise((r) => server.close(() => r())) };
}
