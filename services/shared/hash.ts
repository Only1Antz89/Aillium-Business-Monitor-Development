import { createHash } from 'node:crypto';

/** Deterministic JSON: object keys sorted, undefined dropped. Used for hashes and ids. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortValue(v);
    }
    return out;
  }
  return value;
}

export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hashOf(value: unknown): string {
  return sha256(canonicalJson(value));
}

/** Short deterministic id from parts, safe for the contract Id pattern. */
export function deterministicId(prefix: string, ...parts: Array<string | number>): string {
  return `${prefix}_${sha256(parts.map(String).join('\u001f')).slice(0, 24)}`;
}
