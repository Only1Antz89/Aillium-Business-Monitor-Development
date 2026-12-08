/**
 * Run the 21-step mock acceptance scenario outside vitest and print a
 * Markdown table (used for docs/handover/TEST_RESULTS.md).
 * Fixture data and mock workers only; proves plumbing, not intelligence.
 */
import { startHarness } from '../tests/helpers.js';
import { runAcceptance } from '../tests/e2e/scenario.js';

const h = await startHarness({ start: '2026-12-01T08:00:00Z' });
const results = await runAcceptance(h);
await h.close();
process.stdout.write('| Step | Check | Result | Detail |\n|---:|---|---|---|\n');
for (const r of results) process.stdout.write(`| ${r.step} | ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} |\n`);
const ok = results.length === 21 && results.every((r) => r.ok);
process.stdout.write(`\n${ok ? 'All 21 steps passed.' : 'Acceptance FAILED.'}\n`);
process.exit(ok ? 0 : 1);
