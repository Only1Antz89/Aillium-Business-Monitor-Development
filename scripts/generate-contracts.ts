/**
 * Generate machine-readable contracts from the zod sources of truth:
 *
 *   contracts/generated/entities.schema.json      28 stored entities
 *   contracts/generated/events.schema.json         Pub/Sub event envelopes
 *   contracts/generated/intelligence.schema.json   Worker job, result and per-job outputs
 *   contracts/generated/api-inputs.schema.json     REST request bodies
 *   contracts/generated/config.schema.json         Environment configuration
 *   contracts/generated/openapi.v1.json            REST API (OpenAPI 3.1)
 *   contracts/generated/mcp-tools.json             MCP tool list
 *   infrastructure/terraform/modules/abmd/schemas/tables.json   BigQuery tables for Terraform
 *
 * `--check` fails if any generated file is out of date (CI).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import * as api from '../contracts/src/api.js';
import { bigQuerySchema, TABLE_SPECS } from '../contracts/src/bigquery.js';
import { API_VERSION, ErrorBody, SCHEMA_VERSION } from '../contracts/src/common.js';
import { EnvironmentConfig } from '../contracts/src/config.js';
import { ENTITY_SCHEMAS, GEMINI_WRITABLE_TABLES } from '../contracts/src/entities.js';
import { EVENT_SCHEMAS } from '../contracts/src/events.js';
import { JOB_OUTPUTS, WorkerJob, WorkerResult } from '../contracts/src/intelligence.js';
import { ROUTES } from '../services/api/routes.js';
import { TOOLS } from '../services/mcp/server.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const json = (schema: z.ZodType, io: 'input' | 'output' = 'output') => z.toJSONSchema(schema, { io, unrepresentable: 'any', target: 'draft-2020-12' });

function bundle(title: string, schemas: Record<string, z.ZodType>, io: 'input' | 'output' = 'output') {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: `https://aillium.cloud/abmd/schemas/${SCHEMA_VERSION}/${title}`,
    title,
    'x-schema-version': SCHEMA_VERSION,
    $defs: Object.fromEntries(Object.entries(schemas).map(([k, v]) => [k, json(v, io)])),
  };
}

function openapi() {
  const paths: Record<string, Record<string, unknown>> = {};
  const errorRef = { $ref: '#/components/schemas/Error' };
  const errorResponses = Object.fromEntries(
    [
      ['400', 'Invalid request'],
      ['401', 'Missing, invalid, expired or replayed Core assertion'],
      ['403', 'Business not enabled or entitled, caller lacks the scope, or tenant mismatch'],
      ['404', 'Not found'],
      ['409', 'Conflict (stale revision or idempotency key reused with different data)'],
      ['423', 'Paused'],
      ['429', 'Rate limited'],
    ].map(([code, description]) => [code, { description, content: { 'application/json': { schema: errorRef } } }]),
  );
  for (const r of ROUTES) {
    const path = r.path.replace(/:([A-Za-z]+)/g, '{$1}');
    const params: unknown[] = [...r.path.matchAll(/:([A-Za-z]+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string', maxLength: 200 } }));
    if (r.query) {
      const q = json(r.query, 'input') as { properties?: Record<string, unknown>; required?: string[] };
      for (const [name, schema] of Object.entries(q.properties ?? {})) params.push({ name, in: 'query', required: q.required?.includes(name) ?? false, schema });
    }
    paths[path] ??= {};
    paths[path][r.method] = {
      operationId: r.id,
      summary: r.summary,
      tags: [r.tag],
      'x-abmd-scope': r.scope,
      'x-abmd-surface': r.surface,
      'x-abmd-single-use-assertion': Boolean(r.write),
      security: [{ cloudRunIdToken: [], coreAssertion: [] }],
      parameters: params.length ? params : undefined,
      requestBody: r.body ? { required: true, content: { 'application/json': { schema: json(r.body, 'input') } } } : undefined,
      responses: { [String(r.status ?? 200)]: { description: 'Success', content: { 'application/json': { schema: { type: 'object' } } } }, ...errorResponses },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Aillium Business Monitor & Development API',
      version: `${API_VERSION}+schema.${SCHEMA_VERSION}`,
      description:
        'Called by AilliumOS Core only. The business (tenant) is taken from the verified Core assertion, never from the request. ' +
        'Reads return honest states (missing is never zero). Unpublished reports are never returned. Fixture and mock content is flagged isTestData.',
    },
    servers: [{ url: 'https://{service}-{hash}-nw.a.run.app', variables: { service: { default: 'abmd-api' }, hash: { default: 'xxxxxxxx' } } }],
    components: {
      securitySchemes: {
        cloudRunIdToken: { type: 'apiKey', in: 'header', name: 'X-Serverless-Authorization', description: 'Google-signed ID token for the Cloud Run service audience, obtained by Core through Workload Identity Federation.' },
        coreAssertion: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'ES256 assertion signed by AilliumOS Core (published JWKS). Claims: iss, aud, sub, iat, exp (max 600 s), jti, tenant_id, abmd_scopes, client, principal_type, department_ids.' },
      },
      schemas: { Error: json(ErrorBody) },
    },
    paths,
  };
}

function bigQueryTables() {
  return {
    'x-generated': 'scripts/generate-contracts.ts; do not edit',
    'x-schema-version': SCHEMA_VERSION,
    tables: Object.fromEntries(
      TABLE_SPECS.map((s) => [
        s.table,
        { description: s.description, partition: s.partition, clustering: s.clustering, geminiWrites: (GEMINI_WRITABLE_TABLES as readonly string[]).includes(s.table), schema: bigQuerySchema(s) },
      ]),
    ),
  };
}

function inputs() {
  const out: Record<string, z.ZodType> = {};
  for (const [k, v] of Object.entries(api)) if (v instanceof z.ZodType) out[k] = v;
  return out;
}

const FILES: Record<string, unknown> = {
  'contracts/generated/entities.schema.json': bundle('entities', ENTITY_SCHEMAS as unknown as Record<string, z.ZodType>),
  'contracts/generated/events.schema.json': bundle('events', EVENT_SCHEMAS as unknown as Record<string, z.ZodType>),
  'contracts/generated/intelligence.schema.json': bundle('intelligence', { WorkerJob, WorkerResult, ...Object.fromEntries(Object.entries(JOB_OUTPUTS).map(([k, v]) => [`output.${k}`, v as z.ZodType])) }),
  'contracts/generated/api-inputs.schema.json': bundle('api-inputs', inputs(), 'input'),
  'contracts/generated/config.schema.json': bundle('config', { EnvironmentConfig }),
  'contracts/generated/openapi.v1.json': openapi(),
  'contracts/generated/mcp-tools.json': { tools: TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: z.toJSONSchema(t.input, { io: 'input' }), annotations: { readOnlyHint: true } })) },
  'infrastructure/terraform/modules/abmd/schemas/tables.json': bigQueryTables(),
};

const check = process.argv.includes('--check');
const stale: string[] = [];
for (const [rel, value] of Object.entries(FILES)) {
  const path = join(ROOT, rel);
  const text = JSON.stringify(value, null, 2) + '\n';
  if (check) {
    let current = '';
    try {
      current = readFileSync(path, 'utf8');
    } catch {
      /* missing */
    }
    if (current !== text) stale.push(rel);
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}
if (check && stale.length) {
  process.stderr.write(`Generated contracts are out of date. Run npm run contracts:generate.\n${stale.map((s) => `  ${s}`).join('\n')}\n`);
  process.exit(1);
}
process.stdout.write(check ? 'Generated contracts are up to date.\n' : `Wrote ${Object.keys(FILES).length} contract files.\n`);
