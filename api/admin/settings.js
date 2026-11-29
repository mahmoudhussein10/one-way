import { json, requestError, sameOrigin } from '../../lib/server-api.js';
import { defaultStore, guard, privacyChecklist, readBody, routeSegments } from '../../lib/crm.js';

// Privacy-policy editor settings API.
//   GET   /api/admin/settings/privacy
//   PATCH /api/admin/settings/privacy
//
// The editor stores policy text as a DRAFT only, with status "draft" and
// approved=false. There is NO publish/approve endpoint here: the public
// privacy link stays a placeholder until the owner approves real text
// outside this editor. Nothing in this file invents policy text, a
// financing claim, a licensing status, or an approval promise — the
// checklist (lib/crm.js privacyChecklist) flags what is missing.
//
// NOTE: persistence needs a `settings` key/value table, which is NOT in
// migration 001 (see lib/crm.js adapter note). Until Phase 1 / the
// coordinator adds it, PATCH returns a clear 503 instead of silently
// losing a draft.
//
// The handler accepts an INJECTED store (createSettingsHandler(store)).

function stripPrefix(segments) {
  let s = [...segments];
  if (s[0] === 'api') s = s.slice(1);
  if (s[0] === 'admin') s = s.slice(1);
  if (s[0] === 'settings') s = s.slice(1);
  return s;
}

function validatePrivacyDraft(body = {}) {
  const draft = {};
  for (const key of ['policyText', 'licensingDisclosure', 'contactDetails', 'retentionPeriod']) {
    if (body[key] !== undefined) {
      if (typeof body[key] !== 'string' || body[key].length > 20000) {
        return { error: `الحقل ${key} غير صحيح.` };
      }
      draft[key] = body[key];
    }
  }
  if (body.financingClaimsApproved !== undefined) {
    // The owner may record that claims were approved elsewhere, but the
    // editor itself never approves or publishes anything.
    if (typeof body.financingClaimsApproved !== 'boolean') {
      return { error: 'حقل اعتماد نصوص التمويل غير صحيح.' };
    }
    draft.financingClaimsApproved = body.financingClaimsApproved;
  }
  return { draft };
}

export function createSettingsHandler(store) {
  return async function handler(req, res) {
    try {
      if (!sameOrigin(req)) return json(res, 403, { error: 'مصدر الطلب غير مسموح.' });
      const segments = stripPrefix(routeSegments(req));
      if (segments[0] !== 'privacy' || segments.length !== 1) {
        return json(res, 404, { error: 'المسار غير موجود.' });
      }

      if (req.method === 'GET') {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer', 'sales_manager', 'sales_agent', 'analyst']);
        if (!caller) return;
        let draft = null;
        if (typeof store.getSetting === 'function') {
          try { draft = await store.getSetting('privacy_policy'); } catch { draft = null; }
        }
        const current = draft || { policyText: '', licensingDisclosure: '', contactDetails: '', retentionPeriod: '', financingClaimsApproved: false };
        return json(res, 200, {
          draft: { ...current, status: 'draft', approved: false },
          checklist: privacyChecklist(current),
          published: false,
          notice: 'مسودة غير معتمدة — لا تنشر. الرابط العام لسياسة الخصوصية يبقى عنصرًا نائبًا حتى يعتمد المالك نصًا حقيقيًا.',
        });
      }

      if (req.method === 'PATCH') {
        const caller = await guard(req, res, store, ['owner', 'administrator']);
        if (!caller) return;
        const body = await readBody(req);
        const valid = validatePrivacyDraft(body);
        if (valid.error) return json(res, 400, { error: valid.error });
        if (typeof store.getSetting !== 'function' || typeof store.saveSetting !== 'function') {
          return json(res, 503, { error: 'حفظ المسودات غير متاح بعد: جدول الإعدادات غير موجود في قاعدة البيانات.' });
        }
        const existing = (await store.getSetting('privacy_policy').catch(() => null)) || {};
        // A draft saved here is NEVER approved and NEVER published by this
        // endpoint, whatever the caller sends.
        const draft = { ...existing, ...valid.draft, status: 'draft', approved: false, updatedBy: caller.id, updatedAt: new Date().toISOString() };
        try {
          await store.saveSetting('privacy_policy', draft);
        } catch {
          return json(res, 503, { error: 'تعذر حفظ المسودة: جدول الإعدادات غير موجود في قاعدة البيانات.' });
        }
        await store.audit(caller.id, 'privacy_policy_draft_saved', 'settings', 'privacy_policy', { status: 'draft' });
        return json(res, 200, { draft, checklist: privacyChecklist(draft) });
      }

      res.setHeader('allow', 'GET, PATCH');
      return json(res, 405, { error: 'الطريقة غير مسموحة.' });
    } catch (error) {
      return requestError(error, res);
    }
  };
}

export default createSettingsHandler(defaultStore());
