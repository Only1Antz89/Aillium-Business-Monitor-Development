/**
 * Company Knowledge from AilliumOS → ABMD.
 *
 * Core sends the business's own Company Knowledge (company-level text only).
 * It is stored as a versioned record for the intelligence workers to read,
 * and the parts that map plainly onto the business profile are copied there
 * with source "ailliumos_record". Anything a person set in Business Dev
 * (source "authorised_user") is never overwritten. Industry, sector and
 * competitors are not guessed here: they stay missing until a person
 * confirms them (proposals come from the intelligence layer).
 */
import type { z } from 'zod';
import type { CompanyKnowledgeSyncInput } from '../../contracts/src/api.js';
import type { BusinessProfile, CompanyKnowledge } from '../../contracts/src/entities.js';
import { writeRevision } from '../shared/records.js';
import { derivedProfileLinks, getProfile } from './business.js';
import { writeCtx, type Platform } from './platform.js';

type Stored<X> = X & { tenantId: string };
type Input = z.infer<typeof CompanyKnowledgeSyncInput>;
type Field = { status: 'configured' | 'missing' | 'not_applicable'; value: unknown; source: 'authorised_user' | 'ailliumos_record' | 'unset'; updatedAt: string | null; updatedBy: string | null };

const cut = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);
const clean = (s: string) => s.replace(/\r\n?/g, '\n').trim();

/** "- Name: description" lines become products; text without bullets becomes one entry. */
export function parseProducts(text: string): Array<{ name: string; description: string | null }> {
  const items: Array<{ name: string; description: string | null }> = [];
  for (const raw of clean(text).split('\n')) {
    const bullet = /^\s*(?:[-*•]|\d+[.)])\s+/;
    if (!bullet.test(raw)) continue;
    const line = raw.replace(bullet, '').trim();
    const colon = line.indexOf(':');
    const name = (colon > 0 && colon <= 120 ? line.slice(0, colon) : line).trim();
    const description = colon > 0 && colon <= 120 ? line.slice(colon + 1).trim() : null;
    if (name) items.push({ name: cut(name, 200), description: description ? cut(description, 2000) : null });
    if (items.length >= 100) break;
  }
  return items;
}

/** Public website roots named in the text (http/https only, no paths). */
export function parseWebsites(...texts: string[]): string[] {
  const out = new Set<string>();
  for (const t of texts) {
    for (const m of t.matchAll(/https?:\/\/[^\s)<>"',;]+/gi)) {
      try {
        const u = new URL(m[0].replace(/[.!?:]+$/, ''));
        const host = u.hostname.toLowerCase().replace(/\.$/, '');
        if (host.includes('.')) out.add(`${u.protocol}//${host}`);
      } catch {
        /* not a URL */
      }
      if (out.size >= 20) break;
    }
  }
  return [...out];
}

/** "Name: A / B" in key facts gives other names the business goes by. */
export function parseNames(businessName: string, keyFacts: string): string[] {
  const names = new Set([businessName.trim()]);
  const line = clean(keyFacts).split('\n').find((l) => /^\s*(?:[-*•]\s*)?name\s*:/i.test(l));
  if (line) for (const n of line.replace(/^\s*(?:[-*•]\s*)?name\s*:/i, '').split(/\/|,|\bor\b/i)) if (n.trim()) names.add(cut(n.trim(), 200));
  return [...names].slice(0, 20);
}

/** Profile fields that come plainly from Company Knowledge. Empty text gives no field. */
export function profileFromKnowledge(input: Input): Record<string, unknown> {
  const s = input.sections;
  const out: Record<string, unknown> = { businessName: cut(input.businessName.trim(), 200) };
  if (clean(s.overview)) out.businessModel = cut(clean(s.overview), 2000);
  const products = parseProducts(s.productsAndServices);
  if (products.length) out.productsAndServices = products;
  else if (clean(s.productsAndServices)) out.productsAndServices = [{ name: 'Products and services', description: cut(clean(s.productsAndServices), 2000) }];
  if (clean(s.customers)) out.targetCustomerProfiles = [{ name: 'Customers', description: cut(clean(s.customers), 2000) }];
  const websites = parseWebsites(s.keyFacts, s.overview, s.brandAndVoice);
  if (clean(s.brandAndVoice) || websites.length) {
    out.brand = { names: parseNames(input.businessName, s.keyFacts), websites, description: clean(s.brandAndVoice) ? cut(clean(s.brandAndVoice), 2000) : null };
  }
  return out;
}

export async function getCompanyKnowledge(p: Platform, tenantId: string) {
  const k = await p.stores.records.latest<Stored<CompanyKnowledge>>('company_knowledge', tenantId, tenantId);
  return { knowledge: k ?? null, state: k ? 'available' : 'not_received_yet' };
}

export async function syncCompanyKnowledge(p: Platform, tenantId: string, actor: string, input: Input) {
  const current = await p.stores.records.latest<Stored<CompanyKnowledge>>('company_knowledge', tenantId, tenantId);
  if (current?.sourceRevision === input.sourceRevision) return { stored: false, reason: 'unchanged', revision: current.revision, profileFieldsUpdated: [] as string[] };

  const body = {
    entity: 'company_knowledge' as const,
    businessId: tenantId,
    sourceRevision: input.sourceRevision,
    businessName: input.businessName,
    sections: input.sections,
    updatedInAilliumOsAt: input.updatedInAilliumOsAt,
  };
  const written = await writeRevision(p.stores.records, 'company_knowledge', writeCtx(p, tenantId, actor), tenantId, body, {
    expectedLatestRevision: current?.revision ?? null,
    changeReason: 'Company Knowledge changed in AilliumOS',
  });

  // Copy the plain parts onto the profile, never over a person's own entries.
  const { profile } = await getProfile(p, tenantId);
  const now = p.now().toISOString();
  const next: Record<string, unknown> = { ...profile };
  const updated: string[] = [];
  for (const [key, value] of Object.entries(profileFromKnowledge(input))) {
    const existing = (profile as unknown as Record<string, Field>)[key];
    if (existing?.source === 'authorised_user') continue;
    if (existing?.status === 'configured' && JSON.stringify(existing.value) === JSON.stringify(value)) continue;
    next[key] = { status: 'configured', value, source: 'ailliumos_record', updatedAt: now, updatedBy: 'AilliumOS Company Knowledge' } satisfies Field;
    updated.push(key);
  }
  if (updated.length) {
    Object.assign(next, await derivedProfileLinks(p, tenantId));
    const { tenantId: _t, id: _i, revision: _r, schemaVersion: _s, dataOrigin: _d, recordedAt: _ra, recordedBy: _rb, supersedesRevision: _sr, changeReason: _c, ...rest } = next as Stored<BusinessProfile> & Record<string, unknown>;
    await writeRevision(p.stores.records, 'business_profiles', writeCtx(p, tenantId, actor), tenantId, rest, {
      expectedLatestRevision: profile.revision || null,
      changeReason: 'Updated from AilliumOS Company Knowledge',
    });
  }
  return { stored: true, revision: written.revision, profileFieldsUpdated: updated };
}
