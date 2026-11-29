/**
 * analytics.test.mjs — Phase 4 unit tests. No database, no network.
 * All fixtures are hand-built; every count is asserted exactly.
 * Run via `npm test` (node:test, node:assert/strict).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// Bearer auth for the route handlers reads ADMIN_TOKEN at call time.
process.env.ADMIN_TOKEN = 'test-admin-token-0123456789abcdef0123456789abcdef';

import {
  funnelMetrics, compareCampaigns, funnelDropOff, recommendations,
  validateSpendEntry, spendMatches
} from './lib/analytics.js';
import analyticsHandler from './api/admin/analytics.js';
import spendHandler from './api/admin/spend.js';

// ---------------------------------------------------------------- fixtures
const CAMPAIGN_ID = '11111111-1111-1111-1111-111111111111';

function lead(id, status, phoneHash, createdAt) {
  return { id, created_at: createdAt, campaign_id: CAMPAIGN_ID, status, phone_hash: phoneHash, score: 0 };
}

// 10 leads: 2 share a phone hash -> 9 unique, 1 duplicate.
// Statuses: new x4, contacted x2, no_answer x1, not_qualified x1, qualified x1, converted x1.
const fixtureLeads = [
  lead('L01', 'new', 'h1', '2026-11-02T10:00:00.000Z'),
  lead('L02', 'new', 'h2', '2026-11-02T11:00:00.000Z'),
  lead('L03', 'new', 'h3', '2026-11-03T10:00:00.000Z'),
  lead('L04', 'new', 'h4', '2026-11-03T11:00:00.000Z'),
  lead('L05', 'contacted', 'h5', '2026-11-04T10:00:00.000Z'),
  lead('L06', 'contacted', 'h6', '2026-11-04T11:00:00.000Z'),
  lead('L07', 'no_answer', 'h7', '2026-11-05T10:00:00.000Z'),
  lead('L08', 'not_qualified', 'h8', '2026-11-05T11:00:00.000Z'),
  lead('L09', 'qualified', 'h9', '2026-11-06T10:00:00.000Z'),
  lead('L10', 'converted', 'h9', '2026-11-06T11:00:00.000Z') // same phone as L09
];

const fixtureEvents = [
  // 20 anonymous page views + 3 views from 2 distinct leads = 22 visitors.
  ...Array.from({ length: 20 }, (_, i) => ({ type: 'page_view', created_at: `2026-11-02T09:${String(i).padStart(2, '0')}:00.000Z` })),
  { type: 'page_view', lead_id: 'L01', created_at: '2026-11-02T09:00:00.000Z' },
  { type: 'page_view', lead_id: 'L01', created_at: '2026-11-02T09:05:00.000Z' },
  { type: 'page_view', lead_id: 'L02', created_at: '2026-11-02T09:10:00.000Z' },
  // 10 distinct form starts (one per lead).
  ...['L01', 'L02', 'L03', 'L04', 'L05', 'L06', 'L07', 'L08', 'L09', 'L10'].map((id) => ({ type: 'form_start', lead_id: id, created_at: '2026-11-03T10:00:00.000Z' }))
];

const fixtureSpend = [
  { campaign_id: CAMPAIGN_ID, spend_date: '2026-11-02', platform: 'meta', spend: 600, impressions: 10000, clicks: 200, source: 'manual' },
  { campaign_id: CAMPAIGN_ID, spend_date: '2026-11-05', platform: 'meta', spend: 400, impressions: 5000, clicks: 100, source: 'manual' }
];

// ------------------------------------------------------- funnelMetrics
test('funnel metrics match fixture counts exactly', () => {
  const m = funnelMetrics({ leads: fixtureLeads, events: fixtureEvents, spend: fixtureSpend });
  assert.equal(m.visitors, 22);
  assert.equal(m.form_starts, 10);
  assert.equal(m.submissions, 10);
  assert.equal(m.unique_leads, 9);
  assert.equal(m.duplicate_leads, 1);
  assert.equal(m.qualified_leads, 1);
  assert.equal(m.contacted_leads, 5); // contacted x2 + no_answer + qualified + converted
  assert.equal(m.converted_leads, 1);
  assert.equal(m.impressions, 15000);
  assert.equal(m.clicks, 300);
  assert.equal(m.spend, 1000);
});

test('empty input yields zeros and nulls, never invented numbers', () => {
  const m = funnelMetrics({});
  assert.deepEqual(
    [m.visitors, m.form_starts, m.submissions, m.unique_leads, m.duplicate_leads,
      m.qualified_leads, m.contacted_leads, m.converted_leads, m.impressions, m.clicks, m.spend],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(m.cost_per_lead, null);
  assert.equal(m.cost_per_qualified_lead, null);
  assert.equal(m.cac, null);
  assert.equal(m.conversion_rate, null);
  assert.equal(m.qualification_rate, null);
  assert.equal(m.roas, null);
});

test('CPL / CPQL / CAC arithmetic', () => {
  const m = funnelMetrics({ leads: fixtureLeads, events: fixtureEvents, spend: fixtureSpend });
  assert.equal(m.cost_per_lead, 100); // 1000 / 10
  assert.equal(m.cost_per_qualified_lead, 1000); // 1000 / 1
  assert.equal(m.cac, 1000); // 1000 / 1
  assert.equal(m.conversion_rate, 0.1); // 1 / 10
  assert.equal(m.qualification_rate, 0.1); // 1 / 10
});

test('ROAS is null without revenue and correct with revenue', () => {
  const base = { leads: fixtureLeads, events: fixtureEvents, spend: fixtureSpend };
  assert.equal(funnelMetrics(base).roas, null);
  assert.equal(funnelMetrics({ ...base, revenue: 5000 }).roas, 5);
  assert.equal(funnelMetrics({ ...base, revenue: [{ amount: 3000 }, { amount: 2000 }] }).roas, 5);
  assert.equal(funnelMetrics({ ...base, revenue: 0 }).roas, 0);
  // No spend -> ROAS undefined even with revenue.
  assert.equal(funnelMetrics({ leads: fixtureLeads, revenue: 5000 }).roas, null);
});

test('date-range filtering is inclusive on both ends', () => {
  const inRange = funnelMetrics({
    leads: fixtureLeads, events: fixtureEvents, spend: fixtureSpend,
    from: '2026-11-02', to: '2026-11-03'
  });
  assert.equal(inRange.submissions, 4); // L01..L04 only
  assert.equal(inRange.spend, 600); // only the 2026-11-02 row
  assert.equal(inRange.visitors, 22); // all page views are on 2026-11-02

  const singleDay = funnelMetrics({
    leads: fixtureLeads, events: [], spend: fixtureSpend, from: '2026-11-05', to: '2026-11-05'
  });
  assert.equal(singleDay.submissions, 2); // L07, L08
  assert.equal(singleDay.spend, 400);

  const none = funnelMetrics({ leads: fixtureLeads, from: '2026-12-01', to: '2026-12-31' });
  assert.equal(none.submissions, 0);
  assert.equal(none.cost_per_lead, null);
});

// ----------------------------------------------------- compareCampaigns
test('campaign comparison ranks by cost per qualified lead, ties by volume', () => {
  const ranked = compareCampaigns([
    { campaign_id: 'A', spend: 1000, qualified_leads: 10, submissions: 100 }, // CPQL 100
    { campaign_id: 'B', spend: 500, qualified_leads: 10, submissions: 50 }, // CPQL 50
    { campaign_id: 'C', spend: 300, qualified_leads: 0, submissions: 30 }, // CPQL unknown -> last
    { campaign_id: 'D', spend: 200, qualified_leads: 4, submissions: 40 }, // CPQL 50, tie with B, less volume
    { campaign_id: 'E', spend: 100, qualified_leads: 2, submissions: 20 } // CPQL 50, tie, least volume
  ]);
  assert.deepEqual(ranked.map((r) => r.campaign_id), ['B', 'D', 'E', 'A', 'C']);
  assert.deepEqual(ranked.map((r) => r.rank), [1, 2, 3, 4, 5]);
  assert.equal(ranked[0].cost_per_qualified_lead, 50);
  assert.equal(ranked[4].cost_per_qualified_lead, null);
});

test('compareCampaigns does not mutate its input', () => {
  const input = [{ campaign_id: 'A', spend: 100, qualified_leads: 1, submissions: 5 }];
  const copy = JSON.parse(JSON.stringify(input));
  compareCampaigns(input);
  assert.deepEqual(input, copy);
});

// -------------------------------------------------------- funnelDropOff
test('drop-off identifies the weakest funnel step', () => {
  const metrics = {
    visitors: 100, form_starts: 50, submissions: 10,
    qualified_leads: 5, converted_leads: 1
  };
  const result = funnelDropOff(metrics);
  assert.equal(result.weakest_step, 'form_start_to_submission'); // 0.2, first of the tied minima
  assert.equal(result.weakest_rate, 0.2);
  assert.deepEqual(result.steps.map((s) => s.rate), [0.5, 0.2, 0.5, 0.2]);

  // Same input as raw data must give the same answer.
  // Fixture rates: 10/22 = 0.4545, 10/10 = 1, 1/10 = 0.1, 1/1 = 1.
  const fromRaw = funnelDropOff({ leads: fixtureLeads, events: fixtureEvents, spend: fixtureSpend });
  assert.equal(fromRaw.weakest_step, 'submission_to_qualified');
  assert.equal(fromRaw.weakest_rate, 0.1);
});

test('drop-off with no measurable step returns null weakest step', () => {
  const result = funnelDropOff(funnelMetrics({}));
  assert.equal(result.weakest_step, null);
  assert.equal(result.weakest_rate, null);
  assert.ok(result.steps.every((s) => s.rate === null));
});

// ------------------------------------------------------- recommendations
test('recommendations label observations vs hypotheses correctly', () => {
  const m = funnelMetrics({ leads: fixtureLeads, events: fixtureEvents, spend: fixtureSpend });
  const recs = recommendations(m);
  assert.ok(recs.length >= 3);
  const observations = recs.filter((r) => r.type === 'observation');
  const hypotheses = recs.filter((r) => r.type === 'hypothesis');
  assert.ok(observations.length >= 2, 'expected observation entries');
  assert.ok(hypotheses.length >= 1, 'expected hypothesis entries');
  // Every entry carries its label and evidence; hypotheses say so in text.
  for (const r of recs) {
    assert.ok(['observation', 'hypothesis'].includes(r.type));
    assert.equal(typeof r.text, 'string');
    assert.ok(r.text.length > 0);
    assert.ok(r.evidence && typeof r.evidence === 'object');
  }
  for (const h of hypotheses) assert.match(h.text, /فرضية/);
  // ROAS observation must state it is not computed, not invent a value.
  assert.ok(observations.some((o) => /ROAS/.test(o.text) && /غير محسوب/.test(o.text)));
  // No recommendation may mention applicant answers.
  assert.ok(!recs.some((r) => /workDetail|creditHistory|workAddress/i.test(r.text)));
});

test('recommendations on empty input report no data and invent nothing', () => {
  const recs = recommendations(funnelMetrics({}));
  assert.equal(recs.length, 1);
  assert.equal(recs[0].type, 'observation');
  assert.match(recs[0].text, /لا توجد بيانات/);
});

// ------------------------------------------------------- spend validation
test('spend validation rejects negative spend and bad dates, accepts valid entries', () => {
  const base = { campaign_id: CAMPAIGN_ID, spend_date: '2026-11-02', platform: 'meta', spend: 100 };
  assert.equal(validateSpendEntry({ ...base, spend: -5 }).error.includes('spend'), true);
  assert.equal(validateSpendEntry({ ...base, spend: 'abc' }).error.includes('spend'), true);
  assert.equal(validateSpendEntry({ ...base, spend_date: '2026-02-30' }).error.includes('spend_date'), true);
  assert.equal(validateSpendEntry({ ...base, spend_date: '02/11/2026' }).error.includes('spend_date'), true);
  assert.equal(validateSpendEntry({ ...base, impressions: -1 }).error.includes('impressions'), true);
  assert.equal(validateSpendEntry({ ...base, clicks: 1.5 }).error.includes('clicks'), true);
  assert.equal(validateSpendEntry({ ...base, source: 'other' }).error.includes('source'), true);
  assert.equal(validateSpendEntry({ ...base, campaign_id: '' }).error.includes('campaign_id'), true);
  const { value, error } = validateSpendEntry(base);
  assert.equal(error, undefined);
  assert.deepEqual(value, {
    campaign_id: CAMPAIGN_ID, spend_date: '2026-11-02', platform: 'meta',
    spend: 100, impressions: 0, clicks: 0, source: 'manual'
  });
});

test('spendMatches detects the unique-key collision', () => {
  const a = { campaign_id: CAMPAIGN_ID, spend_date: '2026-11-02', platform: 'meta', source: 'manual' };
  assert.equal(spendMatches(a, { ...a }), true);
  assert.equal(spendMatches(a, { ...a, platform: 'google' }), false);
  assert.equal(spendMatches(a, { ...a, source: 'meta' }), false);
});

// ------------------------------------------------------------ route tests
function mockReq({ method = 'GET', url = '/', body } = {}) {
  return {
    method, url, body,
    headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN}` },
    socket: { remoteAddress: '127.0.0.1' }
  };
}

function mockRes() {
  const res = {
    statusCode: 200, headers: {}, body: '',
    setHeader(name, value) { this.headers[name] = value; },
    end(data) { this.body = data; }
  };
  return res;
}

function jsonBody(res) { return JSON.parse(res.body); }

function fakeStore() {
  const campaigns = [{ id: CAMPAIGN_ID, slug: 'original', name: 'One Way Finance — Original', status: 'published', platform: 'meta' }];
  const spendRows = [...fixtureSpend.map((row, i) => ({ id: `sp-${i}`, ...row }))];
  const auditRows = [];
  return {
    campaigns, spendRows, auditRows,
    async getCampaignById(id) { return campaigns.find((c) => c.id === id) || null; },
    async getCampaignBySlug(slug) { return campaigns.find((c) => c.slug === slug) || null; },
    async listLeads({ campaignId, from, to } = {}) {
      return fixtureLeads.filter((l) => {
        if (campaignId && l.campaign_id !== campaignId) return false;
        const day = l.created_at.slice(0, 10);
        if (from && day < from) return false;
        if (to && day > to) return false;
        return true;
      });
    },
    async listEvents({ leadIds } = {}) {
      if (Array.isArray(leadIds)) return fixtureEvents.filter((e) => !e.lead_id || leadIds.includes(e.lead_id));
      return fixtureEvents;
    },
    async listSpend({ campaignId, from, to } = {}) {
      return spendRows.filter((r) => {
        if (campaignId && r.campaign_id !== campaignId) return false;
        if (from && r.spend_date < from) return false;
        if (to && r.spend_date > to) return false;
        return true;
      });
    },
    async recordSpend(entry) {
      const row = { id: `sp-${spendRows.length}`, ...entry };
      spendRows.push(row);
      return row;
    },
    async audit(entry) { auditRows.push(entry); }
  };
}

const noRateLimit = { rateLimited: async () => false };

test('GET /api/admin/analytics returns real metrics, no applicant answers', async () => {
  const store = fakeStore();
  const res = mockRes();
  await analyticsHandler(
    mockReq({ url: '/api/admin/analytics?campaign=original&from=2026-11-01&to=2026-11-30' }),
    res, { store, ...noRateLimit });
  assert.equal(res.statusCode, 200);
  const body = jsonBody(res);
  assert.equal(body.metrics.submissions, 10);
  assert.equal(body.metrics.unique_leads, 9);
  assert.equal(body.metrics.spend, 1000);
  assert.equal(body.metrics.roas, null);
  assert.equal(body.funnel.weakest_step, 'submission_to_qualified');
  assert.ok(Array.isArray(body.recommendations) && body.recommendations.length > 0);
  assert.equal(body.campaign.slug, 'original');
  // No applicant answers anywhere in the response.
  assert.ok(!/workDetail|creditHistory|workAddress|encrypted/.test(res.body));
});

test('GET /api/admin/analytics without campaign ranks campaigns', async () => {
  const store = fakeStore();
  const res = mockRes();
  await analyticsHandler(mockReq({ url: '/api/admin/analytics' }), res, { store, ...noRateLimit });
  assert.equal(res.statusCode, 200);
  const body = jsonBody(res);
  assert.equal(body.campaign, null);
  assert.equal(body.campaigns.length, 1);
  assert.equal(body.campaigns[0].campaign_id, CAMPAIGN_ID);
  assert.equal(body.campaigns[0].rank, 1);
});

test('GET /api/admin/analytics rejects unknown campaign and bad dates', async () => {
  const store = fakeStore();
  const res404 = mockRes();
  await analyticsHandler(mockReq({ url: '/api/admin/analytics?campaign=nope' }), res404, { store, ...noRateLimit });
  assert.equal(res404.statusCode, 404);
  const res400 = mockRes();
  await analyticsHandler(mockReq({ url: '/api/admin/analytics?from=2026-13-01' }), res400, { store, ...noRateLimit });
  assert.equal(res400.statusCode, 400);
});

test('analytics and spend routes require auth', async () => {
  const store = fakeStore();
  const req = mockReq({ url: '/api/admin/analytics' });
  req.headers = {};
  const res = mockRes();
  await analyticsHandler(req, res, { store, ...noRateLimit });
  assert.equal(res.statusCode, 401);
});

test('POST /api/admin/spend validates, writes audit, and rejects duplicates with 409', async () => {
  const store = fakeStore();
  const deps = { store, ...noRateLimit };
  const entry = { campaign_id: CAMPAIGN_ID, spend_date: '2026-11-07', platform: 'meta', spend: 250, impressions: 1000, clicks: 40 };

  const res201 = mockRes();
  await spendHandler(mockReq({ method: 'POST', url: '/api/admin/spend', body: entry }), res201, deps);
  assert.equal(res201.statusCode, 201);
  assert.equal(jsonBody(res201).spend.spend, 250);
  assert.equal(store.auditRows.length, 1);
  assert.equal(store.auditRows[0].action, 'spend_created');

  const res409 = mockRes();
  await spendHandler(mockReq({ method: 'POST', url: '/api/admin/spend', body: entry }), res409, deps);
  assert.equal(res409.statusCode, 409);
  assert.match(jsonBody(res409).error, /يوجد إدخال إنفاق/);

  const res400 = mockRes();
  await spendHandler(
    mockReq({ method: 'POST', url: '/api/admin/spend', body: { ...entry, spend_date: '2026-11-08', spend: -1 } }),
    res400, deps);
  assert.equal(res400.statusCode, 400);

  const res404 = mockRes();
  await spendHandler(
    mockReq({ method: 'POST', url: '/api/admin/spend', body: { ...entry, spend_date: '2026-11-08', campaign_id: '22222222-2222-2222-2222-222222222222' } }),
    res404, deps);
  assert.equal(res404.statusCode, 404);
});

test('GET /api/admin/spend lists entries filtered by campaign and date', async () => {
  const store = fakeStore();
  const res = mockRes();
  await spendHandler(
    mockReq({ url: '/api/admin/spend?campaign=original&from=2026-11-05&to=2026-11-05' }),
    res, { store, ...noRateLimit });
  assert.equal(res.statusCode, 200);
  const body = jsonBody(res);
  assert.equal(body.spend.length, 1);
  assert.equal(body.spend[0].spend, 400);
});
