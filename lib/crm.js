import { authorized, validDirectorSession, decrypt, json, readJson, supabase, rateLimited } from './server-api.js';
import { createSupabaseStore } from './store.js';
import { phoneLookupHash } from './phone-lookup.js';

// lib/crm.js — CRM shared logic for the Phase 3 admin hub.
// See docs/SCHEMA_CONTRACT.md (roles matrix, admin API, scoring model).
//
// STORE INJECTION: lib/store.js (Phase 2) does NOT exist in this worktree
// yet, so every admin handler accepts an INJECTED store object implementing
// the SCHEMA_CONTRACT store interface (constructor/parameter injection) and
// defaults to the Supabase-REST-backed adapter below
// (createSupabaseStoreAdapter), built on the existing lib/server-api.js
// supabase() helper. Tests inject a fake in-memory store. The coordinator
// wires the real lib/store.js at integration time.
//
// TRANSITIONAL ROLE MAPPING (documented, not silent): until the Supabase
// Auth cutover, there is no JWT and no profiles table. A caller authenticated
// via the legacy ADMIN_TOKEN / admin session is treated as role "owner" —
// the legacy token was always owner-equivalent. This mapping is explicit
// here (see resolveCaller) and in every handler that uses requireRole; it
// must be removed when Supabase Auth lands, and it must never be used to
// grant a narrower role silently: legacy callers are Owner or nothing.

// ---------------------------------------------------------------- roles ---

export const ROLES = [
  'owner',
  'administrator',
  'media_buyer',
  'sales_manager',
  'sales_agent',
  'analyst',
];

export const LEAD_STATUSES = [
  'new',
  'pending_review',
  'contacted',
  'no_answer',
  'interested',
  'qualified',
  'not_qualified',
  'documents_pending',
  'approved',
  'rejected',
  'converted',
];

export const LEAD_STATUS_LABELS = {
  new: 'جديد',
  pending_review: 'قيد المراجعة',
  contacted: 'تم التواصل',
  no_answer: 'لا يرد',
  interested: 'مهتم',
  qualified: 'مؤهل',
  not_qualified: 'غير مؤهل',
  documents_pending: 'بانتظار المستندات',
  approved: 'مقبول',
  rejected: 'مرفوض',
  converted: 'تم التحويل',
};

export const CAMPAIGN_STATUSES = ['draft', 'published', 'paused', 'archived'];

// Capability matrix — docs/SCHEMA_CONTRACT.md "Roles matrix (least privilege)".
// Values: true = allowed, 'own' = only the caller's own records/campaigns,
// 'campaign' = only leads of the caller's campaigns, 'team' = only the
// caller's team, 'read' = read-only, false = denied.
export const ROLE_CAPABILITIES = {
  director: { crm_view: true, crm_change: true },
  owner: {
    manage_users: true, campaigns_manage: true, page_form_builder: true,
    crm_view: true, crm_change: true, assign_followups: true,
    export_csv: true, spend_entry: true, analytics: true, audit_log: true,
  },
  administrator: {
    manage_users: false, campaigns_manage: true, page_form_builder: true,
    crm_view: true, crm_change: true, assign_followups: true,
    export_csv: true, spend_entry: true, analytics: true, audit_log: true,
  },
  media_buyer: {
    manage_users: false, campaigns_manage: 'own', page_form_builder: 'own',
    crm_view: 'campaign', crm_change: false, assign_followups: false,
    export_csv: false, spend_entry: true, analytics: true, audit_log: false,
  },
  sales_manager: {
    manage_users: false, campaigns_manage: true, page_form_builder: false,
    crm_view: 'team', crm_change: true, assign_followups: true,
    export_csv: true, spend_entry: false, analytics: true, audit_log: false,
  },
  sales_agent: {
    manage_users: false, campaigns_manage: false, page_form_builder: false,
    crm_view: 'own', crm_change: 'own', assign_followups: 'own',
    export_csv: false, spend_entry: false, analytics: 'own', audit_log: false,
  },
  analyst: {
    manage_users: false, campaigns_manage: false, page_form_builder: false,
    crm_view: 'read', crm_change: false, assign_followups: false,
    export_csv: true, spend_entry: false, analytics: true, audit_log: 'read',
  },
};

// can(role, capability, context)
// context for scoped capabilities: { isOwn, isOwnCampaign, isTeamMember }.
// A scoped ('own'/'campaign'/'team') capability is allowed only when the
// matching context flag is true; without context it is denied (fail closed).
export function can(role, capability, context = {}) {
  const entry = ROLE_CAPABILITIES[role]?.[capability];
  if (entry === true || entry === 'read') return true;
  if (entry === 'own') return context.isOwn === true;
  if (entry === 'campaign') return context.isOwnCampaign === true;
  if (entry === 'team') return context.isTeamMember === true;
  return false;
}

// ------------------------------------------------------- caller / roles ---

// Resolve the caller for a request.
//  1. opts.caller (explicit injection — tests and the future Auth layer).
//  2. store.getCaller(req) when the injected store provides it (the
//     lib/store.js integration point for Supabase Auth JWT roles).
//  3. TRANSITIONAL: legacy ADMIN_TOKEN/session auth via authorized().
//     The legacy token was always owner-equivalent, so a legacy caller is
//     mapped to role "owner" — explicitly, here and nowhere else. When
//     Supabase Auth lands, step 3 is removed and step 2 becomes the only
//     source of roles.
export async function resolveCaller(req, store, opts = {}) {
  if (opts.caller) return { ...opts.caller, transitional: false };
  if (store && typeof store.getCaller === 'function') {
    const caller = await store.getCaller(req);
    if (caller) return { ...caller, transitional: false };
  }
  if (await validDirectorSession(req, store?.sessionStore)) return { id: 'director', role: 'director', transitional: true };
  const legacy = await authorized(req, store?.sessionStore || null);
  if (legacy) return { id: 'legacy-admin', role: 'owner', transitional: true };
  return null;
}

// requireRole(req, store, roles, opts) — returns the caller or throws an
// error with .status (401 unauthenticated / 403 forbidden) for the handler
// to turn into { error } JSON. `roles` is a list of allowed role names.
export async function requireRole(req, store, roles, opts = {}) {
  const caller = await resolveCaller(req, store, opts);
  if (!caller) {
    throw Object.assign(new Error('انتهت جلسة الدخول. اكتب الرمز مرة تانية.'), { status: 401 });
  }
  if (!roles.includes(caller.role)) {
    throw Object.assign(new Error('ليس لديك صلاحية تنفيذ هذا الإجراء.'), { status: 403 });
  }
  return caller;
}

// guard(req, res, store, roles, opts) — requireRole for handlers: returns
// the caller, or sends the { error } JSON response and returns null.
export async function guard(req, res, store, roles, opts = {}) {
  try {
    const caller=await requireRole(req, store, roles, opts);
    if (store.limitAdmin && await store.limitAdmin(req)) {json(res,429,{error:'طلبات كثيرة. حاول بعد دقيقة.'});return null;}
    return caller;
  } catch (error) {
    json(res, error.status || 401, { error: error.message });
    return null;
  }
}

// ------------------------------------------------------------ pagination ---

export function parsePagination(query = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  let perPage = Number.parseInt(query.per_page, 10);
  if (!Number.isFinite(perPage) || perPage < 1) perPage = 20;
  perPage = Math.min(100, perPage);
  return { page, perPage, offset: (page - 1) * perPage };
}

export function paginate(total, page, perPage) {
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  return {
    page,
    per_page: perPage,
    total,
    total_pages: totalPages,
    has_next: page < totalPages,
    has_prev: page > 1,
  };
}

// Metadata-only lead filters (never answer content — see ARCHITECTURE.md).
// Unknown/invalid values are dropped, never passed to the store.
export function parseLeadFilters(query = {}) {
  const filters = {};
  if (typeof query.campaign === 'string' && query.campaign) filters.campaignId = query.campaign;
  if (LEAD_STATUSES.includes(query.status)) filters.status = query.status;
  if (typeof query.assignee === 'string' && query.assignee) filters.assignedTo = query.assignee;
  const scoreMin = Number(query.score_min);
  if (Number.isFinite(scoreMin)) filters.scoreMin = scoreMin;
  if (typeof query.from === 'string' && query.from && !Number.isNaN(Date.parse(query.from))) filters.from = query.from;
  if (typeof query.to === 'string' && query.to && !Number.isNaN(Date.parse(query.to))) filters.to = query.to;
  if (typeof query.phone_hash === 'string' && query.phone_hash) filters.phoneHash = query.phone_hash;
  return filters;
}

export function applyLeadFilters(leads, filters = {}) {
  return (leads || []).filter((lead) => {
    if (filters.campaignIds && !(filters.campaignIds.includes(lead.campaign_id) || filters.campaignIds.includes(lead.campaignId))) return false;
    if (filters.campaignId && lead.campaign_id !== filters.campaignId && lead.campaignId !== filters.campaignId) return false;
    if (filters.status && lead.status !== filters.status) return false;
    if (filters.assignedTo && lead.assigned_to !== filters.assignedTo && lead.assignedTo !== filters.assignedTo) return false;
    if (filters.scoreMin !== undefined && (lead.score ?? 0) < filters.scoreMin) return false;
    if (filters.from && new Date(lead.created_at || lead.createdAt) < new Date(filters.from)) return false;
    if (filters.to && new Date(lead.created_at || lead.createdAt) > new Date(filters.to)) return false;
    if (filters.phoneHash && lead.phone_hash !== filters.phoneHash && lead.phoneHash !== filters.phoneHash) return false;
    return true;
  });
}

// ------------------------------------------------------------------ CSV ---

export function csvEscape(value) {
  let text = value === undefined || value === null ? '' : String(value);
  if (/^[\s\uFEFF]*[=+@-]/.test(text)) text = "'" + text;
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export const LEAD_CSV_COLUMNS = [
  ['id', 'المرجع'],
  ['created_at', 'تاريخ الطلب'],
  ['campaign_id', 'الحملة'],
  ['status', 'الحالة'],
  ['score', 'النقاط'],
  ['assigned_to', 'المسؤول'],
  ['follow_up_at', 'موعد المتابعة'],
];

export function buildLeadsCsv(leads, columns = LEAD_CSV_COLUMNS) {
  const header = columns.map(([, label]) => csvEscape(label)).join(',');
  const rows = (leads || []).map((lead) =>
    columns.map(([key]) => csvEscape(lead[key] ?? lead[camel(key)] ?? '')).join(','),
  );
  return [header, ...rows].join('\r\n') + '\r\n';
}

function camel(snake) {
  return snake.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

// ---------------------------------------------------------------- leads ---

// List-safe lead view: metadata + list-safe fields ONLY. Applicant answers
// are never included in bulk responses; the detail endpoint decrypts ONE
// lead at a time.
export function listSafeLead(lead) {
  if (!lead) return null;
  return {
    id: lead.id,
    created_at: lead.created_at || lead.createdAt || null,
    campaign_id: lead.campaign_id || lead.campaignId || null,
    status: lead.status || 'new',
    score: lead.score ?? 0,
    score_band:
      (lead.score ?? 0) >= 60 ? 'high' : (lead.score ?? 0) >= 30 ? 'medium' : 'low',
    assigned_to: lead.assigned_to || lead.assignedTo || null,
    follow_up_at: lead.follow_up_at || lead.followUpAt || null,
    phone_hash: lead.phone_hash || lead.phoneHash || null,
    duplicate: Boolean(lead.duplicate),
    form_schema_version: lead.form_schema_version ?? lead.formSchemaVersion ?? null,
    // Permitted advertising attribution (UTM/fbclid/referrer) is metadata,
    // not applicant answers — staff need it to see where a lead came from.
    attribution: lead.attribution || {},
  };
}

// Repayment-commitment marker, derived ONLY from the customer's own form
// answer (creditHistory). It is a display aid for staff triage — never an
// automated lending decision. Canonical values: regular / sometimes_late /
// currently_late / unknown; Arabic labels and loose variants are accepted
// because campaign forms may store labels instead of keys.
export function repaymentMarker(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return { key: 'unknown', label: 'سجل السداد غير مذكور', tone: 'unknown' };
  if (raw === 'regular' || raw.includes('ملتزم') && !raw.includes('غير')) {
    return { key: 'regular', label: 'ملتزم بالسداد', tone: 'good' };
  }
  if (raw === 'sometimes_late' || raw.includes('أحيان') || raw.includes('احيان')) {
    return { key: 'sometimes_late', label: 'تأخير أحيانًا', tone: 'warn' };
  }
  if (raw === 'currently_late' || raw.includes('تأخير حالي') || raw.includes('غير ملتزم') || raw === 'late') {
    return { key: 'currently_late', label: 'عنده تأخير حالي', tone: 'bad' };
  }
  return { key: 'unknown', label: 'سجل السداد غير معروف', tone: 'unknown' };
}

// Owner/admin-only list summary fields (name/phone/marker). Only attached
// when the caller explicitly requests summary=1 — the default list stays
// metadata-only.
export function leadSummaryFields(answers = {}) {
  const marker = repaymentMarker(answers.creditHistory ?? answers.creditHistoryLabel);
  return {
    name: answers.name || null,
    phone: answers.phone || null,
    credit_history: answers.creditHistory || null,
    credit_history_label: answers.creditHistoryLabel || null,
    repayment: marker,
  };
}

// Counts for the CRM summary strip, over the currently filtered set.
export function summarizeLeads(rows = [], now = new Date()) {
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const summary = { total: rows.length, today: 0, regular: 0, late: 0, unknown: 0, by_status: {} };
  for (const row of rows) {
    const created = new Date(row.created_at || row.createdAt || 0);
    if (!Number.isNaN(created.getTime()) && created >= startOfDay) summary.today += 1;
    const key = row.repayment?.key || repaymentMarker(row.credit_history).key;
    if (key === 'regular') summary.regular += 1;
    else if (key === 'sometimes_late' || key === 'currently_late') summary.late += 1;
    else summary.unknown += 1;
    const status = row.status || 'new';
    summary.by_status[status] = (summary.by_status[status] || 0) + 1;
  }
  return summary;
}

export function validateLeadPatch(body = {}) {
  const patch = {};
  if (body.status !== undefined) {
    if (!LEAD_STATUSES.includes(body.status)) return { error: 'حالة الطلب غير صحيحة.' };
    patch.status = body.status;
  }
  if (body.assigned_to !== undefined || body.assignedTo !== undefined) {
    const value = body.assigned_to ?? body.assignedTo;
    if (value !== null && typeof value !== 'string') return { error: 'المسؤول غير صحيح.' };
    patch.assigned_to = value;
  }
  if (body.follow_up_at !== undefined || body.followUpAt !== undefined) {
    const value = body.follow_up_at ?? body.followUpAt;
    if (value !== null && (typeof value !== 'string' || Number.isNaN(Date.parse(value)))) {
      return { error: 'موعد المتابعة غير صحيح.' };
    }
    patch.follow_up_at = value;
  }
  if (Object.keys(patch).length === 0) return { error: 'لا يوجد أي تغيير لإرساله.' };
  return { patch };
}

export function validateBulkAction(body = {}) {
  if (!Array.isArray(body.ids) || body.ids.length === 0) {
    return { error: 'اختر طلبًا واحدًا على الأقل.' };
  }
  if (body.ids.length > 100) return { error: 'لا يمكن تنفيذ إجراء جماعي على أكثر من 100 طلب دفعة واحدة.' };
  if (body.ids.some((id) => typeof id !== 'string' || !id)) {
    return { error: 'قائمة الطلبات غير صحيحة.' };
  }
  const action = body.action || {};
  if (action.status !== undefined && !LEAD_STATUSES.includes(action.status)) {
    return { error: 'حالة الطلب غير صحيحة.' };
  }
  if (action.tag !== undefined && (typeof action.tag !== 'string' || !action.tag.trim() || action.tag.length > 50)) {
    return { error: 'الوسم غير صحيح.' };
  }
  if (
    action.assigned_to === undefined &&
    action.assignedTo === undefined &&
    action.status === undefined &&
    action.tag === undefined
  ) {
    return { error: 'اختر الإجراء الجماعي (حالة أو مسؤول أو وسم).' };
  }
  return {
    action: {
      ...(action.status !== undefined ? { status: action.status } : {}),
      ...(action.assigned_to !== undefined || action.assignedTo !== undefined
        ? { assigned_to: action.assigned_to ?? action.assignedTo }
        : {}),
      ...(action.tag !== undefined ? { tag: action.tag.trim() } : {}),
    },
  };
}

export function validateNote(body = {}) {
  const text = typeof body.body === 'string' ? body.body.trim() : '';
  if (!text) return { error: 'اكتب نص الملاحظة.' };
  if (text.length > 2000) return { error: 'الملاحظة طويلة جدًا (2000 حرف كحد أقصى).' };
  return { body: text };
}

export function validateTag(body = {}) {
  const tag = typeof body.tag === 'string' ? body.tag.trim() : typeof body.name === 'string' ? body.name.trim() : '';
  if (!tag || tag.length > 50 || !/^[\p{L}\p{N} _-]+$/u.test(tag)) {
    return { error: 'الوسم غير صحيح (حروف وأرقام ومسافات فقط، 50 حرفًا كحد أقصى).' };
  }
  return { tag };
}

// -------------------------------------------------------- duplicate check ---

export function computePhoneHash(rawPhone, secret) {
  return phoneLookupHash(rawPhone, secret);
}

// findDuplicates(store, { phoneHash, campaignId, excludeLeadId })
// Same phone_hash within the campaign => duplicate (flagged
// `duplicate_flagged` in lead_events); the same customer in another
// campaign is surfaced on the lead detail ("also applied via campaign X").
export async function findDuplicates(store, { phoneHash, campaignId, excludeLeadId } = {}) {
  if (!phoneHash || typeof store.findLeadsByPhoneHash !== 'function') {
    return { isDuplicate: false, sameCampaign: [], crossCampaign: [] };
  }
  const matches = (await store.findLeadsByPhoneHash(phoneHash)) || [];
  const others = matches.filter((lead) => lead.id !== excludeLeadId);
  const sameCampaign = others.filter(
    (lead) => (lead.campaign_id || lead.campaignId) === campaignId,
  );
  const crossCampaign = others.filter(
    (lead) => (lead.campaign_id || lead.campaignId) !== campaignId,
  );
  return { isDuplicate: sameCampaign.length > 0, sameCampaign, crossCampaign };
}

export async function flagDuplicate(store, leadId, actorId, payload = {}) {
  if (typeof store.addEvent === 'function') {
    await store.addEvent(leadId, 'duplicate_flagged', actorId, payload);
  }
}

// ------------------------------------------------------------ follow-ups ---

export function isFollowUpDue(lead, now = new Date()) {
  const at = lead.follow_up_at || lead.followUpAt;
  if (!at) return false;
  return new Date(at) <= now && lead.status !== 'converted' && lead.status !== 'rejected';
}

export function sortFollowUps(leads, now = new Date()) {
  return [...(leads || [])]
    .filter((lead) => lead.follow_up_at || lead.followUpAt)
    .sort((a, b) => new Date(a.follow_up_at || a.followUpAt) - new Date(b.follow_up_at || b.followUpAt));
}

// -------------------------------------------------------- routing utils ---

// Parse a request path into segments, e.g.
//   /api/admin/campaigns/<id>/publish  -> ['campaigns','<id>','publish']
// Handlers dispatch on these segments so the same module works whether the
// router is Vercel file routing or the local server (Phase 2 owns routing;
// server.mjs routing is NOT touched by Phase 3).
export function routeSegments(req) {
  const raw = req.url || '';
  const path = raw.split('?')[0].replace(/\/+$/, '');
  return path.split('/').filter(Boolean);
}

export function queryOf(req) {
  const query = Object.fromEntries(new URL(req.url || '/', 'http://localhost').searchParams);
  return { ...query, ...(req.query || {}) };
}

export async function readBody(req) {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') return req.body ? JSON.parse(req.body) : {};
    return req.body || {};
  }
  return readJson(req);
}

// Decrypt a single lead record (detail endpoint only — never in bulk).
// The store may return the encrypted blob ({encrypted}) or already-decrypted
// answers ({answers}); both shapes are accepted.
export function decryptLeadAnswers(record) {
  if (!record) return null;
  if (record.encrypted) return decrypt(record.encrypted);
  if (record.answers) return record.answers;
  return null;
}

// ------------------------------------------------- Supabase REST adapter ---
//
// Default store when no store is injected. Implements the SCHEMA_CONTRACT
// store interface over PostgREST via lib/server-api.js supabase(). The
// coordinator replaces this with lib/store.js (Phase 2) at integration time.
// NOTE: supabase() returns parsed JSON only (no response headers), so exact
// total counts are unavailable from PostgREST `Prefer: count=exact` here;
// listLeads therefore returns total=null when the page is full (more rows
// may exist) and the exact total when the page is partial. Handlers treat
// total=null as "at least this page".

function rowToLead(row) {
  if (!row) return null;
  return {
    id: row.id,
    created_at: row.created_at,
    campaign_id: row.campaign_id,
    status: row.status,
    phone_hash: row.phone_hash,
    assigned_to: row.assigned_to,
    follow_up_at: row.follow_up_at,
    score: row.score,
    score_reasons: row.score_reasons,
    attribution: row.attribution,
    form_schema_version: row.form_schema_version,
    encrypted: row.encrypted,
  };
}

function rowToCampaign(row) {
  if (!row) return null;
  return {
    id: row.id, slug: row.slug, name: row.name, objective: row.objective,
    platform: row.platform, status: row.status,
    landing_page_id: row.landing_page_id, form_schema_id: row.form_schema_id,
    offer: row.offer, tracking: row.tracking, created_by: row.created_by,
    created_at: row.created_at, updated_at: row.updated_at,
    published_at: row.published_at, archived_at: row.archived_at,
  };
}

export function createSupabaseStoreAdapter() {
  const audit = async (actor, action, entity, entityId, details = {}) => {
    await supabase('audit_log', {
      method: 'POST',
      headers: { prefer: 'return=minimal' },
      body: JSON.stringify({ actor: actor || null, action, entity, entity_id: entityId || null, details }),
    });
  };

  return {
    // --- campaigns ---
    async listCampaigns() {
      const rows = await supabase('campaigns?select=*&order=created_at.desc', { method: 'GET' });
      return (rows || []).map(rowToCampaign);
    },
    async getCampaignBySlug(slug) {
      const rows = await supabase(`campaigns?select=*&slug=eq.${encodeURIComponent(slug)}`, { method: 'GET' });
      return rowToCampaign(rows?.[0]);
    },
    async getCampaign(id) {
      const rows = await supabase(`campaigns?select=*&id=eq.${encodeURIComponent(id)}`, { method: 'GET' });
      return rowToCampaign(rows?.[0]);
    },
    async createCampaign(data) {
      const rows = await supabase('campaigns', {
        method: 'POST',
        headers: { prefer: 'return=representation' },
        body: JSON.stringify({
          slug: data.slug, name: data.name, objective: data.objective || null,
          platform: data.platform || 'meta', status: data.status || 'draft',
          offer: data.offer || {}, tracking: data.tracking || {},
          created_by: data.createdBy || null,
        }),
      });
      const created = rowToCampaign(rows?.[0]);
      if (created && data.landingPage) {
        await this.createLandingPage(created.id, data.landingPage.content || {}, data.createdBy);
      }
      if (created && data.formSchema) {
        await this.createFormSchema(created.id, data.formSchema.name || 'form', data.formSchema.fields || [], data.formSchema.steps || [], data.createdBy);
      }
      return created;
    },
    async updateCampaign(id, patch) {
      const rows = await supabase(`campaigns?id=eq.${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { prefer: 'return=representation' },
        body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }),
      });
      return rowToCampaign(rows?.[0]);
    },
    async deleteCampaign(id) {
      await supabase(`campaigns?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE' });
      return true;
    },

    // --- landing pages / form schemas ---
    async createLandingPage(campaignId, content, actor) {
      const rows = await supabase('landing_pages', {
        method: 'POST', headers: { prefer: 'return=representation' },
        body: JSON.stringify({ campaign_id: campaignId, template: 'original-v1', content: content || {}, status: 'draft', version: 1 }),
      });
      const page = rows?.[0];
      if (page) {
        await supabase('landing_page_versions', {
          method: 'POST', headers: { prefer: 'return=minimal' },
          body: JSON.stringify({ landing_page_id: page.id, version: 1, content: content || {}, created_by: actor || null, note: 'initial version' }),
        });
      }
      return page || null;
    },
    async getLandingPage(campaignId, opts = {}) {
      const rows = await supabase(`landing_pages?select=*&campaign_id=eq.${encodeURIComponent(campaignId)}&order=version.desc&limit=1`, { method: 'GET' });
      const page = rows?.[0];
      if (!page) return null;
      if (opts.version || opts.latest) {
        const versions = await supabase(`landing_page_versions?select=*&landing_page_id=eq.${encodeURIComponent(page.id)}&order=version.desc`, { method: 'GET' });
        const entry = opts.version ? (versions || []).find((v) => v.version === opts.version) : (versions || [])[0];
        if (!entry) return null;
        return { ...page, content: entry.content, version: entry.version };
      }
      // No opts: published content only — a draft page row never leaks.
      if (page.status !== 'published') return null;
      return page;
    },
    async listLandingPageVersions(landingPageId) {
      const rows = await supabase(`landing_page_versions?select=*&landing_page_id=eq.${encodeURIComponent(landingPageId)}&order=version.desc`, { method: 'GET' });
      return rows || [];
    },
    async saveLandingPageVersion(landingPageId, content, actor, note) {
      const pageRows = await supabase(`landing_pages?select=*&id=eq.${encodeURIComponent(landingPageId)}`, { method: 'GET' });
      const page = pageRows?.[0];
      if (!page) throw new Error('صفحة الهبوط غير موجودة.');
      // Next version comes from the versions table, not the row: draft
      // saves no longer bump the row version (see below).
      const versionRows = await supabase(`landing_page_versions?select=version&landing_page_id=eq.${encodeURIComponent(landingPageId)}&order=version.desc&limit=1`, { method: 'GET' });
      const version = (versionRows?.[0]?.version || page.version || 1) + 1;
      await supabase('landing_page_versions', {
        method: 'POST', headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ landing_page_id: landingPageId, version, content, created_by: actor || null, note: note || null }),
      });
      // Draft saves must not touch the published row content: the public
      // page keeps serving the published version until publishLandingPage.
      await supabase(`landing_pages?id=eq.${encodeURIComponent(landingPageId)}`, {
        method: 'PATCH', headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ updated_at: new Date().toISOString() }),
      });
      return { ...page, content, version };
    },
    // Publish the LATEST version of a campaign's landing page: points the
    // landing_pages row at the latest version row and marks it published.
    // Returns null when the campaign has no page/version.
    async publishLandingPage(campaignId) {
      const rows = await supabase(`landing_pages?select=*&campaign_id=eq.${encodeURIComponent(campaignId)}&order=version.desc&limit=1`, { method: 'GET' });
      const page = rows?.[0];
      if (!page) return null;
      const versions = await supabase(`landing_page_versions?select=*&landing_page_id=eq.${encodeURIComponent(page.id)}&order=version.desc&limit=1`, { method: 'GET' });
      const latest = versions?.[0];
      if (!latest) return null;
      const updated = await supabase(`landing_pages?id=eq.${encodeURIComponent(page.id)}`, {
        method: 'PATCH', headers: { prefer: 'return=representation' },
        body: JSON.stringify({ content: latest.content || {}, version: latest.version, status: 'published', updated_at: new Date().toISOString() }),
      });
      return updated?.[0] || { ...page, content: latest.content || {}, version: latest.version, status: 'published' };
    },
    async createFormSchema(campaignId, name, fields, steps, actor) {
      const rows = await supabase('form_schemas', {
        method: 'POST', headers: { prefer: 'return=representation' },
        body: JSON.stringify({ campaign_id: campaignId, name: name || 'form', version: 1, fields: fields || [], steps: steps || [] }),
      });
      const schema = rows?.[0];
      if (schema) {
        await supabase('form_schema_versions', {
          method: 'POST', headers: { prefer: 'return=minimal' },
          body: JSON.stringify({ form_schema_id: schema.id, version: 1, fields: fields || [], created_by: actor || null }),
        });
      }
      return schema || null;
    },
    async getFormSchema(campaignId) {
      const rows = await supabase(`form_schemas?select=*&campaign_id=eq.${encodeURIComponent(campaignId)}&order=version.desc&limit=1`, { method: 'GET' });
      return rows?.[0] || null;
    },
    async listFormSchemaVersions(formSchemaId) {
      const rows = await supabase(`form_schema_versions?select=*&form_schema_id=eq.${encodeURIComponent(formSchemaId)}&order=version.desc`, { method: 'GET' });
      return rows || [];
    },
    async saveFormSchemaVersion(formSchemaId, fields, steps, actor) {
      const rows = await supabase(`form_schemas?select=*&id=eq.${encodeURIComponent(formSchemaId)}`, { method: 'GET' });
      const schema = rows?.[0];
      if (!schema) throw new Error('نموذج الطلب غير موجود.');
      const version = (schema.version || 1) + 1;
      await supabase('form_schema_versions', {
        method: 'POST', headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ form_schema_id: formSchemaId, version, fields, created_by: actor || null }),
      });
      const updated = await supabase(`form_schemas?id=eq.${encodeURIComponent(formSchemaId)}`, {
        method: 'PATCH', headers: { prefer: 'return=representation' },
        body: JSON.stringify({ fields, steps: steps || schema.steps, version, updated_at: new Date().toISOString() }),
      });
      return updated?.[0] || null;
    },

    // --- leads ---
    async listLeads({ filters = {}, page = 1, perPage = 20 } = {}) {
      const params = ['select=id,created_at,campaign_id,status,phone_hash,assigned_to,follow_up_at,score,score_reasons,form_schema_version', 'order=created_at.desc'];
      if (filters.campaignId) params.push(`campaign_id=eq.${encodeURIComponent(filters.campaignId)}`);
      if (filters.status) params.push(`status=eq.${encodeURIComponent(filters.status)}`);
      if (filters.assignedTo) params.push(`assigned_to=eq.${encodeURIComponent(filters.assignedTo)}`);
      if (filters.scoreMin !== undefined) params.push(`score=gte.${filters.scoreMin}`);
      if (filters.from) params.push(`created_at=gte.${encodeURIComponent(filters.from)}`);
      if (filters.to) params.push(`created_at=lte.${encodeURIComponent(filters.to)}`);
      if (filters.phoneHash) params.push(`phone_hash=eq.${encodeURIComponent(filters.phoneHash)}`);
      params.push(`limit=${perPage}`, `offset=${(page - 1) * perPage}`);
      const rows = await supabase(`leads?${params.join('&')}`, { method: 'GET' });
      const leads = (rows || []).map(rowToLead);
      // Exact total unavailable (no count header via supabase()); see note above.
      const total = leads.length < perPage ? (page - 1) * perPage + leads.length : null;
      return { leads, total };
    },
    async getLead(id) {
      const rows = await supabase(`leads?select=*&id=eq.${encodeURIComponent(id)}`, { method: 'GET' });
      return rowToLead(rows?.[0]);
    },
    async findLeadsByPhoneHash(phoneHash) {
      const rows = await supabase(`leads?select=id,created_at,campaign_id,status,phone_hash,assigned_to,follow_up_at,score&phone_hash=eq.${encodeURIComponent(phoneHash)}&order=created_at.desc`, { method: 'GET' });
      return (rows || []).map(rowToLead);
    },
    async updateLead(id, patch) {
      const rows = await supabase(`leads?id=eq.${encodeURIComponent(id)}`, {
        method: 'PATCH', headers: { prefer: 'return=representation' },
        body: JSON.stringify(patch),
      });
      return rowToLead(rows?.[0]);
    },
    async saveLead() {
      throw new Error('saveLead is owned by the public lead-submission path, not the admin hub.');
    },
    async addNote(leadId, author, body) {
      const rows = await supabase('lead_notes', {
        method: 'POST', headers: { prefer: 'return=representation' },
        body: JSON.stringify({ lead_id: leadId, author: author || null, body }),
      });
      return rows?.[0] || null;
    },
    async listLeadNotes(leadId) {
      const rows = await supabase(`lead_notes?select=*&lead_id=eq.${encodeURIComponent(leadId)}&order=created_at.desc`, { method: 'GET' });
      return rows || [];
    },
    async addTag(leadId, tagName) {
      const existing = await supabase(`lead_tags?select=id&name=eq.${encodeURIComponent(tagName)}`, { method: 'GET' });
      let tag = existing?.[0];
      if (!tag) {
        const created = await supabase('lead_tags', {
          method: 'POST', headers: { prefer: 'return=representation' },
          body: JSON.stringify({ name: tagName }),
        });
        tag = created?.[0];
      }
      if (tag) {
        await supabase('lead_tag_links', {
          method: 'POST', headers: { prefer: 'return=minimal' },
          body: JSON.stringify({ lead_id: leadId, tag_id: tag.id }),
        });
      }
      return tag;
    },
    async listLeadTags(leadId) {
      const links = await supabase(`lead_tag_links?select=tag_id&lead_id=eq.${encodeURIComponent(leadId)}`, { method: 'GET' });
      if (!links?.length) return [];
      const ids = links.map((l) => l.tag_id);
      const tags = await supabase(`lead_tags?select=id,name&id=in.(${ids.map(encodeURIComponent).join(',')})`, { method: 'GET' });
      return (tags || []).map((t) => t.name);
    },
    async listLeadEvents(leadId) {
      const rows = await supabase(`lead_events?select=*&lead_id=eq.${encodeURIComponent(leadId)}&order=created_at.desc`, { method: 'GET' });
      return rows || [];
    },
    async addEvent(leadId, type, actor, payload = {}) {
      await supabase('lead_events', {
        method: 'POST', headers: { prefer: 'return=minimal' },
        body: JSON.stringify({ lead_id: leadId, type, actor: actor || null, payload }),
      });
    },
    async getScoringRules(campaignId) {
      const rows = await supabase(
        `scoring_rules?select=*&is_active=eq.true${campaignId ? `&campaign_id=eq.${encodeURIComponent(campaignId)}` : ''}&order=version.desc&limit=1`,
        { method: 'GET' },
      );
      return rows?.[0]?.rules || [];
    },

    // --- settings (privacy-policy draft) ---
    // NOTE: there is no `settings` table in migration 001 (SCHEMA_CONTRACT).
    // These methods target a `settings` key/value table (key text PK,
    // value jsonb) that Phase 1 / the coordinator must add before the
    // privacy editor can persist on Supabase; until then they fail with a
    // clear error and the hub surfaces it instead of silently losing a draft.
    async getSetting(key) {
      const rows = await supabase(`settings?select=value&key=eq.${encodeURIComponent(key)}`, { method: 'GET' });
      return rows?.[0]?.value ?? null;
    },
    async saveSetting(key, value) {
      const rows = await supabase(`settings?select=key&key=eq.${encodeURIComponent(key)}`, { method: 'GET' });
      if (rows?.length) {
        await supabase(`settings?key=eq.${encodeURIComponent(key)}`, {
          method: 'PATCH', headers: { prefer: 'return=minimal' },
          body: JSON.stringify({ value }),
        });
      } else {
        await supabase('settings', {
          method: 'POST', headers: { prefer: 'return=minimal' },
          body: JSON.stringify({ key, value }),
        });
      }
      return value;
    },

    audit,
  };
}

// Default store factory used by handlers when no store is injected.
export function defaultStore() {
  return {...createSupabaseStore(),limitAdmin: req=>rateLimited(req,'admin')};
}

// Privacy-policy checklist: flags missing legal info. Nothing here invents
// policy text, a financing claim, a licensing status, or an approval —
// every item is "missing" until the owner supplies and approves the real
// content. `approved` is always false for a draft saved through the hub.
export function privacyChecklist(draft = {}) {
  const items = [
    { key: 'policy_text', label: 'نص سياسة الخصوصية المعتمد', present: Boolean(draft.policyText && draft.policyText.trim().length >= 50) },
    { key: 'financing_claims', label: 'اعتماد نصوص التمويل والادعاءات', present: draft.financingClaimsApproved === true },
    { key: 'licensing', label: 'الإفصاح عن الترخيص', present: Boolean(draft.licensingDisclosure && draft.licensingDisclosure.trim()) },
    { key: 'contact', label: 'بيانات التواصل', present: Boolean(draft.contactDetails && draft.contactDetails.trim()) },
    { key: 'retention', label: 'مدة الاحتفاظ بالبيانات', present: Boolean(draft.retentionPeriod && draft.retentionPeriod.trim()) },
  ];
  return { items, missing: items.filter((i) => !i.present).map((i) => i.key), complete: items.every((i) => i.present) };
}
