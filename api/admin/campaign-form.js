import { json, requestError, sameOrigin } from '../../lib/server-api.js';
import { can, defaultStore, guard, readBody, routeSegments } from '../../lib/crm.js';

// Admin form-builder API — docs/SCHEMA_CONTRACT.md ("Admin API").
//   GET/PATCH /api/admin/campaigns/:id/form
//   POST /api/admin/campaigns/:id/form/versions/:n/rollback
//
// Field types: text, phone, select, radio, checkbox. Fields support
// required/optional, conditional show-if, and multi-step grouping via
// `steps`. Every PATCH saves a new version; rollback restores an older
// version as a NEW version (history is append-only). Every mutation writes
// an audit_log row. Roles: page/form builder (Owner, Administrator,
// Media Buyer on own campaigns) — see lib/crm.js ROLE_CAPABILITIES.
//
// The handler accepts an INJECTED store (createCampaignFormHandler(store));
// the default export uses the Supabase-REST adapter until the coordinator
// wires lib/store.js (Phase 2) at integration time.

function stripPrefix(segments) {
  let s = [...segments];
  if (s[0] === 'api') s = s.slice(1);
  if (s[0] === 'admin') s = s.slice(1);
  if (s[0] === 'campaigns') s = s.slice(1);
  if (s[0] === 'campaign-form') s = s.slice(1);
  return s;
}

export const FORM_FIELD_TYPES = ['text', 'phone', 'select', 'radio', 'checkbox', 'textarea', 'date', 'number'];

// The original funnel form, as a reusable template (matches app.js fields).
export const ORIGINAL_FORM_TEMPLATE = {
  name: 'النموذج الأصلي',
  fields: [
    { key: 'name', type: 'text', label: 'الاسم بالكامل', required: true },
    { key: 'phone', type: 'phone', label: 'رقم الموبايل', required: true },
    { key: 'workType', type: 'select', label: 'طبيعة الشغل', required: true, options: ['shop', 'kiosk', 'company', 'restaurant', 'trade', 'workshop', 'service', 'employee', 'other'] },
    { key: 'workDetail', type: 'text', label: 'تفاصيل الشغل', required: true, showIf: { field: 'workType', notEquals: 'employee' } },
    { key: 'employmentSector', type: 'select', label: 'قطاع جهة العمل', required: true, showIf: { field: 'workType', equals: 'employee' }, options: ['government', 'private', 'public'] },
    { key: 'workplaceType', type: 'text', label: 'نوع جهة العمل', required: true, showIf: { field: 'workType', equals: 'employee' } },
    // GAP-2 fix (2026-11-29): the template was missing workplaceTypeOther
    // and analyticsConsent, so a campaign built from it could not collect
    // them. Canonical list is now the 12 fields the live page collects
    // (matching seed.sql and ORIGINAL_FORM_FIELDS); jobTitleOther stays
    // out — dead state in app.js, never rendered as an input.
    { key: 'workplaceTypeOther', type: 'text', label: 'اكتب نوع جهة العمل', required: false, showIf: { field: 'workplaceType', equals: 'other' } },
    { key: 'jobTitle', type: 'text', label: 'المسمى الوظيفي', required: true, showIf: { field: 'workType', equals: 'employee' } },
    { key: 'workAddress', type: 'text', label: 'عنوان الشغل', required: true },
    { key: 'creditHistory', type: 'radio', label: 'سجل السداد', required: true, options: ['regular', 'sometimes_late', 'currently_late', 'unknown'] },
    { key: 'consent', type: 'checkbox', label: 'أوافق على استخدام بياناتي للتواصل بخصوص الطلب', required: true },
    { key: 'analyticsConsent', type: 'checkbox', label: 'اختياري: أوافق على استخدام Meta لقياس الزيارات والطلبات وتحسين الإعلانات.', required: false },
  ],
  steps: [
    { title: 'بياناتك', fields: ['name', 'phone'] },
    { title: 'الشغل', fields: ['workType', 'workDetail', 'employmentSector', 'workplaceType', 'jobTitle', 'workAddress'] },
    { title: 'السجل والموافقة', fields: ['creditHistory', 'consent'] },
  ],
};

export function validateFormSchema(body = {}) {
  if (!Array.isArray(body.fields)) return { error: 'حقول النموذج يجب أن تكون قائمة.' };
  if (body.fields.length === 0) return { error: 'النموذج يجب أن يحتوي على حقل واحد على الأقل.' };
  if (body.fields.length > 50) return { error: 'النموذج لا يمكن أن يحتوي على أكثر من 50 حقلًا.' };
  const keys = new Set();
  for (const field of body.fields) {
    if (!field || typeof field.key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]{0,49}$/.test(field.key)) {
      return { error: 'كل حقل يحتاج مفتاحًا (key) إنجليزيًا صحيحًا.' };
    }
    if (keys.has(field.key)) return { error: `حقل مكرر: ${field.key}.` };
    keys.add(field.key);
    if (['website','campaignSlug','attribution','id','createdAt','screening','consentAt','__proto__','constructor','prototype'].includes(field.key)) return { error: 'مفتاح حقل محجوز.' };
    if (!FORM_FIELD_TYPES.includes(field.type)) return { error: `نوع الحقل غير صحيح: ${field.type}.` };
    if (typeof field.label !== 'string' || !field.label.trim()) return { error: `الحقل ${field.key} يحتاج عنوانًا.` };
    if (['select', 'radio'].includes(field.type) && (!Array.isArray(field.options) || field.options.length === 0)) {
      return { error: `الحقل ${field.key} يحتاج خيارات.` };
    }
    if (field.showIf !== undefined) {
      if (typeof field.showIf !== 'object' || typeof field.showIf.field !== 'string') {
        return { error: `الشرط (show-if) للحقل ${field.key} غير صحيح.` };
      }
      if (field.showIf.equals === undefined && field.showIf.notEquals === undefined && field.showIf.in === undefined && field.showIf.exists !== true) {
        return { error: `الشرط (show-if) للحقل ${field.key} يحتاج قيمة مقارنة.` };
      }
    }
  }
  if (body.steps !== undefined && !Array.isArray(body.steps)) return { error: 'الخطوات يجب أن تكون قائمة.' };
  return { ok: true };
}

export function createCampaignFormHandler(store) {
  return async function handler(req, res) {
    try {
      if (!sameOrigin(req)) return json(res, 403, { error: 'مصدر الطلب غير مسموح.' });
      const segments = stripPrefix(routeSegments(req));
      const [campaignId, section, ...rest] = segments;
      if (!campaignId || section !== 'form') return json(res, 404, { error: 'المسار غير موجود.' });
      const campaign = await store.getCampaign(campaignId);
      if (!campaign) return json(res, 404, { error: 'الحملة غير موجودة.' });

      // ---- GET form schema (current + version list + templates) ----
      if (req.method === 'GET' && rest.length === 0) {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer', 'sales_manager', 'analyst']);
        if (!caller) return;
        if (!can(caller.role, 'page_form_builder', { isOwn: (campaign.created_by ?? campaign.createdBy) === caller.id }) && caller.role !== 'sales_manager' && caller.role !== 'analyst') {
          return json(res, 403, { error: 'ليس لديك صلاحية عرض النموذج.' });
        }
        const schema = typeof store.getFormSchema === 'function' ? await store.getFormSchema(campaignId) : null;
        const versions = schema && typeof store.listFormSchemaVersions === 'function'
          ? await store.listFormSchemaVersions(schema.id) : [];
        return json(res, 200, { schema, versions, templates: { original: ORIGINAL_FORM_TEMPLATE } });
      }

      // ---- PATCH form schema (save new version) ----
      if (req.method === 'PATCH' && rest.length === 0) {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer']);
        if (!caller) return;
        if (!can(caller.role, 'page_form_builder', { isOwn: (campaign.created_by ?? campaign.createdBy) === caller.id })) {
          return json(res, 403, { error: 'ليس لديك صلاحية تعديل نموذج هذه الحملة.' });
        }
        const body = await readBody(req);
        // Applying a template: { template: 'original' } expands server-side.
        const schemaBody = body.template === 'original'
          ? { fields: ORIGINAL_FORM_TEMPLATE.fields, steps: ORIGINAL_FORM_TEMPLATE.steps }
          : { fields: body.fields, steps: body.steps };
        const valid = validateFormSchema(schemaBody);
        if (valid.error) return json(res, 400, { error: valid.error });
        const existing = typeof store.getFormSchema === 'function' ? await store.getFormSchema(campaignId) : null;
        let schema;
        if (existing) {
          schema = await store.saveFormSchemaVersion(existing.id, schemaBody.fields, schemaBody.steps || existing.steps, caller.id);
        } else if (typeof store.createFormSchema === 'function') {
          schema = await store.createFormSchema(campaignId, body.name || 'form', schemaBody.fields, schemaBody.steps || [], caller.id);
        } else {
          return json(res, 500, { error: 'تعذر إنشاء النموذج.' });
        }
        await store.audit(caller.id, 'form_schema_updated', 'form_schema', schema?.id || campaignId, { campaignId, version: schema?.version });
        return json(res, 200, { schema });
      }

      // ---- POST versions/:n/rollback ----
      if (req.method === 'POST' && rest.length === 3 && rest[0] === 'versions' && rest[2] === 'rollback') {
        const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer']);
        if (!caller) return;
        if (!can(caller.role, 'page_form_builder', { isOwn: (campaign.created_by ?? campaign.createdBy) === caller.id })) {
          return json(res, 403, { error: 'ليس لديك صلاحية استرجاع نسخة من هذا النموذج.' });
        }
        const versionNumber = Number.parseInt(rest[1], 10);
        if (!Number.isInteger(versionNumber) || versionNumber < 1) {
          return json(res, 400, { error: 'رقم النسخة غير صحيح.' });
        }
        const schema = typeof store.getFormSchema === 'function' ? await store.getFormSchema(campaignId) : null;
        if (!schema) return json(res, 404, { error: 'النموذج غير موجود.' });
        const versions = typeof store.listFormSchemaVersions === 'function'
          ? await store.listFormSchemaVersions(schema.id) : [];
        const target = versions.find((v) => v.version === versionNumber);
        if (!target) return json(res, 404, { error: 'النسخة المطلوبة غير موجودة.' });
        const restored = await store.saveFormSchemaVersion(schema.id, target.fields, target.steps || schema.steps, caller.id);
        await store.audit(caller.id, 'form_schema_rollback', 'form_schema', schema.id, { campaignId, fromVersion: versionNumber, toVersion: restored?.version });
        return json(res, 200, { schema: restored });
      }

      res.setHeader('allow', 'GET, PATCH, POST');
      return json(res, 405, { error: 'الطريقة غير مسموحة.' });
    } catch (error) {
      return requestError(error, res);
    }
  };
}

export default createCampaignFormHandler(defaultStore());
