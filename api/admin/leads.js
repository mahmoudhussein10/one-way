import { decrypt, json, requestError, sameOrigin } from '../../lib/server-api.js';
import { queryCustomers, customersCsv } from '../../lib/customer-query.js';
import {
  applyLeadFilters, buildLeadsCsv, can, decryptLeadAnswers, defaultStore,
  findDuplicates, guard, listSafeLead, paginate, parseLeadFilters,
  parsePagination, queryOf, readBody, routeSegments, summarizeLeads, validateBulkAction,
  validateLeadPatch, validateNote, validateTag,
} from '../../lib/crm.js';

// Admin CRM API — docs/SCHEMA_CONTRACT.md ("Admin API").
//   GET    /api/admin/leads?page&per_page&campaign&status&assignee&score_min&from&to
//   GET    /api/admin/leads/:id            (single-lead decrypt)
//   PATCH  /api/admin/leads/:id            (status, assigned_to, follow_up_at)
//   POST   /api/admin/leads/:id/notes
//   POST   /api/admin/leads/:id/tags
//   POST   /api/admin/leads/bulk           (status/assign/tag for a list of ids)
//   GET    /api/admin/leads/export.csv     (CSV; writes an audit_log row)
//
// The list endpoint returns metadata + list-safe fields ONLY — applicant
// answers are never exposed in bulk. The detail endpoint decrypts ONE lead
// at a time. Filters are metadata-only by design (see ARCHITECTURE.md).
// Duplicate detection uses phone_hash only (lib/phone-lookup.js HMAC);
// the same phone within a campaign is flagged `duplicate_flagged` in
// lead_events, and the same customer in another campaign is surfaced on
// the lead detail as "also applied via campaign X".
// Every mutation writes an audit_log row.
//
// NOTE on the previous version of this file: it decrypted EVERY lead for
// the list view. That bulk-decrypt behavior is intentionally removed here
// per the contract; the hub's CRM list uses the metadata list and fetches
// the decrypted detail only when an agent opens one lead.
//
// The handler accepts an INJECTED store (createLeadsHandler(store)); the
// default export uses the Supabase-REST adapter until the coordinator wires
// lib/store.js (Phase 2) at integration time.

function stripPrefix(segments) {
  let s = [...segments];
  if (s[0] === 'api') s = s.slice(1);
  if (s[0] === 'admin') s = s.slice(1);
  if (s[0] === 'leads') s = s.slice(1);
  return s;
}

const LIST_ROLES = ['owner', 'administrator', 'media_buyer', 'sales_manager', 'sales_agent', 'analyst', 'director'];

function inboxLead(row) {
  return { id: row.id, created_at: row.created_at || row.createdAt, campaign_id: row.campaign_id || row.campaignId,
    status: row.status, repayment: row.repayment, duplicate: row.duplicate };
}
const CHANGE_ROLES = ['owner', 'administrator', 'sales_manager', 'sales_agent'];

// Scope a lead query to the caller's CRM visibility (contract roles matrix).
// Sales Agent: own leads only. Media Buyer: only leads of campaigns they
// own. Sales Manager: team (no extra filter the store can express yet —
// the store is expected to scope by team at integration; documented).
// Analyst: read-only (enforced by the role lists on mutations).
async function scopedFilters(store, caller, filters) {
  if (caller.role === 'sales_agent') {
    return { ...filters, assignedTo: caller.id };
  }
  if (caller.role === 'media_buyer') {
    if (filters.campaignId && typeof store.getCampaign === 'function') {
      const campaign = await store.getCampaign(filters.campaignId);
      const ownerId = campaign?.created_by ?? campaign?.createdBy;
      if (!campaign || (ownerId !== undefined && ownerId !== caller.id)) {
        throw Object.assign(new Error('ليس لديك صلاحية عرض طلبات هذه الحملة.'), { status: 403 });
      }
      return filters;
    }
    if (typeof store.listCampaigns === 'function') {
      const campaigns = await store.listCampaigns();
      const ownIds = campaigns
        .filter((c) => (c.created_by ?? c.createdBy) === caller.id)
        .map((c) => c.id);
      return { ...filters, campaignIds: ownIds };
    }
    throw Object.assign(new Error('تعذر تحديد حملاتك لعرض الطلبات.'), { status: 403 });
  }
  return filters;
}

function leadVisibleTo(caller, lead, campaignOwnerId) {
  if (caller.role === 'sales_agent') {
    return (lead.assigned_to ?? lead.assignedTo) === caller.id;
  }
  if (caller.role === 'media_buyer') {
    return campaignOwnerId === undefined || campaignOwnerId === caller.id;
  }
  return true;
}

export function createLeadsHandler(store) {
  return async function handler(req, res) {
    try {
      if (!sameOrigin(req)) return json(res, 403, { error: 'مصدر الطلب غير مسموح.' });
      const segments = stripPrefix(routeSegments(req));
      const query = queryOf(req);
      const [first, second] = segments;

      // ---- GET /api/admin/leads/export.csv ----
      if (req.method === 'GET' && first === 'export.csv') {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'sales_manager', 'analyst']);
        if (!caller) return;
        const { page, perPage } = parsePagination(query);
        void page; void perPage;
        const filters = await scopedFilters(store, caller, parseLeadFilters(query)).catch((error) => {
          json(res, error.status || 403, { error: error.message });
          return null;
        });
        if (!filters) return;
        if (query.include_answers === 'true' || query.q || query.answer_key) {
          if (!['owner','administrator'].includes(caller.role)) return json(res,403,{error:'تصدير بيانات العملاء متاح للمالك أو المدير فقط.'});
          const rows = await queryCustomers(store,filters,query,{includeAnswers:query.include_answers === 'true'});
          await store.audit(caller.id,'customer_data_exported','leads',null,{count:rows.length});
          res.setHeader('content-type','text/csv; charset=utf-8');
          res.setHeader('content-disposition','attachment; filename="customers-export.csv"');
          res.setHeader('cache-control','no-store');res.statusCode=200;
          return res.end(query.include_answers === 'true' ? customersCsv(rows) : buildLeadsCsv(rows));
        }
        const all = [];
        let exportPage = 1;
        for (;;) {
          const result = await store.listLeads({ filters, page: exportPage, perPage: 100 });
          const batch = Array.isArray(result) ? result : result.leads || [];
          all.push(...batch);
          const total = Array.isArray(result) ? null : result.total;
          if (batch.length < 100 || all.length >= 5000) break;
          if (total !== null && total !== undefined && all.length >= total) break;
          exportPage += 1;
        }
        const safe = all.slice(0, 5000).map(listSafeLead);
        const csv = buildLeadsCsv(safe);
        await store.audit(caller.id, 'leads_exported', 'leads', null, { count: safe.length, filters });
        res.setHeader('content-type', 'text/csv; charset=utf-8');
        res.setHeader('content-disposition', 'attachment; filename="leads-export.csv"');
        res.setHeader('cache-control', 'no-store');
        res.statusCode = 200;
        return res.end(csv);
      }

      // ---- POST /api/admin/leads/bulk ----
      if (req.method === 'POST' && first === 'bulk') {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'sales_manager']);
        if (!caller) return;
        const body = await readBody(req);
        const valid = validateBulkAction(body);
        if (valid.error) return json(res, 400, { error: valid.error });
        const updated = [];
        const failed = [];
        for (const id of body.ids) {
          try {
            const lead = await store.getLead(id);
            if (!lead) { failed.push({ id, error: 'غير موجود' }); continue; }
            const patch = {};
            if (valid.action.status !== undefined) patch.status = valid.action.status;
            if (valid.action.assigned_to !== undefined) patch.assigned_to = valid.action.assigned_to;
            if (Object.keys(patch).length) {
              await store.updateLead(id, patch);
              if (patch.status !== undefined) await store.addEvent(id, 'status_change', caller.id, { to: patch.status, bulk: true });
              if (patch.assigned_to !== undefined) await store.addEvent(id, 'assigned', caller.id, { to: patch.assigned_to, bulk: true });
            }
            if (valid.action.tag !== undefined && typeof store.addTag === 'function') {
              await store.addTag(id, valid.action.tag);
              await store.addEvent(id, 'tag_added', caller.id, { tag: valid.action.tag, bulk: true });
            }
            updated.push(id);
          } catch {
            failed.push({ id, error: 'تعذر التحديث' });
          }
        }
        await store.audit(caller.id, 'leads_bulk_action', 'leads', null, { action: valid.action, updated: updated.length, failed: failed.length });
        return json(res, 200, { updated, failed });
      }

      // ---- GET /api/admin/leads (paginated metadata list) ----
      if (req.method === 'GET' && segments.length === 0) {
        const caller = await guard(req, res, store, LIST_ROLES);
        if (!caller) return;
        const { page, perPage, offset } = parsePagination(query);
        const filters = await scopedFilters(store, caller, parseLeadFilters(query)).catch((error) => {
          json(res, error.status || 403, { error: error.message });
          return null;
        });
        if (!filters) return;
        if (query.q || query.answer_key || query.credit || query.summary === '1') {
          if (!['owner','administrator','director'].includes(caller.role)) return json(res,403,{error:'البحث في بيانات العملاء متاح للمالك أو المدير فقط.'});
          const matches=await queryCustomers(store,filters,query,{includeSummary:query.summary === '1'});
          const body={leads:matches.slice(offset,offset+perPage),pagination:paginate(matches.length,page,perPage)};
          if (query.summary === '1') body.summary=summarizeLeads(matches);
          if (caller.role === 'director') body.leads = body.leads.map(inboxLead);
          return json(res,200,body);
        }
        const present = caller.role === 'director' ? inboxLead : listSafeLead;
        const result = await store.listLeads({ filters, page, perPage });
        let leads = [];
        let total = null;
        if (Array.isArray(result)) {
          // Stores without a total: filter + paginate in the handler.
          const filtered = applyLeadFilters(result, filters);
          total = filtered.length;
          leads = filtered.slice(offset, offset + perPage);
        } else {
          leads = result.leads || [];
          total = result.total;
          if (filters.campaignIds) {
            leads = leads.filter((l) => filters.campaignIds.includes(l.campaign_id || l.campaignId));
          }
        }
        if (total === null || total === undefined) {
          // Adapter cannot return an exact total (no count header); report
          // the page honestly instead of inventing a total.
          return json(res, 200, {
            leads: leads.map(present),
            pagination: { page, per_page: perPage, total: null, total_pages: null, has_next: leads.length === perPage, has_prev: page > 1 },
          });
        }
        return json(res, 200, { leads: leads.map(present), pagination: paginate(total, page, perPage) });
      }

      if (!first) return json(res, 404, { error: 'الطلب غير موجود.' });
      const leadId = first;

      // ---- GET /api/admin/leads/:id (single decrypt) ----
      if (req.method === 'GET' && segments.length === 1) {
        const caller = await guard(req, res, store, LIST_ROLES);
        if (!caller) return;
        const record = await store.getLead(leadId);
        if (!record) return json(res, 404, { error: 'الطلب غير موجود.' });
        const campaign = record.campaign_id && typeof store.getCampaign === 'function'
          ? await store.getCampaign(record.campaign_id || record.campaignId).catch(() => null) : null;
        if (!leadVisibleTo(caller, record, campaign ? (campaign.created_by ?? campaign.createdBy) : undefined)) {
          return json(res, 403, { error: 'ليس لديك صلاحية عرض هذا الطلب.' });
        }
        let answers = null;
        try {
          answers = record.encrypted ? decrypt(record.encrypted) : decryptLeadAnswers(record);
        } catch {
          answers = null;
        }
        const events = store.listLeadEvents ? await store.listLeadEvents(leadId) : [];
        const contacted = record.status === 'contacted' || events.some(e => e.type === 'contacted' ||
          (e.type === 'status_change' && [e.payload?.from, e.payload?.to].includes('contacted')));
        if (caller.role === 'director') return json(res, 200, { lead: { ...inboxLead(record), answers, contacted } });
        const phoneHash = record.phone_hash || record.phoneHash;
        const duplicates = await findDuplicates(store, {
          phoneHash,
          campaignId: record.campaign_id || record.campaignId,
          excludeLeadId: record.id,
        });
        const alsoAppliedVia = [];
        for (const other of duplicates.crossCampaign) {
          let name = null;
          const otherCampaignId = other.campaign_id || other.campaignId;
          if (otherCampaignId && typeof store.getCampaign === 'function') {
            const c = await store.getCampaign(otherCampaignId).catch(() => null);
            name = c?.name || null;
          }
          alsoAppliedVia.push({ campaignId: otherCampaignId, campaignName: name, leadId: other.id, createdAt: other.created_at || other.createdAt });
        }
        const [notes, tags] = await Promise.all([
          typeof store.listLeadNotes === 'function' ? store.listLeadNotes(leadId) : [],
          typeof store.listLeadTags === 'function' ? store.listLeadTags(leadId) : [],
        ]);
        return json(res, 200, {
          lead: { ...listSafeLead(record), answers, contacted, score_reasons: record.score_reasons || record.scoreReasons || [] },
          notes, tags, events,
          duplicates: {
            isDuplicate: duplicates.isDuplicate,
            sameCampaign: duplicates.sameCampaign.map((l) => ({ id: l.id, createdAt: l.created_at || l.createdAt })),
            crossCampaign: duplicates.crossCampaign.map((l) => ({ id: l.id, campaignId: l.campaign_id || l.campaignId, createdAt: l.created_at || l.createdAt })),
          },
          alsoAppliedVia,
        });
      }

      // ---- PATCH /api/admin/leads/:id ----
      if (req.method === 'PATCH' && segments.length === 1) {
        const caller = await guard(req, res, store, [...CHANGE_ROLES, 'director']);
        if (!caller) return;
        const body = await readBody(req);
        const restricted = caller.role === 'director';
        const markContact = body?.contacted === true && Object.keys(body).length === 1;
        if (restricted && !markContact && (!body || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'status'))) {
          return json(res, 403, { error: 'يمكن تعديل حالة الطلب فقط.' });
        }
        const valid = validateLeadPatch(markContact ? { status: 'contacted' } : body);
        if (valid.error) return json(res, 400, { error: valid.error });
        const existing = await store.getLead(leadId);
        if (!existing) return json(res, 404, { error: 'الطلب غير موجود.' });
        if (caller.role === 'sales_agent' && (existing.assigned_to ?? existing.assignedTo) !== caller.id) {
          return json(res, 403, { error: 'يمكنك تعديل الطلبات المسندة إليك فقط.' });
        }
        if (valid.patch.status !== undefined && !can(caller.role, 'crm_change', { isOwn: (existing.assigned_to ?? existing.assignedTo) === caller.id })) {
          return json(res, 403, { error: 'ليس لديك صلاحية تغيير الحالة.' });
        }
        if (markContact && !['new', 'pending_review', 'no_answer'].includes(existing.status)) {
          await store.addEvent(leadId, 'contacted', restricted ? null : caller.id, { actor_role: caller.role });
          return json(res, 200, { lead: { ...inboxLead(existing), contacted: true } });
        }
        const previousStatus = existing.status;
        const updated = await store.updateLead(leadId, valid.patch);
        if (valid.patch.status !== undefined) await store.addEvent(leadId, 'status_change', restricted ? null : caller.id, { ...(restricted && {actor_role: 'director'}), from: previousStatus, to: valid.patch.status });
        if (valid.patch.assigned_to !== undefined) await store.addEvent(leadId, 'assigned', caller.id, { to: valid.patch.assigned_to });
        if (valid.patch.follow_up_at !== undefined) await store.addEvent(leadId, 'follow_up_set', caller.id, { at: valid.patch.follow_up_at });
        await store.audit(restricted ? null : caller.id, 'lead_updated', 'lead', leadId, { ...(restricted && {actor_role: 'director'}), fields: Object.keys(valid.patch) });
        return json(res, 200, { lead: (restricted ? inboxLead : listSafeLead)(updated || { ...existing, ...valid.patch, id: leadId }) });
      }

      // ---- POST /api/admin/leads/:id/notes ----
      if (req.method === 'POST' && segments.length === 2 && second === 'notes') {
        const caller = await guard(req, res, store, CHANGE_ROLES);
        if (!caller) return;
        const body = await readBody(req);
        const valid = validateNote(body);
        if (valid.error) return json(res, 400, { error: valid.error });
        const existing = await store.getLead(leadId);
        if (!existing) return json(res, 404, { error: 'الطلب غير موجود.' });
        if (caller.role === 'sales_agent' && (existing.assigned_to ?? existing.assignedTo) !== caller.id) {
          return json(res, 403, { error: 'يمكنك إضافة ملاحظات على الطلبات المسندة إليك فقط.' });
        }
        const note = await store.addNote(leadId, caller.id, valid.body);
        await store.addEvent(leadId, 'note_added', caller.id, { noteId: note?.id || null });
        await store.audit(caller.id, 'lead_note_added', 'lead', leadId, {});
        return json(res, 201, { note });
      }

      // ---- POST /api/admin/leads/:id/tags ----
      if (req.method === 'POST' && segments.length === 2 && second === 'tags') {
        const caller = await guard(req, res, store, CHANGE_ROLES);
        if (!caller) return;
        const body = await readBody(req);
        const valid = validateTag(body);
        if (valid.error) return json(res, 400, { error: valid.error });
        const existing = await store.getLead(leadId);
        if (!existing) return json(res, 404, { error: 'الطلب غير موجود.' });
        if (caller.role === 'sales_agent' && (existing.assigned_to ?? existing.assignedTo) !== caller.id) {
          return json(res, 403, { error: 'يمكنك إضافة وسوم على الطلبات المسندة إليك فقط.' });
        }
        const tag = typeof store.addTag === 'function' ? await store.addTag(leadId, valid.tag) : null;
        await store.addEvent(leadId, 'tag_added', caller.id, { tag: valid.tag });
        await store.audit(caller.id, 'lead_tag_added', 'lead', leadId, { tag: valid.tag });
        return json(res, 200, { tag: tag?.name || valid.tag });
      }

      res.setHeader('allow', 'GET, POST, PATCH');
      return json(res, 405, { error: 'الطريقة غير مسموحة.' });
    } catch (error) {
      return requestError(error, res);
    }
  };
}

export default createLeadsHandler(defaultStore());
