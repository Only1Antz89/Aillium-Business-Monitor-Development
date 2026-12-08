import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from '../helpers.js';
import { runAcceptance, type StepResult } from './scenario.js';

describe('21-step mock acceptance (fixture data, mock workers)', () => {
  let h: Harness;
  let results: StepResult[];
  beforeAll(async () => {
    h = await startHarness({ start: '2026-12-01T08:00:00Z' });
    results = await runAcceptance(h);
  });
  afterAll(() => h.close());

  it('runs all 21 steps', () => {
    const failed = results.filter((r) => !r.ok);
    expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
    expect(results.map((r) => r.step)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
  });
});
