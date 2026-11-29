/**
 * /api/admin/spend — manual ad-spend entries (table `ad_spend`).
 *
 * POST /api/admin/spend — body: { campaign_id, spend_date (YYYY-MM-DD),
 *   platform, spend, impressions?, clicks?, source? ('manual' default) }
 *   Server-side validation via lib/analytics.js validateSpendEntry.
 *   Campaign must exist; unique (campaign, date, platform, source) is
 *   enforced — duplicates return 409. Writes an audit_log row.
 * GET /api/admin/spend?campaign&from&to — lists entries (newest first
 *   from the store). `campaign` accepts a slug or uuid.
 *
 * Role-checked via lib/crm.js guard() (GAP-1 fix, 2026-11-29): spend entry
 * is Owner / Administrator / Media Buyer only; reads use the analytics
 * read roles (Owner, Administrator, Media Buyer, Sales Manager, Analyst).
 * Sales_agent is DENIED on both — its matrix "own" analytics scope is
 * undefined for aggregates until the Auth cutover defines it; fail closed
 * until then. Testability: handler(req, res, deps) with
 * deps = { store, rateLimited }; see api/admin/analytics.js.
 */
import { json, rateLimited as realRateLimited, readJson, requestError, sameOrigin } from '../../lib/server-api.js';
import { guard } from '../../lib/crm.js';
import { spendMatches, validateSpendEntry } from '../../lib/analytics.js';
import { createSupabaseStore } from '../../lib/store.js';

function queryParams(req) {
  if (req.query && typeof req.query === 'object') return req.query;
  try {
    return Object.fromEntries(new URL(req.url || '/', 'http://localhost').searchParams.entries());
  } catch {
    return {};
  }
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

async function resolveCampaign(store, campaignParam) {
  if (!campaignParam) return null;
  let campaign = null;
  if (isUuid(campaignParam)) campaign = await store.getCampaignById(campaignParam);
  if (!campaign) campaign = await store.getCampaignBySlug(campaignParam);
  return campaign;
}

async function handleGet(req, res, store) {
  const { campaign: campaignParam, from, to } = queryParams(req);
  const campaign = await resolveCampaign(store, campaignParam);
  if (campaignParam && !campaign) {
    return json(res, 404, { error: 'الحملة غير موجودة.' });
  }
  const rows = await store.listSpend({ campaignId: campaign ? campaign.id : null, from, to });
  return json(res, 200, { spend: rows });
}

async function handlePost(req, res, store) {
  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    return json(res, error.status || 400, { error: error.message || 'بيانات غير صحيحة.' });
  }
  const { value, error } = validateSpendEntry(body);
  if (error) return json(res, 400, { error });

  const campaign = await store.getCampaignById(value.campaign_id)
    || await store.getCampaignBySlug(value.campaign_id);
  if (!campaign) return json(res, 404, { error: 'الحملة غير موجودة.' });
  const entry = { ...value, campaign_id: campaign.id };

  const existing = await store.listSpend({
    campaignId: campaign.id, from: entry.spend_date, to: entry.spend_date
  });
  if (existing.some((row) => spendMatches(row, entry))) {
    return json(res, 409, { error: 'يوجد إدخال إنفاق بنفس الحملة والتاريخ والمنصة والمصدر.' });
  }

  let created;
  try {
    created = await store.recordSpend(entry);
  } catch (err) {
    if (err.status === 409) return json(res, 409, { error: err.message });
    throw err;
  }

  // Audit log: best-effort — a logging failure must not lose the spend row,
  // but it is reported so the gap is visible.
  try {
    await store.audit({
      action: 'spend_created',
      entity: 'ad_spend',
      entity_id: created?.id ? String(created.id) : null,
      details: { campaign_id: campaign.id, spend_date: entry.spend_date, platform: entry.platform, spend: entry.spend, source: entry.source }
    });
  } catch (auditError) {
    console.error('audit_log write failed for spend entry:', auditError.message);
  }

  return json(res, 201, { spend: created || entry });
}

export default async function handler(req, res, deps = {}) {
  if (!['GET', 'POST'].includes(req.method)) {
    res.setHeader('allow', 'GET, POST');
    return json(res, 405, { error: 'الطريقة غير مسموحة.' });
  }
  try {
    if (!sameOrigin(req)) return json(res, 403, { error: 'مصدر الطلب غير مسموح.' });
    const rateLimited = deps.rateLimited || realRateLimited;
    if (await rateLimited(req, 'admin')) return json(res, 429, { error: 'محاولات كتير في وقت قصير. حاول بعد دقيقة.' });
    const store = deps.store || createSupabaseStore();
    const roles = req.method === 'POST'
      ? ['owner', 'administrator', 'media_buyer']
      : ['owner', 'administrator', 'media_buyer', 'sales_manager', 'analyst'];
    const caller = await guard(req, res, store, roles);
    if (!caller) return;

    if (req.method === 'GET') return handleGet(req, res, store);
    return handlePost(req, res, store);
  } catch (error) { return requestError(error, res); }
}
