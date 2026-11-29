// security-phase5.test.mjs — Phase 5 QA security tests.
//
// Handler-level coverage that was thin before Phase 5:
//   * anonymous (unauthenticated) callers get 401 on EVERY /api/admin/*
//     route group (leads, campaigns, page, form, settings, analytics, spend)
//   * wrong-role callers get 403 at the handler level (beyond the
//     requireRole unit tests in admin-hub.test.mjs)
//   * session expiry / revocation enforced through the real guard path
//     (cookie -> resolveCaller -> authorized -> handler)
//   * Bearer vs session-cookie auth precedence, pinned as behaviour
//   * no applicant answers (and no `encrypted` blob) in ANY list /
//     aggregate / export response
//   * GAP-1 (fixed 2026-11-29, see below): analytics + spend now route
//     through guard() with the contract roles matrix; the tests that
//     pinned the old authorized()-only behaviour now assert 403.
//
// No database, no network: handlers are called with an injected fake
// store. The fake store here is deliberately lean: for the 401/403 paths
// the guard fails before any other store method is touched.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  authorized,
  createAdminSession,
  memorySessionStore,
  revokeAdminSession,
  validateAdminSession,
} from './lib/server-api.js';
import { createCampaignsHandler } from './api/admin/campaigns.js';
import { createCampaignPageHandler } from './api/admin/campaign-page.js';
import { createCampaignFormHandler, ORIGINAL_FORM_TEMPLATE } from './api/admin/campaign-form.js';
import { createLeadsHandler } from './api/admin/leads.js';
import { createSettingsHandler } from './api/admin/settings.js';
import analyticsHandler from './api/admin/analytics.js';
import spendHandler from './api/admin/spend.js';
import { ORIGINAL_FORM_FIELDS } from './lib/store.js';

// One test token for the whole file (Bearer auth). Restored afterwards.
// It is a throwaway test value, never a real credential.
const TEST_TOKEN = 'b'.repeat(64);
const PREVIOUS_TOKEN = process.env.ADMIN_TOKEN;
process.env.ADMIN_TOKEN = TEST_TOKEN;

after(() => {
  if (PREVIOUS_TOKEN === undefined) delete process.env.ADMIN_TOKEN;
  else process.env.ADMIN_TOKEN = PREVIOUS_TOKEN;
});

// Distinctive marker strings: if any of these ever appears in a list /
// aggregate / export response, applicant answers have leaked.
const MARKER_NAME = 'اسم سري للاختبار فقط';
const MARKER_PHONE = '01099988877';

function createQaStore() {
  let seq = 0;
  const id = (p) => `${p}-${++seq}`;
  const store = {
    campaigns: [],
    leads: [],
    spend: [],
    events: [],
    auditLog: [],
    sessionStore: memorySessionStore(),
    async getCaller(req) { return req._caller ?? null; },
    async listCampaigns() { return [...store.campaigns]; },
    async getCampaignBySlug(slug) { return store.campaigns.find((c) => c.slug === slug) || null; },
    async getCampaignById(cid) { return store.campaigns.find((c) => c.id === cid) || null; },
    async getCampaign(cid) { return store.getCampaignById(cid); },
    async getLandingPage() { return null; },
    async getFormSchema() { return null; },
    async listLeads({ filters = {}, page = 1, perPage = 20 } = {}) {
      let rows = [...store.leads];
      if (filters.campaignIds) {
        rows = rows.filter((l) => filters.campaignIds.includes(l.campaign_id || l.campaignId));
      }
      if (filters.campaignId) {
        rows = rows.filter((l) => (l.campaign_id || l.campaignId) === filters.campaignId);
      }
      if (filters.status) rows = rows.filter((l) => l.status === filters.status);
      return { leads: rows.slice((page - 1) * perPage, page * perPage), total: rows.length };
    },
    async getLead(lid) { return store.leads.find((l) => l.id === lid) || null; },
    async findLeadsByPhoneHash(phoneHash) {
      return store.leads.filter((l) => (l.phone_hash || l.phoneHash) === phoneHash);
    },
    async updateLead(lid, patch) {
      const lead = store.leads.find((l) => l.id === lid);
      if (!lead) return null;
      Object.assign(lead, patch);
      return lead;
    },
    async addNote(leadId, author, body) {
      return { id: id('n'), lead_id: leadId, author, body, created_at: new Date().toISOString() };
    },
    async listLeadNotes() { return []; },
    async addTag(leadId, tagName) { return { name: tagName }; },
    async listLeadTags() { return []; },
    async listLeadEvents() { return []; },
    async addEvent(leadId, type, actor, payload = {}) {
      store.events.push({ lead_id: leadId, type, actor, payload, created_at: new Date().toISOString() });
    },
    async listEvents() { return [...store.events]; },
    async listSpend() { return [...store.spend]; },
    async recordSpend(entry) {
      const row = { id: id('spend'), ...entry };
      store.spend.push(row);
      return row;
    },
    async getSetting() { return null; },
    async saveSetting(key, value) { return value; },
    async audit(actor, action, entity, entityId, details = {}) {
      store.auditLog.push({ actor, action, entity, entity_id: entityId, details });
    },
    seedCampaign(data = {}) {
      const campaign = {
        id: id('c'), slug: data.slug || 'qa-campaign', name: data.name || 'حملة اختبار',
        status: data.status || 'draft', platform: 'meta', created_by: data.createdBy || 'u-owner',
        created_at: new Date().toISOString(),
      };
      store.campaigns.push(campaign);
      return campaign;
    },
    seedLead(data = {}) {
      const record = {
        id: data.id || id('lead'),
        created_at: data.created_at || new Date().toISOString(),
        campaign_id: data.campaign_id || null,
        status: data.status || 'new',
        phone_hash: data.phone_hash || 'hash-qa',
        assigned_to: data.assigned_to || null,
        follow_up_at: null,
        score: data.score ?? 0,
        score_reasons: [],
        attribution: { utm_source: 'qa', fbclid: 'fb-qa' },
        // Deliberately present in the store record: the list/analytics/
        // export paths must NEVER surface these.
        answers: { name: MARKER_NAME, phone: MARKER_PHONE, workDetail: 'تفاصيل سرية' },
        encrypted: { iv: 'qa-iv', tag: 'qa-tag', data: 'qa-blob' },
      };
      store.leads.push(record);
      return record;
    },
  };
  return store;
}

function makeReq({ method = 'GET', url = '/api/admin/leads', body, caller = undefined, headers = {} } = {}) {
  // caller === undefined means "no identity at all" (anonymous).
  // caller === null means "explicitly unauthenticated" — same outcome.
  const req = { method, url, headers, body };
  if (caller !== undefined) req._caller = caller;
  return req;
}

function bearerReq(opts = {}) {
  return makeReq({ ...opts, headers: { ...(opts.headers || {}), authorization: `Bearer ${TEST_TOKEN}` } });
}

function makeRes() {
  const res = {
    statusCode: 200, headers: {}, body: null, ended: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    getHeader(name) { return this.headers[name.toLowerCase()]; },
    end(data) { this.body = data; this.ended = true; },
  };
  return res;
}

async function call(handler, req, deps) {
  const res = makeRes();
  await handler(req, res, deps);
  let parsed = null;
  if (res.body) {
    try { parsed = JSON.parse(res.body); } catch { parsed = res.body; }
  }
  return { res, parsed, status: res.statusCode };
}

const OWNER = { id: 'u-owner', role: 'owner' };
const ANALYST = { id: 'u-analyst', role: 'analyst' };
const AGENT = { id: 'u-agent', role: 'sales_agent' };
const BUYER = { id: 'u-buyer', role: 'media_buyer' };

// ===========================================================================
// 1. Anonymous callers get 401 on every admin route group
// ===========================================================================

test('qa auth: anonymous GET /api/admin/campaigns -> 401', async () => {
  const store = createQaStore();
  const handler = createCampaignsHandler(store);
  const { status, parsed } = await call(handler, makeReq({ url: '/api/admin/campaigns' }));
  assert.equal(status, 401);
  assert.equal(typeof parsed.error, 'string');
});

test('qa auth: anonymous POST /api/admin/campaigns -> 401', async () => {
  const store = createQaStore();
  const handler = createCampaignsHandler(store);
  const { status } = await call(handler, makeReq({
    method: 'POST', url: '/api/admin/campaigns', body: { name: 'x', slug: 'x-1' },
  }));
  assert.equal(status, 401);
  assert.equal(store.campaigns.length, 0);
});

test('qa auth: anonymous GET campaign page + form -> 401', async () => {
  const store = createQaStore();
  const campaign = store.seedCampaign({ slug: 'qa-1' });
  const page = await call(createCampaignPageHandler(store), makeReq({ url: `/api/admin/campaigns/${campaign.id}/page` }));
  assert.equal(page.status, 401);
  const form = await call(createCampaignFormHandler(store), makeReq({ url: `/api/admin/campaigns/${campaign.id}/form` }));
  assert.equal(form.status, 401);
});

test('qa auth: anonymous cannot read leads — list, detail, export all 401', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1' });
  const handler = createLeadsHandler(store);
  const list = await call(handler, makeReq({ url: '/api/admin/leads' }));
  assert.equal(list.status, 401);
  const detail = await call(handler, makeReq({ url: '/api/admin/leads/lead-1' }));
  assert.equal(detail.status, 401);
  const exported = await call(handler, makeReq({ url: '/api/admin/leads/export.csv' }));
  assert.equal(exported.status, 401);
});

test('qa auth: anonymous cannot mutate leads — patch, note, tag, bulk all 401', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1' });
  const handler = createLeadsHandler(store);
  const patch = await call(handler, makeReq({ method: 'PATCH', url: '/api/admin/leads/lead-1', body: { status: 'contacted' } }));
  assert.equal(patch.status, 401);
  const note = await call(handler, makeReq({ method: 'POST', url: '/api/admin/leads/lead-1/notes', body: { body: 'x' } }));
  assert.equal(note.status, 401);
  const tag = await call(handler, makeReq({ method: 'POST', url: '/api/admin/leads/lead-1/tags', body: { tag: 'x' } }));
  assert.equal(tag.status, 401);
  const bulk = await call(handler, makeReq({ method: 'POST', url: '/api/admin/leads/bulk', body: { ids: ['lead-1'], action: { status: 'contacted' } } }));
  assert.equal(bulk.status, 401);
  assert.equal(store.leads[0].status, 'new');
});

test('qa auth: anonymous GET /api/admin/settings/privacy -> 401', async () => {
  const store = createQaStore();
  const { status } = await call(createSettingsHandler(store), makeReq({ url: '/api/admin/settings/privacy' }));
  assert.equal(status, 401);
});

test('qa auth: anonymous GET /api/admin/analytics -> 401', async () => {
  const store = createQaStore();
  const { status } = await call(analyticsHandler, makeReq({ url: '/api/admin/analytics' }), { store, rateLimited: async () => false });
  assert.equal(status, 401);
});

test('qa auth: anonymous GET + POST /api/admin/spend -> 401', async () => {
  const store = createQaStore();
  const deps = { store, rateLimited: async () => false };
  const get = await call(spendHandler, makeReq({ url: '/api/admin/spend' }), deps);
  assert.equal(get.status, 401);
  const post = await call(spendHandler, makeReq({
    method: 'POST', url: '/api/admin/spend',
    body: { campaign_id: 'c-1', spend_date: '2026-11-29', platform: 'meta', spend: 10 },
  }), deps);
  assert.equal(post.status, 401);
  assert.equal(store.spend.length, 0);
});

// ===========================================================================
// 2. Wrong-role callers get 403 at the handler level
// ===========================================================================

test('qa roles: analyst cannot change a lead (PATCH -> 403)', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1' });
  const handler = createLeadsHandler(store);
  const { status } = await call(handler, makeReq({
    method: 'PATCH', url: '/api/admin/leads/lead-1', body: { status: 'contacted' }, caller: ANALYST,
  }));
  assert.equal(status, 403);
  assert.equal(store.leads[0].status, 'new');
});

test('qa roles: media buyer cannot add a note (403) and cannot export CSV (403)', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1' });
  const handler = createLeadsHandler(store);
  const note = await call(handler, makeReq({
    method: 'POST', url: '/api/admin/leads/lead-1/notes', body: { body: 'ملاحظة' }, caller: BUYER,
  }));
  assert.equal(note.status, 403);
  const exported = await call(handler, makeReq({ url: '/api/admin/leads/export.csv', caller: BUYER }));
  assert.equal(exported.status, 403);
});

test('qa roles: sales agent cannot export CSV (403) or run bulk actions (403)', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1' });
  const handler = createLeadsHandler(store);
  const exported = await call(handler, makeReq({ url: '/api/admin/leads/export.csv', caller: AGENT }));
  assert.equal(exported.status, 403);
  const bulk = await call(handler, makeReq({
    method: 'POST', url: '/api/admin/leads/bulk',
    body: { ids: ['lead-1'], action: { status: 'contacted' } }, caller: AGENT,
  }));
  assert.equal(bulk.status, 403);
});

test('qa roles: analyst cannot create a campaign (403); media buyer cannot delete one (403)', async () => {
  const store = createQaStore();
  const handler = createCampaignsHandler(store);
  const created = await call(handler, makeReq({
    method: 'POST', url: '/api/admin/campaigns', body: { name: 'x', slug: 'x-1' }, caller: ANALYST,
  }));
  assert.equal(created.status, 403);
  const campaign = store.seedCampaign({ slug: 'qa-del' });
  const deleted = await call(handler, makeReq({
    method: 'DELETE', url: `/api/admin/campaigns/${campaign.id}`, caller: BUYER,
  }));
  assert.equal(deleted.status, 403);
  assert.equal(store.campaigns.length, 1);
});

test('qa roles: sales agent cannot edit a landing page (403); analyst cannot publish one (403)', async () => {
  const store = createQaStore();
  const campaign = store.seedCampaign({ slug: 'qa-page' });
  const handler = createCampaignPageHandler(store);
  const patched = await call(handler, makeReq({
    method: 'PATCH', url: `/api/admin/campaigns/${campaign.id}/page`,
    body: { content: { headline: 'x' } }, caller: AGENT,
  }));
  assert.equal(patched.status, 403);
  const published = await call(handler, makeReq({
    method: 'POST', url: `/api/admin/campaigns/${campaign.id}/page/publish`, body: {}, caller: ANALYST,
  }));
  assert.equal(published.status, 403);
});

// ===========================================================================
// 3. Session expiry / revocation enforced through the guard path
// ===========================================================================

test('qa session: expired session cookie -> 401 on the leads list', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1' });
  // Negative TTL: the session record is already expired when created.
  const session = await createAdminSession(store.sessionStore, -1);
  assert.equal(await validateAdminSession(store.sessionStore, session.id), false);
  const { status } = await call(createLeadsHandler(store), makeReq({
    url: '/api/admin/leads',
    headers: { cookie: `owf_admin_session=${session.id}` },
  }));
  assert.equal(status, 401);
});

test('qa session: revoked session cookie -> 401; the other session still works', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1' });
  const keep = await createAdminSession(store.sessionStore);
  const drop = await createAdminSession(store.sessionStore);
  await revokeAdminSession(store.sessionStore, drop.id);
  const revoked = await call(createLeadsHandler(store), makeReq({
    url: '/api/admin/leads',
    headers: { cookie: `owf_admin_session=${drop.id}` },
  }));
  assert.equal(revoked.status, 401);
  const kept = await call(createLeadsHandler(store), makeReq({
    url: '/api/admin/leads',
    headers: { cookie: `owf_admin_session=${keep.id}` },
  }));
  assert.equal(kept.status, 200);
});

test('qa session: malformed session ids never validate', async () => {
  const store = memorySessionStore();
  assert.equal(await validateAdminSession(store, 'not-a-session-id'), false);
  assert.equal(await validateAdminSession(store, ''), false);
  assert.equal(await validateAdminSession(store, null), false);
  // A valid-format id that was never issued is also rejected.
  assert.equal(await validateAdminSession(store, 'a'.repeat(64)), false);
});

test('qa session: sessions are isolated per store', async () => {
  const a = memorySessionStore();
  const b = memorySessionStore();
  const session = await createAdminSession(a);
  assert.equal(await validateAdminSession(a, session.id), true);
  assert.equal(await validateAdminSession(b, session.id), false);
});

// ===========================================================================
// 4. Bearer vs session-cookie auth
// ===========================================================================

test('qa auth: valid Bearer authorizes; wrong Bearer does not', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1' });
  const handler = createLeadsHandler(store);
  const ok = await call(handler, bearerReq({ url: '/api/admin/leads' }));
  assert.equal(ok.status, 200);
  const wrong = await call(handler, makeReq({
    url: '/api/admin/leads',
    headers: { authorization: 'Bearer wrong-token-that-is-long-enough-0123456789' },
  }));
  assert.equal(wrong.status, 401);
});

test('qa auth: valid session cookie authorizes; wrong Bearer + valid cookie still authorizes (cookie fallback)', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1' });
  const session = await createAdminSession(store.sessionStore);
  const handler = createLeadsHandler(store);
  const cookieOnly = await call(handler, makeReq({
    url: '/api/admin/leads',
    headers: { cookie: `owf_admin_session=${session.id}` },
  }));
  assert.equal(cookieOnly.status, 200);
  // authorized() checks the Bearer first, but a non-matching Bearer does
  // NOT short-circuit: it falls through to the cookie. Pinned behaviour.
  const mixed = await call(handler, makeReq({
    url: '/api/admin/leads',
    headers: {
      authorization: 'Bearer wrong-token-that-is-long-enough-0123456789',
      cookie: `owf_admin_session=${session.id}`,
    },
  }));
  assert.equal(mixed.status, 200);
});

test('qa auth: the DEPRECATED raw-token cookie still authorizes (pinned; remove at Supabase Auth cutover)', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1' });
  // authorized() accepts a cookie holding the raw ADMIN_TOKEN. New logins
  // never issue it; this test pins the current fallback so the cutover
  // that removes it is a deliberate, visible change.
  const { status } = await call(createLeadsHandler(store), makeReq({
    url: '/api/admin/leads',
    headers: { cookie: `owf_admin_session=${TEST_TOKEN}` },
  }));
  assert.equal(status, 200);
  // ...but the same value as a Bearer is the only non-deprecated raw use.
  assert.equal(await authorized({ headers: { authorization: `Bearer ${TEST_TOKEN}` } }, null), true);
});

// ===========================================================================
// 5. No applicant answers in any list / aggregate / export response
// ===========================================================================

test('qa leak: leads list contains no encrypted blob, no answers, no marker name/phone', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1' });
  store.seedLead({ id: 'lead-2', phone_hash: 'hash-qb' });
  const handler = createLeadsHandler(store);
  const { parsed, status } = await call(handler, bearerReq({ url: '/api/admin/leads?page=1&per_page=20' }));
  assert.equal(status, 200);
  assert.equal(parsed.leads.length, 2);
  const body = JSON.stringify(parsed);
  assert.ok(!body.includes('encrypted'), 'list response must not contain an encrypted blob');
  assert.ok(!body.includes(MARKER_NAME), 'list response must not contain an applicant name');
  assert.ok(!body.includes(MARKER_PHONE), 'list response must not contain an applicant phone');
  assert.ok(!body.includes('تفاصيل سرية'), 'list response must not contain answer detail');
  for (const lead of parsed.leads) {
    assert.equal(lead.answers, undefined);
    assert.equal(lead.encrypted, undefined);
    // Attribution metadata IS permitted in the list view.
    assert.equal(lead.attribution?.utm_source, 'qa');
  }
});

test('qa leak: analytics aggregates contain no applicant answers', async () => {
  const store = createQaStore();
  const campaign = store.seedCampaign({ slug: 'qa-analytics' });
  store.seedLead({ id: 'lead-1', campaign_id: campaign.id });
  store.seedLead({ id: 'lead-2', campaign_id: campaign.id, phone_hash: 'hash-qb' });
  await store.recordSpend({ campaign_id: campaign.id, spend_date: '2026-11-29', platform: 'meta', spend: 100, impressions: 10, clicks: 2, source: 'manual' });
  const { parsed, status } = await call(
    analyticsHandler,
    bearerReq({ url: '/api/admin/analytics' }),
    { store, rateLimited: async () => false },
  );
  assert.equal(status, 200);
  assert.equal(parsed.metrics.submissions, 2);
  assert.equal(parsed.metrics.spend, 100);
  const body = JSON.stringify(parsed);
  assert.ok(!body.includes('encrypted'), 'analytics must not contain an encrypted blob');
  assert.ok(!body.includes(MARKER_NAME), 'analytics must not contain an applicant name');
  assert.ok(!body.includes(MARKER_PHONE), 'analytics must not contain an applicant phone');
  assert.ok(!body.includes('تفاصيل سرية'), 'analytics must not contain answer detail');
});

test('qa leak: spend list contains no applicant answers', async () => {
  const store = createQaStore();
  const campaign = store.seedCampaign({ slug: 'qa-spend' });
  store.seedLead({ id: 'lead-1', campaign_id: campaign.id });
  await store.recordSpend({ campaign_id: campaign.id, spend_date: '2026-11-29', platform: 'meta', spend: 50, source: 'manual' });
  const { parsed, status } = await call(
    spendHandler,
    bearerReq({ url: '/api/admin/spend' }),
    { store, rateLimited: async () => false },
  );
  assert.equal(status, 200);
  const body = JSON.stringify(parsed);
  assert.ok(!body.includes('encrypted'));
  assert.ok(!body.includes(MARKER_NAME));
  assert.ok(!body.includes(MARKER_PHONE));
});

test('qa leak: CSV export contains metadata only — no applicant name or phone', async () => {
  const store = createQaStore();
  store.seedLead({ id: 'lead-1', campaign_id: 'c-1' });
  const handler = createLeadsHandler(store);
  const { res, status } = await call(handler, bearerReq({ url: '/api/admin/leads/export.csv' }));
  assert.equal(status, 200);
  assert.ok(!res.body.includes(MARKER_NAME), 'CSV must not contain an applicant name');
  assert.ok(!res.body.includes(MARKER_PHONE), 'CSV must not contain an applicant phone');
  assert.ok(!res.body.includes('encrypted'), 'CSV must not contain an encrypted blob');
  assert.ok(res.body.includes('lead-1'));
});

// ===========================================================================
// 6. DOCUMENTED GAPS — pinned current behaviour (see DEPLOYMENT_READINESS)
// ===========================================================================

test('roles: spend POST rejects sales_agent (403) — GAP-1 fixed', async () => {
  const store = createQaStore();
  const campaign = store.seedCampaign({ slug: 'qa-gap-spend' });
  // The request carries a sales_agent identity AND a valid legacy Bearer
  // token. Before the fix the spend handler never called guard(), so the
  // sales_agent identity was ignored and the legacy token authorized.
  // Contract matrix: spend entry is Owner / Administrator / Media Buyer
  // only — sales_agent must NOT be able to do this.
  const { status } = await call(
    spendHandler,
    bearerReq({
      method: 'POST', url: '/api/admin/spend', caller: AGENT,
      body: { campaign_id: campaign.id, spend_date: '2026-11-29', platform: 'meta', spend: 10 },
    }),
    { store, rateLimited: async () => false },
  );
  assert.equal(status, 403);
  assert.equal(store.spend.length, 0);
});

test('roles: analytics GET rejects sales_agent (403) — GAP-1 fixed', async () => {
  const store = createQaStore();
  store.seedCampaign({ slug: 'qa-gap-analytics' });
  store.seedLead({ id: 'lead-1' });
  const { status } = await call(
    analyticsHandler,
    bearerReq({ url: '/api/admin/analytics', caller: AGENT }),
    { store, rateLimited: async () => false },
  );
  // Contract matrix: sales_agent analytics is "own" only. "Own" is
  // undefined for aggregates until the Auth cutover defines lead-ownership
  // scoping — the handler fails closed (403) instead of returning
  // unscoped aggregates.
  assert.equal(status, 403);
});

// ===========================================================================
// 7. Form-schema drift guard (minimum contract)
// ===========================================================================

test('qa schema: store fields and form template carry the same 12 canonical original-form fields', () => {
  // GAP-2 fixed (2026-11-29): the canonical list is the 12 fields the live
  // page collects (seed.sql already had exactly these 12). The store and
  // the form-builder template must match it exactly — no drift.
  // jobTitleOther is deliberately NOT in the list: it exists as dead state
  // in app.js (never rendered as an input).
  const canonical = ['name', 'phone', 'workType', 'workDetail', 'employmentSector', 'workplaceType', 'workplaceTypeOther', 'jobTitle', 'workAddress', 'creditHistory', 'consent', 'analyticsConsent'];
  const storeKeys = ORIGINAL_FORM_FIELDS.map((f) => f.name);
  const templateKeys = ORIGINAL_FORM_TEMPLATE.fields.map((f) => f.key);
  assert.deepEqual([...storeKeys].sort(), [...canonical].sort());
  assert.deepEqual([...templateKeys].sort(), [...canonical].sort());
});
