/**
 * HTTP application for the `api`, `ingestion`, `mcp` and `orchestrator`
 * Cloud Run services. Each service mounts only its own surface.
 *
 * Request flow for API, ingestion and MCP:
 *   request id -> Core assertion (tenant, user, scopes) -> tenant enabled
 *   and entitled -> caller holds scope -> rate limit -> single-use check
 *   for writes -> zod validation -> handler -> audit (writes and report or
 *   evidence reads) -> consistent JSON errors.
 */
import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { API_VERSION } from '../../contracts/src/common.js';
import type { Platform } from '../domain/platform.js';
import type { Orchestrator } from '../orchestration/pipeline.js';
import { dispatch, resumeRuns, runDaily, runMonthCloseCheck } from '../orchestration/scheduler.js';
import { assertSameTenant, authorize, consumeAssertionId, RateLimiter, type AssertionVerifier, type Principal } from '../shared/auth.js';
import { AppError, Errors, zodDetails } from '../shared/errors.js';
import type { Deliver } from '../publication/delivery.js';
import { routesFor, type RouteDef, type Surface } from './routes.js';
import { mcpHandler } from '../mcp/server.js';

export type ServiceRole = Surface | 'mcp' | 'orchestrator';

/** Authenticates Cloud Scheduler (or another internal Google identity) for /internal routes. */
export interface InternalCaller {
  verify(req: Request): Promise<string>;
}

export interface AppDeps {
  p: Platform;
  roles: ServiceRole[];
  verifier: AssertionVerifier;
  orchestrator?: Orchestrator | null;
  internal?: InternalCaller | null;
  deliver?: Deliver;
  /** Requests per minute per caller. */
  readsPerMinute?: number;
  writesPerMinute?: number;
  /**
   * Resolves once start-up work (tenant seeding) is done. Internal calls wait
   * for it; /healthz does not, so Cloud Run sees the port open straight away.
   */
  ready?: Promise<void>;
}

declare module 'express-serve-static-core' {
  interface Request {
    requestId?: string;
    principal?: Principal;
  }
}

const AUDITED_READS = new Set(['getReport', 'getLatestReport', 'getEvidence']);

export function createApp(deps: AppDeps) {
  const { p, roles } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  const reads = new RateLimiter(deps.readsPerMinute ?? 240);
  const writes = new RateLimiter(deps.writesPerMinute ?? 60);

  app.use((req, res, next) => {
    const incoming = req.header('x-request-id');
    req.requestId = incoming && /^[A-Za-z0-9._:-]{8,100}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader('x-request-id', req.requestId);
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    next();
  });
  app.use(express.json({ limit: roles.includes('ingestion') ? '5mb' : '512kb', strict: true }));

  // Cloud Run's front end reserves paths ending in "z", so /healthz is only
  // reachable by its own probes; /health is the same check from outside.
  app.get(['/healthz', '/health'], (_req, res) => {
    res.json({ ok: true, service: 'abmd', version: API_VERSION, environment: p.config.name, roles });
  });

  async function authenticate(req: Request) {
    const principal = await deps.verifier.verify(req.header('authorization'));
    // A tenant named anywhere in the request must match the verified one.
    assertSameTenant(principal, req.header('x-abmd-tenant-id') ?? null);
    const qTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId : null;
    assertSameTenant(principal, qTenant);
    req.principal = principal;
    return principal;
  }

  function mount(def: RouteDef) {
    const handler = async (req: Request, res: Response) => {
      const principal = await authenticate(req);
      authorize(p.config, principal, def.scope);
      (def.write ? writes : reads).check(`${principal.tenantId}:${principal.subject}`);
      const query = def.query ? def.query.safeParse(req.query) : { success: true as const, data: {} };
      if (!query.success) throw Errors.invalid('Invalid query', zodDetails(query.error));
      const body = def.body ? def.body.safeParse(req.body) : { success: true as const, data: undefined };
      if (!body.success) throw Errors.invalid('Invalid request body', zodDetails(body.error));
      if (def.write) await consumeAssertionId(p.stores.state, principal, p.now().getTime());
      const actor = { type: principal.kind === 'service' ? ('service' as const) : ('user' as const), id: `${principal.kind}:${principal.subject}` };
      try {
        const result = await def.handler({ p, principal, tenantId: principal.tenantId, params: req.params as Record<string, string>, body: body.data, query: query.data, orchestrator: deps.orchestrator ?? null, requestId: req.requestId! });
        if (def.write || AUDITED_READS.has(def.id)) {
          await p.audit.record({ tenantId: principal.tenantId, actor, action: def.id, resource: { type: 'route', id: def.path }, outcome: 'succeeded', requestId: req.requestId, detail: { params: req.params } });
        }
        res.status(def.status ?? 200).json(result ?? { ok: true });
      } catch (error) {
        if (def.write) {
          await p.audit
            .record({ tenantId: principal.tenantId, actor, action: def.id, resource: { type: 'route', id: def.path }, outcome: 'failed', requestId: req.requestId, detail: { code: error instanceof AppError ? error.code : 'internal' } })
            .catch(() => undefined);
        }
        throw error;
      }
    };
    app[def.method](def.path, handler);
  }

  for (const role of roles) {
    if (role === 'api' || role === 'ingestion') routesFor(role).forEach(mount);
  }

  if (roles.includes('mcp')) {
    app.post('/mcp', async (req, res) => {
      const principal = await authenticate(req);
      authorize(p.config, principal, 'abmd.mcp');
      reads.check(`${principal.tenantId}:${principal.subject}:mcp`);
      const out = await mcpHandler(p, principal, req.body, req.requestId!);
      if (out === null) {
        res.status(202).end();
        return;
      }
      res.json(out);
    });
    // Stateless server: no server-initiated stream and no sessions.
    app.get('/mcp', (_req, res) => {
      res.status(405).setHeader('allow', 'POST').json({ error: { code: 'method_not_allowed', message: 'Use POST' } });
    });
  }

  if (roles.includes('orchestrator')) {
    const internal = async (req: Request, run: () => Promise<unknown>, res: Response) => {
      if (!deps.internal) throw Errors.unavailable('Internal calls are not configured');
      const caller = await deps.internal.verify(req);
      await deps.ready;
      const o = deps.orchestrator;
      if (!o) throw Errors.unavailable('Orchestrator is not configured');
      const result = await run();
      p.log.info('Internal call', { path: req.path, caller, requestId: req.requestId });
      res.json({ ok: true, result });
    };
    app.post('/internal/daily', (req, res) => internal(req, () => runDaily(p, deps.orchestrator!), res));
    app.post('/internal/month-close', (req, res) => internal(req, () => runMonthCloseCheck(p, deps.orchestrator!), res));
    app.post('/internal/resume', (req, res) => internal(req, () => resumeRuns(p, deps.orchestrator!), res));
    app.post('/internal/outbox', (req, res) => internal(req, () => dispatch(p, deps.deliver), res));
  }

  app.use((req, res) => {
    res.status(404).json({ error: { code: 'not_found', message: 'No such route', requestId: req.requestId } });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      // Callers (Core's outbox) back off and retry; tell them when the window resets.
      if (error.status === 429) res.setHeader('retry-after', '60');
      res.status(error.status).json({ error: { code: error.code, message: error.message, details: error.details, requestId: req.requestId } });
      return;
    }
    const e = error as { type?: string; status?: number };
    if (e?.type === 'entity.parse.failed' || e?.type === 'entity.too.large') {
      res.status(e.status ?? 400).json({ error: { code: 'invalid_request', message: e.type === 'entity.too.large' ? 'Request body too large' : 'Malformed JSON', requestId: req.requestId } });
      return;
    }
    p.log.error('Unhandled error', { requestId: req.requestId, error: error instanceof Error ? error.message : String(error) });
    res.status(500).json({ error: { code: 'internal', message: 'Internal error', requestId: req.requestId } });
  });

  return app;
}
