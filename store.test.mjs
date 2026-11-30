// store.test.mjs — integration-store unit tests. No database.
// Covers the methods added to lib/store.js so one store object serves every
// admin handler: getCampaign/getCampaignById, deleteCampaign,
// createLandingPage + listLandingPageVersions, createFormSchema +
// saveFormSchemaVersion + listFormSchemaVersions, settings, tags/notes/events,
// findLeadsByPhoneHash, listEvents, sessionStore — on the local-JSON store
// (temp dirs) and, with a stubbed global fetch, on the Supabase-REST store's
// request construction. Also covers the dual calling conventions the
// handlers use (positional addNote/addEvent/audit/saveLandingPageVersion
// vs the Phase 2 object form) and snake_case patch keys.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalStore, createSupabaseStore, ORIGINAL_FORM_FIELDS } from './lib/store.js';

process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SECRET_KEY = 'sb_secret_testkey';

async function tempStore(options) {
  const dir = await mkdtemp(path.join(tmpdir(), 'owf-store-'));
  return { dir, store: createLocalStore(dir, options) };
}

async function seedLead(store, overrides = {}) {
  const campaign = await store.getCampaignBySlug('original');
  const lead = {
    id: overrides.id || `OW-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: overrides.createdAt || '2026-11-29T10:00:00.000Z',
    idempotencyHash: overrides.idempotencyHash || `h-${Math.random().toString(36).slice(2, 8)}`,
    encrypted: { iv: 'x', tag: 'y', data: 'z' },
    campaignId: overrides.campaignId ?? campaign.id,
    phoneHash: overrides.phoneHash ?? 'ph-1',
    status: overrides.status || 'new',
  };
  await store.saveLead(lead);
  return lead;
}

// ---- Campaign lookup / delete ----

test('store: getCampaign and getCampaignById round-trip, null when missing', async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.createCampaign({ slug: 'lookup', name: 'Lookup' });
    assert.equal((await store.getCampaign(created.id)).slug, 'lookup');
    assert.equal((await store.getCampaignById(created.id)).name, 'Lookup');
    assert.equal(await store.getCampaign('no-such-id'), null);
    assert.equal(await store.getCampaignById('no-such-id'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: deleteCampaign removes the campaign, its pages and its forms', async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.createCampaign({ slug: 'todelete', name: 'To Delete' });
    const pageId = (await store.getLandingPage(created.id, { latest: true })).id;
    assert.ok(pageId);
    assert.ok(await store.getFormSchema(created.id));
    assert.equal(await store.deleteCampaign(created.id), true);
    assert.equal(await store.getCampaign(created.id), null);
    assert.equal((await store.listCampaigns()).some((c) => c.id === created.id), false);
    assert.deepEqual(await store.listLandingPageVersions(pageId), []);
    assert.equal(await store.getFormSchema(created.id), null);
    assert.equal(await store.deleteCampaign(created.id), false);
    // The seeded original campaign is untouched.
    assert.ok(await store.getCampaignBySlug('original'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: createCampaign honours nested landingPage/formSchema and createdBy', async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.createCampaign({
      slug: 'nested', name: 'Nested', createdBy: 'u-owner',
      landingPage: { content: { headline: 'Nested headline' }, template: 'custom-v1' },
      formSchema: { name: 'Nested form', fields: [{ key: 'name', type: 'text', label: 'Name' }], steps: [{ title: 'One', fields: ['name'] }] },
    });
    assert.equal(created.createdBy, 'u-owner');
    const page = await store.getLandingPage(created.id, { latest: true });
    assert.equal(page.content.headline, 'Nested headline');
    assert.equal(page.template, 'custom-v1');
    const schema = await store.getFormSchema(created.id);
    assert.equal(schema.name, 'Nested form');
    assert.equal(schema.fields[0].key, 'name');
    assert.equal(schema.steps[0].title, 'One');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Landing pages ----

test('store: createLandingPage + listLandingPageVersions (newest first)', async () => {
  const { dir, store } = await tempStore();
  try {
    const campaign = await store.createCampaign({ slug: 'page1', name: 'Page 1' });
    // createCampaign already seeds a draft v1 page; createLandingPage saves
    // the handler's merged content as a new version on that page.
    const page = await store.createLandingPage(campaign.id, { headline: 'Merged headline' }, 'u-owner');
    assert.ok(page.id);
    assert.equal(page.campaignId, campaign.id);
    assert.equal(page.content.headline, 'Merged headline');
    assert.equal(page.version, 2);
    const versions = await store.listLandingPageVersions(page.id);
    assert.equal(versions.length, 2);
    assert.equal(versions[0].version, 2);
    assert.equal(versions[0].content.headline, 'Merged headline');
    assert.equal(versions[0].createdBy, 'u-owner');
    assert.equal(versions[1].version, 1);
    assert.deepEqual(await store.listLandingPageVersions('no-such-page'), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: saveLandingPageVersion accepts campaign+opts and page+actor+note forms', async () => {
  const { dir, store } = await tempStore();
  try {
    const campaign = await store.createCampaign({ slug: 'page2', name: 'Page 2' });
    // Phase 2 form: campaign id + opts object.
    const draft = await store.saveLandingPageVersion(campaign.id, { headline: 'Draft' }, { note: 'v2 draft' });
    assert.equal(draft.version, 2);
    assert.equal(draft.status, 'draft');
    assert.equal(await store.getLandingPage(campaign.id), null); // draft is not public
    const live = await store.saveLandingPageVersion(campaign.id, { headline: 'Live' }, { status: 'published' });
    assert.equal(live.version, 3);
    assert.equal(live.status, 'published');
    assert.equal((await store.getLandingPage(campaign.id)).content.headline, 'Live');
    // Handler form: page id + actor + note (rollback-style restore).
    const versions = await store.listLandingPageVersions(live.id);
    const target = versions.find((v) => v.version === 2);
    const restored = await store.saveLandingPageVersion(live.id, target.content, 'u-owner', 'rollback to version 2');
    assert.equal(restored.version, 4);
    assert.equal(restored.content.headline, 'Draft');
    assert.equal((await store.listLandingPageVersions(live.id))[0].note, 'rollback to version 2');
    assert.equal((await store.listLandingPageVersions(live.id))[0].createdBy, 'u-owner');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: publishLandingPage publishes the latest draft; later drafts stay private until published', async () => {
  const { dir, store } = await tempStore();
  try {
    const campaign = await store.createCampaign({ slug: 'pub1', name: 'Pub 1' });
    assert.equal(await store.getLandingPage(campaign.id), null); // v1 is a draft
    const published = await store.publishLandingPage(campaign.id);
    assert.equal(published.version, 1);
    assert.equal(published.status, 'published');
    assert.equal((await store.getLandingPage(campaign.id)).version, 1);
    // A new draft does not leak to the public page.
    const draft = await store.saveLandingPageVersion(campaign.id, { headline: 'Draft 2' }, { note: 'v2 draft' });
    assert.equal(draft.version, 2);
    assert.equal(draft.status, 'draft');
    assert.equal((await store.getLandingPage(campaign.id)).version, 1);
    // A handler-form save after publish is also a draft, not live.
    const restored = await store.saveLandingPageVersion(published.id, { headline: 'Draft 3' }, 'u-owner', 'edit after publish');
    assert.equal(restored.version, 3);
    assert.equal((await store.getLandingPage(campaign.id)).version, 1);
    // Publishing again makes the latest version live.
    const republished = await store.publishLandingPage(campaign.id);
    assert.equal(republished.version, 3);
    assert.equal((await store.getLandingPage(campaign.id)).content.headline, 'Draft 3');
    assert.equal(await store.publishLandingPage('missing-campaign'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Form schemas ----

test('store: createFormSchema + saveFormSchemaVersion + listFormSchemaVersions', async () => {
  const { dir, store } = await tempStore();
  try {
    const campaign = await store.createCampaign({ slug: 'form1', name: 'Form 1' });
    // createCampaign already seeds a v1 schema; createFormSchema returns it.
    const existing = await store.createFormSchema(campaign.id, 'Other', [], [], 'u-owner');
    assert.equal(existing.version, 1);
    assert.deepEqual(existing.fields.map((f) => f.name), ORIGINAL_FORM_FIELDS.map((f) => f.name));
    const fieldsV2 = [{ key: 'name', type: 'text', label: 'Name', required: true }];
    const stepsV2 = [{ title: 'Step 1', fields: ['name'] }];
    const v2 = await store.saveFormSchemaVersion(existing.id, fieldsV2, stepsV2, 'u-owner');
    assert.equal(v2.version, 2);
    assert.deepEqual(v2.fields, fieldsV2);
    assert.deepEqual(v2.steps, stepsV2);
    const versions = await store.listFormSchemaVersions(existing.id);
    assert.equal(versions.length, 2);
    assert.equal(versions[0].version, 2);
    assert.deepEqual(versions[0].fields, fieldsV2);
    assert.equal(versions[0].createdBy, 'u-owner');
    assert.equal(versions[1].version, 1);
    assert.deepEqual(await store.listFormSchemaVersions('no-such-schema'), []);
    await assert.rejects(() => store.saveFormSchemaVersion('no-such-schema', [], [], 'u-owner'), /not found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Settings ----

test('store: settings get/save round-trip (privacy_policy draft shape)', async () => {
  const { dir, store } = await tempStore();
  try {
    assert.equal(await store.getSetting('privacy_policy'), null);
    assert.equal(await store.getSetting('missing_key'), null);
    const draft = {
      text: 'سياسة الخصوصية', updated_at: '2026-11-29T10:00:00.000Z',
      updated_by: 'u-owner', status: 'draft',
    };
    assert.deepEqual(await store.saveSetting('privacy_policy', draft), draft);
    assert.deepEqual(await store.getSetting('privacy_policy'), draft);
    const updated = { ...draft, text: 'نص محدث' };
    await store.saveSetting('privacy_policy', updated);
    assert.equal((await store.getSetting('privacy_policy')).text, 'نص محدث');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Tags / notes / events ----

test('store: tags add+list (names, idempotent re-tag)', async () => {
  const { dir, store } = await tempStore();
  try {
    const lead = await seedLead(store);
    const tag = await store.addTag(lead.id, 'vip');
    assert.equal(tag.name, 'vip');
    assert.ok(tag.id);
    assert.deepEqual(await store.listLeadTags(lead.id), ['vip']);
    await store.addTag(lead.id, 'vip'); // re-tagging is a no-op
    await store.addTag(lead.id, 'follow-up');
    assert.deepEqual((await store.listLeadTags(lead.id)).sort(), ['follow-up', 'vip']);
    assert.deepEqual(await store.listLeadTags('no-such-lead'), []);
    await assert.rejects(() => store.addTag(lead.id, '   '), /required/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: notes and events add+list in both calling conventions', async () => {
  const { dir, store } = await tempStore();
  try {
    const lead = await seedLead(store);
    // Object form (Phase 2 tests) and positional form (admin handlers).
    const note1 = await store.addNote(lead.id, { author: 'sales-1', body: 'Called, no answer.' });
    const note2 = await store.addNote(lead.id, 'sales-2', 'Called again.');
    assert.equal(note1.body, 'Called, no answer.');
    assert.equal(note2.author, 'sales-2');
    const notes = await store.listLeadNotes(lead.id);
    assert.equal(notes.length, 2);
    assert.equal(notes[0].body, 'Called again.'); // newest first
    assert.equal(notes[0].created_at, notes[0].createdAt); // dashboard alias
    assert.deepEqual(await store.listLeadNotes('no-such-lead'), []);
    const event1 = await store.addEvent(lead.id, { type: 'status_change', actor: 'u-owner', payload: { to: 'contacted' } });
    const event2 = await store.addEvent(lead.id, 'note_added', 'u-owner', { noteId: note1.id });
    assert.equal(event1.type, 'status_change');
    assert.equal(event2.type, 'note_added');
    assert.equal(event2.payload.noteId, note1.id);
    const events = await store.listLeadEvents(lead.id);
    assert.equal(events.length, 2);
    assert.equal(events[0].type, 'note_added');
    assert.deepEqual(await store.listLeadEvents('no-such-lead'), []);
    await assert.rejects(() => store.addNote(lead.id, 'sales-1', '  '), /required/);
    await assert.rejects(() => store.addEvent(lead.id, {}), /required/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: audit accepts object, positional, and snake_case-object forms', async () => {
  const { dir, store } = await tempStore();
  try {
    const a = await store.audit({ actor: 'owner', action: 'campaign.publish', entity: 'campaign', entityId: 'c-1' });
    assert.equal(a.action, 'campaign.publish');
    const b = await store.audit('u-owner', 'lead_updated', 'lead', 'lead-1', { fields: ['status'] });
    assert.equal(b.actor, 'u-owner');
    assert.equal(b.entityId, 'lead-1');
    assert.deepEqual(b.details, { fields: ['status'] });
    const c = await store.audit({ action: 'spend_created', entity: 'ad_spend', entity_id: 's-1', details: { spend: 10 } });
    assert.equal(c.entityId, 's-1');
    await assert.rejects(() => store.audit({ entity: 'campaign' }), /required/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Phone-hash lookup / events ----

test('store: findLeadsByPhoneHash (match, excludeLeadId, campaignId, no match)', async () => {
  const { dir, store } = await tempStore();
  try {
    const other = await store.createCampaign({ slug: 'other', name: 'Other' });
    const a = await seedLead(store, { id: 'OW-A', phoneHash: 'ph-shared' });
    const b = await seedLead(store, { id: 'OW-B', phoneHash: 'ph-shared' });
    await seedLead(store, { id: 'OW-C', phoneHash: 'ph-shared', campaignId: other.id });
    await seedLead(store, { id: 'OW-D', phoneHash: 'ph-other' });
    const all = await store.findLeadsByPhoneHash('ph-shared');
    assert.deepEqual(all.map((l) => l.id).sort(), ['OW-A', 'OW-B', 'OW-C']);
    assert.equal(all[0].encrypted, undefined); // list-safe: no blob
    assert.equal(all[0].phoneHash, 'ph-shared');
    const excluding = await store.findLeadsByPhoneHash('ph-shared', { excludeLeadId: 'OW-A' });
    assert.deepEqual(excluding.map((l) => l.id).sort(), ['OW-B', 'OW-C']);
    const sameCampaign = await store.findLeadsByPhoneHash('ph-shared', { campaignId: a.campaignId });
    assert.deepEqual(sameCampaign.map((l) => l.id).sort(), ['OW-A', 'OW-B']);
    assert.deepEqual(await store.findLeadsByPhoneHash('ph-missing'), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: listEvents filters by date range and lead ids', async () => {
  const { dir, store } = await tempStore();
  try {
    const lead1 = await seedLead(store, { id: 'OW-E1' });
    const lead2 = await seedLead(store, { id: 'OW-E2' });
    await store.addEvent(lead1.id, 'form_submit', 'u-owner', {});
    await store.addEvent(lead2.id, 'page_view', 'u-owner', {});
    await store.addEvent(lead1.id, 'status_change', 'u-owner', {});
    const all = await store.listEvents({});
    assert.equal(all.length, 3);
    assert.equal(all[0].type, 'form_submit'); // oldest first
    assert.deepEqual((await store.listEvents({ leadIds: [lead1.id] })).map((e) => e.type), ['form_submit', 'status_change']);
    assert.deepEqual(await store.listEvents({ leadIds: [] }), []);
    // Date-only bounds are inclusive of the whole day.
    const day=all[0].createdAt.slice(0,10);
    const adjacent=offset=>new Date(Date.parse(day+'T00:00:00Z')+offset*86400000).toISOString().slice(0,10);
    assert.equal((await store.listEvents({ from: day, to: day })).length, 3);
    assert.equal((await store.listEvents({ from: adjacent(1) })).length, 0);
    assert.equal((await store.listEvents({ to: adjacent(-1) })).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Handler-compatibility: snake_case patches, flat filters ----

test('store: updateLead and recordSpend accept snake_case keys', async () => {
  const { dir, store } = await tempStore();
  try {
    const lead = await seedLead(store);
    const updated = await store.updateLead(lead.id, { status: 'contacted', assigned_to: 'sales-9', follow_up_at: '2026-12-01T09:00:00.000Z' });
    assert.equal(updated.status, 'contacted');
    assert.equal(updated.assignedTo, 'sales-9');
    assert.equal(updated.followUpAt, '2026-12-01T09:00:00.000Z');
    const campaign = await store.getCampaignBySlug('original');
    const spend = await store.recordSpend({ campaign_id: campaign.id, spend_date: '2026-11-29', platform: 'meta', spend: 50, impressions: 10, clicks: 1 });
    assert.equal(spend.campaignId, campaign.id);
    assert.equal(spend.spendDate, '2026-11-29');
    const updatedCampaign = await store.updateCampaign(campaign.id, { published_at: '2026-11-29T00:00:00.000Z' });
    assert.equal(updatedCampaign.publishedAt, '2026-11-29T00:00:00.000Z');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store: listLeads accepts flat filters, perPage, and campaignIds', async () => {
  const { dir, store } = await tempStore();
  try {
    const campaign = await store.getCampaignBySlug('original');
    await seedLead(store, { id: 'OW-F1', createdAt: '2026-11-29T10:00:00.000Z' });
    await seedLead(store, { id: 'OW-F2', createdAt: '2026-11-30T10:00:00.000Z', status: 'contacted' });
    // Analytics handler form: flat keys, no `filters` wrapper.
    const flat = await store.listLeads({ campaignId: campaign.id, from: '2026-11-29', to: '2026-11-30' });
    assert.equal(flat.total, 2);
    const oneDay = await store.listLeads({ campaignId: campaign.id, from: '2026-11-30', to: '2026-11-30' });
    assert.equal(oneDay.total, 1);
    assert.equal(oneDay.leads[0].id, 'OW-F2');
    const paged = await store.listLeads({ filters: { campaignId: campaign.id }, page: 2, perPage: 1 });
    assert.equal(paged.leads.length, 1);
    assert.equal(paged.pageSize, 1);
    const scoped = await store.listLeads({ filters: { campaignIds: [campaign.id] } });
    assert.equal(scoped.total, 2);
    const none = await store.listLeads({ filters: { campaignIds: ['no-such-campaign'] } });
    assert.equal(none.total, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- sessionStore ----

test('store: sessionStore property on both stores', async () => {
  const { dir, store } = await tempStore();
  try {
    assert.equal(store.sessionStore, null); // not passed -> null, never a fresh orphan store
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const memory = { create: async () => {}, get: async () => null, revoke: async () => {} };
  const { dir: dir2, store: store2 } = await tempStore({ sessionStore: memory });
  try {
    assert.equal(store2.sessionStore, memory);
  } finally {
    await rm(dir2, { recursive: true, force: true });
  }
  const supabaseStore = createSupabaseStore();
  assert.equal(typeof supabaseStore.sessionStore.create, 'function');
  assert.equal(typeof supabaseStore.sessionStore.get, 'function');
  assert.equal(typeof supabaseStore.sessionStore.revoke, 'function');
});

test('store: local and Supabase stores expose the identical method set', async () => {
  const { dir, store } = await tempStore();
  try {
    const localKeys = Object.keys(store).sort();
    const supabaseKeys = Object.keys(createSupabaseStore()).sort();
    assert.deepEqual(supabaseKeys, localKeys);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Supabase store with stubbed fetch ----

function stubFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body });
    const reply = await handler(String(url), options);
    if (reply && reply.error) {
      return { ok: false, status: reply.error, text: async () => JSON.stringify({ message: reply.message || 'Database request failed.' }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(reply ?? []) };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const CAMPAIGN_ROW = {
  id: 'c-1', slug: 'test', name: 'Test', objective: null, platform: 'meta',
  status: 'draft', landing_page_id: null, form_schema_id: null, offer: {}, tracking: {},
  created_at: '2026-11-29T00:00:00.000Z', updated_at: '2026-11-29T00:00:00.000Z',
  published_at: null, archived_at: null,
};

test('store (Supabase): getCampaign/getCampaignById and deleteCampaign request shape', async () => {
  const { calls, restore } = stubFetch(async (url, options) => {
    if (url.includes('/rest/v1/campaigns?select=*&id=eq.c-1')) return [CAMPAIGN_ROW];
    if (options.method === 'DELETE' && url.includes('/rest/v1/campaigns?id=eq.c-1')) return [];
    return [];
  });
  try {
    const store = createSupabaseStore();
    const byId = await store.getCampaignById('c-1');
    assert.equal(byId.slug, 'test');
    assert.equal(byId.landingPageId, null);
    const byGet = await store.getCampaign('c-1');
    assert.equal(byGet.id, 'c-1');
    assert.equal(await store.deleteCampaign('c-1'), true);
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.includes('campaigns?id=eq.c-1')));
  } finally {
    restore();
  }
});

test('store (Supabase): publishLandingPage points the row at the latest version and marks it published', async () => {
  const pageRow = { id: 'p-1', campaign_id: 'c-1', template: 'original-v1', content: { headline: 'Old' }, status: 'draft', version: 1 };
  const { calls, restore } = stubFetch(async (url, options) => {
    if (url.includes('/rest/v1/landing_pages?select=*') && url.includes('campaign_id=eq.c-1')) return [pageRow];
    if (url.includes('/rest/v1/landing_page_versions?select=*') && url.includes('landing_page_id=eq.p-1')) {
      return [{ landing_page_id: 'p-1', version: 2, content: { headline: 'New' } }];
    }
    if (options.method === 'PATCH' && url.includes('/rest/v1/landing_pages?id=eq.p-1')) return [];
    return [];
  });
  try {
    const store = createSupabaseStore();
    const published = await store.publishLandingPage('c-1');
    assert.equal(published.status, 'published');
    assert.equal(published.version, 2);
    assert.equal(published.content.headline, 'New');
    const patch = calls.find((c) => c.method === 'PATCH' && c.url.includes('landing_pages?id=eq.p-1'));
    assert.ok(patch, 'expected a PATCH to the landing_pages row');
    assert.equal(JSON.parse(patch.body).status, 'published');
    assert.equal(JSON.parse(patch.body).version, 2);
    // No page row at all -> null, no PATCH (the stub returns [] for 'missing').
    const patchCount = calls.filter((c) => c.method === 'PATCH').length;
    assert.equal(await store.publishLandingPage('missing'), null);
    assert.equal(calls.filter((c) => c.method === 'PATCH').length, patchCount);
  } finally {
    restore();
  }
});

test('store (Supabase): settings get/save (insert then update) and findLeadsByPhoneHash', async () => {
  const settings = {};
  const { calls, restore } = stubFetch(async (url, options) => {
    if (url.includes('/rest/v1/settings?select=value&key=eq.privacy_policy')) {
      return settings.privacy_policy ? [{ value: settings.privacy_policy }] : [];
    }
    if (url.includes('/rest/v1/settings?select=key&key=eq.privacy_policy')) {
      return settings.privacy_policy ? [{ key: 'privacy_policy' }] : [];
    }
    if (options.method === 'POST' && url.includes('/rest/v1/settings')) {
      settings.privacy_policy = JSON.parse(options.body).value;
      return [];
    }
    if (options.method === 'PATCH' && url.includes('/rest/v1/settings?key=eq.privacy_policy')) {
      settings.privacy_policy = JSON.parse(options.body).value;
      return [];
    }
    if (url.includes('/rest/v1/leads?select=') && url.includes('phone_hash=eq.ph-1')) {
      return [
        { id: 'L1', created_at: '2026-11-29T10:00:00.000Z', campaign_id: 'c-1', status: 'new', phone_hash: 'ph-1', assigned_to: null, follow_up_at: null, score: 0, form_schema_version: 1 },
        { id: 'L2', created_at: '2026-11-29T11:00:00.000Z', campaign_id: 'c-2', status: 'new', phone_hash: 'ph-1', assigned_to: null, follow_up_at: null, score: 0, form_schema_version: 1 },
      ];
    }
    return [];
  });
  try {
    const store = createSupabaseStore();
    assert.equal(await store.getSetting('privacy_policy'), null);
    const draft = { text: 'draft', status: 'draft' };
    assert.deepEqual(await store.saveSetting('privacy_policy', draft), draft);
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.includes('/rest/v1/settings')));
    assert.deepEqual(await store.getSetting('privacy_policy'), draft);
    await store.saveSetting('privacy_policy', { ...draft, text: 'v2' });
    assert.ok(calls.some((c) => c.method === 'PATCH' && c.url.includes('/rest/v1/settings?key=eq.privacy_policy')));
    const matches = await store.findLeadsByPhoneHash('ph-1');
    assert.deepEqual(matches.map((l) => l.id), ['L1', 'L2']);
    assert.equal(matches[0].encrypted, undefined);
    assert.deepEqual((await store.findLeadsByPhoneHash('ph-1', { excludeLeadId: 'L1' })).map((l) => l.id), ['L2']);
    assert.deepEqual((await store.findLeadsByPhoneHash('ph-1', { campaignId: 'c-2' })).map((l) => l.id), ['L2']);
  } finally {
    restore();
  }
});

test('store (Supabase): createLandingPage, list versions, addTag (409-tolerant), listEvents chunking', async () => {
  const { calls, restore } = stubFetch(async (url, options) => {
    if (url.includes('/rest/v1/landing_pages?select=*&campaign_id=eq.c-1')) return [];
    if (options.method === 'POST' && url.endsWith('/rest/v1/landing_pages')) {
      return [{ id: 'p-1', campaign_id: 'c-1', template: 'original-v1', content: { headline: 'H' }, status: 'draft', version: 1 }];
    }
    if (url.includes('/rest/v1/landing_page_versions?select=*&landing_page_id=eq.p-1')) {
      return [{ id: 'v-2', landing_page_id: 'p-1', version: 2, content: { headline: 'H2' }, created_by: 'u-1', note: 'n', created_at: '2026-11-29T11:00:00.000Z' }];
    }
    if (url.includes('/rest/v1/lead_tags?select=id,name&name=eq.vip')) return [];
    if (options.method === 'POST' && url.endsWith('/rest/v1/lead_tags')) return [{ id: 't-1', name: 'vip' }];
    if (options.method === 'POST' && url.endsWith('/rest/v1/lead_tag_links')) return { error: 409, message: 'duplicate key value violates unique constraint' };
    if (url.includes('/rest/v1/lead_tag_links?select=tag_id&lead_id=eq.L1')) return [{ tag_id: 't-1' }];
    if (url.includes('/rest/v1/lead_tags?select=id,name&id=in.(t-1)')) return [{ id: 't-1', name: 'vip' }];
    if (url.includes('/rest/v1/lead_events?select=')) {
      return [{ id: 'e-1', lead_id: 'L1', type: 'form_submit', actor: null, payload: {}, created_at: '2026-11-29T10:00:00.000Z' }];
    }
    return [];
  });
  try {
    const store = createSupabaseStore();
    const page = await store.createLandingPage('c-1', { headline: 'H' }, 'u-1');
    assert.equal(page.id, 'p-1');
    assert.equal(page.campaign_id, 'c-1');
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.includes('landing_page_versions')));
    const versions = await store.listLandingPageVersions('p-1');
    assert.equal(versions[0].version, 2);
    assert.equal(versions[0].created_by, 'u-1');
    // Re-tagging hits the 409 on the link insert; addTag must not throw.
    const tag = await store.addTag('L1', 'vip');
    assert.equal(tag.name, 'vip');
    assert.deepEqual(await store.listLeadTags('L1'), ['vip']);
    // 150 lead ids -> chunked into two in.(...) requests.
    const ids = Array.from({ length: 150 }, (_, i) => `L${i}`);
    const events = await store.listEvents({ from: '2026-11-29', to: '2026-11-29', leadIds: ids });
    assert.equal(events.length, 2);
    assert.equal(calls.filter((c) => c.url.includes('lead_id=in.(')).length, 2);
    assert.deepEqual(await store.listEvents({ leadIds: [] }), []);
  } finally {
    restore();
  }
});
