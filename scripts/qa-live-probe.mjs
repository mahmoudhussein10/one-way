// scripts/qa-live-probe.mjs — Phase 5 QA live probe (LOCAL ONLY).
//
// Runs the real local server (server.mjs) against the LOCAL encrypted-JSON
// store in fresh temp DATA_DIRs, with fresh random keys per run. NOT a
// real-database test and NOT a load test: a small, honest smoke probe
// using only node + fetch (no load-testing tooling).
//
//   npm run test:probe        (or: node scripts/qa-live-probe.mjs)
//
// Phases:
//   A. Performance smoke — 200 leads seeded DIRECTLY into the local store
//      (the public submit path is rate-limited to 30/min, so seeding 200
//      leads through the API would take ~7 minutes; the read paths under
//      test are identical either way). p50/p95/min/max for GET /,
//      GET /c/<slug>, GET /api/admin/leads, GET /api/admin/analytics,
//      GET /api/admin/leads/:id, and a few POST /api/leads submits.
//      Anything > 500 ms is flagged.
//   B. Rate limits — fresh server: 31 rapid lead submits (expect 429 on
//      #31), 6 wrong-token logins (expect 429 on #6), 121 unauthenticated
//      admin calls (expect 429 on #121 — admin scope budget is 120/min
//      after the GAP-4 fix; was 30/min).
//   C. Concurrent idempotency (LOCAL ONLY) — 10 parallel submits with the
//      SAME idempotency key must create exactly ONE lead. This validates
//      the local JSON store only; it does NOT validate real-DB concurrency.
//   D. Arabic RTL + mobile — static file checks + live asset checks.
//      Anything needing a real browser is reported UNVERIFIED, never passed.
//   E. CSP on live responses — confirms the E2E finding (GAP-3) directly.
//
// Exit 0 when every check passes; exit 1 when any check fails. Known-gap
// findings are reported as FAILs with their GAP id so they stay visible.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// Fresh keys for the whole probe run (child servers + direct store seeding).
const TOKEN = randomBytes(48).toString('hex');
const ENC_KEY = randomBytes(32).toString('base64');
const LOOKUP = randomBytes(32).toString('hex');
const RATE_SECRET = randomBytes(32).toString('hex');
process.env.LEADS_ENCRYPTION_KEY = ENC_KEY;
process.env.PHONE_LOOKUP_SECRET = LOOKUP;

const { createLocalStore } = await import('../lib/store.js');
const { encrypt } = await import('../lib/server-api.js');
const { normalizePhone, phoneHash } = await import('../lib/phone-lookup.js');

let failures = 0;
let checks = 0;
const results = {};
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log(`PASS ${name}`);
  else { failures++; console.log(`FAIL ${name} ${extra}`); }
  return cond;
}

async function startServer(port, dataDir) {
  const logFd = await (await import('node:fs/promises')).open(join(dataDir, 'server.log'), 'w');
  const proc = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      ADMIN_TOKEN: TOKEN,
      LEADS_ENCRYPTION_KEY: ENC_KEY,
      PHONE_LOOKUP_SECRET: LOOKUP,
      RATE_LIMIT_SECRET: RATE_SECRET,
      PORT: String(port),
      HOST: '127.0.0.1',
    },
    stdio: ['ignore', logFd, logFd],
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${base}/`);
      if (res.status === 200) return { proc, base, logFd };
    } catch { /* not up yet */ }
    if (proc.exitCode !== null) throw new Error(`server on ${port} exited early (code ${proc.exitCode})`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server on ${port} did not come up`);
}

async function stopServer({ proc, logFd }) {
  proc.kill();
  await new Promise((r) => setTimeout(r, 300));
  if (proc.exitCode === null) proc.kill('SIGKILL');
  await logFd.close();
}

async function login(base) {
  const res = await fetch(`${base}/api/admin/session`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: TOKEN }),
  });
  if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
  return (res.headers.getSetCookie()[0] || '').split(';')[0];
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[i];
}

async function timeEndpoint(base, label, path, { cookie, count = 20, method = 'GET', body } = {}) {
  const times = [];
  let status = null;
  for (let i = 0; i < count + 1; i++) {
    const headers = { Origin: base };
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const t0 = performance.now();
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    await res.text();
    const dt = performance.now() - t0;
    status = res.status;
    if (i > 0) times.push(dt); // first request is warmup
  }
  times.sort((a, b) => a - b);
  const stats = {
    n: times.length,
    status,
    min: +times[0].toFixed(1),
    p50: +percentile(times, 50).toFixed(1),
    p95: +percentile(times, 95).toFixed(1),
    max: +times[times.length - 1].toFixed(1),
  };
  results[label] = stats;
  console.log(`  ${label}: status=${stats.status} n=${stats.n} min=${stats.min}ms p50=${stats.p50}ms p95=${stats.p95}ms max=${stats.max}ms`);
  check(`perf: ${label} p95 <= 500ms`, stats.p95 <= 500, `p95=${stats.p95}ms`);
  check(`perf: ${label} status 2xx`, status >= 200 && status < 300, `status=${status}`);
  return stats;
}

// ---------------------------------------------------------------- Phase A
// NOTE on the admin rate limit: the local server allows 120 admin calls/min
// per IP (server.mjs, GAP-4 fix — was 30/min, which tripped under ordinary
// dashboard use). Each endpoint group below still runs on its OWN fresh
// server instance (seed 200 leads, measure, stop), so every number below
// is a real 200 response and the groups stay isolated from each other.
console.log('\n== Phase A: performance smoke (200 leads, local store) ==');

async function perfInstance(port) {
  const dataDir = await mkdtemp(join(tmpdir(), 'oneway-qa-perf-'));
  const srv = await startServer(port, dataDir);
  const base = srv.base;
  const cookie = await login(base);
  const r = await fetch(`${base}/api/admin/campaigns`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ name: 'حملة قياس', slug: 'perf-test', landingPage: { content: { headline: 'عنوان القياس' } } }),
  });
  const created = await r.json();
  const campaignId = created.campaign.id;
  await fetch(`${base}/api/admin/campaigns/${campaignId}/page/publish`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', Cookie: cookie }, body: '{}' });
  await fetch(`${base}/api/admin/campaigns/${campaignId}/publish`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', Cookie: cookie }, body: '{}' });
  // Seed 200 leads directly into the local store (see header note).
  const store = createLocalStore(ROOT, {
    leadsPath: join(dataDir, 'leads.json'),
    platformPath: join(dataDir, 'platform.json'),
    sessionStore: { create: async () => {}, get: async () => null, revoke: async () => {} },
  });
  let sampleLeadId = null;
  for (let i = 0; i < 200; i++) {
    const phone = `010${10000000 + i}`;
    const normalized = normalizePhone(phone);
    const record = {
      id: `OW-QA-${String(i).padStart(4, '0')}`,
      createdAt: new Date(Date.now() - i * 60000).toISOString(),
      idempotencyHash: createHash('sha256').update(`qa-seed-${i}`).digest('hex'),
      encrypted: encrypt({ name: `عميل ${i}`, phone, workType: 'shop', workDetail: 'محل', workAddress: 'القاهرة', creditHistory: 'regular', consent: true }),
      campaignId,
      status: i % 10 === 0 ? 'qualified' : 'new',
      phoneHash: phoneHash(normalized, LOOKUP),
      attribution: { utm_source: 'qa-perf', utm_medium: 'probe' },
      formSchemaVersion: 1,
      score: i % 100,
      scoreReasons: [],
    };
    const saved = await store.saveLead(record);
    if (i === 0) sampleLeadId = saved.record.id;
  }
  console.log(`  [port ${port}] seeded 200 leads (direct store write; sample id ${sampleLeadId})`);
  return { srv, base, cookie, campaignId, sampleLeadId, dataDir };
}

async function endPerfInstance(inst) {
  await stopServer(inst.srv);
  await rm(inst.dataDir, { recursive: true, force: true });
}

let inst = await perfInstance(3460);
try {
  await timeEndpoint(inst.base, 'GET /', '/', {});
  await timeEndpoint(inst.base, 'GET /c/perf-test', '/c/perf-test', {});
  // A few real submits (well under the 30/min lead limit).
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    const res = await fetch(`${inst.base}/api/leads`, {
      method: 'POST',
      headers: { Origin: inst.base, 'Content-Type': 'application/json', 'Idempotency-Key': `qa-perf-submit-${i}` },
      body: JSON.stringify({ name: 'عميل قياس', phone: `011${20000000 + i}`, workType: 'shop', workDetail: 'محل تجاري', workAddress: 'القاهرة، مدينة نصر', creditHistory: 'regular', consent: true, campaignSlug: 'perf-test' }),
    });
    await res.text();
    console.log(`  POST /api/leads #${i + 1}: status=${res.status} ${(performance.now() - t0).toFixed(1)}ms`);
    check(`perf: POST /api/leads #${i + 1} -> 201`, res.status === 201, `status=${res.status}`);
  }
} finally { await endPerfInstance(inst); }

inst = await perfInstance(3460);
try {
  await timeEndpoint(inst.base, 'GET /api/admin/leads?per_page=20', '/api/admin/leads?page=1&per_page=20', { cookie: inst.cookie });
} finally { await endPerfInstance(inst); }

inst = await perfInstance(3460);
try {
  await timeEndpoint(inst.base, 'GET /api/admin/analytics', '/api/admin/analytics', { cookie: inst.cookie });
} finally { await endPerfInstance(inst); }

inst = await perfInstance(3460);
try {
  await timeEndpoint(inst.base, 'GET /api/admin/leads/:id (decrypt one)', `/api/admin/leads/${inst.sampleLeadId}`, { cookie: inst.cookie });
} finally { await endPerfInstance(inst); }

// ---------------------------------------------------------------- Phase B
console.log('\n== Phase B: rate limits (fresh server) ==');
const dataB = await mkdtemp(join(tmpdir(), 'oneway-qa-rate-'));
const srvB = await startServer(3461, dataB);
const B = srvB.base;
try {
  // Leads: 30/min. 31 rapid valid submits -> #31 must be 429.
  const leadStatuses = [];
  for (let i = 0; i < 31; i++) {
    const res = await fetch(`${B}/api/leads`, {
      method: 'POST',
      headers: { Origin: B, 'Content-Type': 'application/json', 'Idempotency-Key': `qa-rate-lead-${i}` },
      body: JSON.stringify({ name: 'عميل حد', phone: `012${30000000 + i}`, workType: 'shop', workDetail: 'محل تجاري', workAddress: 'القاهرة، مدينة نصر', creditHistory: 'regular', consent: true }),
    });
    await res.text();
    leadStatuses.push(res.status);
  }
  const lead429 = leadStatuses.filter((s) => s === 429).length;
  console.log(`  lead submits: ${leadStatuses.slice(0, 30).every((s) => s === 201) ? 'first 30 all 201' : `first-30=${leadStatuses.slice(0, 30).join(',')}`} | #31=${leadStatuses[30]} | 429s=${lead429}`);
  check('rate: 31st rapid lead submit -> 429', leadStatuses[30] === 429 && lead429 === 1, `statuses=${leadStatuses.join(',')}`);

  // Admin login: 5/min. 6 wrong-token attempts -> #6 must be 429.
  const loginStatuses = [];
  for (let i = 0; i < 6; i++) {
    const res = await fetch(`${B}/api/admin/session`, {
      method: 'POST',
      headers: { Origin: B, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-token-that-is-long-enough-0123456789' }),
    });
    await res.text();
    loginStatuses.push(res.status);
  }
  console.log(`  wrong-token logins: ${loginStatuses.join(',')}`);
  check('rate: 6th rapid wrong login -> 429', loginStatuses[5] === 429 && loginStatuses.slice(0, 5).every((s) => s === 401), `statuses=${loginStatuses.join(',')}`);

  // Admin scope: 120/min. 121 unauthenticated admin calls -> #121 must be 429.
  const adminStatuses = [];
  for (let i = 0; i < 121; i++) {
    const res = await fetch(`${B}/api/admin/campaigns`, { headers: { Origin: B } });
    await res.text();
    adminStatuses.push(res.status);
  }
  console.log(`  unauthenticated admin calls: first=${adminStatuses[0]} #121=${adminStatuses[120]} 429s=${adminStatuses.filter((s) => s === 429).length}`);
  check('rate: 121st rapid admin call -> 429', adminStatuses[120] === 429 && adminStatuses.slice(0, 120).every((s) => s === 401), `statuses=${adminStatuses.join(',')}`);
} finally {
  await stopServer(srvB);
  await rm(dataB, { recursive: true, force: true });
}

// ------------------------------------------------------- Phase C (server A2)
// Concurrent idempotency needs a server whose lead quota is NOT exhausted,
// so it runs on a fresh server (quota use here: 10 submits).
console.log('\n== Phase C: concurrent idempotency, LOCAL ONLY (10 parallel, same key) ==');
const dataC = await mkdtemp(join(tmpdir(), 'oneway-qa-conc-'));
const srvC = await startServer(3462, dataC);
const C = srvC.base;
try {
  const cookie = await login(C);
  const body = { name: 'عميل متزامن', phone: '01512345678', workType: 'shop', workDetail: 'محل تجاري', workAddress: 'القاهرة، مدينة نصر', creditHistory: 'regular', consent: true };
  const attempts = await Promise.all(Array.from({ length: 10 }, () =>
    fetch(`${C}/api/leads`, {
      method: 'POST',
      headers: { Origin: C, 'Content-Type': 'application/json', 'Idempotency-Key': 'qa-concurrent-key' },
      body: JSON.stringify(body),
    }).then(async (res) => ({ status: res.status, json: await res.json().catch(() => ({})) })),
  ));
  const ids = new Set(attempts.map((a) => a.json.id));
  const created201 = attempts.filter((a) => a.status === 201).length;
  const dup200 = attempts.filter((a) => a.status === 200 && a.json.duplicate === true).length;
  console.log(`  parallel submits: statuses=${attempts.map((a) => a.status).join(',')} distinct ids=${ids.size} (201s=${created201}, 200-duplicates=${dup200})`);
  const list = await fetch(`${C}/api/admin/leads?per_page=100`, { headers: { Origin: C, Cookie: cookie } }).then((r) => r.json());
  console.log(`  leads in store after the burst: total=${list.pagination?.total ?? list.leads?.length}`);
  check('concurrency (LOCAL): 10 parallel same-key submits -> exactly 1 lead, 1x201 + 9x200-duplicate', ids.size === 1 && created201 === 1 && dup200 === 9, `ids=${[...ids].join(',')} 201s=${created201} dups=${dup200}`);
  check('concurrency (LOCAL): store total is 1', (list.pagination?.total ?? 0) === 1, `total=${list.pagination?.total}`);
} finally {
  await stopServer(srvC);
  await rm(dataC, { recursive: true, force: true });
}

// ---------------------------------------------------------------- Phase D
console.log('\n== Phase D: Arabic RTL + mobile (static + live assets) ==');
const dashHtml = await readFile(join(ROOT, 'dashboard.html'), 'utf8');
const indexHtml = await readFile(join(ROOT, 'index.html'), 'utf8');
const dashCss = await readFile(join(ROOT, 'dashboard.css'), 'utf8');
const stylesCss = await readFile(join(ROOT, 'styles.css'), 'utf8');
const dashJs = await readFile(join(ROOT, 'dashboard.js'), 'utf8');
const appJs = await readFile(join(ROOT, 'app.js'), 'utf8');

check('rtl: dashboard.html lang="ar" dir="rtl"', /<html[^>]*lang="ar"[^>]*dir="rtl"|<html[^>]*dir="rtl"[^>]*lang="ar"/.test(dashHtml));
check('rtl: index.html lang="ar" dir="rtl"', /<html[^>]*lang="ar"[^>]*dir="rtl"|<html[^>]*dir="rtl"[^>]*lang="ar"/.test(indexHtml));
check('rtl: dashboard viewport meta present', /<meta name="viewport" content="width=device-width,initial-scale=1"/.test(dashHtml));
check('rtl: public page viewport meta present', /<meta name="viewport" content="width=device-width,initial-scale=1"/.test(indexHtml));
const arabicLabels = (dashHtml.match(/<label[^>]*>[^<]*[\u0600-\u06FF]/g) || []).length;
console.log(`  dashboard Arabic <label> elements: ${arabicLabels}`);
check('rtl: dashboard form labels are Arabic', arabicLabels >= 10, `found ${arabicLabels}`);
check('rtl: dashboard has mobile breakpoint CSS', /@media\s*\(\s*max-width:\s*650px\s*\)/.test(dashCss));
check('rtl: public page has mobile breakpoint CSS', /@media\s*\(\s*max-width:\s*650px\s*\)/.test(stylesCss));
check('rtl: LTR-only inputs (phone/key/id) are explicitly dir="ltr", not a global LTR break', (dashHtml.match(/dir="ltr"/g) || []).length >= 3 && !/dir="ltr">\s*<html/.test(dashHtml));
// Every relative local asset referenced by the two pages must be in the
// server allow-list and exist on disk.
const allowed = new Set(['index.html', 'styles.css', 'app.js', 'tracking.js', 'dashboard.html', 'dashboard.css', 'dashboard.js', 'public-logo.png']);
const refs = new Set();
for (const html of [dashHtml, indexHtml]) {
  for (const m of html.matchAll(/(?:src|href)="([^":#]+)"/g)) {
    if (!m[1].startsWith('http') && !m[1].startsWith('#') && !m[1].startsWith('/')) refs.add(m[1]);
  }
}
console.log(`  local asset references: ${[...refs].join(', ')}`);
let assetsOk = true;
for (const ref of refs) {
  try { await readFile(join(ROOT, ref)); } catch { assetsOk = false; console.log(`  missing on disk: ${ref}`); }
  if (!allowed.has(ref)) { assetsOk = false; console.log(`  not in server allow-list: ${ref}`); }
}
check('rtl: all local assets exist and are served by the allow-list', assetsOk);
// Live check: dashboard + its assets return 200 (proves no console-breaking
// missing asset at the HTTP level; JS console errors still need a browser).
const dataD = await mkdtemp(join(tmpdir(), 'oneway-qa-rtl-'));
const srvD = await startServer(3463, dataD);
try {
  for (const asset of ['/admin', '/dashboard.css', '/dashboard.js', '/public-logo.png', '/styles.css', '/app.js', '/tracking.js']) {
    const res = await fetch(srvD.base + asset);
    await res.text();
    check(`rtl: live asset ${asset} -> 200`, res.status === 200, `status=${res.status}`);
  }
  // dashboard.js builds most API paths as template strings, so
  // normalize the interpolations first, then verify every fragment
  // against the routes server.mjs actually dispatches. (A live browser
  // would still be needed to prove every dashboard button hits a working
  // endpoint; the E2E covers publish/pause/duplicate/notes/tags live.)
  const normalizedJs = dashJs
    .replace(/\$\{encodeURIComponent\(id\)\}/g, ':param')
    .replace(/\$\{qs[^}]*\}/g, '')
    .replace(/\$\{[A-Za-z0-9_.$]+\}/g, ':param');
  const fragments = [...new Set([...normalizedJs.matchAll(/api\/admin\/[A-Za-z0-9/_.:-]*/g)].map((m) => m[0].replace(/[:/.]+$/, '')))].filter((f) => f !== 'api/admin'); // line-1 comment, not a call
  console.log(`  dashboard.js API fragments: ${fragments.join(', ')}`);
  const routed = [
    /^\/api\/admin\/session$/,
    /^\/api\/admin\/campaigns$/,
    /^\/api\/admin\/campaigns\/:param$/,
    /^\/api\/admin\/campaigns\/:param\/(duplicate|publish|pause|archive)$/,
    /^\/api\/admin\/campaigns\/:param\/:param$/, // ${act} = publish/pause/archive (E2E-verified live)
    /^\/api\/admin\/campaigns\/:param\/page$/,
    /^\/api\/admin\/campaigns\/:param\/page\/publish$/,
    /^\/api\/admin\/campaigns\/:param\/page\/versions\/:param\/rollback$/,
    /^\/api\/admin\/campaigns\/:param\/form$/,
    /^\/api\/admin\/campaigns\/:param\/form\/versions\/:param\/rollback$/,
    /^\/api\/admin\/leads$/,
    /^\/api\/admin\/leads\/:param$/,
    /^\/api\/admin\/leads\/:param\/(notes|tags)$/,
    /^\/api\/admin\/leads\/bulk$/,
    /^\/api\/admin\/leads\/export\.csv$/,
    /^\/api\/admin\/settings\/privacy$/,
    /^\/api\/admin\/analytics$/,
    /^\/api\/admin\/preview$/,
  ];
  const unknown = fragments.filter((f) => !routed.some((re) => re.test('/' + f)));
  check('rtl: every API path dashboard.js calls is a routed admin path', unknown.length === 0, `unknown=${unknown.join(',')}`);
} finally {
  await stopServer(srvD);
  await rm(dataD, { recursive: true, force: true });
}
console.log('  NOTE: real-browser rendering, touch targets, and JS console errors are UNVERIFIED (no live browser in this QA run).');

// ---------------------------------------------------------------- Phase E
console.log('\n== Phase E: CSP on live responses (GAP-3 confirmation) ==');
const dataE = await mkdtemp(join(tmpdir(), 'oneway-qa-csp-'));
const srvE = await startServer(3464, dataE);
try {
  const pub = await fetch(`${srvE.base}/`);
  await pub.text();
  check('csp: GET / carries CSP', (pub.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'"));
  const cookie = await login(srvE.base);
  const admin = await fetch(`${srvE.base}/api/admin/campaigns`, { headers: { Origin: srvE.base, Cookie: cookie } });
  await admin.text();
  const adminCsp = admin.headers.get('content-security-policy');
  console.log(`  GET /api/admin/campaigns (200): CSP=${adminCsp ? 'PRESENT' : 'MISSING'} — GAP-3: handler responses via lib/server-api.js json() carry no security headers locally`);
  check('csp (GAP-3): admin handler 200 carries CSP', Boolean(adminCsp), 'missing — see docs/DEPLOYMENT_READINESS.md GAP-3');
} finally {
  await stopServer(srvE);
  await rm(dataE, { recursive: true, force: true });
}

// ---------------------------------------------------------------- Summary
console.log(`\nQA LIVE PROBE (LOCAL): ${checks - failures}/${checks} checks passed`);
console.log('Performance (200 leads, local store):');
for (const [label, s] of Object.entries(results)) {
  console.log(`  ${label}: p50=${s.p50}ms p95=${s.p95}ms max=${s.max}ms (n=${s.n}, status=${s.status})`);
}
if (failures > 0) console.log('NOTE: failures above include documented GAPs (see docs/DEPLOYMENT_READINESS.md).');
process.exitCode = failures === 0 ? 0 : 1;
