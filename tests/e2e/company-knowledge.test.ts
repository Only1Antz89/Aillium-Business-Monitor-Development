/** Company Knowledge from AilliumOS fills the plain parts of the profile, never over a person's entries. */
import { afterEach, describe, expect, it } from 'vitest';
import { parseNames, parseProducts, parseWebsites } from '../../services/domain/knowledge.js';
import { startHarness, type Harness } from '../helpers.js';

const INGEST = ['abmd.ingest'] as const;
let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

// Synthetic text shaped like a real Company Knowledge page (no real business data).
const knowledge = (rev: string, overview = 'Example Studio builds AI agents and automations for small UK businesses.') => ({
  sourceRevision: rev,
  businessName: 'Example Studio',
  sections: {
    overview,
    productsAndServices: 'Services:\n- AI operating systems: one layer across repeated work.\n- Agents & assistants: AI teammates with a defined job.\n* Web and apps',
    customers: 'Ambitious small teams that want more capacity without more management.',
    brandAndVoice: 'Confident, direct and technical. British English.',
    keyFacts: '- Name: Example Studio / ExampleStudio\n- Location: London, United Kingdom\n- Website: https://example.com/services',
  },
  updatedInAilliumOsAt: '2026-12-08T20:00:00.000Z',
});

describe('company knowledge parsing', () => {
  it('reads bullet products, website roots and alternative names', () => {
    expect(parseProducts(knowledge('r').sections.productsAndServices)).toEqual([
      { name: 'AI operating systems', description: 'one layer across repeated work.' },
      { name: 'Agents & assistants', description: 'AI teammates with a defined job.' },
      { name: 'Web and apps', description: null },
    ]);
    expect(parseWebsites('see https://example.com/services and http://shop.example.co.uk.')).toEqual(['https://example.com', 'http://shop.example.co.uk']);
    expect(parseNames('Example Studio', '- Name: Example Studio / ExampleStudio')).toEqual(['Example Studio', 'ExampleStudio']);
  });
});

describe('POST /v1/ingest/company-knowledge', () => {
  it('stores the knowledge, fills plain profile fields, and leaves sector and industry missing', async () => {
    h = await startHarness();
    const r = await h.call('POST', '/v1/ingest/company-knowledge', { scopes: [...INGEST], kind: 'service', body: knowledge('hash-0001') });
    expect(r.status).toBe(200);
    expect(r.body.stored).toBe(true);
    expect(r.body.profileFieldsUpdated).toEqual(expect.arrayContaining(['businessName', 'businessModel', 'productsAndServices', 'targetCustomerProfiles', 'brand']));

    const profile = (await h.call('GET', '/v1/profile')).body.profile;
    expect(profile.businessName).toMatchObject({ status: 'configured', value: 'Example Studio', source: 'ailliumos_record' });
    expect(profile.brand.value.websites).toEqual(['https://example.com']);
    expect(profile.industry.status).toBe('missing');
    expect(profile.sector.status).toBe('missing');

    const k = await h.call('GET', '/v1/company-knowledge');
    expect(k.body.state).toBe('available');
    expect(k.body.knowledge.sections.customers).toContain('Ambitious small teams');
  });

  it('ignores an unchanged revision and never overwrites what a person set', async () => {
    h = await startHarness();
    await h.call('POST', '/v1/ingest/company-knowledge', { scopes: [...INGEST], kind: 'service', body: knowledge('hash-0001') });
    const same = await h.call('POST', '/v1/ingest/company-knowledge', { scopes: [...INGEST], kind: 'service', body: knowledge('hash-0001') });
    expect(same.body).toMatchObject({ stored: false, reason: 'unchanged' });

    const before = (await h.call('GET', '/v1/profile')).body.profile;
    const put = await h.call('PUT', '/v1/profile', {
      scopes: ['abmd.read', 'abmd.admin'],
      body: { expectedRevision: before.revision, changeReason: 'Owner wording', businessModel: { status: 'configured', value: 'Owner-written description' } },
    });
    expect(put.status).toBe(200);

    const changed = await h.call('POST', '/v1/ingest/company-knowledge', { scopes: [...INGEST], kind: 'service', body: knowledge('hash-0002', 'A new overview from AilliumOS.') });
    expect(changed.body.stored).toBe(true);
    expect(changed.body.profileFieldsUpdated).not.toContain('businessModel');
    const after = (await h.call('GET', '/v1/profile')).body.profile;
    expect(after.businessModel).toMatchObject({ value: 'Owner-written description', source: 'authorised_user' });
  });

  it('refuses callers without the ingest scope', async () => {
    h = await startHarness();
    const r = await h.call('POST', '/v1/ingest/company-knowledge', { scopes: ['abmd.read'], body: knowledge('hash-0001') });
    expect(r.status).toBe(403);
  });
});
