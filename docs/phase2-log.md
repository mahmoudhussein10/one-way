# Phase 2 Log — Dynamic Landing Pages

Branch: `feat/p2-engine` (based on `feature/centralized-platform` @ 0585029).
Date: 2026-11-29. Worktree: `/home/hatch/workspace/one-way-wt-p2`.

## Implemented

- **`lib/store.js`** — one interface, two implementations, identical 15-method
  set (`getCampaignBySlug`, `listCampaigns`, `createCampaign`,
  `updateCampaign`, `getLandingPage`, `saveLandingPageVersion`,
  `getFormSchema`, `saveLead`, `listLeads`, `getLead`, `updateLead`,
  `addNote`, `addEvent`, `recordSpend`, `listSpend`, `audit`).
  - `createLocalStore(rootDir, options?)` — `data/leads.json` (encrypted blobs
    + metadata fields alongside `encrypted`) and `data/platform.json`
    (`campaigns`, `landingPages`, `formSchemas`, `adSpend`, `auditLog`,
    plus `leadEvents`/`leadNotes`). Seeds the `original` campaign (slug
    `original`, published, template `original-v1`) and the original form
    schema v1 (11 fields matching the current form) on first use. Writes are
    serialized through a per-store queue with atomic temp-file rename.
  - `createSupabaseStore()` — same methods over PostgREST via the existing
    `lib/server-api.js` `supabase()` helper (snake_case mapping). Not
    exercised against a live database (no Supabase project available in this
    worktree; see Blocked).
  - Extra store option (not a new method): `getLandingPage(id, { latest: true })`
    returns the newest version regardless of status — used by admin preview.
- **`lib/campaign-engine.js`** — `getPublishedCampaign` (published only;
  unknown/draft/paused/archived → null), `getCampaignPage` (published page
  version + form schema), `resolveCampaignForLead` (known slug → that
  campaign any status; empty/unknown → `original`), `sanitizeAttribution`
  (only the 7 allowed keys), `buildLeadMetadata` (campaign_id, phone_hash
  via `lib/phone-lookup.js` + `PHONE_LOOKUP_SECRET`, attribution JSON,
  form_schema_version).
- **`lib/render.js`** — `renderCampaignPage({campaign, page, formSchema}, templateHtml)`
  composes the original `index.html` template with campaign content:
  headline/subheadline, offer amount/term, benefits + FAQ sections (using
  the template's existing classes), validated-hex accent colors, contact
  line, `data-campaign-slug` / `data-thank-you` on the form, root-absolute
  asset paths (`/styles.css`, `/app.js`, …). All campaign content is
  escaped; no raw HTML from stored content. `loadTemplate()` reads
  `index.html`.
- **`server.mjs` routing** (routing only; Phase 0 session/CSP untouched) —
  `GET /` serves `index.html` unchanged; `GET /c/<slug>` renders the
  published campaign page (unknown/draft/paused → branded 404 HTML);
  `GET /admin/preview?campaign=<id>&version=<n>` renders a draft version
  for admins only (existing session auth; no version → latest version).
  Lead submission and admin lead listing now go through the store.
  `DATA_DIR` / `LEADS_FILE` env vars select the local data directory.
- **`api/campaign-page.js` + `vercel.json`** — `GET /c/:slug` rewrites to
  the new serverless route, which renders via the campaign engine + render
  using the Supabase store. Existing `/admin` rewrite kept. (Not tested
  against live Vercel/Supabase; see Blocked.)
- **Attribution capture** — `tracking.js` captures UTM params, `fbclid`,
  and `document.referrer` on page load and exposes
  `window.metaTracking.getAttribution()` (metadata only; Pixel behavior
  unchanged, consent-gated, parameter-free). `app.js` submits
  `campaignSlug` (from the rendered page's `data-campaign-slug`,
  `original` on `/`) and `attribution` with the form payload, and shows the
  campaign's thank-you message in the success dialog when present.
- **Attribution stamping, both submission paths** — `server.mjs`
  (`POST /api/leads`) and `api/leads.js` (Vercel) stamp `campaign_id`,
  `phone_hash` (HMAC via `lib/phone-lookup.js`), `attribution` JSONB, and
  `form_schema_version`. Applicant answers stay in the encrypted blob.
  `api/leads.js` degrades gracefully when the platform tables are not
  migrated yet (metadata nulls + legacy-column insert fallback) so
  submissions never break pre-migration.
- **`campaign-engine.test.mjs`** — 15 unit tests, no DB (see Tested).
- **`package.json`** — `npm test` now also runs `campaign-engine.test.mjs`.

## Tested

- `npm test` — **exit 0, 35 tests total, 0 failures**:
  - `eligibility.test.mjs` 4 pass, `meta-pixel-config.test.mjs` 2 pass,
    `tracking.test.mjs` 6 pass, `security-fixes.test.mjs` 8 pass,
    `campaign-engine.test.mjs` **15 pass**.
- Phase 2 tests (15): local-store seeding (original campaign published /
  `original-v1` / form schema v1 field names); campaign create/list/update
  + duplicate slug rejected; landing-page versions (draft not public,
  published public, version lookup, `latest`); leads/notes/events/spend/
  audit + idempotency dedupe; slug resolution incl. unknown/draft/paused
  → null; `resolveCampaignForLead` fallback to `original`; `getCampaignPage`;
  render of `original` contains the existing hero copy
  ("خلّي خطوتك الجاية", "حتى 1,500,000"), logo, and root-absolute assets;
  render escaping (malicious headline/benefits/FAQ/contact produce no raw
  `<script>`/`<img onerror>`/`<svg onload>`); render of offer/benefits/FAQ/
  colors; `sanitizeAttribution` allow-list; attribution stamping
  (campaign_id / phone_hash matches HMAC / attribution keys only /
  form_schema_version 1 / encrypted blob contains no plaintext phone or
  name); `tracking.js` UTM/fbclid/referrer capture via vm harness; `app.js`
  submits `campaignSlug` + `attribution`; local-server smoke test (child
  `server.mjs` with temp env): `GET /` 200 with hero copy and no campaign
  attributes, `GET /c/original` 200 with `data-campaign-slug="original"`,
  `GET /c/does-not-exist` 404, `POST /api/leads` 201 with the stored record
  carrying campaign_id/phone_hash/attribution/form_schema_version/status
  `new` and no plaintext phone in the encrypted blob.
- Manual verification (temp server, seeded draft campaign): `GET
  /c/draft-one` → 404; `GET /admin/preview` without auth → 401; with Bearer
  auth → 200 rendering the draft headline for `?version=2` and for no
  version (latest); `?version=99` → 404; `?version=1` (empty initial
  version) → 200 rendering default content.

## Partially implemented

- **Supabase store**: implemented in full against the contract's schema, but
  exercised only by code review — no live Supabase/PostgREST to run it
  against. `api/campaign-page.js` and the Vercel `api/leads.js` metadata
  path are likewise untested live (local server path is tested).
- **Admin preview**: works with Bearer auth and (in principle) session
  auth, but see Blocked — the session cookie is scoped to
  `Path=/api/admin`, so a plain browser navigation to `/admin/preview`
  does not carry it. No fix applied: cookie scope is Phase 0 session code,
  which this phase was told not to touch.

## Blocked

- **No Supabase project / live database in this worktree**: the Supabase
  store, `api/campaign-page.js`, and the Vercel lead-stamping path cannot
  be validated end-to-end until migration 001 exists and a real (dev)
  Supabase project is available. This is Phase 5 / coordinator work; no
  production database was touched.
- **Preview cookie scope** (above): `/admin/preview` as specified in the
  contract cannot receive the admin session cookie on plain navigation
  because the cookie is `Path=/api/admin`. Phase 3 (admin hub) needs to
  either fetch preview content through an `/api/admin/*` endpoint or get
  the cookie scope widened — a Phase 0 decision, not a Phase 2 change.

## Not implemented

- Full admin hub (Phase 3): campaign CRUD UI, page/form builders, CRM,
  scoring — explicitly out of scope; only the preview endpoint was built.
- `saveFormSchemaVersion` on the store (not in the contract's Phase 2
  method list; Phase 3 adds it when building the form builder).
- Meta read-only sync / analytics (Phase 4).
