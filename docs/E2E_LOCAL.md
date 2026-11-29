# Local E2E + Live Probe (Phase 5 QA)

LOCAL ONLY. Both scripts run the real local dev server (`server.mjs`)
against the LOCAL encrypted-JSON store in fresh temp directories, with
fresh random keys per run. They are **not** real-database tests and
never touch Supabase, Vercel, or production.

## `npm run test:e2e` — `scripts/e2e-local.mjs` (38 checks)

Self-contained: starts its own server (default port 3456, override with
`E2E_PORT`), runs the full flow, stops the server, deletes the temp
data, exits 0/1.

Flow: original page serves → CSP headers on HTML + JSON → 401 without
auth → wrong Bearer 401 → login → Bearer works → seeded `original`
listed → campaign create → draft 404 → page edit (still 404) → page
publish → campaign publish → public 200 with headline → draft edit
after publish does NOT leak → re-publish goes live → preview alias
(200 authed, 401 anonymous) → lead submit with UTM/fbclid attribution
→ idempotent resubmit (same key → `duplicate:true`, same id) → CRM
metadata-only list (no `encrypted`, attribution visible) → single-lead
decrypt → status/note/tag → spend entry → analytics aggregates →
campaign duplicate (new slug, draft) → dashboard serves → logout
revokes session (401 after).

Known state on this branch: **37/38** — the failing check is GAP-3
(admin handler responses carry no CSP locally; see
`docs/DEPLOYMENT_READINESS.md`).

## `npm run test:probe` — `scripts/qa-live-probe.mjs` (37 checks)

Live probe in five phases, each on fresh server instances with fresh
temp data (so the 30/min admin limiter never pollutes a measurement):

- **A. Performance smoke** — 200 leads seeded directly into the local
  store (the public submit path is rate-limited to 30/min, so seeding
  through the API would take ~7 minutes; the read paths under test are
  identical either way). p50/p95/min/max for GET `/`, GET `/c/<slug>`,
  GET `/api/admin/leads`, GET `/api/admin/analytics`, GET
  `/api/admin/leads/:id`, plus 3 real POST `/api/leads` submits.
  Flags anything with p95 > 500 ms. Latest run: all p95 ≤ 9.1 ms.
- **B. Rate limits** — 31 rapid lead submits (429 on #31), 6
  wrong-token logins (429 on #6), 31 unauthenticated admin calls (429
  on #31).
- **C. Concurrent idempotency (LOCAL ONLY)** — 10 parallel submits with
  the same idempotency key must create exactly one lead (1×201 +
  9×200-duplicate). Validates the local JSON store only, NOT real-DB
  concurrency.
- **D. RTL + mobile** — static checks (lang/dir/viewport, Arabic
  labels, mobile breakpoints, local assets on disk + in the server
  allow-list, every `dashboard.js` API fragment routed) plus live 200s
  for every asset. Real-browser rendering / console errors are
  UNVERIFIED (no live browser in this QA run).
- **E. CSP confirmation** — re-confirms GAP-3 live.

Known state on this branch: **36/37** — the failing check is GAP-3.

## What is NOT covered here

Real-DB E2E (`npm run test:integration` + a real-DB run of these flows)
is BLOCKED on the owner approving the PostgreSQL/Docker install. Do not
present any result from these two scripts as database validation.
