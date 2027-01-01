import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreLead, scoreBand, SCORE_DISCLAIMER } from './lib/scoring.js';
import {
  can, parsePagination, paginate, parseLeadFilters, applyLeadFilters,
  buildLeadsCsv, csvEscape, requireRole, resolveCaller, findDuplicates,
  validateBulkAction, privacyChecklist, LEAD_STATUSES,
} from './lib/crm.js';
import { createCampaignsHandler } from './api/admin/campaigns.js';
import { createCampaignPageHandler } from './api/admin/campaign-page.js';
import { createCampaignFormHandler, ORIGINAL_FORM_TEMPLATE } from './api/admin/campaign-form.js';
import { createLeadsHandler } from './api/admin/leads.js';
import { createSettingsHandler } from './api/admin/settings.js';

// ---------------------------------------------------------------------------
// Fake in-memory store implementing the SCHEMA_CONTRACT store interface.
// No database, no network: every admin handler test injects this store.
// ---------------------------------------------------------------------------
export function createFakeStore() {
  let seq = 0;
  const id = (p) => `${p}-${++seq}`;
  const store = {
    campaigns: [],
    pages: [],
    pageVersions: [],
    forms: [],
    formVersions: [],
    leads: [],
    notes: [],
    tags: new Map(), // leadId -> [tag]
    events: [],
    auditLog: [],
    settings: {},
    caller: null, // { id, role } returned by getCaller; null = unauthenticated
    async getCaller(req) { return req._caller ?? store.caller; },
    async listCampaigns() { return [...store.campaigns]; },
    async getCampaignBySlug(slug) { return store.campaigns.find((c) => c.slug === slug) || null; },
    async getCampaign(cid) { return store.campaigns.find((c) => c.id === cid) || null; },
    async createCampaign(data) {
      const campaign = {
        id: id('c'), slug: data.slug, name: data.name, objective: data.objective || null,
        platform: data.platform || 'meta', status: data.status || 'draft',
        offer: data.offer || {}, tracking: data.tracking || {},
        created_by: data.createdBy || null, created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(), published_at: null, archived_at: null,
      };
      store.campaigns.push(campaign);
      if (data.landingPage) await store.createLandingPage(campaign.id, data.landingPage.content || {}, data.createdBy);
      if (data.formSchema) await store.createFormSchema(campaign.id, data.formSchema.name || 'form', data.formSchema.fields || [], data.formSchema.steps || [], data.createdBy);
      return campaign;
    },
    async updateCampaign(cid, patch) {
      const c = store.campaigns.find((x) => x.id === cid);
      if (!c) return null;
      Object.assign(c, patch, { updated_at: new Date().toISOString() });
      return c;
    },
    async deleteCampaign(cid) {
      store.campaigns = store.campaigns.filter((x) => x.id !== cid);
      return true;
    },
    async createLandingPage(campaignId, content, actor) {
      const page = { id: id('p'), campaign_id: campaignId, template: 'original-v1', content: content || {}, status: 'draft', version: 1 };
      store.pages.push(page);
      store.pageVersions.push({ landing_page_id: page.id, version: 1, content: page.content, created_by: actor || null, note: 'initial version' });
      return page;
    },
    async getLandingPage(campaignId) {
      return store.pages.find((p) => p.campaign_id === campaignId) || null;
    },
    async listLandingPageVersions(pageId) {
      return store.pageVersions.filter((v) => v.landing_page_id === pageId).sort((a, b) => b.version - a.version);
    },
    async saveLandingPageVersion(pageId, content, actor, note) {
      const page = store.pages.find((p) => p.id === pageId);
      if (!page) return null;
      page.version += 1;
      page.content = content;
      store.pageVersions.push({ landing_page_id: pageId, version: page.version, content, created_by: actor || null, note: note || null });
      return page;
    },
    async publishLandingPage(campaignId) {
      const page = store.pages.find((p) => p.campaign_id === campaignId);
      if (!page) return null;
      page.status = 'published';
      return page;
    },
    async createFormSchema(campaignId, name, fields, steps, actor) {
      const schema = { id: id('f'), campaign_id: campaignId, name: name || 'form', version: 1, fields: fields || [], steps: steps || [] };
      store.forms.push(schema);
      store.formVersions.push({ form_schema_id: schema.id, version: 1, fields: schema.fields, created_by: actor || null });
      return schema;
    },
    async getFormSchema(campaignId) {
      return store.forms.find((f) => f.campaign_id === campaignId) || null;
    },
    async listFormSchemaVersions(formId) {
      return store.formVersions.filter((v) => v.form_schema_id === formId).sort((a, b) => b.version - a.version);
    },
    async saveFormSchemaVersion(formId, fields, steps, actor) {
      const schema = store.forms.find((f) => f.id === formId);
      if (!schema) return null;
      schema.version += 1;
      schema.fields = fields;
      if (steps !== undefined) schema.steps = steps;
      store.formVersions.push({ form_schema_id: formId, version: schema.version, fields, created_by: actor || null });
      return schema;
    },
    async listLeads({ filters = {}, page = 1, perPage = 20 } = {}) {
      const filtered = applyLeadFilters(store.leads, filters);
      const total = filtered.length;
      return { leads: filtered.slice((page - 1) * perPage, page * perPage), total };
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
      const note = { id: id('n'), lead_id: leadId, author, body, created_at: new Date().toISOString() };
      store.notes.push(note);
      return note;
    },
    async listLeadNotes(leadId) { return store.notes.filter((n) => n.lead_id === leadId); },
    async addTag(leadId, tagName) {
      const list = store.tags.get(leadId) || [];
      if (!list.includes(tagName)) list.push(tagName);
      store.tags.set(leadId, list);
      return { name: tagName };
    },
    async listLeadTags(leadId) { return store.tags.get(leadId) || []; },
    async listLeadEvents(leadId) { return store.events.filter((e) => e.lead_id === leadId); },
    async addEvent(leadId, type, actor, payload = {}) {
      store.events.push({ lead_id: leadId, type, actor, payload, created_at: new Date().toISOString() });
    },
    async getScoringRules() { return []; },
    async getSetting(key) { return store.settings[key] ?? null; },
    async saveSetting(key, value) { store.settings[key] = value; return value; },
    async audit(actor, action, entity, entityId, details = {}) {
      store.auditLog.push({ actor, action, entity, entity_id: entityId, details, created_at: new Date().toISOString() });
    },
    seedLead(lead) {
      const record = {
        id: lead.id || id('lead'), created_at: lead.created_at || new Date().toISOString(),
        campaign_id: lead.campaign_id || null, status: lead.status || 'new',
        phone_hash: lead.phone_hash || null, assigned_to: lead.assigned_to || null,
        follow_up_at: lead.follow_up_at || null, score: lead.score ?? 0,
        score_reasons: lead.score_reasons || [], answers: lead.answers || null,
        encrypted: null,
      };
      store.leads.push(record);
      return record;
    },
  };
  return store;
}

function makeReq({ method = 'GET', url = '/api/admin/leads', body, caller = { id: 'u-owner', role: 'owner' }, headers = {} } = {}) {
  return { method, url, headers, body, _caller: caller };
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

async function call(handler, req) {
  const res = makeRes();
  await handler(req, res);
  let parsed = null;
  if (res.body) {
    try { parsed = JSON.parse(res.body); } catch { parsed = res.body; }
  }
  return { res, parsed, status: res.statusCode };
}

// ===========================================================================
// Scoring
// ===========================================================================

test('scoring: eq operator awards points only on exact match', () => {
  const rules = [{ code: 'EMP', field: 'workType', operator: 'eq', value: 'employee', points: 10, explanation: 'موظف' }];
  const policy = { version: 'v1', criteria: [] };
  assert.equal(scoreLead({}, { workType: 'employee' }, rules, policy).score, 10);
  assert.equal(scoreLead({}, { workType: 'shop' }, rules, policy).score, 0);
});

test('scoring: in operator matches a value inside the list', () => {
  const rules = [{ code: 'SECTOR', field: 'sector', operator: 'in', value: ['government', 'public'], points: 5, explanation: 'قطاع' }];
  const policy = { version: 'v1', criteria: [] };
  assert.equal(scoreLead({}, { sector: 'public' }, rules, policy).score, 5);
  assert.equal(scoreLead({}, { sector: 'private' }, rules, policy).score, 0);
});

test('scoring: gte and lte operators compare numbers', () => {
  const rules = [
    { code: 'TENURE', field: 'years', operator: 'gte', value: 2, points: 15, explanation: 'خبرة' },
    { code: 'YOUNG', field: 'years', operator: 'lte', value: 1, points: 3, explanation: 'جديد' },
  ];
  const policy = { version: 'v1', criteria: [] };
  assert.equal(scoreLead({}, { years: 3 }, rules, policy).score, 15);
  assert.equal(scoreLead({}, { years: 1 }, rules, policy).score, 3);
  assert.equal(scoreLead({}, { years: 'three' }, rules, policy).score, 0);
});

test('scoring: exists and missing operators', () => {
  const rules = [
    { code: 'HAS_ADDR', field: 'address', operator: 'exists', points: 4, explanation: 'عنوان موجود' },
    { code: 'NO_CREDIT', field: 'credit', operator: 'missing', points: 2, explanation: 'لا سجل' },
  ];
  const policy = { version: 'v1', criteria: [] };
  const result = scoreLead({}, { address: 'القاهرة' }, rules, policy);
  assert.equal(result.score, 6);
  assert.equal(scoreLead({}, { address: 'القاهرة', credit: 'x' }, rules, policy).score, 4);
});

test('scoring: bands are 0-29 low, 30-59 medium, 60+ high', () => {
  assert.equal(scoreBand(0), 'low');
  assert.equal(scoreBand(29), 'low');
  assert.equal(scoreBand(30), 'medium');
  assert.equal(scoreBand(59), 'medium');
  assert.equal(scoreBand(60), 'high');
  assert.equal(scoreBand(100), 'high');
});

test('scoring: every reason carries code, points and explanation', () => {
  const rules = [{ code: 'EMP', field: 'workType', operator: 'eq', value: 'employee', points: 10, explanation: 'موظف' }];
  const result = scoreLead({}, { workType: 'employee' }, rules, { version: 'v1', criteria: [] });
  assert.ok(result.reasons.length >= 1);
  for (const reason of result.reasons) {
    assert.equal(typeof reason.code, 'string');
    assert.equal(typeof reason.points, 'number');
    assert.ok(reason.explanation.length > 0);
  }
  assert.equal(result.disclaimer, SCORE_DISCLAIMER);
  assert.match(result.disclaimer, /not a final lending decision; human review required/);
});

test('scoring: policy not configured forces score 0 with POLICY_NOT_CONFIGURED', () => {
  const rules = [{ code: 'EMP', field: 'workType', operator: 'eq', value: 'employee', points: 50, explanation: 'موظف' }];
  const result = scoreLead({}, { workType: 'employee' }, rules, null);
  assert.equal(result.score, 0);
  assert.equal(result.band, 'low');
  assert.ok(result.reasons.some((r) => r.code === 'POLICY_NOT_CONFIGURED'));
  assert.equal(result.screening.status, 'needs_manual_review');
  assert.match(result.disclaimer, /not a final lending decision/);
});

test('scoring: configured eligibility policy keeps rule points and adds a screening reason', () => {
  const rules = [{ code: 'EMP', field: 'workType', operator: 'eq', value: 'employee', points: 40, explanation: 'موظف' }];
  const policy = { version: 'approved-1', criteria: [{ code: 'CAT', path: 'workType', test: (v) => v === 'employee' }] };
  const result = scoreLead({}, { workType: 'employee' }, rules, policy);
  assert.equal(result.score, 40);
  assert.equal(result.band, 'medium');
  assert.equal(result.screening.status, 'potentially_eligible');
  assert.ok(result.reasons.some((r) => r.code === 'ELIGIBILITY_SCREEN_PASS'));
});

test('scoring: unknown operator never matches and score is clamped to 0-100', () => {
  const rules = [
    { code: 'BAD', field: 'x', operator: 'contains', value: 'y', points: 10, explanation: 'bad' },
    { code: 'BIG', field: 'x', operator: 'exists', points: 500, explanation: 'big' },
  ];
  const result = scoreLead({}, { x: 'y' }, rules, { version: 'v1', criteria: [] });
  assert.equal(result.score, 100);
  assert.ok(!result.reasons.some((r) => r.code === 'BAD'));
});

// ===========================================================================
// Pagination + filters
// ===========================================================================

test('pagination: defaults to page 1 / 20 per page, clamps per_page to 100', () => {
  assert.deepEqual(parsePagination({}), { page: 1, perPage: 20, offset: 0 });
  assert.deepEqual(parsePagination({ page: '3', per_page: '500' }), { page: 3, perPage: 100, offset: 200 });
  assert.deepEqual(parsePagination({ page: '0', per_page: '0' }), { page: 1, perPage: 20, offset: 0 });
});

test('pagination: paginate math for 45 rows at 20 per page', () => {
  assert.deepEqual(paginate(45, 1, 20), { page: 1, per_page: 20, total: 45, total_pages: 3, has_next: true, has_prev: false });
  assert.deepEqual(paginate(45, 3, 20), { page: 3, per_page: 20, total: 45, total_pages: 3, has_next: false, has_prev: true });
  assert.deepEqual(paginate(0, 1, 20).total_pages, 1);
});

test('filters: parseLeadFilters keeps valid metadata filters and drops invalid ones', () => {
  const filters = parseLeadFilters({ campaign: 'c-1', status: 'bogus', assignee: 'u-1', score_min: '30', from: '2026-01-01', to: 'not-a-date' });
  assert.equal(filters.campaignId, 'c-1');
  assert.equal(filters.status, undefined);
  assert.equal(filters.assignedTo, 'u-1');
  assert.equal(filters.scoreMin, 30);
  assert.equal(filters.from, '2026-01-01');
  assert.equal(filters.to, undefined);
  assert.ok(parseLeadFilters({ status: 'qualified' }).status === 'qualified');
});

test('filters: applyLeadFilters matches campaign, status, score_min and date range', () => {
  const leads = [
    { id: 'a', campaign_id: 'c-1', status: 'new', score: 10, created_at: '2026-11-20T00:00:00Z' },
    { id: 'b', campaign_id: 'c-1', status: 'qualified', score: 70, created_at: '2026-11-28T00:00:00Z' },
    { id: 'c', campaign_id: 'c-2', status: 'qualified', score: 80, created_at: '2026-11-29T00:00:00Z' },
  ];
  assert.deepEqual(applyLeadFilters(leads, { campaignId: 'c-1' }).map((l) => l.id), ['a', 'b']);
  assert.deepEqual(applyLeadFilters(leads, { status: 'qualified', scoreMin: 75 }).map((l) => l.id), ['c']);
  assert.deepEqual(applyLeadFilters(leads, { from: '2026-11-28', to: '2026-11-28T23:59:59Z' }).map((l) => l.id), ['b']);
});

// ===========================================================================
// CSV
// ===========================================================================

test('csv: escaping handles commas, quotes and newlines', () => {
  assert.equal(csvEscape('a,b'), '"a,b"');
  assert.equal(csvEscape('say "hi"'), '"say ""hi"""');
  assert.equal(csvEscape('line1\nline2'), '"line1\nline2"');
  assert.equal(csvEscape('plain'), 'plain');
  assert.equal(csvEscape(null), '');
});

test('csv: buildLeadsCsv produces a header plus one row per lead', () => {
  const csv = buildLeadsCsv([
    { id: 'OW-1', created_at: '2026-11-29', campaign_id: 'c-1', status: 'new, urgent', score: 42, assigned_to: null, follow_up_at: '' },
  ]);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].includes('المرجع'));
  assert.ok(lines[1].includes('"new, urgent"'));
  assert.ok(lines[1].startsWith('OW-1,'));
});

// ===========================================================================
// Roles matrix
// ===========================================================================

test('roles: owner can do everything, analyst cannot manage campaigns or change leads', () => {
  for (const cap of ['manage_users', 'campaigns_manage', 'page_form_builder', 'crm_view', 'crm_change', 'assign_followups', 'export_csv', 'spend_entry', 'analytics', 'audit_log']) {
    assert.equal(can('owner', cap), true, `owner ${cap}`);
  }
  assert.equal(can('analyst', 'campaigns_manage'), false);
  assert.equal(can('analyst', 'crm_change'), false);
  assert.equal(can('analyst', 'export_csv'), true);
  assert.equal(can('analyst', 'analytics'), true);
});

test('roles: own-scoped capabilities need context (fail closed without it)', () => {
  assert.equal(can('sales_agent', 'crm_change'), false);
  assert.equal(can('sales_agent', 'crm_change', { isOwn: true }), true);
  assert.equal(can('sales_agent', 'crm_change', { isOwn: false }), false);
  assert.equal(can('media_buyer', 'campaigns_manage'), false);
  assert.equal(can('media_buyer', 'campaigns_manage', { isOwn: true }), true);
  assert.equal(can('media_buyer', 'export_csv'), false);
  assert.equal(can('media_buyer', 'spend_entry'), true);
  assert.equal(can('sales_manager', 'page_form_builder'), false);
  assert.equal(can('sales_manager', 'campaigns_manage'), true);
  assert.equal(can('administrator', 'manage_users'), false);
  assert.equal(can('administrator', 'campaigns_manage'), true);
});

test('roles: requireRole rejects unauthenticated (401) and wrong role (403), allows the right role', async () => {
  const store = createFakeStore();
  store.caller = null;
  await assert.rejects(requireRole(makeReq({ caller: null }), store, ['owner']), (e) => e.status === 401);
  store.caller = { id: 'u-agent', role: 'sales_agent' };
  await assert.rejects(requireRole(makeReq({ caller: null }), store, ['owner', 'administrator']), (e) => e.status === 403);
  const caller = await requireRole(makeReq({ caller: null }), store, ['sales_agent']);
  assert.equal(caller.role, 'sales_agent');
});

test('roles: legacy ADMIN_TOKEN session counts as Owner (transitional mapping)', async () => {
  const previous = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = 'a'.repeat(32);
  try {
    // Store without getCaller: resolveCaller falls through to authorized(),
    // which accepts the raw token in the cookie (deprecated path).
    const store = { sessionStore: null };
    const req = { headers: { cookie: `owf_admin_session=${'a'.repeat(32)}` } };
    const caller = await resolveCaller(req, store);
    assert.equal(caller.role, 'owner');
    assert.equal(caller.transitional, true);
  } finally {
    if (previous === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = previous;
  }
});

// ===========================================================================
// Duplicate detection
// ===========================================================================

test('duplicates: same phone_hash in the same campaign is flagged; different phone is not', async () => {
  const store = createFakeStore();
  store.seedLead({ id: 'lead-1', campaign_id: 'c-1', phone_hash: 'hash-aaa' });
  store.seedLead({ id: 'lead-2', campaign_id: 'c-1', phone_hash: 'hash-bbb' });
  const dup = await findDuplicates(store, { phoneHash: 'hash-aaa', campaignId: 'c-1', excludeLeadId: 'lead-2' });
  assert.equal(dup.isDuplicate, true);
  assert.deepEqual(dup.sameCampaign.map((l) => l.id), ['lead-1']);
  const clean = await findDuplicates(store, { phoneHash: 'hash-zzz', campaignId: 'c-1', excludeLeadId: 'lead-2' });
  assert.equal(clean.isDuplicate, false);
  assert.equal(clean.sameCampaign.length, 0);
});

test('duplicates: same customer in another campaign is surfaced cross-campaign, not as a duplicate', async () => {
  const store = createFakeStore();
  store.seedLead({ id: 'lead-1', campaign_id: 'c-1', phone_hash: 'hash-aaa' });
  store.seedLead({ id: 'lead-2', campaign_id: 'c-2', phone_hash: 'hash-aaa' });
  const result = await findDuplicates(store, { phoneHash: 'hash-aaa', campaignId: 'c-2', excludeLeadId: 'lead-2' });
  assert.equal(result.isDuplicate, false);
  assert.equal(result.sameCampaign.length, 0);
  assert.deepEqual(result.crossCampaign.map((l) => l.id), ['lead-1']);
});

// ===========================================================================
// Bulk validation + handlers
// ===========================================================================

test('bulk: validation rejects empty ids, >100 ids and invalid status', () => {
  assert.ok(validateBulkAction({ ids: [], action: { status: 'qualified' } }).error);
  assert.ok(validateBulkAction({ ids: Array.from({ length: 101 }, (_, i) => `x${i}`), action: { status: 'qualified' } }).error);
  assert.ok(validateBulkAction({ ids: ['a'], action: { status: 'bogus' } }).error);
  assert.ok(validateBulkAction({ ids: ['a'], action: {} }).error);
  assert.equal(validateBulkAction({ ids: ['a', 'b'], action: { status: 'contacted' } }).action.status, 'contacted');
});

test('leads list: paginated, metadata-only — no decrypted answers in bulk', async () => {
  const store = createFakeStore();
  for (let i = 0; i < 25; i++) {
    store.seedLead({ campaign_id: 'c-1', status: i < 5 ? 'qualified' : 'new', score: i, answers: { name: 'Secret Name', phone: '01000000000' } });
  }
  const handler = createLeadsHandler(store);
  const { parsed, status } = await call(handler, makeReq({ url: '/api/admin/leads?page=2&per_page=10' }));
  assert.equal(status, 200);
  assert.equal(parsed.leads.length, 10);
  assert.equal(parsed.pagination.total, 25);
  assert.equal(parsed.pagination.total_pages, 3);
  assert.equal(parsed.pagination.page, 2);
  for (const lead of parsed.leads) {
    assert.equal(lead.answers, undefined);
    assert.ok(!('phone' in lead));
  }
  const filtered = await call(handler, makeReq({ url: '/api/admin/leads?status=qualified' }));
  assert.equal(filtered.parsed.pagination.total, 5);
});

test('leads detail: decrypts ONE lead and surfaces cross-campaign applications', async () => {
  const store = createFakeStore();
  const campaign = await store.createCampaign({ slug: 'c-one', name: 'حملة 1' });
  const other = await store.createCampaign({ slug: 'c-two', name: 'حملة 2' });
  store.seedLead({ id: 'lead-1', campaign_id: campaign.id, phone_hash: 'hash-aaa', answers: { name: 'أحمد', phone: '01012345678' } });
  store.seedLead({ id: 'lead-2', campaign_id: other.id, phone_hash: 'hash-aaa', answers: { name: 'أحمد', phone: '01012345678' } });
  const handler = createLeadsHandler(store);
  const { parsed, status } = await call(handler, makeReq({ url: `/api/admin/leads/lead-1` }));
  assert.equal(status, 200);
  assert.equal(parsed.lead.answers.name, 'أحمد');
  assert.equal(parsed.alsoAppliedVia.length, 1);
  assert.equal(parsed.alsoAppliedVia[0].campaignId, other.id);
  assert.equal(parsed.alsoAppliedVia[0].campaignName, 'حملة 2');
  assert.equal(parsed.duplicates.isDuplicate, false);
});

test('leads bulk: applies status to the listed ids and writes an audit row', async () => {
  const store = createFakeStore();
  store.seedLead({ id: 'lead-1', status: 'new' });
  store.seedLead({ id: 'lead-2', status: 'new' });
  const handler = createLeadsHandler(store);
  const { parsed, status } = await call(handler, makeReq({
    method: 'POST', url: '/api/admin/leads/bulk',
    body: { ids: ['lead-1', 'lead-2', 'missing'], action: { status: 'contacted' } },
  }));
  assert.equal(status, 200);
  assert.deepEqual(parsed.updated, ['lead-1', 'lead-2']);
  assert.equal(parsed.failed.length, 1);
  assert.equal(store.leads.find((l) => l.id === 'lead-1').status, 'contacted');
  assert.ok(store.auditLog.some((a) => a.action === 'leads_bulk_action'));
  assert.ok(store.events.some((e) => e.type === 'status_change'));
});

test('leads patch: rejects an invalid status and enforces sales-agent ownership', async () => {
  const store = createFakeStore();
  store.seedLead({ id: 'lead-1', status: 'new', assigned_to: 'u-other' });
  const handler = createLeadsHandler(store);
  const bad = await call(handler, makeReq({ method: 'PATCH', url: '/api/admin/leads/lead-1', body: { status: 'bogus' } }));
  assert.equal(bad.status, 400);
  const denied = await call(handler, makeReq({
    method: 'PATCH', url: '/api/admin/leads/lead-1', body: { status: 'contacted' },
    caller: { id: 'u-agent', role: 'sales_agent' },
  }));
  assert.equal(denied.status, 403);
  const ok = await call(handler, makeReq({
    method: 'PATCH', url: '/api/admin/leads/lead-1',
    body: { status: 'contacted', follow_up_at: '2026-12-01T10:00:00Z' },
  }));
  assert.equal(ok.status, 200);
  assert.equal(ok.parsed.lead.status, 'contacted');
});

test('leads export: returns CSV and writes an audit row', async () => {
  const store = createFakeStore();
  store.seedLead({ id: 'lead-1', campaign_id: 'c-1', status: 'new', score: 5 });
  const handler = createLeadsHandler(store);
  const { res, status } = await call(handler, makeReq({ url: '/api/admin/leads/export.csv' }));
  assert.equal(status, 200);
  assert.match(res.headers['content-type'], /text\/csv/);
  assert.ok(res.body.includes('lead-1'));
  assert.ok(store.auditLog.some((a) => a.action === 'leads_exported'));
});

test('leads notes/tags: note validation and tag flow write events', async () => {
  const store = createFakeStore();
  store.seedLead({ id: 'lead-1', status: 'new' });
  const handler = createLeadsHandler(store);
  const empty = await call(handler, makeReq({ method: 'POST', url: '/api/admin/leads/lead-1/notes', body: { body: '   ' } }));
  assert.equal(empty.status, 400);
  const noted = await call(handler, makeReq({ method: 'POST', url: '/api/admin/leads/lead-1/notes', body: { body: 'اتصلنا بالعميل' } }));
  assert.equal(noted.status, 201);
  const tagged = await call(handler, makeReq({ method: 'POST', url: '/api/admin/leads/lead-1/tags', body: { tag: 'متابعة' } }));
  assert.equal(tagged.status, 200);
  assert.deepEqual(await store.listLeadTags('lead-1'), ['متابعة']);
  assert.ok(store.events.some((e) => e.type === 'note_added'));
  assert.ok(store.events.some((e) => e.type === 'tag_added'));
});

// ===========================================================================
// Campaigns + builders
// ===========================================================================

test('campaigns: create, duplicate copies page+form to a new draft with a new slug, publish flow', async () => {
  const store = createFakeStore();
  const handler = createCampaignsHandler(store);
  const created = await call(handler, makeReq({
    method: 'POST', url: '/api/admin/campaigns',
    body: {
      name: 'حملة التمويل', slug: 'finance-1',
      landingPage: { content: { headline: 'عنوان' } },
      formSchema: { name: 'form', fields: [{ key: 'name', type: 'text', label: 'الاسم', required: true }], steps: [] },
    },
  }));
  assert.equal(created.status, 201);
  const campaign = created.parsed.campaign;
  assert.equal(campaign.status, 'draft');

  const badPublish = await call(handler, makeReq({ method: 'POST', url: `/api/admin/campaigns/${campaign.id}/archive` }));
  assert.equal(badPublish.status, 200); // archive from draft is allowed
  const archived = await call(handler, makeReq({ method: 'POST', url: `/api/admin/campaigns/${campaign.id}/publish` }));
  assert.equal(archived.status, 400); // cannot publish an archived campaign

  const second = await call(handler, makeReq({ method: 'POST', url: '/api/admin/campaigns', body: { name: 'حملة 2', slug: 'finance-2' } }));
  const c2 = second.parsed.campaign;
  const published = await call(handler, makeReq({ method: 'POST', url: `/api/admin/campaigns/${c2.id}/publish` }));
  assert.equal(published.status, 200);
  assert.equal(published.parsed.campaign.status, 'published');
  const paused = await call(handler, makeReq({ method: 'POST', url: `/api/admin/campaigns/${c2.id}/pause` }));
  assert.equal(paused.parsed.campaign.status, 'paused');

  const dup = await call(handler, makeReq({ method: 'POST', url: `/api/admin/campaigns/${c2.id}/duplicate`, body: {} }));
  assert.equal(dup.status, 201);
  assert.notEqual(dup.parsed.campaign.slug, c2.slug);
  assert.equal(dup.parsed.campaign.status, 'draft');
  assert.ok(store.auditLog.some((a) => a.action === 'campaign_duplicated'));
});

test('campaigns: sales_agent cannot create a campaign (403)', async () => {
  const store = createFakeStore();
  const handler = createCampaignsHandler(store);
  const { status } = await call(handler, makeReq({
    method: 'POST', url: '/api/admin/campaigns', body: { name: 'x', slug: 'x-1' },
    caller: { id: 'u-agent', role: 'sales_agent' },
  }));
  assert.equal(status, 403);
});

test('page builder: PATCH saves a new version; rollback restores the old content as a new version', async () => {
  const store = createFakeStore();
  const campaign = await store.createCampaign({ slug: 'p-1', name: 'حملة' });
  const handler = createCampaignPageHandler(store);
  const saved = await call(handler, makeReq({
    method: 'PATCH', url: `/api/admin/campaigns/${campaign.id}/page`,
    body: { content: { headline: 'عنوان جديد', benefits: ['ميزة 1'] } },
  }));
  assert.equal(saved.status, 200);
  assert.equal(saved.parsed.page.version, 1); // first page created as v1
  const saved2 = await call(handler, makeReq({
    method: 'PATCH', url: `/api/admin/campaigns/${campaign.id}/page`,
    body: { content: { headline: 'عنوان أحدث' } },
  }));
  assert.equal(saved2.parsed.page.version, 2);
  const rolled = await call(handler, makeReq({
    method: 'POST', url: `/api/admin/campaigns/${campaign.id}/page/versions/1/rollback`, body: {},
  }));
  assert.equal(rolled.status, 200);
  assert.equal(rolled.parsed.page.version, 3);
  assert.equal(rolled.parsed.page.content.headline, 'عنوان جديد'); // v1 content restored as a NEW version
  const versions = await call(handler, makeReq({ method: 'GET', url: `/api/admin/campaigns/${campaign.id}/page` }));
  assert.equal(versions.parsed.versions.length, 3);
  const bad = await call(handler, makeReq({
    method: 'PATCH', url: `/api/admin/campaigns/${campaign.id}/page`,
    body: { content: { unknownField: 'x' } },
  }));
  assert.equal(bad.status, 400);
});

test('page builder: POST publish publishes the latest version and writes an audit row; 404 without a page', async () => {
  const store = createFakeStore();
  const campaign = await store.createCampaign({ slug: 'p-2', name: 'حملة' });
  const handler = createCampaignPageHandler(store);
  const noPage = await call(handler, makeReq({ method: 'POST', url: `/api/admin/campaigns/${campaign.id}/page/publish`, body: {} }));
  assert.equal(noPage.status, 404);
  await call(handler, makeReq({
    method: 'PATCH', url: `/api/admin/campaigns/${campaign.id}/page`,
    body: { content: { headline: 'عنوان' } },
  }));
  const published = await call(handler, makeReq({ method: 'POST', url: `/api/admin/campaigns/${campaign.id}/page/publish`, body: {} }));
  assert.equal(published.status, 200);
  assert.equal(published.parsed.page.status, 'published');
  assert.ok(store.auditLog.some((a) => a.action === 'landing_page_published'));
  const forbidden = await call(handler, makeReq({
    method: 'POST', url: `/api/admin/campaigns/${campaign.id}/page/publish`, body: {},
    caller: { id: 'u-agent', role: 'sales_agent' },
  }));
  assert.equal(forbidden.status, 403);
});

test('form builder: PATCH validates fields; the original template applies server-side', async () => {
  const store = createFakeStore();
  const campaign = await store.createCampaign({ slug: 'f-1', name: 'حملة' });
  const handler = createCampaignFormHandler(store);
  const bad = await call(handler, makeReq({
    method: 'PATCH', url: `/api/admin/campaigns/${campaign.id}/form`,
    body: { fields: [{ key: 'x', type: 'teleport', label: '؟' }] },
  }));
  assert.equal(bad.status, 400);
  const applied = await call(handler, makeReq({
    method: 'PATCH', url: `/api/admin/campaigns/${campaign.id}/form`,
    body: { template: 'original' },
  }));
  assert.equal(applied.status, 200);
  assert.deepEqual(applied.parsed.schema.fields, ORIGINAL_FORM_TEMPLATE.fields);
  assert.ok(applied.parsed.schema.fields.some((f) => f.key === 'phone' && f.type === 'phone'));
  const custom = await call(handler, makeReq({
    method: 'PATCH', url: `/api/admin/campaigns/${campaign.id}/form`,
    body: { fields: [{ key: 'name', type: 'text', label: 'الاسم', required: true, showIf: { field: 'workType', equals: 'employee' } }] },
  }));
  assert.equal(custom.status, 200);
  const rolled = await call(handler, makeReq({
    method: 'POST', url: `/api/admin/campaigns/${campaign.id}/form/versions/1/rollback`, body: {},
  }));
  assert.equal(rolled.status, 200);
});

// ===========================================================================
// Privacy settings
// ===========================================================================

test('privacy settings: GET returns a draft with a missing-info checklist; PATCH never approves', async () => {
  const store = createFakeStore();
  const handler = createSettingsHandler(store);
  const got = await call(handler, makeReq({ url: '/api/admin/settings/privacy' }));
  assert.equal(got.status, 200);
  assert.equal(got.parsed.draft.status, 'draft');
  assert.equal(got.parsed.draft.approved, false);
  assert.equal(got.parsed.published, false);
  assert.ok(got.parsed.checklist.missing.length > 0);
  assert.equal(got.parsed.checklist.complete, false);

  const saved = await call(handler, makeReq({
    method: 'PATCH', url: '/api/admin/settings/privacy',
    body: { policyText: 'نص تجريبي طويل بما يكفي ليُحتسب موجودًا في القائمة فقط.', contactDetails: 'info@example.com', retentionPeriod: 'سنتان' },
  }));
  assert.equal(saved.status, 200);
  assert.equal(saved.parsed.draft.approved, false);
  assert.equal(saved.parsed.draft.status, 'draft');
  assert.ok(!saved.parsed.checklist.missing.includes('policy_text'));
  assert.ok(saved.parsed.checklist.missing.includes('financing_claims'));
  assert.ok(store.auditLog.some((a) => a.action === 'privacy_policy_draft_saved'));
});

test('privacy checklist: flags each missing legal item independently', () => {
  const empty = privacyChecklist({});
  assert.equal(empty.missing.length, 5);
  const full = privacyChecklist({
    policyText: 'x'.repeat(60), financingClaimsApproved: true,
    licensingDisclosure: 'مرخص', contactDetails: 'هاتف', retentionPeriod: 'سنة',
  });
  assert.equal(full.complete, true);
  assert.equal(full.missing.length, 0);
  assert.ok(LEAD_STATUSES.includes('documents_pending'));
  assert.equal(LEAD_STATUSES.length, 11);
});


test('director sessions only allow inbox access and single status changes', async () => {
  const { randomBytes, scryptSync } = await import('node:crypto');
  const { loginRole, memorySessionStore, createAdminSession, revokeAdminSession, authorized } = await import('./lib/server-api.js');
  const salt = randomBytes(16);
  const secret = randomBytes(20).toString('hex');
  const old = process.env.DIRECTOR_LOGIN_HASH;
  try {
    process.env.DIRECTOR_LOGIN_HASH = 'scrypt-v1:' + salt.toString('base64') + ':' + scryptSync(secret, salt, 32).toString('base64');
    const store = createFakeStore();
    store.sessionStore = memorySessionStore();
    const role = await loginRole(secret);
    assert.equal(role, 'director');
    assert.equal(await loginRole(secret + 'x'), null);
    const { id } = await createAdminSession(store.sessionStore, 60, role);
    const req = (url, method = 'GET', body, session = id) => makeReq({
      caller: null, url: '/api/admin/' + url, method, body, headers: { cookie: 'owf_admin_session=' + session }
    });
    assert.equal(await authorized(req(''), store.sessionStore), false);
    assert.equal(await resolveCaller(req('', 'GET', null, id.split('.')[1]), store), null);
    const leads = createLeadsHandler(store);
    const campaigns = createCampaignsHandler(store);
    const lead = store.seedLead({ answers: {name:'Test'} });
    const path = 'leads/' + lead.id;
    assert.equal((await call(campaigns, req('campaigns'))).parsed.role, 'director');
    assert.equal((await call(campaigns, req('campaigns', 'POST', {}))).status, 403);
    assert.equal((await call(leads, req(path))).status, 200);
    assert.equal((await call(leads, req('leads/export.csv'))).status, 403);
    assert.equal((await call(leads, req('leads/bulk', 'POST', {}))).status, 403);
    assert.equal((await call(leads, req(path, 'PATCH', {status:'qualified', assigned_to:'x'}))).status, 403);
    assert.equal((await call(leads, req(path, 'PATCH', {status:'qualified'}))).status, 200);
    const hash = process.env.DIRECTOR_LOGIN_HASH;
    delete process.env.DIRECTOR_LOGIN_HASH;
    assert.equal(await resolveCaller(req(''), store), null);
    process.env.DIRECTOR_LOGIN_HASH = hash;
    await revokeAdminSession(store.sessionStore, id);
    assert.equal((await call(leads, req(path))).status, 401);
  } finally {
    if (old === undefined) delete process.env.DIRECTOR_LOGIN_HASH;
    else process.env.DIRECTOR_LOGIN_HASH = old;
  }
});

test('contact stays visible before or after a decision for both dashboard logins', async () => {
  for (const role of ['director','owner']) {
    const store = createFakeStore();
    const handler = createLeadsHandler(store);
    for (const decisionFirst of [true,false]) {
      const lead = store.seedLead({});
      const request = async body => {
        const response = await call(handler, makeReq({url:'/api/admin/leads/'+lead.id, caller:{id:role,role}, method:body?'PATCH':'GET', body}));
        assert.equal(response.status, 200);
        return response.parsed.lead;
      };
      assert.equal((await request()).contacted, false);
      if (decisionFirst) await request({status:'approved'});
      assert.equal((await request({contacted:true})).status, decisionFirst ? 'approved' : 'contacted');
      await request({status:'rejected'});
      assert.equal((await request()).contacted, true);
      assert.equal((await request()).status, 'rejected');
    }
  }
});
