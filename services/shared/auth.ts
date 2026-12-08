/**
 * Caller authentication and tenant authorisation.
 *
 * Two layers protect every request in Google Cloud:
 * 1. Cloud Run IAM: the caller presents a Google-signed ID token in
 *    `X-Serverless-Authorization` (obtained by AilliumOS Core through
 *    Workload Identity Federation). Cloud Run rejects anything else before
 *    the app sees it.
 * 2. This module: the caller also presents a short-lived assertion signed
 *    by AilliumOS Core (ES256, published JWKS) in `Authorization: Bearer`.
 *    It names the tenant, the user and the ABMD scopes Core granted after
 *    its own permission checks. The tenant comes only from this verified
 *    assertion; a tenant id in a URL or body is never proof of access.
 */
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JSONWebKeySet, type JWTPayload } from 'jose';
import type { EnvironmentConfig } from '../../contracts/src/config.js';
import { Errors } from './errors.js';
import { STATE, type StateStore } from './store/types.js';

/**
 * abmd.read: Business Dev views. abmd.admin: business settings, goals,
 * KPI definitions, reviews, recommendation responses. abmd.ingest: Core's
 * daily export and department submissions. abmd.mcp: the read-only MCP
 * server. abmd.operate: pauses, month-close start and run status.
 */
export const SCOPES = ['abmd.read', 'abmd.admin', 'abmd.ingest', 'abmd.mcp', 'abmd.operate'] as const;
export type Scope = (typeof SCOPES)[number];

export interface Principal {
  kind: 'user' | 'service';
  subject: string;
  tenantId: string;
  scopes: Scope[];
  client: 'core' | 'mcp-client';
  departmentIds: string[];
  tokenId: string;
  expiresAt: number;
}

/** Longest assertion lifetime accepted, whatever `exp` says. */
export const MAX_ASSERTION_SECONDS = 600;

export type KeySource = { jwksUri: string } | { jwks: JSONWebKeySet };

export class AssertionVerifier {
  private readonly keys: ReturnType<typeof createRemoteJWKSet> | ReturnType<typeof createLocalJWKSet>;

  constructor(
    private readonly cfg: EnvironmentConfig,
    source: KeySource,
  ) {
    this.keys = 'jwks' in source ? createLocalJWKSet(source.jwks) : createRemoteJWKSet(new URL(source.jwksUri), { cooldownDuration: 60_000, cacheMaxAge: 600_000 });
  }

  async verify(authorization: string | undefined): Promise<Principal> {
    if (!authorization?.startsWith('Bearer ')) throw Errors.unauthenticated('Missing assertion');
    const token = authorization.slice(7).trim();
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.keys, {
        issuer: this.cfg.auth.coreIssuer,
        audience: this.cfg.auth.audience,
        algorithms: ['ES256'],
        clockTolerance: this.cfg.auth.clockToleranceSeconds,
        requiredClaims: ['exp', 'iat', 'jti', 'sub'],
      }));
    } catch {
      throw Errors.unauthenticated('Invalid assertion');
    }
    if ((payload.exp ?? 0) - (payload.iat ?? 0) > MAX_ASSERTION_SECONDS) throw Errors.unauthenticated('Assertion lifetime too long');
    const tenantId = payload.tenant_id;
    const scopes = Array.isArray(payload.abmd_scopes) ? payload.abmd_scopes.filter((s): s is Scope => (SCOPES as readonly string[]).includes(String(s))) : [];
    const client = payload.client === 'mcp-client' ? 'mcp-client' : payload.client === 'core' ? 'core' : null;
    if (typeof tenantId !== 'string' || !client || !scopes.length) throw Errors.unauthenticated('Assertion is missing tenant, client or scopes');
    return {
      kind: payload.principal_type === 'service' ? 'service' : 'user',
      subject: String(payload.sub),
      tenantId,
      scopes,
      client,
      departmentIds: Array.isArray(payload.department_ids) ? payload.department_ids.map(String).slice(0, 100) : [],
      tokenId: String(payload.jti),
      expiresAt: Number(payload.exp),
    };
  }
}

/** Tenant must be enabled here and entitled to the scope, and the caller must hold it. */
export function authorize(cfg: EnvironmentConfig, principal: Principal, scope: Scope): void {
  const tenant = cfg.enabledTenants.find((t) => t.tenantId === principal.tenantId);
  if (!tenant) throw Errors.forbidden('Business Monitor is not enabled for this business');
  if (!tenant.entitlements.includes(scope)) throw Errors.forbidden(`This business is not entitled to ${scope}`);
  if (!principal.scopes.includes(scope)) throw Errors.forbidden(`Caller lacks ${scope}`);
}

/** A tenant id supplied anywhere in a request must match the verified one. */
export function assertSameTenant(principal: Principal, claimed: string | undefined | null) {
  if (claimed !== undefined && claimed !== null && claimed !== principal.tenantId) {
    throw Errors.forbidden('Tenant mismatch');
  }
}

/**
 * Single-use assertion ids for privileged writes (replay protection). The
 * record expires with the assertion.
 */
export async function consumeAssertionId(state: StateStore, principal: Principal, now = Date.now()) {
  await state.runTransaction(async (tx) => {
    const key = `${principal.tenantId}:${principal.tokenId}`;
    const existing = await tx.get<{ expiresAt: number }>('assertion_ids', key);
    if (existing && existing.value.expiresAt * 1000 > now) throw Errors.unauthenticated('Assertion already used');
    await tx.set('assertion_ids', key, { expiresAt: principal.expiresAt });
  });
}

/** Instance-local fixed-window rate limit; Cloud Run max instances bounds the total. */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(
    private readonly perMinute: number,
    private readonly clock: () => number = Date.now,
  ) {}
  check(key: string) {
    const now = this.clock();
    const w = this.windows.get(key);
    if (!w || now - w.start >= 60_000) {
      this.windows.set(key, { start: now, count: 1 });
      if (this.windows.size > 10_000) this.windows.clear();
      return;
    }
    w.count += 1;
    if (w.count > this.perMinute) throw Errors.rateLimited();
  }
}

export { STATE };
