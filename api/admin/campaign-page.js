import { json, requestError, sameOrigin } from '../../lib/server-api.js';
import { can, defaultStore, guard, readBody, routeSegments } from '../../lib/crm.js';

// Admin page-builder API — docs/SCHEMA_CONTRACT.md ("Admin API").
//   GET/PATCH /api/admin/campaigns/:id/page
//   POST /api/admin/campaigns/:id/page/publish
//   POST /api/admin/campaigns/:id/page/versions/:n/rollback
//
// Page content sections: headline, subheadline, text, offer, benefits,
// FAQ, colors, contact info, thank-you message. Every PATCH saves a new
// version; rollback restores an older version as a NEW version (history is
// append-only — nothing is ever overwritten). Every mutation writes an
// audit_log row. Roles: page/form builder (Owner, Administrator,
// Media Buyer on own campaigns) — see lib/crm.js ROLE_CAPABILITIES.
//
// The handler accepts an INJECTED store (createCampaignPageHandler(store));
// the default export uses the Supabase-REST adapter until the coordinator
// wires lib/store.js (Phase 2) at integration time.

function stripPrefix(segments) {
  let s = [...segments];
  if (s[0] === 'api') s = s.slice(1);
  if (s[0] === 'admin') s = s.slice(1);
  if (s[0] === 'campaigns') s = s.slice(1);
  if (s[0] === 'campaign-page') s = s.slice(1);
  return s;
}

const PAGE_KEYS = ['headline', 'subheadline', 'text', 'offer', 'benefits', 'faq', 'colors', 'contact', 'thankYou', 'heroImage', 'buttonText'];

function validatePageContent(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return { error: 'محتوى الصفحة غير صحيح.' };
  }
  for (const key of Object.keys(content)) {
    if (!PAGE_KEYS.includes(key)) return { error: `حقل غير معروف في محتوى الصفحة: ${key}.` };
  }
  for (const key of ['headline', 'subheadline', 'text', 'thankYou', 'heroImage', 'buttonText']) {
    if (content[key] !== undefined && (typeof content[key] !== 'string' || content[key].length > 5000)) return { error: 'نص الصفحة غير صحيح.' };
  }
  if (content.heroImage && !/^\/(?!\/)/.test(content.heroImage)) return { error: 'استخدم مسار صورة من هذا الموقع يبدأ بـ /.' };
  if (content.benefits !== undefined && (!Array.isArray(content.benefits) || content.benefits.some((b) => typeof b !== 'string'))) {
    return { error: 'قائمة المميزات يجب أن تكون نصوصًا.' };
  }
  if (content.faq !== undefined && (!Array.isArray(content.faq) || content.faq.some((f) => !f || typeof f.q !== 'string' || typeof f.a !== 'string'))) {
    return { error: 'الأسئلة الشائعة يجب أن تكون أزواج سؤال/إجابة.' };
  }
  if (content.colors !== undefined && (typeof content.colors !== 'object' || Array.isArray(content.colors))) {
    return { error: 'الألوان غير صحيحة.' };
  }
  if (content.contact !== undefined && (typeof content.contact !== 'object' || Array.isArray(content.contact))) {
    return { error: 'بيانات التواصل غير صحيحة.' };
  }
  return { ok: true };
}

export function createCampaignPageHandler(store) {
  return async function handler(req, res) {
    try {
      if (!sameOrigin(req)) return json(res, 403, { error: 'مصدر الطلب غير مسموح.' });
      const segments = stripPrefix(routeSegments(req));
      // Expected: [campaignId, 'page'] or [campaignId, 'page', 'versions', n, 'rollback']
      const [campaignId, section, ...rest] = segments;
      if (!campaignId || section !== 'page') return json(res, 404, { error: 'المسار غير موجود.' });
      const campaign = await store.getCampaign(campaignId);
      if (!campaign) return json(res, 404, { error: 'الحملة غير موجودة.' });

      // ---- GET page (current content + version list) ----
      if (req.method === 'GET' && rest.length === 0) {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer', 'sales_manager', 'analyst']);
        if (!caller) return;
        if (!can(caller.role, 'page_form_builder', { isOwn: (campaign.created_by ?? campaign.createdBy) === caller.id }) && caller.role !== 'sales_manager' && caller.role !== 'analyst') {
          return json(res, 403, { error: 'ليس لديك صلاحية عرض محتوى الصفحة.' });
        }
        const page = typeof store.getLandingPage === 'function' ? await store.getLandingPage(campaignId, { latest: true }) : null;
        const versions = page && typeof store.listLandingPageVersions === 'function'
          ? await store.listLandingPageVersions(page.id) : [];
        return json(res, 200, { page, versions });
      }

      // ---- PATCH page (save new version) ----
      if (req.method === 'PATCH' && rest.length === 0) {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer']);
        if (!caller) return;
        if (!can(caller.role, 'page_form_builder', { isOwn: (campaign.created_by ?? campaign.createdBy) === caller.id })) {
          return json(res, 403, { error: 'ليس لديك صلاحية تعديل محتوى هذه الصفحة.' });
        }
        const body = await readBody(req);
        const content = body.content || {};
        const valid = validatePageContent(content);
        if (valid.error) return json(res, 400, { error: valid.error });
        const existing = typeof store.getLandingPage === 'function' ? await store.getLandingPage(campaignId, { latest: true }) : null;
        const merged = { ...(existing?.content || {}), ...content };
        let page;
        if (existing) {
          page = await store.saveLandingPageVersion(existing.id, merged, caller.id, body.note || null);
        } else if (typeof store.createLandingPage === 'function') {
          page = await store.createLandingPage(campaignId, merged, caller.id);
        } else {
          return json(res, 500, { error: 'تعذر إنشاء صفحة الهبوط.' });
        }
        await store.audit(caller.id, 'landing_page_updated', 'landing_page', page?.id || campaignId, { campaignId, version: page?.version });
        return json(res, 200, { page });
      }

      // ---- POST page/publish (publish the latest version) ----
      // Every PATCH/rollback saves a DRAFT; only this action makes a
      // version public. Without it a created + published campaign would
      // still 404 on /c/<slug> (no published page version exists).
      if (req.method === 'POST' && rest.length === 1 && rest[0] === 'publish') {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer']);
        if (!caller) return;
        if (!can(caller.role, 'page_form_builder', { isOwn: (campaign.created_by ?? campaign.createdBy) === caller.id })) {
          return json(res, 403, { error: 'ليس لديك صلاحية نشر هذه الصفحة.' });
        }
        if (typeof store.publishLandingPage !== 'function') return json(res, 500, { error: 'نشر الصفحة غير متاح.' });
        const page = await store.publishLandingPage(campaignId);
        if (!page) return json(res, 404, { error: 'صفحة الهبوط غير موجودة.' });
        await store.audit(caller.id, 'landing_page_published', 'landing_page', page?.id || campaignId, { campaignId, version: page?.version });
        return json(res, 200, { page });
      }

      // ---- POST versions/:n/rollback ----
      if (req.method === 'POST' && rest.length === 3 && rest[0] === 'versions' && rest[2] === 'rollback') {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer']);
        if (!caller) return;
        if (!can(caller.role, 'page_form_builder', { isOwn: (campaign.created_by ?? campaign.createdBy) === caller.id })) {
          return json(res, 403, { error: 'ليس لديك صلاحية استرجاع نسخة من هذه الصفحة.' });
        }
        const versionNumber = Number.parseInt(rest[1], 10);
        if (!Number.isInteger(versionNumber) || versionNumber < 1) {
          return json(res, 400, { error: 'رقم النسخة غير صحيح.' });
        }
        const page = typeof store.getLandingPage === 'function' ? await store.getLandingPage(campaignId, { latest: true }) : null;
        if (!page) return json(res, 404, { error: 'صفحة الهبوط غير موجودة.' });
        const versions = typeof store.listLandingPageVersions === 'function'
          ? await store.listLandingPageVersions(page.id) : [];
        const target = versions.find((v) => v.version === versionNumber);
        if (!target) return json(res, 404, { error: 'النسخة المطلوبة غير موجودة.' });
        const restored = await store.saveLandingPageVersion(page.id, target.content, caller.id, `rollback to version ${versionNumber}`);
        await store.audit(caller.id, 'landing_page_rollback', 'landing_page', page.id, { campaignId, fromVersion: versionNumber, toVersion: restored?.version });
        return json(res, 200, { page: restored });
      }

      res.setHeader('allow', 'GET, PATCH, POST');
      return json(res, 405, { error: 'الطريقة غير مسموحة.' });
    } catch (error) {
      return requestError(error, res);
    }
  };
}

export default createCampaignPageHandler(defaultStore());
