/** Shared contracts: entity coverage, BigQuery layout, worker outputs, generated files, ownership. */
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { TABLE_SPECS, bigQuerySchema } from '../../contracts/src/bigquery.js';
import { ENTITY_SCHEMAS, ENTITY_TABLES, GEMINI_WRITABLE_TABLES } from '../../contracts/src/entities.js';
import { EVENT_SCHEMAS, EVENT_TYPES, reportReadyEventId } from '../../contracts/src/events.js';
import { JOB_OUTPUTS, JOB_TYPES } from '../../contracts/src/intelligence.js';
import { MOCK_WORKERS } from '../../intelligence/mocks/index.js';
import { OUTPUT_TABLES } from '../../services/orchestration/worker-runner.js';
import { ROUTES } from '../../services/api/routes.js';

describe('entities', () => {
  it('defines the 28 logical entities from the brief plus company_knowledge, news_briefings, the 8 AMIE entities and department_notes, each with a BigQuery table', () => {
    expect(ENTITY_TABLES).toHaveLength(39);
    expect(TABLE_SPECS.map((s) => s.table).sort()).toEqual([...ENTITY_TABLES].sort());
  });

  it('partitions every table, clusters on tenant first, and promotes only known columns', () => {
    for (const s of TABLE_SPECS) {
      expect(s.clustering[0]).toBe('tenant_id');
      expect(s.clustering.length).toBeLessThanOrEqual(4);
      const cols = bigQuerySchema(s).map((c) => c.name);
      expect(cols).toContain(s.partition.column);
      for (const c of s.clustering) expect(cols).toContain(c);
      expect(new Set(cols).size).toBe(cols.length);
    }
    expect(TABLE_SPECS.find((s) => s.table === 'kpi_observations')!.partition).toEqual({ column: 'period_start', type: 'MONTH' });
  });

  it('every entity schema carries the record envelope', () => {
    for (const [table, schema] of Object.entries(ENTITY_SCHEMAS)) {
      const shape = (schema as unknown as { shape: Record<string, unknown> }).shape;
      for (const k of ['tenantId', 'id', 'dataOrigin']) expect(shape, `${table}.${k}`).toHaveProperty(k);
    }
  });
});

describe('intelligence contract', () => {
  it('has an output schema and a mock for every one of the 12 job types (11 from the brief plus news_curation)', () => {
    expect(JOB_TYPES).toHaveLength(12);
    for (const j of JOB_TYPES) {
      expect(JOB_OUTPUTS[j]).toBeDefined();
      expect(MOCK_WORKERS[j]?.implementation.kind).toBe('mock');
    }
  });

  it('workers can write only to the tables Gemini owns', () => {
    for (const table of Object.values(OUTPUT_TABLES)) expect(GEMINI_WRITABLE_TABLES).toContain(table);
    expect(GEMINI_WRITABLE_TABLES).not.toContain('kpi_observations');
    expect(GEMINI_WRITABLE_TABLES).not.toContain('report_publication_state');
    expect(GEMINI_WRITABLE_TABLES).not.toContain('audit_events');
  });
});

describe('events', () => {
  it('report-ready ids are deterministic per report version', () => {
    expect(reportReadyEventId('t', 'r', 2)).toBe(reportReadyEventId('t', 'r', 2));
    expect(reportReadyEventId('t', 'r', 2)).not.toBe(reportReadyEventId('t', 'r', 3));
    expect(Object.keys(EVENT_SCHEMAS)).toContain(EVENT_TYPES.reportReady);
  });

  it('a report-ready event cannot carry report content', () => {
    const schema = EVENT_SCHEMAS[EVENT_TYPES.reportReady];
    const base = { specversion: '1.0', id: 'report-ready:x', type: EVENT_TYPES.reportReady, source: 'abmd/test', time: '2026-12-07T07:00:00.000Z', tenantid: '00000000-0000-4000-8000-00000000a1b1', dataorigin: 'mock', datacontenttype: 'application/json' };
    const data = { reportId: 'rpt_1', reportVersion: 1, period: 'M:2026-11', publishedAt: '2026-12-07T07:00:00.000Z', portalPath: '/business-dev/reports/rpt_1' };
    expect(schema.safeParse({ ...base, data }).success).toBe(true);
    expect(schema.safeParse({ ...base, data: { ...data, executiveSummary: 'secret' } }).success).toBe(false);
    expect(schema.safeParse({ ...base, data: { ...data, portalPath: '/business-dev/reports/rpt_1?token=x' } }).success).toBe(false);
  });
});

describe('REST surface', () => {
  it('is versioned and has unique operation ids', () => {
    expect(ROUTES.every((r) => r.path.startsWith('/v1/'))).toBe(true);
    expect(new Set(ROUTES.map((r) => r.id)).size).toBe(ROUTES.length);
    expect(new Set(ROUTES.map((r) => `${r.method} ${r.path}`)).size).toBe(ROUTES.length);
  });

  it('keeps ingestion on its own surface', () => {
    for (const r of ROUTES) expect(r.surface === 'ingestion').toBe(r.path.startsWith('/v1/ingest/'));
  });
});

describe('generated files', () => {
  it('are up to date with the zod sources', () => {
    expect(() => execFileSync('npx', ['tsx', 'scripts/generate-contracts.ts', '--check'], { stdio: 'pipe', env: { ...process.env, ABMD_LOG_LEVEL: 'silent' } })).not.toThrow();
  });

  it('respect the Claude/Gemini ownership boundary', () => {
    expect(() => execFileSync('npx', ['tsx', 'scripts/check-ownership.ts'], { stdio: 'pipe' })).not.toThrow();
  });
});
