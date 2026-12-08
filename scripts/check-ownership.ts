/**
 * Ownership boundary check (brief section 27). Fails when:
 * - a file is not covered by ownership.json,
 * - Gemini-owned code imports platform internals (stores, domain, API),
 * - Claude-owned code imports a Gemini implementation (other than the registry),
 * - a Gemini-owned source file lacks its OWNER marker.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(readFileSync(join(ROOT, 'ownership.json'), 'utf8')) as {
  rules: Array<{ path: string; owner: 'claude' | 'gemini' | 'shared' }>;
  imports: { gemini: { allowed: string[] }; claude: { forbidden: string[]; except: string[] } };
};
const SKIP = new Set(['node_modules', '.git', 'dist', 'coverage', '.terraform']);

function walk(dir: string, out: string[] = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(relative(ROOT, full).split('\\').join('/'));
  }
  return out;
}

export function ownerOf(file: string) {
  return cfg.rules.find((r) => (r.path === '' ? !file.includes('/') : file === r.path || (r.path.endsWith('/') && file.startsWith(r.path))))?.owner ?? null;
}

const problems: string[] = [];
const files = walk(ROOT);
for (const file of files) {
  const owner = ownerOf(file);
  if (!owner) {
    problems.push(`${file}: not covered by ownership.json`);
    continue;
  }
  if (!/\.(ts|tsx|js|mjs)$/.test(file)) continue;
  const text = readFileSync(join(ROOT, file), 'utf8');
  const imports = [...text.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)].map((m) => normalize(join(dirname(file), m[1]!)).split('\\').join('/').replace(/\.js$/, '.ts'));
  if (owner === 'gemini') {
    if (/\.ts$/.test(file) && !/OWNER:\s*Gemini/i.test(text)) problems.push(`${file}: Gemini-owned source needs an "OWNER: Gemini" comment`);
    for (const target of imports) {
      if (!cfg.imports.gemini.allowed.some((a) => target.startsWith(a) || target === a)) problems.push(`${file}: Gemini code may not import ${target}`);
    }
  }
  if (owner === 'claude' && !cfg.imports.claude.except.includes(file)) {
    for (const target of imports) {
      if (cfg.imports.claude.forbidden.some((f) => target.startsWith(f))) problems.push(`${file}: platform code may not import Gemini implementation ${target}`);
    }
  }
}

if (problems.length) {
  process.stderr.write(`Ownership check failed:\n${problems.map((p) => `  - ${p}`).join('\n')}\n`);
  process.exit(1);
}
process.stdout.write(`Ownership check passed (${files.length} files).\n`);
