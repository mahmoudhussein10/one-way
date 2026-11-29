// campaign-engine.test.mjs — Phase 2 unit tests. No database.
// Covers: local store interface (temp dir), slug resolution incl. 404
// semantics, render escaping, attribution stamping, original page unchanged,
// tracking.js attribution capture, and a local-server smoke test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { createLocalStore, ORIGINAL_FORM_FIELDS } from './lib/store.js';
import { buildLeadMetadata, getCampaignPage, getPublishedCampaign, resolveCampaignForLead, sanitizeAttribution } from './lib/campaign-engine.js';
import { loadTemplate, renderCampaignPage } from './lib/render.js';
import { encrypt, decrypt } from './lib/server-api.js';
import { phoneHash } from './lib/phone-lookup.js';

process.env.LEADS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.PHONE_LOOKUP_SECRET = 'test-lookup-secret';

const root = fileURLToPath(new URL('.', import.meta.url));
const template = await loadTemplate();

async function tempStore() {
  const dir = await mkdtemp(path.join(tmpdir(), 'owf-p2-'));
  return { dir, store: createLocalStore(dir) };
}

// ---- Local store: seeding ----

test('local store seeds the original campaign (published, original-v1) and form schema v1', async () => {
  const { dir, store } = await tempStore();
  try {
    const campaign = await store.getCampaignBySlug('original');
    assert.ok(campaign);
    assert.equal(campaign.status, 'published');
    assert.equal(campaign.slug, 'original');
    const page = await store.getLandingPage(campaign.id);
    assert.ok(page);
    assert.equal(page.template, 'original-v1');
    assert.equal(page.status, 'published');
    assert.equal(page.version, 1);
    assert.match(page.content.headline, /خلّي خطوتك الجاية/);
    const schema = await store.getFormSchema(campaign.id);
    assert.ok(schema);
    assert.equal(schema.version, 1);
    assert.deepEqual(schema.fields.map((f) => f.name), ORIGINAL_FORM_FIELDS.map((f) => f.name));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('local store: create/list/update campaigns, duplicate slug rejected', async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.createCampaign({ slug: 'ramadan', name: 'Ramadan Offer', platform: 'meta' });
    assert.equal(created.status, 'draft');
    assert.ok(created.landingPageId);
    assert.ok(created.formSchemaId);
    assert.equal((await store.listCampaigns()).length, 2);
    await assert.rejects(() => store.createCampaign({ slug: 'ramadan', name: 'Again' }), /already exists/);
    const updated = await store.updateCampaign(created.id, { status: 'published' });
    assert.equal(updated.status, 'published');
    assert.ok(updated.publishedAt);
    assert.equal(await store.updateCampaign('no-such-id', { status: 'published' }), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('local store: landing page versions — draft is not public, published is', async () => {
  const { dir, store } = await tempStore();
  try {
    const campaign = await store.createCampaign({ slug: 'promo', name: 'Promo' });
    assert.equal(await store.getLandingPage(campaign.id), null); // only a draft v1 exists
    const draft = await store.saveLandingPageVersion(campaign.id, { headline: 'Draft headline' }, { note: 'v2 draft' });
    assert.equal(draft.version, 2);
    assert.equal(draft.status, 'draft');
    assert.equal(await store.getLandingPage(campaign.id), null);
    const published = await store.saveLandingPageVersion(campaign.id, { headline: 'Live headline' }, { status: 'published' });
    assert.equal(published.status, 'published');
    assert.equal(published.version, 3);
    const live = await store.getLandingPage(campaign.id);
    assert.equal(live.content.headline, 'Live headline');
    const v2 = await store.getLandingPage(campaign.id, { version: 2 });
    assert.equal(v2.content.headline, 'Draft headline');
    assert.equal(await store.getLandingPage(campaign.id, { version: 99 }), null);
    // `latest` returns the newest version regardless of status (admin preview).
    const latest = await store.getLandingPage(campaign.id, { latest: true });
    assert.equal(latest.version, 3);
    assert.equal(latest.content.headline, 'Live headline');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('local store: leads, notes, events, spend, audit', async () => {
  const { dir, store } = await tempStore();
  try {
    const original = await store.getCampaignBySlug('original');
    const first = await store.saveLead({ id: 'OW-1', createdAt: '2026-11-29T10:00:00.000Z', idempotencyHash: 'h1', encrypted: { iv: 'x', tag: 'y', data: 'z' }, campaignId: original.id });
    assert.equal(first.duplicate, false);
    assert.equal(first.record.status, 'new');
    const dup = await store.saveLead({ id: 'OW-2', createdAt: '2026-11-29T10:01:00.000Z', idempotencyHash: 'h1', encrypted: { iv: 'x', tag: 'y', data: 'z' } });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.record.id, 'OW-1');
    const listed = await store.listLeads({ filters: { campaignId: original.id }, page: 1, pageSize: 10 });
    assert.equal(listed.total, 1);
    assert.equal(listed.leads[0].id, 'OW-1');
    assert.equal((await store.listLeads({ filters: { status: 'contacted' } })).total, 0);
    assert.equal((await store.getLead('OW-1')).id, 'OW-1');
    assert.equal(await store.getLead('missing'), null);
    const updated = await store.updateLead('OW-1', { status: 'contacted', score: 42 });
    assert.equal(updated.status, 'contacted');
    assert.equal(updated.score, 42);
    const note = await store.addNote('OW-1', { author: 'sales-1', body: 'Called, no answer.' });
    assert.equal(note.body, 'Called, no answer.');
    const event = await store.addEvent('OW-1', { type: 'status_change', payload: { from: 'new', to: 'contacted' } });
    assert.equal(event.type, 'status_change');
    const spend = await store.recordSpend({ campaignId: original.id, spendDate: '2026-11-29', platform: 'meta', spend: 150.5, impressions: 1000, clicks: 25 });
    assert.equal(spend.spend, 150.5);
    const spendAgain = await store.recordSpend({ campaignId: original.id, spendDate: '2026-11-29', platform: 'meta', spend: 200, impressions: 1200, clicks: 30 });
    assert.equal(spendAgain.id, spend.id); // same day/platform/source upserts
    assert.equal(spendAgain.spend, 200);
    assert.equal((await store.listSpend({ campaignId: original.id })).length, 1);
    const audit = await store.audit({ actor: 'owner', action: 'campaign.publish', entity: 'campaign', entityId: original.id });
    assert.equal(audit.action, 'campaign.publish');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Slug resolution / 404 semantics ----

test('slug resolution: unknown, draft, and paused campaigns are not public; published is', async () => {
  const { dir, store } = await tempStore();
  try {
    assert.equal(await getPublishedCampaign(store, 'does-not-exist'), null);
    assert.equal(await getPublishedCampaign(store, ''), null);
    const draft = await store.createCampaign({ slug: 'draft-one', name: 'Draft' });
    assert.equal(await getPublishedCampaign(store, 'draft-one'), null);
    await store.updateCampaign(draft.id, { status: 'paused' });
    assert.equal(await getPublishedCampaign(store, 'draft-one'), null);
    await store.updateCampaign(draft.id, { status: 'published' });
    assert.equal((await getPublishedCampaign(store, 'draft-one')).id, draft.id);
    assert.equal((await getPublishedCampaign(store, 'original')).slug, 'original');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveCampaignForLead falls back to original for historical/empty/unknown slugs', async () => {
  const { dir, store } = await tempStore();
  try {
    const original = await store.getCampaignBySlug('original');
    assert.equal((await resolveCampaignForLead(store, '')).id, original.id);
    assert.equal((await resolveCampaignForLead(store, undefined)).id, original.id);
    assert.equal((await resolveCampaignForLead(store, 'no-such-slug')).id, original.id);
    const other = await store.createCampaign({ slug: 'paused-one', name: 'Paused' });
    // Lead attribution keeps the campaign even when it is not published.
    assert.equal((await resolveCampaignForLead(store, 'paused-one')).id, other.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('getCampaignPage loads the published page version and the form schema', async () => {
  const { dir, store } = await tempStore();
  try {
    const original = await store.getCampaignBySlug('original');
    const pageData = await getCampaignPage(store, original);
    assert.equal(pageData.campaign.slug, 'original');
    assert.equal(pageData.page.template, 'original-v1');
    assert.equal(pageData.formSchema.version, 1);
    assert.equal(await getCampaignPage(store, null), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Rendering ----

test('render of original contains the existing hero copy, branding, and root-absolute assets', async () => {
  const { dir, store } = await tempStore();
  try {
    const original = await store.getCampaignBySlug('original');
    const html = renderCampaignPage(await getCampaignPage(store, original), template);
    assert.match(html, /خلّي خطوتك الجاية/);
    assert.match(html, /حتى 1,500,000/);
    assert.match(html, /جاوب على شوية أسئلة بسيطة/);
    assert.ok(html.includes('public-logo.png'));
    assert.ok(html.includes('href="/styles.css"'));
    assert.ok(html.includes('src="/app.js"'));
    assert.ok(html.includes('data-campaign-slug="original"'));
    assert.ok(!html.includes('href="styles.css"'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('render escapes malicious campaign content (no raw HTML injection)', async () => {
  const { dir, store } = await tempStore();
  try {
    const campaign = await store.createCampaign({ slug: 'evil', name: 'Evil <b>Campaign</b>' });
    await store.updateCampaign(campaign.id, { status: 'published' });
    await store.saveLandingPageVersion(campaign.id, {
      headline: '<script>alert("x")</script>\nSecond line',
      subheadline: 'Nice <img src=x onerror=alert(1)> try',
      offer: { amount: '999"><script>alert(2)</script>', term: '1 سنة' },
      benefits: [{ title: '<b>Bold</b> benefit', text: '"quoted" & <tagged>' }],
      faq: [{ question: 'Q <script>', answer: 'A & B' }],
      contact: { phone: '01000000000"><svg onload=alert(3)>' }
    }, { status: 'published' });
    const html = renderCampaignPage(await getCampaignPage(store, campaign), template);
    assert.ok(!html.includes('<script>alert'));
    assert.ok(!html.includes('<img src=x onerror'));
    assert.ok(!html.includes('<svg onload'));
    assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
    assert.ok(html.includes('&lt;b&gt;Bold&lt;/b&gt; benefit'));
    assert.ok(html.includes('&quot;quoted&quot; &amp; &lt;tagged&gt;'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('render applies campaign offer, benefits, faq, and colors', async () => {
  const { dir, store } = await tempStore();
  try {
    const campaign = await store.createCampaign({ slug: 'offer', name: 'Offer' });
    await store.updateCampaign(campaign.id, { status: 'published' });
    await store.saveLandingPageVersion(campaign.id, {
      headline: 'عرض خاص',
      subheadline: 'لفترة محدودة',
      offer: { amount: '500,000', amountLabel: 'جنيه تمويل', term: 'سنتين', termLabel: 'سداد' },
      benefits: ['موافقة سريعة', { title: 'بدون مصاريف خفية', text: 'واضح من الأول' }],
      faq: [{ question: 'إزاي أقدم؟', answer: 'املأ النموذج.' }],
      colors: { primary: '#123456', deep: '#654321' }
    }, { status: 'published' });
    const html = renderCampaignPage(await getCampaignPage(store, campaign), template);
    assert.match(html, /حتى 500,000/);
    assert.match(html, /موافقة سريعة/);
    assert.match(html, /بدون مصاريف خفية/);
    assert.match(html, /إزاي أقدم؟/);
    assert.ok(html.includes('data-primary="#123456"'));
    assert.ok(html.includes('data-campaign-slug="offer"'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Attribution stamping ----

test('sanitizeAttribution keeps only the allowed keys and drops junk', () => {
  const cleaned = sanitizeAttribution({
    utm_source: ' meta ', utm_medium: 'cpc', utm_campaign: 'ramadan',
    fbclid: 'abc123', referrer: 'https://example.com/', name: 'Hacker',
    phone: '01000000000', utm_term: '', utm_content: null
  });
  assert.deepEqual(cleaned, {
    utm_source: 'meta', utm_medium: 'cpc', utm_campaign: 'ramadan',
    fbclid: 'abc123', referrer: 'https://example.com/'
  });
  assert.deepEqual(sanitizeAttribution(null), {});
  assert.deepEqual(sanitizeAttribution('junk'), {});
});

test('attribution stamping: lead metadata carries campaign_id/phone_hash/attribution, answers stay encrypted', async () => {
  const { dir, store } = await tempStore();
  try {
    const original = await store.getCampaignBySlug('original');
    const metadata = await buildLeadMetadata(store, {
      campaignSlug: 'original',
      phone: '01012345678',
      attribution: { utm_source: 'meta', utm_medium: 'cpc', fbclid: 'fb1', referrer: 'https://fb.com/', name: 'must-not-appear' }
    });
    assert.equal(metadata.campaignId, original.id);
    assert.equal(metadata.campaignSlug, 'original');
    assert.equal(metadata.phoneHash, phoneHash('1012345678', 'test-lookup-secret'));
    assert.equal(metadata.formSchemaVersion, 1);
    assert.deepEqual(metadata.attribution, { utm_source: 'meta', utm_medium: 'cpc', fbclid: 'fb1', referrer: 'https://fb.com/' });

    const answers = { name: 'اختبار اسم', phone: '01012345678', workType: 'shop', workDetail: 'محل', workAddress: 'القاهرة', creditHistory: 'regular', consent: true };
    const encrypted = encrypt({ ...answers, id: 'OW-TEST', createdAt: '2026-11-29T10:00:00.000Z' });
    const { record } = await store.saveLead({
      id: 'OW-TEST', createdAt: '2026-11-29T10:00:00.000Z', idempotencyHash: createHash('sha256').update('k1').digest('hex'),
      encrypted, campaignId: metadata.campaignId, phoneHash: metadata.phoneHash,
      attribution: metadata.attribution, formSchemaVersion: metadata.formSchemaVersion, status: 'new'
    });
    const blob = JSON.stringify(record.encrypted);
    assert.ok(!blob.includes('01012345678'), 'encrypted blob must not contain the phone in plaintext');
    assert.ok(!blob.includes('اختبار اسم'), 'encrypted blob must not contain the name in plaintext');
    assert.equal(decrypt(record.encrypted).phone, '01012345678');
    assert.equal(record.attribution.utm_source, 'meta');
    assert.ok(!('name' in record.attribution));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- Client-side attribution + submission wiring ----

test('tracking.js captures UTM/fbclid/referrer on load and exposes getAttribution', async () => {
  const source = await readFile(new URL('./tracking.js', import.meta.url), 'utf8');
  const document = {
    head: { appendChild() {} },
    createElement() { return {}; },
    querySelector() { return null; },
    referrer: 'https://www.google.com/'
  };
  const window = { location: { search: '?utm_source=meta&utm_medium=cpc&utm_campaign=ramadan&fbclid=fb123&other=drop' } };
  const context = { document, window, localStorage: { getItem: () => null, setItem() {} }, fetch: async () => ({ ok: false, json: async () => ({}) }), Object, String, Promise };
  vm.runInNewContext(source, context);
  assert.deepEqual(JSON.parse(JSON.stringify(window.metaTracking.getAttribution())), {
    utm_source: 'meta', utm_medium: 'cpc', utm_campaign: 'ramadan', fbclid: 'fb123', referrer: 'https://www.google.com/'
  });
});

test('app.js submits campaignSlug and attribution with the form payload', async () => {
  const appSource = await readFile(new URL('./app.js', import.meta.url), 'utf8');
  assert.ok(appSource.includes('campaignSlug'), 'app.js must send campaignSlug');
  assert.ok(appSource.includes('getAttribution'), 'app.js must send attribution from tracking.js');
  assert.ok(appSource.includes('dataset') && appSource.includes('campaignSlug'), 'campaign slug comes from the rendered page');
});

// ---- Local server smoke test ----

test('smoke: local server serves / (200), /c/original (200), /c/does-not-exist (404), and stamps a lead', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'owf-p2-smoke-'));
  const port = 34700 + Math.floor(Math.random() * 500);
  const key = Buffer.alloc(32, 9).toString('base64');
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      ADMIN_TOKEN: 's'.repeat(40),
      LEADS_ENCRYPTION_KEY: key,
      PHONE_LOOKUP_SECRET: 'smoke-lookup-secret',
      LEADS_FILE: path.join(dir, 'data', 'leads.json')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try {
        const res = await fetch(`${base}/`);
        up = res.status === 200;
      } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    assert.ok(up, 'server did not start');

    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    const homeHtml = await home.text();
    assert.match(homeHtml, /خلّي خطوتك الجاية/);
    assert.ok(!homeHtml.includes('data-campaign-slug'), 'the original / page is served unchanged, without campaign attributes');

    const campaignPage = await fetch(`${base}/c/original`);
    assert.equal(campaignPage.status, 200);
    const campaignHtml = await campaignPage.text();
    assert.match(campaignHtml, /خلّي خطوتك الجاية/);
    assert.ok(campaignHtml.includes('data-campaign-slug="original"'));
    assert.ok(campaignHtml.includes('href="/styles.css"'));

    const missing = await fetch(`${base}/c/does-not-exist`);
    assert.equal(missing.status, 404);

    const submit = await fetch(`${base}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'smoke-key-1' },
      body: JSON.stringify({
        name: 'اختبار اسم', phone: '01012345678', workType: 'shop', workDetail: 'محل بقالة',
        workAddress: 'القاهرة', creditHistory: 'regular', consent: true,
        campaignSlug: 'original',
        attribution: { utm_source: 'meta', utm_medium: 'cpc', fbclid: 'fb1', referrer: 'https://fb.com/' }
      })
    });
    assert.equal(submit.status, 201);
    const saved = await submit.json();
    assert.ok(saved.id);

    const leads = JSON.parse(await readFile(path.join(dir, 'data', 'leads.json'), 'utf8'));
    assert.equal(leads.length, 1);
    const record = leads[0];
    assert.equal(record.id, saved.id);
    const platform = JSON.parse(await readFile(path.join(dir, 'data', 'platform.json'), 'utf8'));
    assert.equal(record.campaignId, platform.campaigns.find((c) => c.slug === 'original').id);
    assert.equal(record.phoneHash, phoneHash('1012345678', 'smoke-lookup-secret'));
    assert.deepEqual(record.attribution, { utm_source: 'meta', utm_medium: 'cpc', fbclid: 'fb1', referrer: 'https://fb.com/' });
    assert.equal(record.formSchemaVersion, 1);
    assert.equal(record.status, 'new');
    assert.ok(!JSON.stringify(record.encrypted).includes('01012345678'));
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    await rm(dir, { recursive: true, force: true });
  }
});
