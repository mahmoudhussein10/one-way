// scripts/e2e-local.mjs — LOCAL end-to-end smoke test (Phase 5 QA).
//
// LOCAL ONLY: runs the real local dev server (server.mjs) against the
// LOCAL encrypted-JSON store in a fresh temp DATA_DIR, with fresh random
// keys per run. This is NOT a real-database test: it validates the local
// server + local store + dashboard flow only. Real-DB E2E is a separate
// suite (npm run test:integration / test:e2e on a real database) and is
// BLOCKED on the owner approving the PostgreSQL/Docker install.
//
// Run:  npm run test:e2e        (or: node scripts/e2e-local.mjs)
// Env:  E2E_PORT (default 3456)
//
// The script starts its own server, runs the checks, stops the server,
// deletes the temp data dir, and exits 0 (all pass) or 1 (any fail).
// No secrets are written to the repo: keys live only in the child
// process environment and the temp dir.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.E2E_PORT || 3456);
const B = `http://127.0.0.1:${PORT}`;

const TOKEN = randomBytes(48).toString('hex');
const KEY = randomBytes(32).toString('base64');
const LOOKUP = randomBytes(32).toString('hex');
const RATE_SECRET = randomBytes(32).toString('hex');

let cookie = '';
let failures = 0;
let n = 0;

function check(name, cond, extra = '') {
  n++;
  if (cond) console.log(`PASS ${n}. ${name}`);
  else { failures++; console.log(`FAIL ${n}. ${name} ${extra}`); }
}

async function req(method, path, body, { auth = true } = {}) {
  const headers = { Origin: B, 'Content-Type': 'application/json' };
  if (auth && cookie) headers.Cookie = cookie;
  const res = await fetch(B + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, headers: res.headers, text, json };
}

async function waitForServer(proc, dataDir) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${B}/`);
      if (res.status === 200) return true;
    } catch { /* not up yet */ }
    if (proc.exitCode !== null) {
      console.log(`Server exited early with code ${proc.exitCode} (see ${join(dataDir, 'server.log')})`);
      return false;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function run() {
  const dataDir = await mkdtemp(join(tmpdir(), 'oneway-e2e-'));
  const logPath = join(dataDir, 'server.log');
  const { open } = await import('node:fs/promises');
  const logFd = await open(logPath, 'w');
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      ADMIN_TOKEN: TOKEN,
      LEADS_ENCRYPTION_KEY: KEY,
      PHONE_LOOKUP_SECRET: LOOKUP,
      RATE_LIMIT_SECRET: RATE_SECRET,
      PORT: String(PORT),
      HOST: '127.0.0.1',
    },
    stdio: ['ignore', logFd, logFd],
  });
  try {
    if (!(await waitForServer(proc, dataDir))) {
      console.log('E2E: server did not come up');
      process.exitCode = 1;
      return;
    }

    const today = new Date().toISOString().slice(0, 10);

    // 1. Original landing page still serves.
    let r = await req('GET', '/', undefined, { auth: false });
    check('GET / serves the original landing page', r.status === 200 && r.text.includes('One Way'), `status=${r.status}`);

    // 2. CSP + framing headers are present on the HTML response.
    const csp = r.headers.get('content-security-policy') || '';
    check('GET / carries CSP with frame-ancestors none', csp.includes("frame-ancestors 'none'") && csp.includes("default-src 'self'"), `csp=${csp.slice(0, 80)}`);
    check('GET / carries X-Frame-Options DENY + nosniff', r.headers.get('x-frame-options') === 'DENY' && r.headers.get('x-content-type-options') === 'nosniff');

    // 3. Admin API without auth is 401.
    r = await req('GET', '/api/admin/campaigns', undefined, { auth: false });
    check('GET /api/admin/campaigns without auth -> 401', r.status === 401, `status=${r.status}`);
    // CSP headers are present on JSON API responses too.
    check('401 JSON response still carries CSP', (r.headers.get('content-security-policy') || '').includes("default-src 'self'"));

    // 4. Wrong Bearer token is 401.
    const wrongBearer = await fetch(`${B}/api/admin/campaigns`, { headers: { Origin: B, Authorization: 'Bearer wrong-token-that-is-long-enough-0123456789' } });
    check('GET /api/admin/campaigns with wrong Bearer -> 401', wrongBearer.status === 401, `status=${wrongBearer.status}`);

    // 5. Login with the token.
    r = await req('POST', '/api/admin/session', { token: TOKEN });
    check('POST /api/admin/session -> 200 + cookie', r.status === 200 && cookie.length > 0, `status=${r.status} cookie=${cookie}`);

    // 6. Bearer auth works for the admin API as well as the cookie.
    const bearer = await fetch(`${B}/api/admin/campaigns`, { headers: { Origin: B, Authorization: `Bearer ${TOKEN}` } });
    check('GET /api/admin/campaigns with Bearer token -> 200', bearer.status === 200, `status=${bearer.status}`);

    // 7. Campaign list contains the seeded original.
    r = await req('GET', '/api/admin/campaigns');
    check('GET /api/admin/campaigns lists seeded original', r.status === 200 && Array.isArray(r.json?.campaigns) && r.json.campaigns.some((c) => c.slug === 'original'), `status=${r.status} body=${r.text.slice(0, 200)}`);

    // 8. Create a campaign.
    r = await req('POST', '/api/admin/campaigns', { name: 'حملة E2E', slug: 'e2e-test', landingPage: { content: { headline: 'عنوان أولي' } } });
    check('POST /api/admin/campaigns -> 201 draft', r.status === 201 && r.json?.campaign?.status === 'draft', `status=${r.status} body=${r.text.slice(0, 200)}`);
    const id = r.json?.campaign?.id;
    if (!id) { console.log('ABORT: no campaign id'); process.exitCode = 1; return; }

    // 9. Public URL 404s while draft.
    r = await req('GET', '/c/e2e-test', undefined, { auth: false });
    check('GET /c/e2e-test while draft -> 404', r.status === 404, `status=${r.status}`);

    // 10. Edit the page (draft v2) — public still 404.
    r = await req('PATCH', `/api/admin/campaigns/${id}/page`, { content: { headline: 'عنوان E2E' } });
    check('PATCH page -> 200, new draft version', r.status === 200 && r.json?.page?.version >= 2, `status=${r.status} body=${r.text.slice(0, 200)}`);
    r = await req('GET', '/c/e2e-test', undefined, { auth: false });
    check('GET /c/e2e-test after draft edit -> still 404', r.status === 404, `status=${r.status}`);

    // 11. Publish the page, then the campaign -> public 200 with the headline.
    r = await req('POST', `/api/admin/campaigns/${id}/page/publish`, {});
    check('POST page/publish -> 200 published', r.status === 200 && r.json?.page?.status === 'published', `status=${r.status} body=${r.text.slice(0, 200)}`);
    r = await req('POST', `/api/admin/campaigns/${id}/publish`, {});
    check('POST campaign publish -> 200 published', r.status === 200 && r.json?.campaign?.status === 'published', `status=${r.status}`);
    r = await req('GET', '/c/e2e-test', undefined, { auth: false });
    check('GET /c/e2e-test after publish -> 200 + headline', r.status === 200 && r.text.includes('عنوان E2E'), `status=${r.status}`);

    // 12. Draft edit after publish does NOT leak publicly.
    r = await req('PATCH', `/api/admin/campaigns/${id}/page`, { content: { headline: 'عنوان مسودة مخفية' } });
    check('PATCH page after publish -> 200 draft', r.status === 200, `status=${r.status}`);
    r = await req('GET', '/c/e2e-test', undefined, { auth: false });
    check('public page still shows published headline, not the draft', r.status === 200 && r.text.includes('عنوان E2E') && !r.text.includes('عنوان مسودة مخفية'), `status=${r.status}`);
    // Publish the draft -> it goes live.
    r = await req('POST', `/api/admin/campaigns/${id}/page/publish`, {});
    r = await req('GET', '/c/e2e-test', undefined, { auth: false });
    check('after re-publish the new headline is live', r.status === 200 && r.text.includes('عنوان مسودة مخفية'), `status=${r.status}`);

    // 13. Admin preview alias carries the session cookie.
    r = await req('GET', `/api/admin/preview?campaign=${id}`);
    check('GET /api/admin/preview -> 200', r.status === 200, `status=${r.status}`);
    // Preview without auth is 401.
    const anonPreview = await fetch(`${B}/api/admin/preview?campaign=${id}`, { headers: { Origin: B } });
    check('GET /api/admin/preview without auth -> 401', anonPreview.status === 401, `status=${anonPreview.status}`);

    // 14. Public lead submission (with attribution), then idempotent resubmit.
    const leadBody = {
      name: 'اختبار E2E', phone: '01012345678', workType: 'shop', workDetail: 'محل تجاري',
      workAddress: 'القاهرة، مدينة نصر', creditHistory: 'regular', consent: true,
      campaignSlug: 'e2e-test',
      attribution: { utm_source: 'e2e', utm_medium: 'test', fbclid: 'fb123', referrer: 'http://example.test/' },
    };
    r = await req('POST', '/api/leads', leadBody, { auth: false });
    check('POST /api/leads -> 201', r.status === 201 && r.json?.id, `status=${r.status} body=${r.text.slice(0, 200)}`);
    const leadId = r.json?.id;
    // Resubmit with the same idempotency key -> duplicate, one lead only.
    const dup = await fetch(B + '/api/leads', {
      method: 'POST',
      headers: { Origin: B, 'Content-Type': 'application/json', 'Idempotency-Key': 'e2e-key-1' },
      body: JSON.stringify(leadBody),
    });
    const dupJson = await dup.json();
    check('first submit with idempotency key e2e-key-1 -> 201', dup.status === 201, `status=${dup.status}`);
    const dup2 = await fetch(B + '/api/leads', {
      method: 'POST',
      headers: { Origin: B, 'Content-Type': 'application/json', 'Idempotency-Key': 'e2e-key-1' },
      body: JSON.stringify(leadBody),
    });
    const dup2Json = await dup2.json();
    check('resubmit same idempotency key -> 200 duplicate:true, same id', dup2.status === 200 && dup2Json.duplicate === true && dup2Json.id === dupJson.id, `status=${dup2.status} body=${JSON.stringify(dup2Json)}`);

    // 15. CRM: metadata-only list (no encrypted blob), detail decrypts one lead.
    r = await req('GET', '/api/admin/leads?page=1&per_page=20');
    check('GET /api/admin/leads -> 200 metadata-only', r.status === 200 && Array.isArray(r.json?.leads) && r.json.leads.length >= 1 && !('encrypted' in (r.json.leads[0] || {})), `status=${r.status} body=${r.text.slice(0, 200)}`);
    const listed = (r.json?.leads || []).find((l) => l.id === leadId);
    check('listed lead carries campaign + phoneHash + attribution, no answers', !!listed && listed.campaign_id === id && typeof listed.phone_hash === 'string' && listed.attribution?.utm_source === 'e2e', `lead=${JSON.stringify(listed)}`);
    r = await req('GET', `/api/admin/leads/${leadId}`);
    check('GET /api/admin/leads/:id -> 200 decrypts one lead', r.status === 200 && r.json?.lead?.answers?.name === 'اختبار E2E', `status=${r.status} body=${r.text.slice(0, 200)}`);

    // 16. CRM status change + note + tag.
    r = await req('PATCH', `/api/admin/leads/${leadId}`, { status: 'contacted' });
    check('PATCH lead status -> contacted', r.status === 200 && (r.json?.lead?.status === 'contacted' || r.json?.status === 'contacted'), `status=${r.status} body=${r.text.slice(0, 200)}`);
    r = await req('POST', `/api/admin/leads/${leadId}/notes`, { body: 'تم التواصل' });
    check('POST lead note -> 200/201', [200, 201].includes(r.status), `status=${r.status} body=${r.text.slice(0, 200)}`);
    r = await req('POST', `/api/admin/leads/${leadId}/tags`, { tag: 'e2e' });
    check('POST lead tag -> 200/201', [200, 201].includes(r.status), `status=${r.status} body=${r.text.slice(0, 200)}`);

    // 17. Spend entry + analytics (aggregates only).
    r = await req('POST', '/api/admin/spend', { campaign_id: id, spend_date: today, platform: 'meta', spend: 100 });
    check('POST /api/admin/spend -> 201', r.status === 201, `status=${r.status} body=${r.text.slice(0, 200)}`);
    r = await req('GET', '/api/admin/analytics');
    check('GET /api/admin/analytics -> 200 with metrics', r.status === 200 && r.json?.metrics && typeof r.json.metrics.submissions === 'number', `status=${r.status} body=${r.text.slice(0, 300)}`);
    check('analytics counts the submitted leads + spend', (r.json?.metrics?.submissions || 0) >= 2 && (r.json?.metrics?.spend || 0) === 100, `metrics=${JSON.stringify(r.json?.metrics)}`);
    // Analytics response carries no applicant answers.
    check('analytics response contains no applicant name', !JSON.stringify(r.json).includes('اختبار E2E'), `body=${JSON.stringify(r.json).slice(0, 200)}`);

    // 18. Duplicate the campaign -> new slug, draft.
    r = await req('POST', `/api/admin/campaigns/${id}/duplicate`, {});
    check('POST campaign duplicate -> 201 new draft slug', r.status === 201 && r.json?.campaign?.status === 'draft' && r.json?.campaign?.slug !== 'e2e-test', `status=${r.status} body=${r.text.slice(0, 200)}`);

    // 19. Dashboard serves.
    r = await req('GET', '/admin');
    check('GET /admin serves the dashboard', r.status === 200 && r.text.includes('hub'), `status=${r.status}`);

    // 20. Logout revokes the session.
    r = await req('DELETE', '/api/admin/session');
    check('DELETE /api/admin/session -> 200', r.status === 200, `status=${r.status}`);
    cookie = '';
    r = await req('GET', '/api/admin/campaigns', undefined, { auth: false });
    check('after logout, admin API -> 401', r.status === 401, `status=${r.status}`);

    console.log(failures === 0 ? `\nE2E (LOCAL): ALL ${n} CHECKS PASSED` : `\nE2E (LOCAL): ${failures}/${n} CHECKS FAILED`);
    process.exitCode = failures === 0 ? 0 : 1;
  } finally {
    proc.kill();
    await new Promise((r) => setTimeout(r, 300));
    if (proc.exitCode === null) proc.kill('SIGKILL');
    await logFd.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error('E2E (LOCAL) crashed:', error);
  process.exit(1);
});
