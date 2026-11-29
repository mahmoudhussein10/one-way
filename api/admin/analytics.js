/**
 * GET /api/admin/analytics?campaign&from&to
 *
 * Role-checked via lib/crm.js guard() (GAP-1 fix, 2026-11-29): the old
 * authorized()-only check let any authenticated caller (including a
 * sales_agent) read unscoped analytics. Read roles: Owner, Administrator,
 * Media Buyer, Sales Manager, Analyst. Sales_agent is DENIED here — the
 * matrix grants it analytics "own" only, and "own" is undefined for
 * aggregates until the Auth cutover defines lead-ownership scoping;
 * fail closed until then. (In the legacy-token transitional state
 * guard() resolves every authenticated caller as Owner, so enforcement
 * activates fully once a real store.getCaller exists at the cutover.)
 *
 * Loads lead metadata + lead_events + ad_spend through the injected store
 * (default: the Supabase REST adapter in lib/store.js), computes
 * metrics with the pure functions in lib/analytics.js, and returns JSON.
 *
 * The response contains AGGREGATES + metadata only. Applicant answers are
 * never selected from the database and never appear in the response.
 *
 * Query params:
 *   campaign — campaign slug or uuid (optional; omitted = all campaigns,
 *     with a per-campaign ranking included)
 *   from, to — inclusive dates, YYYY-MM-DD
 *
 * Testability: handler(req, res, deps) where deps = { store, rateLimited }.
 * Vercel calls it with (req, res); tests inject a fake store and a stubbed
 * rate limiter. req.query is honoured when present (Vercel), otherwise the
 * query string is parsed from req.url.
 */
import { json, rateLimited as realRateLimited, requestError, sameOrigin } from '../../lib/server-api.js';
import { guard } from '../../lib/crm.js';
import { compareCampaigns, funnelDropOff, funnelMetrics, recommendations } from '../../lib/analytics.js';
import { createSupabaseStore } from '../../lib/store.js';

function queryParams(req) {
  if (req.query && typeof req.query === 'object') return req.query;
  try {
    return Object.fromEntries(new URL(req.url || '/', 'http://localhost').searchParams.entries());
  } catch {
    return {};
  }
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d;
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

export default async function handler(req, res, deps = {}) {
  if (req.method !== 'GET') { res.setHeader('allow', 'GET'); return json(res, 405, { error: 'الطريقة غير مسموحة.' }); }
  try {
    if (!sameOrigin(req)) return json(res, 403, { error: 'مصدر الطلب غير مسموح.' });
    const rateLimited = deps.rateLimited || realRateLimited;
    if (await rateLimited(req, 'admin')) return json(res, 429, { error: 'محاولات كتير في وقت قصير. حاول بعد دقيقة.' });
    const store = deps.store || createSupabaseStore();
    const caller = await guard(req, res, store, ['owner', 'administrator', 'media_buyer', 'sales_manager', 'analyst']);
    if (!caller) return;

    const { campaign: campaignParam, from, to } = queryParams(req);
    if ((from && !isValidDate(from)) || (to && !isValidDate(to))) {
      return json(res, 400, { error: 'التاريخ غير صحيح. استخدم صيغة YYYY-MM-DD.' });
    }
    if (from && to && from > to) {
      return json(res, 400, { error: 'تاريخ البداية يجب أن يكون قبل تاريخ النهاية.' });
    }

    const campaign = await resolveCampaign(store, campaignParam);
    if (campaignParam && !campaign) {
      return json(res, 404, { error: 'الحملة غير موجودة.' });
    }
    const campaignId = campaign ? campaign.id : null;

    // lib/store.js listLeads() is paginated ({ leads, total, page, pageSize });
    // page through ALL matching leads — analytics must never silently
    // compute on only the first page (default pageSize 20). Fake stores in
    // tests may return a plain array; accept both shapes.
    const leads = [];
    for (let page = 1; ; page++) {
      const result = await store.listLeads({ campaignId, from, to, page, pageSize: 200 });
      const batch = Array.isArray(result) ? result : (result.leads || []);
      leads.push(...batch);
      if (batch.length < 200) break;
      if (!Array.isArray(result) && result.total !== null && result.total !== undefined && leads.length >= result.total) break;
    }
    const leadIds = leads.map((lead) => lead.id);
    const events = await store.listEvents({ from, to, leadIds: campaignId ? leadIds : undefined });
    // Events carry no campaign_id; when scoped to a campaign, keep only
    // events belonging to that campaign's leads.
    const scopedEvents = campaignId
      ? events.filter((event) => leadIds.includes(event.lead_id ?? event.leadId))
      : events;
    const spend = await store.listSpend({ campaignId, from, to });

    const metrics = funnelMetrics({ leads, events: scopedEvents, spend, from, to });
    const funnel = funnelDropOff(metrics);
    const recs = recommendations(metrics);

    const response = {
      campaign: campaign ? { id: campaign.id, slug: campaign.slug, name: campaign.name } : null,
      from: from || null,
      to: to || null,
      metrics,
      funnel,
      recommendations: recs
    };

    // No campaign filter: rank every campaign present in the data.
    if (!campaignId) {
      const byCampaign = new Map();
      for (const lead of leads) {
        const id = lead.campaign_id ?? lead.campaignId ?? 'unknown';
        if (!byCampaign.has(id)) byCampaign.set(id, { campaign_id: id, leads: [], spend: [] });
        byCampaign.get(id).leads.push(lead);
      }
      for (const row of spend) {
        const id = row.campaign_id ?? row.campaignId ?? 'unknown';
        if (!byCampaign.has(id)) byCampaign.set(id, { campaign_id: id, leads: [], spend: [] });
        byCampaign.get(id).spend.push(row);
      }
      const perCampaign = [...byCampaign.values()].map(({ campaign_id, leads: cLeads, spend: cSpend }) => {
        const cLeadIds = new Set(cLeads.map((lead) => lead.id));
        const cEvents = scopedEvents.filter((event) => cLeadIds.has(event.lead_id ?? event.leadId));
        const m = funnelMetrics({ leads: cLeads, events: cEvents, spend: cSpend, from, to });
        return { campaign_id, ...m };
      });
      response.campaigns = compareCampaigns(perCampaign);
    }

    return json(res, 200, response);
  } catch (error) { return requestError(error, res); }
}
