import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { repaymentMarker, leadSummaryFields, summarizeLeads } from './lib/crm.js';
import { queryCustomers } from './lib/customer-query.js';
import { encrypt } from './lib/server-api.js';

test('repayment marker maps every canonical creditHistory value', () => {
  assert.deepEqual(repaymentMarker('regular'), { key: 'regular', label: 'ملتزم بالسداد', tone: 'good' });
  assert.equal(repaymentMarker('sometimes_late').tone, 'warn');
  assert.equal(repaymentMarker('currently_late').tone, 'bad');
  assert.equal(repaymentMarker('unknown').tone, 'unknown');
});

test('repayment marker accepts Arabic labels and missing values', () => {
  assert.equal(repaymentMarker('ملتزم بالسداد').key, 'regular');
  assert.equal(repaymentMarker('حصل تأخير أحيانًا').key, 'sometimes_late');
  assert.equal(repaymentMarker('عندي تأخير حالي').key, 'currently_late');
  assert.equal(repaymentMarker('غير ملتزم بالسداد').key, 'currently_late');
  assert.equal(repaymentMarker('مش عارف أو ما تعاملتش ائتمانيًا').key, 'unknown');
  assert.equal(repaymentMarker('').label, 'سجل السداد غير مذكور');
  assert.equal(repaymentMarker(undefined).tone, 'unknown');
  assert.equal(repaymentMarker(null).tone, 'unknown');
});

test('lead summary fields expose only name, phone and marker', () => {
  const summary = leadSummaryFields({
    name: 'عميل تجريبي', phone: '01012345678', creditHistory: 'regular',
    creditHistoryLabel: 'ملتزم بالسداد', workAddress: 'سرّي', consent: true,
  });
  assert.equal(summary.name, 'عميل تجريبي');
  assert.equal(summary.phone, '01012345678');
  assert.equal(summary.repayment.key, 'regular');
  assert.equal(summary.workAddress, undefined);
  assert.equal(summary.consent, undefined);
});

test('summarizeLeads counts today, marker groups and statuses', () => {
  const now = new Date('2026-12-12T12:00:00');
  const rows = [
    { created_at: '2026-12-12T09:00:00', status: 'new', repayment: repaymentMarker('regular') },
    { created_at: '2026-12-12T10:00:00', status: 'contacted', repayment: repaymentMarker('currently_late') },
    { created_at: '2026-12-11T10:00:00', status: 'new', repayment: repaymentMarker('sometimes_late') },
    { created_at: '2026-12-10T10:00:00', status: 'approved', repayment: repaymentMarker('unknown') },
  ];
  const s = summarizeLeads(rows, now);
  assert.equal(s.total, 4);
  assert.equal(s.today, 2);
  assert.equal(s.regular, 1);
  assert.equal(s.late, 2);
  assert.equal(s.unknown, 1);
  assert.equal(s.by_status.new, 2);
  assert.equal(s.by_status.approved, 1);
});

test('credit filter + summary fields work over encrypted records', async () => {
  process.env.LEADS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  const base = { name: 'عميل تجريبي', phone: '01012345678' };
  const records = [
    { id: 'a', status: 'new', created_at: '2026-12-12T09:00:00Z', encrypted: encrypt({ ...base, creditHistory: 'regular' }) },
    { id: 'b', status: 'new', created_at: '2026-12-12T09:05:00Z', encrypted: encrypt({ ...base, name: 'عميل آخر', creditHistory: 'currently_late' }) },
    { id: 'c', status: 'new', created_at: '2026-12-12T09:10:00Z', encrypted: encrypt({ ...base, name: 'عميل ثالث', creditHistory: 'sometimes_late' }) },
  ];
  const store = { listLeads: async () => ({ leads: records, total: records.length }) };

  const regular = await queryCustomers(store, {}, { credit: 'regular' }, { includeSummary: true });
  assert.equal(regular.length, 1);
  assert.equal(regular[0].id, 'a');
  assert.equal(regular[0].name, 'عميل تجريبي');
  assert.equal(regular[0].repayment.label, 'ملتزم بالسداد');
  assert.equal(regular[0].answers, undefined);

  const late = await queryCustomers(store, {}, { credit: 'late' }, { includeSummary: true });
  assert.deepEqual(late.map((r) => r.id).sort(), ['b', 'c']);

  const all = await queryCustomers(store, {}, {}, { includeSummary: true });
  assert.equal(summarizeLeads(all).regular, 1);
  assert.equal(summarizeLeads(all).late, 2);
});

test('lead details expand inline under the card, no bottom panel', async () => {
  const { readFile } = await import('node:fs/promises');
  const [html, js] = await Promise.all([
    readFile(new URL('./dashboard.html', import.meta.url), 'utf8'),
    readFile(new URL('./dashboard.js', import.meta.url), 'utf8'),
  ]);
  assert.equal(html.includes('leadDetailCard'), false);
  assert.equal(js.includes('leadDetailCard'), false);
  assert.match(js, /lead-inline-detail/);
  assert.match(js, /data-lead-card/);
  assert.match(js, /إغلاق التفاصيل/);
  assert.match(js, /aria-expanded/);
  // Single-open accordion: opening closes any previously open detail first.
  assert.match(js, /closeLeadDetail\(\);\n  const card = leadCardEl\(id\);/);
});

test('individual contact actions remain separate from campaign management and group tools', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('./dashboard.html', import.meta.url), 'utf8');
  const js = await readFile(new URL('./dashboard.js', import.meta.url), 'utf8');
  assert.doesNotMatch(html + js, /جروب|bulkCopyWaBtn|data-toggle-sent|data-select-lead|sentToGroupIds/);
  assert.match(html, /hidden type="button" data-section="campaigns"/);
  assert.match(html, /hidden type="button" data-section="settings"/);
  const actions = js.match(/<div class="contact-actions">([\s\S]*?)<\/div>/)[1];
  assert.match(actions, /tel:/);
  assert.match(actions, /wa\.me/);
  assert.match(actions, /data-open-lead/);
  assert.doesNotMatch(actions, /data-copy-lead/);
  assert.match(js, /class="detail-tools">[\s\S]*?data-copy-lead/);
});
