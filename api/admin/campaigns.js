import { json, requestError, sameOrigin } from '../../lib/server-api.js';
import {
  can, defaultStore, guard, readBody, routeSegments,
} from '../../lib/crm.js';

// Admin campaigns API — docs/SCHEMA_CONTRACT.md ("Admin API").
//   GET/POST /api/admin/campaigns
//   GET/PATCH/DELETE /api/admin/campaigns/:id
//   POST /api/admin/campaigns/:id/duplicate
//   POST /api/admin/campaigns/:id/publish|pause|archive
//
// Every mutation writes an audit_log row. Role checks use requireRole /
// can() from lib/crm.js. TRANSITIONAL: a legacy ADMIN_TOKEN/session caller
// counts as Owner (see lib/crm.js resolveCaller) — that mapping is explicit
// there and is never granted silently anywhere else.
//
// The handler accepts an INJECTED store (createCampaignsHandler(store));
// the default export uses the Supabase-REST adapter until the coordinator
// wires lib/store.js (Phase 2) at integration time.

function stripPrefix(segments) {
  let s = [...segments];
  if (s[0] === 'api') s = s.slice(1);
  if (s[0] === 'admin') s = s.slice(1);
  if (s[0] === 'campaigns') s = s.slice(1);
  return s;
}

function slugify(name, fallback) {
  const slug = String(name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  if (/^[a-z0-9][a-z0-9-]{2,80}$/.test(slug)) return slug;
  return fallback || `campaign-${Date.now().toString(36)}`;
}

function validateCampaignBody(body = {}) {
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120) {
    return { error: 'اسم الحملة مطلوب (حتى 120 حرفًا).' };
  }
  if (body.slug !== undefined && !/^[a-z0-9][a-z0-9-]{2,80}$/.test(body.slug)) {
    return { error: 'المعرّف (slug) غير صحيح: حروف إنجليزية صغيرة وأرقام وشرطات فقط.' };
  }
  if (body.platform !== undefined && !['meta', 'google', 'tiktok', 'other'].includes(body.platform)) {
    return { error: 'المنصة غير صحيحة.' };
  }
  if (body.objective !== undefined && typeof body.objective !== 'string') {
    return { error: 'هدف الحملة غير صحيح.' };
  }
  return { ok: true };
}

const LIFECYCLE = {
  publish: { from: ['draft', 'paused'], to: 'published' },
  pause: { from: ['published'], to: 'paused' },
  archive: { from: ['draft', 'published', 'paused'], to: 'archived' },
};

export function createCampaignsHandler(store) {
  return async function handler(req, res) {
    try {
      if (!sameOrigin(req)) return json(res, 403, { error: 'مصدر الطلب غير مسموح.' });
      const segments = stripPrefix(routeSegments(req));
      const [id, action] = segments;

      // ---- GET /api/admin/campaigns (list) ----
      if (req.method === 'GET' && segments.length === 0) {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer', 'sales_manager', 'sales_agent', 'analyst', 'director']);
        if (!caller) return;
        const campaigns = await store.listCampaigns();
        if (caller.role === 'director') return json(res, 200, { role: 'director', campaigns: campaigns.map(({id, name}) => ({id, name})) });
        return json(res, 200, { campaigns });
      }

      // ---- POST /api/admin/campaigns (create) ----
      if (req.method === 'POST' && segments.length === 0) {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer', 'sales_manager']);
        if (!caller) return;
        if (!can(caller.role, 'campaigns_manage', { isOwn: true })) {
          return json(res, 403, { error: 'ليس لديك صلاحية إنشاء حملة.' });
        }
        const body = await readBody(req);
        const valid = validateCampaignBody(body);
        if (valid.error) return json(res, 400, { error: valid.error });
        const slug = body.slug || slugify(body.name);
        if (typeof store.getCampaignBySlug === 'function') {
          const existing = await store.getCampaignBySlug(slug);
          if (existing) return json(res, 409, { error: 'يوجد حملة بنفس المعرّف (slug). اختر معرّفًا آخر.' });
        }
        const campaign = await store.createCampaign({
          slug,
          name: body.name.trim(),
          objective: body.objective || null,
          platform: body.platform || 'meta',
          status: 'draft',
          offer: body.offer || {},
          tracking: body.tracking || {},
          createdBy: caller.id,
          landingPage: body.landingPage || null,
          formSchema: body.formSchema || null,
        });
        await store.audit(caller.id, 'campaign_created', 'campaign', campaign?.id, { slug });
        return json(res, 201, { campaign });
      }

      if (!id) return json(res, 404, { error: 'الحملة غير موجودة.' });

      // ---- POST /api/admin/campaigns/:id/duplicate ----
      if (req.method === 'POST' && action === 'duplicate') {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer', 'sales_manager']);
        if (!caller) return;
        const original = await store.getCampaign(id);
        if (!original) return json(res, 404, { error: 'الحملة غير موجودة.' });
        if (!can(caller.role, 'campaigns_manage', { isOwn: original.created_by === caller.id || original.createdBy === caller.id })) {
          return json(res, 403, { error: 'ليس لديك صلاحية نسخ هذه الحملة.' });
        }
        const body = await readBody(req).catch(() => ({}));
        const baseSlug = slugify(original.slug || original.name);
        const slug = body.slug || `${baseSlug}-copy-${Date.now().toString(36)}`.slice(0, 80);
        const page = typeof store.getLandingPage === 'function' ? await store.getLandingPage(original.id) : null;
        const form = typeof store.getFormSchema === 'function' ? await store.getFormSchema(original.id) : null;
        const copy = await store.createCampaign({
          slug,
          name: `${original.name} (نسخة)`,
          objective: original.objective || null,
          platform: original.platform || 'meta',
          status: 'draft',
          offer: original.offer || {},
          tracking: original.tracking || {},
          createdBy: caller.id,
          landingPage: page ? { content: page.content || {}, template: page.template || 'original-v1' } : null,
          formSchema: form ? { name: form.name || 'form', fields: form.fields || [], steps: form.steps || [] } : null,
        });
        await store.audit(caller.id, 'campaign_duplicated', 'campaign', copy?.id, { from: original.id, slug });
        return json(res, 201, { campaign: copy });
      }

      // ---- POST /api/admin/campaigns/:id/publish|pause|archive ----
      if (req.method === 'POST' && ['publish', 'pause', 'archive'].includes(action)) {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer', 'sales_manager']);
        if (!caller) return;
        const campaign = await store.getCampaign(id);
        if (!campaign) return json(res, 404, { error: 'الحملة غير موجودة.' });
        if (!can(caller.role, 'campaigns_manage', { isOwn: campaign.created_by === caller.id || campaign.createdBy === caller.id })) {
          return json(res, 403, { error: 'ليس لديك صلاحية تغيير حالة هذه الحملة.' });
        }
        const transition = LIFECYCLE[action];
        if (!transition.from.includes(campaign.status)) {
          return json(res, 400, { error: `لا يمكن ${action === 'publish' ? 'النشر' : action === 'pause' ? 'الإيقاف' : 'الأرشفة'} من الحالة الحالية (${campaign.status}).` });
        }
        const patch = { status: transition.to };
        if (transition.to === 'published') patch.published_at = new Date().toISOString();
        if (transition.to === 'archived') patch.archived_at = new Date().toISOString();
        const updated = await store.updateCampaign(id, patch);
        await store.audit(caller.id, `campaign_${action}ed`, 'campaign', id, { from: campaign.status, to: transition.to });
        return json(res, 200, { campaign: updated });
      }

      // ---- GET /api/admin/campaigns/:id ----
      if (req.method === 'GET' && segments.length === 1) {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer', 'sales_manager', 'sales_agent', 'analyst']);
        if (!caller) return;
        const campaign = await store.getCampaign(id);
        if (!campaign) return json(res, 404, { error: 'الحملة غير موجودة.' });
        return json(res, 200, { campaign });
      }

      // ---- PATCH /api/admin/campaigns/:id ----
      if (req.method === 'PATCH' && segments.length === 1) {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer', 'sales_manager']);
        if (!caller) return;
        const campaign = await store.getCampaign(id);
        if (!campaign) return json(res, 404, { error: 'الحملة غير موجودة.' });
        if (!can(caller.role, 'campaigns_manage', { isOwn: campaign.created_by === caller.id || campaign.createdBy === caller.id })) {
          return json(res, 403, { error: 'ليس لديك صلاحية تعديل هذه الحملة.' });
        }
        const body = await readBody(req);
        const patch = {};
        if (body.name !== undefined) {
          if (typeof body.name !== 'string' || !body.name.trim()) return json(res, 400, { error: 'اسم الحملة غير صحيح.' });
          patch.name = body.name.trim();
        }
        if (body.objective !== undefined) patch.objective = body.objective;
        if (body.platform !== undefined) patch.platform = body.platform;
        if (body.offer !== undefined) patch.offer = body.offer;
        if (body.tracking !== undefined) patch.tracking = body.tracking;
        if (Object.keys(patch).length === 0) return json(res, 400, { error: 'لا يوجد أي تغيير لإرساله.' });
        const updated = await store.updateCampaign(id, patch);
        await store.audit(caller.id, 'campaign_updated', 'campaign', id, { fields: Object.keys(patch) });
        return json(res, 200, { campaign: updated });
      }

      // ---- DELETE /api/admin/campaigns/:id ----
      // Delete is not in the contract roles matrix; it is restricted to
      // Owner + Administrator (archive is the normal removal path).
      if (req.method === 'DELETE' && segments.length === 1) {
        const caller = await guard(req, res, store, ['owner', 'administrator']);
        if (!caller) return;
        const campaign = await store.getCampaign(id);
        if (!campaign) return json(res, 404, { error: 'الحملة غير موجودة.' });
        await store.deleteCampaign(id);
        await store.audit(caller.id, 'campaign_deleted', 'campaign', id, { slug: campaign.slug });
        return json(res, 200, { ok: true });
      }

      res.setHeader('allow', 'GET, POST, PATCH, DELETE');
      return json(res, 405, { error: 'الطريقة غير مسموحة.' });
    } catch (error) {
      return requestError(error, res);
    }
  };
}

export default createCampaignsHandler(defaultStore());
