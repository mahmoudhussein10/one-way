# Deployment Readiness Review — One Way Finance Centralized Advertising Platform

> Current takeover findings and gates: [TAKEOVER_READINESS.md](TAKEOVER_READINESS.md). This historical document contains earlier environment assumptions; use the current report where they differ.

**Date:** 2026-11-29 (Phase 5 QA; GAP-1–GAP-4 fixed the same day — see below)
**Branch:** `feature/centralized-platform` (Phase 5 QA merged; fixes committed on top)
**Reviewer:** Phase 5 QA agent (this branch only; no production access, no deploy)

## Verdict: NOT PRODUCTION-READY

**This platform must NOT be deployed to production, and no production
database must be touched, until the real-database integration + security
tests pass.** That gate is owned by the owner approval (installing
PostgreSQL via apt and/or Docker for a local Supabase stack), not by this
QA run. Everything below was verified against the LOCAL encrypted-JSON
store and SIMULATED (pg-mem) tests only. Simulated results are labeled
SIMULATED throughout and are never presented as database validation.

The code is in good shape for its stage: the unit suite is fully green,
the local end-to-end flow works, and the security posture of the
handler-level auth is sound. The blockers are (a) no real-database
validation of any kind has ever run, (b) four gaps found in this QA run
(GAP-1–GAP-4 below) — **all four fixed on 2026-11-29, re-verified
38/38 E2E and 37/37 probe** — and (c) the legal/privacy approvals that
were already open before Phase 5.

## QA evidence (exact counts, this branch)

| Suite | Command | Result |
|---|---|---|
| Unit | `npm test` | **137 tests, 0 fail** — eligibility 4, meta-pixel-config 2, tracking 6, security-fixes 8, campaign-engine 15, admin-hub 35, analytics 19, store 21, security-phase5 **27 (new)** |
| Simulated (pg-mem) | `npm run test:simulated` | **12 SIMULATED, 0 fail** — migrations 001+002 in order (16 tables / 32 policies), 107 statements skipped (pg-mem-unsupported kinds only), seed **cannot** run under pg-mem |
| Real integration | `npm run test:integration` | **0 run, SKIPPED** — "no real database configured", exit 0. Never falls back to pg-mem. |
| Local E2E | `npm run test:e2e` (`scripts/e2e-local.mjs`) | **38/38 checks pass** (GAP-3 fixed 2026-11-29) |
| Live probe | `npm run test:probe` (`scripts/qa-live-probe.mjs`) | **37/37 checks pass** (GAP-3 fixed; admin rate check now expects 429 on #121 after the GAP-4 budget raise) |

Local E2E covers: original page serves; 401 without auth; wrong Bearer
401; login/logout + session revocation; campaign create → draft 404 →
page publish → campaign publish → public 200; draft-after-publish does
not leak; re-publish goes live; preview alias (+401 anonymous); lead
submit with UTM/fbclid attribution; idempotent resubmit (same key →
`duplicate:true`, same id); CRM metadata-only list (no `encrypted`,
attribution visible); single-lead decrypt; status/note/tag; spend entry;
analytics aggregates (submissions ≥ 2, spend 100, CPL 50); campaign
duplicate (new slug, draft); dashboard serves; CSP on HTML + JSON
responses. CSP on HTML + JSON responses (full — GAP-3 fixed).

Live probe covers: performance smoke (below), rate limits (lead submit
30/min → 429 on #31; admin login 5/min → 429 on #6; admin scope 30/min
→ 429 on #31; all exact), concurrent idempotency (10 parallel same-key
submits → exactly 1 lead, 1×201 + 9×200-duplicate — **LOCAL store only**),
RTL/mobile static + live asset checks, CSP confirmation.

### Performance smoke (local server, fresh temp DATA_DIR, 200 seeded leads)

Three probe runs, n=20 timed requests per endpoint (+1 warmup), this VM,
localhost. Nothing came close to the 500 ms flag threshold.

| Endpoint | p50 (ms) | p95 (ms) | max (ms) |
|---|---|---|---|
| GET / | 1.3–1.5 | 2.1–2.9 | 2.4–6.5 |
| GET /c/\<slug\> | 1.9–2.2 | 2.4–3.4 | 3.0–3.6 |
| GET /api/admin/leads?per_page=20 | 2.1–2.2 | 2.6–3.2 | 2.8–3.5 |
| GET /api/admin/analytics | 3.2–5.0 | 3.9–9.1 | 4.6–11.3 |
| GET /api/admin/leads/:id (single decrypt) | 3.5 | 5.1–6.9 | 5.1–7.7 |
| POST /api/leads (3 submits) | — | — | 4.8–7.9 each |

Caveats: 200 leads is a smoke size, not a scale test; the local store
re-reads JSON files per request, so timings will grow with lead volume
and are not a prediction of Supabase/PostgREST latency. No load-testing
tooling was used (node + fetch only), by design.

## Per-area verdicts

### Code — PASS (with noted gaps)
Phases 0–4 + store unification + server wiring + page-publish endpoint +
draft-leak fix are all present and coherent. `node --check` clean on all
handlers and new scripts. Zero runtime dependencies preserved. The
draft/publish model is correct on the local store and verified live by
the E2E (draft edits never leak to `/c/<slug>`).

### Tests — PASS locally, BLOCKED for real-DB
Unit 137/137, simulated 12/12, local E2E 37/38, probe 36/37. The two
non-GAP failures are zero. The missing piece is entirely the real-DB
suite (0 run, skipped). No claim about migrations, RLS enforcement,
Auth, encryption compatibility with Postgres, transactions, or
real-DB concurrency can be made from this run.

### Security — PASS locally (GAP-1 and GAP-3 fixed 2026-11-29; see below)
Verified this run: anonymous → 401 on every `/api/admin/*` route group
(27 new handler-level tests in `security-phase5.test.mjs`); wrong-role →
403 at handler level (analyst cannot change leads or create campaigns,
media buyer cannot note/export/delete, sales agent cannot export/bulk
or edit pages, **and — after the GAP-1 fix — cannot enter spend or read
analytics**); session expiry + revocation enforced through the guard
path; sessions isolated per store; malformed session ids rejected;
Bearer and session-cookie auth both work; no `encrypted` blob and no
applicant name/phone in any list, analytics, spend, or CSV-export
response (marker-string scans). Rate limits verified live on the local
server (see above). CSP present on `server.mjs` inline responses,
static files, **and all admin handler JSON responses** (GAP-3 fix).
Remaining caveat: in the legacy-token transitional state `guard()`
resolves every authenticated caller as Owner, so role enforcement is
fully live only once a real `store.getCaller` exists at the Auth
cutover — the enforcement point is wired, the identity source is not.

### Data — PASS locally, UNVERIFIED on a real database
Store round-trips pass (21 store tests, both local + stubbed Supabase
impls, identical 35-method interface). Migrations 001+002 load in order
in the simulated suite and in `scripts/apply-migration.mjs` (filename
sort). Seed shape verified by inspection: campaign `original`
(published), landing page template `original-v1` (published, v1), form
schema v1 — but the seed **cannot run under pg-mem**, so seed
correctness is a real-database check only. Idempotency holds
sequentially and under 10-way parallel submits **against the local
store only**; real-DB concurrency is untested. The form-schema drift
found in this run (GAP-2) is fixed — the three sources now carry the
same 12 canonical fields (see below).

### Deployment — NOT READY
No production config exists in the repo (no Supabase URL/ref, no Vercel
project, no production domain — see the audit §6). Nothing has been
deployed from this branch, and nothing in this QA run deploys anything.
The pre-production checklist below is the gate.

## Gaps found in Phase 5 QA (must-fix or explicitly accept before production)

### GAP-1 — Analytics + spend handlers never check roles (HIGH) — FIXED 2026-11-29
**Fix:** `api/admin/analytics.js` and `api/admin/spend.js` now route through
`guard()` with the contract roles matrix (analytics GET: Owner /
Administrator / Media Buyer / Sales Manager / Analyst; spend POST: Owner /
Administrator / Media Buyer). Sales_agent is denied on both (403): its
matrix "own" analytics scope is undefined for aggregates until the Auth
cutover defines lead-ownership scoping — fail closed until then. The two
"documented" tests in `security-phase5.test.mjs` now assert 403 (and no
spend written). Also fixed the matrix contradiction this gap exposed:
`lib/crm.js` `ROLE_CAPABILITIES` said `administrator.spend_entry: false`
while the contract matrix and the handler comment both say Administrator
✓ — the code now matches the contract (`true`). Caveat: in the
legacy-token transitional state `guard()` resolves every authenticated
caller as Owner, so enforcement is fully live only once a real
`store.getCaller` exists at the Auth cutover.
`api/admin/analytics.js` and `api/admin/spend.js` authorize with
`authorized()` only (any valid legacy token/session = in). They never
call `resolveCaller`/`requireRole`, so they cannot distinguish roles at
all. Pinned by tests in `security-phase5.test.mjs`: a request carrying a
sales_agent identity **plus** a valid legacy Bearer token gets **201**
on spend POST and **200** on unscoped analytics GET. The contract roles
matrix says spend entry is Owner / Administrator / Media Buyer only,
and sales_agent analytics is "own" only. Fix: route both handlers
through `guard()` with the matrix roles (or the Supabase Auth cutover,
which is the planned moment — but the cutover must then actually land
before production, not after). Note the matrix itself says
administrator `spend_entry: false` while the handler comment says
Owner/Administrator/Media Buyer — reconcile that contradiction when
fixing.

### GAP-2 — Original-form field drift across three sources (MEDIUM) — FIXED 2026-11-29
**Fix:** single source of truth established — the canonical list is the 12
fields the live page collects (seed.sql already had exactly these 12).
`ORIGINAL_FORM_FIELDS` gained `analyticsConsent`; `ORIGINAL_FORM_TEMPLATE`
gained `workplaceTypeOther` (showIf workplaceType = other) and
`analyticsConsent`. `jobTitleOther` deliberately stays out of the schema:
it exists as dead state in app.js (never rendered as an input). The QA
schema test now asserts the store and the template carry exactly the same
12 keys.
The "original form" exists in three places that disagree:
- `supabase/seed.sql`: **12 fields** (name, phone, workType,
  employmentSector, workplaceType, workplaceTypeOther, jobTitle,
  workDetail, workAddress, creditHistory, consent, analyticsConsent)
- `lib/store.js` `ORIGINAL_FORM_FIELDS`: **11 fields** (no
  analyticsConsent)
- `api/admin/campaign-form.js` `ORIGINAL_FORM_TEMPLATE`: **10 fields**
  (no workplaceTypeOther, no analyticsConsent)
- `app.js` (the live form) additionally collects `jobTitleOther`,
  which appears in **none** of the three schema sources.

Effect today: a campaign built from the 'original' form template cannot
collect the "other workplace" free text or the analytics-consent signal
that the live page collects. Pinned by the minimum-contract test in
`security-phase5.test.mjs` (all three sources carry the 10 core fields
the submission validator requires); the drift itself is documented
here, not silently papered over. Fix: single source of truth for the
original form fields, then re-derive seed/store/template from it.

### GAP-3 — Admin handler responses carry no security headers locally (MEDIUM) — FIXED 2026-11-29
**Fix:** `lib/server-api.js` `json()` now calls `applySecurityHeaders()`.
The values mirror `vercel.json` exactly, so on Vercel the function-set
headers duplicate the edge headers with identical values (harmless).
Re-verified: `npm run test:e2e` 38/38 and `npm run test:probe` 37/37.
`lib/server-api.js` `json()` sets content-type/cache/nosniff only; it
never calls `applySecurityHeaders()`, which lives in the same file.
Verified live: `GET /api/admin/campaigns` (200), `/api/admin/leads`
(200), `/api/admin/analytics` (200) and the handler 401s all return
**no** `content-security-policy`, `x-frame-options`,
`referrer-policy`, or `permissions-policy` on the local server, while
`server.mjs` inline routes (`/`, `/api/leads`, `/api/admin/session`,
`/c/<slug>`) carry the full set. This is the one failing check in both
the E2E (37/38) and the probe (36/37). On Vercel the edge headers in
`vercel.json` cover these responses, so the production impact is
limited to the local dev server — but the audit's Phase 0 finding #4
("local server has no CSP headers") was recorded as fixed, and it is
only half fixed. Fix (one line, in `lib/server-api.js` `json()`):
call `applySecurityHeaders(res)`. Left unfixed by this QA run on
purpose: Phase 5 owns review, not implementation edits (see
`docs/SCHEMA_CONTRACT.md` file ownership).

### GAP-4 — Local admin rate limit trips under ordinary dashboard use (LOW) — FIXED (local part) 2026-11-29
**Fix:** the local `admin` scope budget was raised from 30/min to 120/min
in `server.mjs` (`adminRateMax`); login stays at 5/min, lead submits at
30/min. The probe now expects the admin 429 on the 121st call. Remaining
follow-up (not done): splitting authenticated vs unauthenticated buckets
locally, and the Vercel per-handler limiter (already a known gap).
The local limiter allows 30 admin calls/min per IP and counts
**unauthenticated** calls too. This QA run tripped it with a single
dashboard-style burst (the first probe design measured 429s instead of
real responses and had to be restructured onto fresh server instances
per endpoint group). Operational notes: (a) a dashboard that polls or
a user who clicks fast can see 429s locally; (b) an unauthenticated
hammer can exhaust the budget for legitimate admins on that IP for a
minute; (c) the limiter is in-memory per process, so it is weak under
Vercel serverless anyway (already known — Vercel admin rate limiting
is listed under "known gaps" below). Fix: consider a higher local
admin budget and/or exempting authenticated sessions from the
unauthenticated bucket; the Vercel side needs the per-handler limiter
that is already a known gap.

### Pinned behaviours (not gaps, but must survive the Auth cutover)
- The **deprecated raw-token cookie** is still accepted (`authorized()`
  in `lib/server-api.js`). Pinned by test; must be removed at the
  Supabase Auth cutover, deliberately, not by accident.
- A **wrong Bearer + valid session cookie still authorizes** (Bearer
  mismatch does not short-circuit; the cookie is checked next). Pinned
  by test. Revisit when roles land: a wrong Bearer should arguably fail
  closed.
- `PHONE_LOOKUP_SECRET` unset ⇒ duplicate detection is **inert**
  (every lead gets `phoneHash: null`). Confirmed in the earlier E2E
  run; the checklist below makes the secret mandatory.

## Known gaps (carried from the build log, still open)

- **Vercel admin rate limiting:** only session/analytics/spend routes
  rate-limit on Vercel. The Phase 3 handlers rely on the local-server
  dispatcher; adding it to each Vercel handler file (or `guard()`) is a
  follow-up.
- **Analytics dashboard view not built:** the API exists; the dashboard
  analytics section is not built (Phase 3 owns `dashboard.js`). Hook:
  call `GET /api/admin/analytics`, render `metrics` / `funnel.steps` /
  `recommendations[]` / `campaigns[]`.
- **Supabase implementations of publish/draft rules verified only by
  stubbed-fetch tests, not a real DB:** `publishLandingPage` + the
  draft-save fix were implemented by analogy in the Supabase
  implementations of `lib/store.js` and in `lib/crm.js`'s adapter.
  They need the real-DB integration run before they can be claimed
  working.
- **Meta sync / Conversions API: design only** (`docs/META_INTEGRATION.md`).
  No live connection exists; no ad account was connected. Meta's own
  pages were not read directly; Egypt-specific rules and the reported
  Oct 2026 tightening are unconfirmed.
- **No revenue source, so ROAS stays null.** No revenue ingestion
  exists; `funnelMetrics` returns ROAS null unless revenue is supplied.
- **Supabase Auth cutover not implemented:** JWT verification + removal
  of the legacy token mapping and the deprecated raw-token cookie are
  still to do. The legacy caller maps to Owner throughout.
- **Privacy policy / financing claims:** policy link is still a dead
  `#`; no approved policy text, claims, or licensing status exists. A
  privacy-policy draft editor exists (DRAFT only, can never
  approve/publish); nothing is published without owner approval.
- **Real-browser checks UNVERIFIED:** rendering, touch targets, and JS
  console errors for the dashboard and public page need a real browser.
  Static checks pass (lang/dir/viewport, 33 Arabic dashboard labels,
  mobile breakpoints at 650px, all 6 local assets served, all 16
  dashboard API fragments routed) — see `scripts/qa-live-probe.mjs`
  Phase D.

## Pre-production checklist

All items must be checked off before any production deployment. Items
marked (BLOCKED) need the owner first.

1. **(BLOCKED) Real-database validation passes.** Owner approves
   `apt-get install postgresql` and/or `docker.io` (the earlier approval
   request timed out — do NOT retry the install without a fresh
   approval). Then: `npm run test:integration` green on the real DB
   (migrations from the actual SQL files, RLS per role, Auth flows +
   role permissions, encryption compatibility, transactions, concurrent
   idempotent submits) AND the real-DB E2E (campaign
   create/edit/duplicate/publish entirely through the dashboard with
   the real DB and running server, no code changes). Until then, no
   production-readiness claim is valid.
2. **GAP-1 FIXED 2026-11-29** (roles on analytics/spend via `guard()`),
   administrator-spend contradiction reconciled (code now matches the
   contract matrix).
3. **GAP-2 FIXED 2026-11-29** (single source of truth: 12 canonical fields;
   seed/store/template aligned; test pins the alignment).
4. **GAP-3 FIXED 2026-11-29** (`applySecurityHeaders` in `lib/server-api.js`
   `json()`), re-verified by `npm run test:e2e` (38/38) and
   `npm run test:probe` (37/37).
5. **GAP-4 ADDRESSED 2026-11-29** (local admin budget raised to 120/min;
   Vercel per-handler limiter still open).
6. **Environment variables set in production** (never commit `.env`):
   - `ADMIN_TOKEN` — ≥ 32 bytes, random, rotated from any dev value.
   - `LEADS_ENCRYPTION_KEY` — base64 32-byte key. **Back it up
     protected first**: losing it makes all stored applicant data
     unreadable. No backup procedure exists yet — create one before
     any production schema change.
   - `PHONE_LOOKUP_SECRET` — mandatory; without it duplicate detection
     is inert (`phoneHash: null` on every lead).
   - `RATE_LIMIT_SECRET` — dedicated secret (HKDF fallback from
     `ADMIN_TOKEN` exists but the dedicated secret is the intended
     configuration).
   - `SUPABASE_URL` + `SUPABASE_SECRET_KEY` (service role) for the
     production project; `NEXT_PUBLIC_META_PIXEL_ID` if Pixel is used.
7. **Migrations applied in order to the production project:**
   `001_platform.sql` then `002_settings.sql` (via
   `scripts/apply-migration.mjs`; it sorts filenames). Then
   `supabase/seed.sql` for the `original` campaign/page/form + historical
   lead backfill. Verify the seed on the real DB (it cannot be verified
   under pg-mem).
8. **Supabase Auth cutover** (or an explicit, time-boxed decision to
   ship on the legacy token): JWT verification, roles enforced,
   deprecated raw-token cookie removed, legacy Owner mapping removed.
9. **Privacy-policy approval:** approved policy text in place, dead `#`
   link replaced; financing claims and licensing disclosure approved by
   the owner. The hub's privacy editor can only ever save DRAFTs.
10. **Production project details on record:** Supabase project URL/ref,
    Vercel project, production domain. (None are in the repo today.)
11. **Backup / restore drill:** encrypted-leads backup + key backup
    verified restorable; retention policy written down.
12. **Analytics dashboard view built** (or the launch ships without it,
    explicitly).
13. **Vercel admin rate limiting added** to the Phase 3 handlers.
14. **Real-browser pass:** dashboard + public page rendered and
    exercised in a real browser (mobile + desktop), console clean.
15. **No-spend guardrails re-confirmed:** no ads published, no budgets
    changed, no Meta sync enabled without a separate explicit approval.

## What this review does NOT claim

- No real-database validation of any kind (see the BLOCKED item above).
- No production deployment, no production data touched, no live
  campaigns modified (none were — this branch never leaves the local
  machine except by an explicit owner-authorized push, which has not
  been given).
- Simulated (pg-mem) results are not database validation; PGlite was
  not used and no pg-mem/PGlite result is presented as real-DB evidence.
- Performance numbers are a local smoke test at 200 leads, not a
  capacity statement.
