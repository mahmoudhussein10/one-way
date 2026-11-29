/**
 * lib/analytics.js — advertising intelligence, pure functions only.
 *
 * Every function here works on plain data arrays (leads metadata, funnel
 * events, spend rows). No database, no network, no environment access, so
 * the whole module is unit-testable with hand-built fixtures
 * (see analytics.test.mjs).
 *
 * Privacy: these functions only ever see lead METADATA (campaign, status,
 * phone hash, score, attribution). Applicant answers are never passed in
 * and must never be passed to any ad platform.
 *
 * Conventions:
 * - Counts are integers; money is rounded to 2 decimals, rates to 4.
 * - A rate or unit cost whose denominator is zero is `null` (unknown),
 *   never 0 and never invented. Empty input yields zeros / nulls.
 * - Date-range filtering is INCLUSIVE on both ends. A bare `YYYY-MM-DD`
 *   `from` means the start of that day and a bare `to` means the end of
 *   that day (UTC).
 * - ROAS is `null` unless reliable revenue data is supplied. Never
 *   fabricate ROAS.
 */

const CONTACTED_STATUSES = new Set([
  'contacted',
  'no_answer', // contact attempted
  'interested',
  'qualified',
  'documents_pending',
  'approved',
  'converted'
]);

const QUALIFIED_STATUS = 'qualified';
const CONVERTED_STATUS = 'converted';

function round(value, places) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function pick(row, ...keys) {
  if (!row || typeof row !== 'object') return undefined;
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) return row[key];
  }
  return undefined;
}

function toMs(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

/** Parse a range bound: bare YYYY-MM-DD `from` -> start of day, `to` -> end of day. */
function rangeBound(value, isTo) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return Date.parse(isTo ? `${value}T23:59:59.999Z` : `${value}T00:00:00.000Z`);
  }
  return toMs(value);
}

function inRange(ms, fromMs, toMs) {
  if (ms === null) return false;
  if (fromMs !== null && ms < fromMs) return false;
  if (toMs !== null && ms > toMs) return false;
  return true;
}

function numeric(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Count events of one type, deduplicating by lead when a lead id is present.
 * Anonymous events (no lead id) each count once — page views by visitors who
 * never submitted have no lead id, so they cannot be deduplicated and the
 * count is an upper bound on unique visitors. This is documented, not hidden.
 */
function countEvents(events, type) {
  const seen = new Set();
  let count = 0;
  for (const event of events) {
    if (pick(event, 'type') !== type) continue;
    const leadId = pick(event, 'lead_id', 'leadId');
    if (leadId === undefined) { count += 1; continue; }
    if (!seen.has(leadId)) { seen.add(leadId); count += 1; }
  }
  return count;
}

function totalRevenue(revenue) {
  if (revenue === undefined || revenue === null) return null;
  if (typeof revenue === 'number') return Number.isFinite(revenue) ? revenue : null;
  if (Array.isArray(revenue)) {
    let total = 0;
    for (const row of revenue) total += numeric(pick(row, 'amount', 'revenue', 'value'));
    return total;
  }
  return null;
}

/**
 * Funnel + spend metrics for one campaign (or all campaigns) over a range.
 *
 * @param {object} input
 * @param {Array}  input.leads   lead metadata rows: {created_at|createdAt,
 *   campaign_id|campaignId, status, phone_hash|phoneHash}
 * @param {Array}  input.events  funnel events: {type, lead_id|leadId,
 *   created_at|createdAt}; types page_view, form_start, form_submit
 * @param {Array}  input.spend   spend rows: {spend, spend_date|spendDate,
 *   campaign_id|campaignId, impressions, clicks}
 * @param {string} [input.from]  inclusive lower bound (YYYY-MM-DD or ISO)
 * @param {string} [input.to]    inclusive upper bound (YYYY-MM-DD or ISO)
 * @param {number|Array} [input.revenue] reliable revenue only: a total
 *   number, or rows with {amount}. Omitted -> roas is null.
 */
export function funnelMetrics({ leads = [], events = [], spend = [], from, to, revenue } = {}) {
  const fromBound = rangeBound(from, false);
  const toBound = rangeBound(to, true);

  const inWindowLeads = (leads || []).filter((lead) =>
    inRange(toMs(pick(lead, 'created_at', 'createdAt')), fromBound, toBound));
  const inWindowEvents = (events || []).filter((event) =>
    inRange(toMs(pick(event, 'created_at', 'createdAt')), fromBound, toBound));
  const inWindowSpend = (spend || []).filter((row) =>
    inRange(toMs(pick(row, 'spend_date', 'spendDate')), fromBound, toBound));

  const visitors = countEvents(inWindowEvents, 'page_view');
  const formStarts = countEvents(inWindowEvents, 'form_start');
  const submissions = inWindowLeads.length;

  const seenPhones = new Set();
  let uniqueLeads = 0;
  for (const lead of inWindowLeads) {
    const hash = pick(lead, 'phone_hash', 'phoneHash');
    if (hash === undefined) { uniqueLeads += 1; continue; }
    if (!seenPhones.has(hash)) { seenPhones.add(hash); uniqueLeads += 1; }
  }
  const duplicateLeads = submissions - uniqueLeads;

  let qualifiedLeads = 0;
  let contactedLeads = 0;
  let convertedLeads = 0;
  for (const lead of inWindowLeads) {
    const status = pick(lead, 'status');
    if (status === QUALIFIED_STATUS) qualifiedLeads += 1;
    if (CONTACTED_STATUSES.has(status)) contactedLeads += 1;
    if (status === CONVERTED_STATUS) convertedLeads += 1;
  }

  let spendTotal = 0;
  let impressions = 0;
  let clicks = 0;
  for (const row of inWindowSpend) {
    spendTotal += numeric(pick(row, 'spend'));
    impressions += Math.trunc(numeric(pick(row, 'impressions')));
    clicks += Math.trunc(numeric(pick(row, 'clicks')));
  }
  spendTotal = round(spendTotal, 2);

  const revenueTotal = totalRevenue(revenue);

  return {
    visitors,
    form_starts: formStarts,
    submissions,
    unique_leads: uniqueLeads,
    duplicate_leads: duplicateLeads,
    qualified_leads: qualifiedLeads,
    contacted_leads: contactedLeads,
    converted_leads: convertedLeads,
    impressions,
    clicks,
    spend: spendTotal,
    cost_per_lead: submissions > 0 ? round(spendTotal / submissions, 2) : null,
    cost_per_qualified_lead: qualifiedLeads > 0 ? round(spendTotal / qualifiedLeads, 2) : null,
    cac: convertedLeads > 0 ? round(spendTotal / convertedLeads, 2) : null,
    conversion_rate: submissions > 0 ? round(convertedLeads / submissions, 4) : null,
    qualification_rate: submissions > 0 ? round(qualifiedLeads / submissions, 4) : null,
    // ROAS only when reliable revenue data was supplied AND spend > 0.
    roas: revenueTotal !== null && spendTotal > 0 ? round(revenueTotal / spendTotal, 4) : null,
    revenue: revenueTotal
  };
}

const FUNNEL_STEPS = [
  { step: 'visitor_to_form_start', from: 'visitors', to: 'form_starts' },
  { step: 'form_start_to_submission', from: 'form_starts', to: 'submissions' },
  { step: 'submission_to_qualified', from: 'submissions', to: 'qualified_leads' },
  { step: 'qualified_to_converted', from: 'qualified_leads', to: 'converted_leads' }
];

/**
 * Identify the weakest funnel step. Accepts either a metrics object (as
 * returned by funnelMetrics) or the same raw input funnelMetrics takes.
 * Steps with a zero denominator have no measurable rate and are skipped.
 * Returns { steps: [{step, from_value, to_value, rate}], weakest_step,
 * weakest_rate } — weakest_* are null when no step has a measurable rate.
 */
export function funnelDropOff(input = {}) {
  const metrics = Array.isArray(input.leads) || Array.isArray(input.events)
    ? funnelMetrics(input)
    : input;
  const steps = FUNNEL_STEPS.map(({ step, from, to }) => {
    const fromValue = numeric(metrics[from]);
    const toValue = numeric(metrics[to]);
    return {
      step,
      from,
      to,
      from_value: fromValue,
      to_value: toValue,
      rate: fromValue > 0 ? round(toValue / fromValue, 4) : null
    };
  });
  let weakest = null;
  for (const step of steps) {
    if (step.rate === null) continue;
    if (weakest === null || step.rate < weakest.rate) weakest = step;
  }
  return {
    steps,
    weakest_step: weakest ? weakest.step : null,
    weakest_rate: weakest ? weakest.rate : null
  };
}

/**
 * Rank campaigns by cost per qualified lead (ascending). Ties are broken by
 * volume: more qualified leads first, then more submissions. Campaigns with
 * no qualified leads (CPQL unknown) rank last, ordered by submissions.
 * Returns a NEW array with {rank, cost_per_qualified_lead} added; input is
 * not mutated. Each item needs spend + qualified_leads (+ submissions for
 * tie-breaking); snake_case or camelCase field names are accepted.
 */
export function compareCampaigns(campaignMetrics = []) {
  const rows = (campaignMetrics || []).map((item) => {
    const spend = numeric(pick(item, 'spend'));
    const qualified = Math.trunc(numeric(pick(item, 'qualified_leads', 'qualifiedLeads')));
    const submissions = Math.trunc(numeric(pick(item, 'submissions', 'leads', 'total_leads')));
    return {
      ...item,
      spend,
      qualified_leads: qualified,
      submissions,
      cost_per_qualified_lead: qualified > 0 ? round(spend / qualified, 2) : null
    };
  });
  rows.sort((a, b) => {
    const aCpql = a.cost_per_qualified_lead;
    const bCpql = b.cost_per_qualified_lead;
    if (aCpql !== null && bCpql !== null && aCpql !== bCpql) return aCpql - bCpql;
    if (aCpql !== null && bCpql === null) return -1;
    if (aCpql === null && bCpql !== null) return 1;
    if (a.qualified_leads !== b.qualified_leads) return b.qualified_leads - a.qualified_leads;
    return b.submissions - a.submissions;
  });
  return rows.map((row, index) => ({ ...row, rank: index + 1 }));
}

/**
 * Recommendations from one metrics object (as returned by funnelMetrics).
 * Two kinds, always distinguished by `type`:
 * - 'observation': a statement computed directly from the supplied data.
 * - 'hypothesis': an interpretation or suggested cause. Hypotheses are
 *   explicitly labeled as such and are never presented as facts.
 * Never invents numbers, benchmarks, or causes not visible in the data.
 */
export function recommendations(metrics = {}) {
  const m = metrics && typeof metrics === 'object' ? metrics : {};
  const submissions = numeric(m.submissions);
  const visitors = numeric(m.visitors);
  const spend = numeric(m.spend);
  const out = [];

  if (visitors === 0 && submissions === 0 && spend === 0) {
    out.push({
      type: 'observation',
      text: 'لا توجد بيانات في النطاق المطلوب: لا زيارات ولا طلبات ولا إنفاق مسجل.',
      evidence: { visitors: 0, submissions: 0, spend: 0 }
    });
    return out;
  }

  out.push({
    type: 'observation',
    text: `الفانل في النطاق: ${visitors} زيارة، ${numeric(m.form_starts)} بداية نموذج، ` +
      `${submissions} طلب (${numeric(m.unique_leads)} فريد، ${numeric(m.duplicate_leads)} مكرر)، ` +
      `${numeric(m.qualified_leads)} مؤهل، ${numeric(m.converted_leads)} محوّل.`,
    evidence: {
      visitors,
      form_starts: numeric(m.form_starts),
      submissions,
      unique_leads: numeric(m.unique_leads),
      duplicate_leads: numeric(m.duplicate_leads),
      qualified_leads: numeric(m.qualified_leads),
      converted_leads: numeric(m.converted_leads)
    }
  });

  if (spend > 0 && submissions === 0) {
    out.push({
      type: 'observation',
      text: `تم إنفاق ${spend} جنيه بدون أي طلبات في النطاق.`,
      evidence: { spend, submissions: 0 }
    });
    out.push({
      type: 'hypothesis',
      text: 'فرضية: الإنفاق قد يكون موجّهًا لصفحة أو حملة مختلفة عن صفحة النموذج، أو أن التتبع (UTM / attribution) غير مضبوط — تحقق من ربط الحملة قبل زيادة الإنفاق.',
      evidence: { spend, submissions: 0 }
    });
    return out;
  }

  if (spend > 0 && m.cost_per_lead !== null && m.cost_per_lead !== undefined) {
    out.push({
      type: 'observation',
      text: `تكلفة الطلب الواحد ${m.cost_per_lead} جنيه، وتكلفة الطلب المؤهل الواحد ` +
        `${m.cost_per_qualified_lead === null || m.cost_per_qualified_lead === undefined ? 'غير محسوبة (لا طلبات مؤهلة)' : `${m.cost_per_qualified_lead} جنيه`}.`,
      evidence: { spend, cost_per_lead: m.cost_per_lead, cost_per_qualified_lead: m.cost_per_qualified_lead ?? null }
    });
  }

  if (m.roas === null || m.roas === undefined) {
    out.push({
      type: 'observation',
      text: 'العائد على الإنفاق الإعلاني (ROAS) غير محسوب: لا توجد بيانات إيرادات موثوقة في النطاق.',
      evidence: { roas: null }
    });
  }

  const dropOff = funnelDropOff(m);
  if (dropOff.weakest_step) {
    const weakest = dropOff.steps.find((s) => s.step === dropOff.weakest_step);
    out.push({
      type: 'observation',
      text: `أضعف خطوة في الفانل هي ${dropOff.weakest_step}: ${weakest.from_value} ← ${weakest.to_value} (معدل ${dropOff.weakest_rate}).`,
      evidence: { weakest_step: dropOff.weakest_step, weakest_rate: dropOff.weakest_rate, steps: dropOff.steps }
    });
    const hypothesisByStep = {
      visitor_to_form_start: 'فرضية: رسالة الإعلان أو الصفحة قد لا تطابق توقع الزائر — راجع توافق عنوان الإعلان مع محتوى الصفحة وسرعة تحميلها.',
      form_start_to_submission: 'فرضية: النموذج قد يكون طويلًا أو يطلب بيانات حساسة مبكرًا — راجع عدد الحقول والخطوات، وتأكد أن زر الإرسال يعمل على الموبايل.',
      submission_to_qualified: 'فرضية: معايير التأهيل أو جودة الطلبات الواردة قد تحتاج مراجعة — قارن مصادر الطلبات (الحملات) بمعدلات التأهيل لكل مصدر.',
      qualified_to_converted: 'فرضية: المتابعة بعد التأهيل قد تكون بطيئة أو غير كافية — راجع زمن أول تواصل مع الطلبات المؤهلة.'
    };
    out.push({
      type: 'hypothesis',
      text: hypothesisByStep[dropOff.weakest_step] || 'فرضية: راجع أضعف خطوة في الفانل قبل تغيير الإنفاق.',
      evidence: { weakest_step: dropOff.weakest_step, weakest_rate: dropOff.weakest_rate }
    });
  }

  if (numeric(m.qualified_leads) > 0 && numeric(m.converted_leads) === 0) {
    out.push({
      type: 'hypothesis',
      text: 'فرضية: توجد طلبات مؤهلة لم تتحول بعد — قد تكون قيد المتابعة أو بانتظار مستندات؛ راجع حالات المتابعة (follow_up_at) قبل الحكم على الحملة.',
      evidence: { qualified_leads: numeric(m.qualified_leads), converted_leads: 0 }
    });
  }

  if (numeric(m.duplicate_leads) > 0 && submissions > 0) {
    out.push({
      type: 'observation',
      text: `الطلبات المكررة ${numeric(m.duplicate_leads)} من ${submissions} — راجعها قبل احتساب تكلفة الطلب الفريد.`,
      evidence: { duplicate_leads: numeric(m.duplicate_leads), submissions }
    });
  }

  return out;
}

/**
 * Validate one manual spend entry (server-side rules, shared by the
 * POST /api/admin/spend route and its tests).
 * Returns { value } with a normalized entry, or { error } (Arabic message).
 * Unique (campaign, date, platform, source) is enforced by the route/store,
 * not here — this function validates shape only.
 */
export function validateSpendEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { error: 'بيانات الإنفاق غير مكتملة.' };
  }
  const campaignId = typeof entry.campaign_id === 'string' ? entry.campaign_id.trim()
    : typeof entry.campaignId === 'string' ? entry.campaignId.trim() : '';
  if (!campaignId) return { error: 'campaign_id مطلوب.' };

  const spendDate = typeof entry.spend_date === 'string' ? entry.spend_date.trim()
    : typeof entry.spendDate === 'string' ? entry.spendDate.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(spendDate) || Number.isNaN(Date.parse(`${spendDate}T00:00:00.000Z`))) {
    return { error: 'spend_date غير صحيح. استخدم صيغة YYYY-MM-DD.' };
  }
  // Reject impossible calendar dates that Date.parse normalizes (e.g. 2026-02-30).
  const [y, mo, d] = spendDate.split('-').map(Number);
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return { error: 'spend_date غير صحيح. استخدم صيغة YYYY-MM-DD.' };
  }

  const platform = typeof entry.platform === 'string' ? entry.platform.trim() : '';
  if (!platform || platform.length > 100) return { error: 'platform مطلوب (حتى 100 حرف).' };

  const spend = typeof entry.spend === 'number' ? entry.spend : Number(entry.spend);
  if (!Number.isFinite(spend) || spend < 0) return { error: 'spend يجب أن يكون رقمًا أكبر من أو يساوي صفر.' };

  const intField = (value, name) => {
    if (value === undefined || value === null || value === '') return 0;
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(n) || n < 0) return { error: `${name} يجب أن يكون عددًا صحيحًا أكبر من أو يساوي صفر.` };
    return n;
  };
  const impressions = intField(entry.impressions, 'impressions');
  if (impressions && typeof impressions === 'object') return impressions;
  const clicks = intField(entry.clicks, 'clicks');
  if (clicks && typeof clicks === 'object') return clicks;

  const source = entry.source === undefined || entry.source === null || entry.source === ''
    ? 'manual' : String(entry.source).trim();
  if (source !== 'manual' && source !== 'meta') {
    return { error: "source يجب أن يكون 'manual' أو 'meta'." };
  }

  return {
    value: {
      campaign_id: campaignId,
      spend_date: spendDate,
      platform,
      spend: round(spend, 2),
      impressions,
      clicks,
      source
    }
  };
}

/** True when two spend rows collide on the unique (campaign, date, platform, source) key. */
export function spendMatches(a, b) {
  if (!a || !b) return false;
  return pick(a, 'campaign_id', 'campaignId') === pick(b, 'campaign_id', 'campaignId')
    && pick(a, 'spend_date', 'spendDate') === pick(b, 'spend_date', 'spendDate')
    && pick(a, 'platform') === pick(b, 'platform')
    && (pick(a, 'source') || 'manual') === (pick(b, 'source') || 'manual');
}
