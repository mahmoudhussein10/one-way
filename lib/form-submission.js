import { normalizeSubmission } from './server-api.js';
import offer750 from '../campaigns/finance-750k.json' with { type: 'json' };

const loanQuestions = offer750.formSchema.fields.filter(f => ['loanHistory', 'loanAbove500k'].includes(f.key));
export function originalLoanFields(slug) {
  return slug === 'finance-750k' ? loanQuestions : [];
}

const requiredFields = [
  { key: 'name', type: 'text', label: 'الاسم بالكامل', required: true },
  { key: 'phone', type: 'phone', label: 'رقم الموبايل', required: true },
  { key: 'consent', type: 'checkbox', label: 'أوافق على استخدام بياناتي لمراجعة الطلب والتواصل معي', required: true },
];

export function usesOriginalForm(schema) {
  return schema?.fields?.length === 12 && schema.fields.every(f => typeof f.name === 'string' && !f.key);
}

export function campaignFields(schema, slug) {
  let fields = (schema?.fields || []).map(f => ({ ...f, key: f.key || f.name, type: ({ tel: 'phone', choice: 'select' })[f.type] || f.type }));
  // Apply the same loan questions to older published versions without changing stored forms.
  if (slug === offer750.slug) {
    const replaced = new Set(['creditCardHistory', ...loanQuestions.map(f => f.key)]);
    const index = fields.findIndex(f => replaced.has(f.key));
    if (index >= 0) {
      fields = fields.filter(f => !replaced.has(f.key));
      fields.splice(index, 0, ...loanQuestions);
    }
  }
  for (const field of requiredFields) {
    const existing = fields.find(f => f.key === field.key);
    if (existing) Object.assign(existing, { type: field.type, required: true, showIf: undefined });
    else fields.push({ ...field });
  }
  return fields;
}

export function fieldVisible(field, values) {
  const c = field.showIf;
  if (!c) return true;
  if (c.exists === true && !values[c.field]) return false;
  if (c.equals !== undefined && values[c.field] !== c.equals) return false;
  if (c.notEquals !== undefined && values[c.field] === c.notEquals) return false;
  if (Array.isArray(c.in) && !c.in.includes(values[c.field])) return false;
  return true;
}

export function normalizeCampaignSubmission(data, schema, slug) {
  const values = Object.create(null);
  const fields=campaignFields(schema, slug), active=Object.assign(Object.create(null),data);
  for(let pass=0;pass<fields.length;pass++) for(const field of fields) if(!fieldVisible(field,active))delete active[field.key];
  for (const field of fields) {
    if (!fieldVisible(field, active)) continue;
    const raw = active[field.key];
    const value = field.type === 'checkbox' ? raw === true : typeof raw === 'string' ? raw.trim() : '';
    if (field.required && (value === '' || value === false)) return { error: `الحقل مطلوب: ${field.label}` };
    if (typeof value === 'string' && value.length > 1000) return { error: `الإجابة طويلة: ${field.label}` };
    if (value && ['select', 'radio'].includes(field.type) && field.options?.length && !field.options.some(o => String(typeof o === 'object' ? o.value : o) === value)) return { error: `اختيار غير صحيح: ${field.label}` };
    if (value && field.type === 'number' && !Number.isFinite(Number(value))) return { error: `اكتب رقمًا صحيحًا: ${field.label}` };
    if (value && field.type === 'date' && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)))) return { error: `تاريخ غير صحيح: ${field.label}` };
    if (value && field.type === 'phone' && !/^1[0125]\d{8}$/.test(value.replace(/[\s()-]/g, '').replace(/^\+?20/, '').replace(/^0/, ''))) return { error: 'رقم الموبايل المصري غير صحيح.' };
    values[field.key] = value;
  }
  if (values.name.length < 3 || values.name.length > 100) return { error: 'اكتب الاسم بالكامل (٣ إلى ١٠٠ حرف).' };
  values.consentAt = new Date().toISOString();
  return { value: values };
}

// Keep the original root funnel compatible with the pre-platform database.
// Campaign-specific submissions fail closed rather than silently becoming original leads.
export async function normalizeForCampaign(store, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'بيانات الطلب غير مكتملة.' };
  if (!data.campaignSlug || data.campaignSlug === 'original') return normalizeSubmission(data);
  const campaign = await store.getCampaignBySlug(data.campaignSlug);
  if (!campaign || campaign.status !== 'published') return { error: 'الحملة غير متاحة لاستقبال الطلبات.' };
  const schema = await store.getFormSchema(campaign.id);
  if (!schema) return { error: 'نموذج الحملة غير متاح.' };
  if (usesOriginalForm(schema)) {
    const result = normalizeSubmission(data);
    if (result.error) return result;
    for (const field of originalLoanFields(campaign.slug)) {
      if (!fieldVisible(field, result.value)) continue;
      const answer = data[field.key];
      if (!field.options.includes(answer)) return { error: `اختار إجابة للسؤال: ${field.label}` };
      result.value[field.key] = answer;
    }
    return result;
  }
  return normalizeCampaignSubmission(data, schema, campaign.slug);
}
