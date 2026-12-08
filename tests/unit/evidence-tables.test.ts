import { describe, expect, it } from 'vitest';
import { EvidenceRef } from '../../contracts/src/common.js';
import { ENTITY_TABLES } from '../../contracts/src/entities.js';
import { EVIDENCE_TABLES } from '../../services/publication/gate.js';

describe('report evidence kinds', () => {
  it('maps every citable kind to a real table, and nothing else', () => {
    const citable = EvidenceRef.shape.kind.options.filter((k) => !['other', 'source_record', 'report'].includes(k));
    expect(Object.keys(EVIDENCE_TABLES).sort()).toEqual([...citable].sort());
    for (const table of Object.values(EVIDENCE_TABLES)) expect(ENTITY_TABLES).toContain(table);
  });

  it('accepts the Stage 2 derived record kinds', () => {
    for (const kind of ['business_risk', 'business_opportunity', 'market_signal', 'competitor_event', 'brand_observation', 'business_learning_record'] as const) {
      expect(EvidenceRef.safeParse({ kind, id: 'x1' }).success).toBe(true);
    }
  });
});
