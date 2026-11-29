# Phase 3 — Management Dashboard (Admin Hub) — Phase Log

Branch: `feat/p3-adminhub` (based on `feature/centralized-platform` @ 0585029).
Worktree: `/home/hatch/workspace/one-way-wt-p3`. No push. No production touch.

## Implemented

- **Admin API** (`api/admin/`, all role-checked via `requireRole`/`guard` in
  `lib/crm.js`, every mutation writes an `audit_log` row):
  - `campaigns.js` — GET/POST `/api/admin/campaigns`; GET/PATCH/DELETE
    `/api/admin/campaigns/:id`; POST `.../duplicate` (copies page + form to a
    new draft with a new slug); POST `.../publish|pause|archive` with
    validated state transitions (publish from draft/paused, pause from
    published, archive from draft/published/paused). DELETE is restricted to
    Owner + Administrator (not in the contract matrix; archive is the normal
    removal path).
  - `campaign-page.js` — GET/PATCH page content (headline, subheadline, text,
    offer, benefits, FAQ, colors, contact, thank-you), POST
    `versions/:n/rollback` (restores as a NEW version; history append-only).
  - `campaign-form.js` — GET/PATCH form schema (field types text/phone/
    select/radio/checkbox/textarea/date/number, required/optional,
    conditional show-if, multi-step), POST `versions/:n/rollback`; the
    original funnel form is a server-side template (`template: 'original'`).
  - `leads.js` (replaced) — paginated metadata-only list (`page`, `per_page`,
    default 20, max 100) with metadata filters (campaign, status, assignee,
    score_min, from, to); `GET /:id` decrypts ONE lead; PATCH status /
    assigned_to / follow_up_at; POST `/:id/notes`, `/:id/tags`,
    `/bulk` (status/assign/tag, max 100 ids); `GET /export.csv` with proper
    escaping and an audit row. List responses carry metadata + list-safe
    fields ONLY — the previous version's bulk decryption of every lead was
    intentionally removed per the contract.
  - `settings.js` — GET/PATCH `/api/admin/settings/privacy` (privacy-policy
    editor; see below).
  - Duplicate detection: same `phone_hash` within a campaign is flagged
    `duplicate_flagged` in `lead_events` (via `lib/phone-lookup.js` HMAC —
    reused, not rewritten); the same customer in another campaign is surfaced
    on the lead detail as `alsoAppliedVia` ("also applied via campaign X").
- **`lib/scoring.js`** — exactly the contract model: `scoreLead(leadMetadata,
  answers, rules, eligibilityRules)` returns `{score, band, reasons:[{code,
  points, explanation}], screening, disclaimer}`; operators eq/in/gte/lte/
  exists/missing; bands 0–29 low, 30–59 medium, 60+ high; every output
  carries "not a final lending decision; human review required."
  `eligibility.mjs` `screenApplication` is wired in as a reason source: with
  no approved policy configured it returns `POLICY_NOT_CONFIGURED`,
  `needs_manual_review`, score forced to 0.
- **`lib/crm.js`** — store adapter (Supabase REST default via
  `lib/server-api.js` `supabase()`), `requireRole`/`guard`/`resolveCaller`,
  the full roles matrix from the contract (`ROLE_CAPABILITIES` + `can()` with
  own/campaign/team scoping, fail-closed without context), CSV export
  builder (`buildLeadsCsv`, `csvEscape`), duplicate-detection helper
  (`findDuplicates`, `flagDuplicate`), follow-up helpers
  (`isFollowUpDue`, `sortFollowUps`), pagination/filter parsing,
  `listSafeLead`, lead-patch/bulk/note/tag validators, `privacyChecklist`.
- **Admin hub UI** (`dashboard.html`, `dashboard.js`, `dashboard.css`) —
  Arabic-first RTL, same brand/Cairo font/orange accent: Campaigns (list +
  create/edit/duplicate/preview/publish/pause/archive), Page builder
  (sections editor + draft/version list/rollback), Form builder (add/remove/
  reorder fields, conditional show-if, required/optional, multi-step,
  original-form template, version list/rollback), CRM (11 statuses, advanced
  metadata filters, paginated list, lead detail with history/notes/tags/
  assignment/follow-up date, WhatsApp `https://wa.me/<phone>` + `tel:` links,
  CSV export, bulk actions, duplicate badges), Settings (privacy editor).
  All admin calls go through `/api/admin/*`; no direct Supabase calls and no
  secrets in browser code. The hub tolerates the legacy local-server leads
  shape (`{leads}` without pagination) as well as the new one.
- **Privacy-policy editor** — stores policy text as a DRAFT with a prominent
  "NOT APPROVED — do not publish" banner; checklist flags the five missing
  legal items (approved policy text, financing-claims approval, licensing
  disclosure, contact details, retention period). No policy text, financing
  claim, licensing status, or approval promise is invented or published; the
  public privacy link stays a placeholder; PATCH can never set
  `approved: true` or publish.
- **Tests** — `admin-hub.test.mjs` (fake in-memory injected store, no DB):
  **34 tests**, all passing (see Tested). `package.json` test script extended
  to run it.

## Tested

- `npm test` — exit 0, **54 tests total**: eligibility 4, meta-pixel-config 2,
  tracking 6, security-fixes 8, admin-hub 34. (Baseline at branch head was 19
  tests across the first four suites; the security-fixes suite reports 8 in
  this worktree.)
- `admin-hub.test.mjs` (34 tests, no DB, fake injected store):
  - scoring (9): each operator (eq, in, gte, lte, exists, missing), bands,
    reason shape/explanation + disclaimer, policy-not-configured path
    (score 0, `POLICY_NOT_CONFIGURED`), configured-policy path, unknown
    operator + clamping to 0–100.
  - pagination + filters (3): defaults/clamping, paginate math, filter
    parsing + application.
  - CSV (2): escaping (commas/quotes/newlines), header + rows.
  - roles (4): owner full matrix, analyst/media-buyer/sales-manager/
    administrator matrix, own-scoped capabilities fail closed without
    context, `requireRole` 401/403/allow, legacy token session → Owner
    (transitional mapping).
  - duplicates (2): same phone_hash same campaign flagged, different phone
    not flagged; cross-campaign surfaced, not flagged as duplicate.
  - handlers (14): bulk validation + bulk apply with audit, leads list
    pagination + metadata-only, lead detail single decrypt +
    `alsoAppliedVia`, patch validation + sales-agent ownership, export CSV +
    audit, notes/tags + events, campaigns create/duplicate/publish/pause/
    archive + invalid transition, sales_agent create denied, page
    PATCH/rollback versions, form validation + original template + rollback,
    privacy GET/PATCH (draft, never approved) + checklist.
- `node --check` passes on all new/changed JS files
  (`dashboard.js`, `lib/scoring.js`, `lib/crm.js`, all five `api/admin/*.js`).

## Partially implemented

- **Supabase-REST store adapter exact totals**: `lib/server-api.js`
  `supabase()` returns parsed JSON only (no response headers), so PostgREST
  `Prefer: count=exact` totals are unavailable; `listLeads` returns
  `total: null` when a page is full and the exact total when the page is
  partial. Handlers report `total: null` + `has_next` honestly instead of
  inventing a total. The real `lib/store.js` (Phase 2) will provide exact
  totals at integration.
- **Store injection**: handlers accept an injected store
  (`create*Handler(store)` factories; default export uses the Supabase-REST
  adapter). `lib/store.js` does not exist in this worktree (Phase 2, parallel
  worktree) and was NOT created here, per instructions. The coordinator wires
  the real store at integration time.
- **Privacy settings persistence**: the adapter targets a `settings` key/value
  table that is NOT in migration 001; until Phase 1 / the coordinator adds
  it, the settings endpoint returns a clear 503 on save instead of silently
  losing a draft.
- **Sales Manager "team" CRM scope**: the contract matrix scopes Sales
  Manager CRM view to "team", but no team-membership data exists yet; the
  handler documents this and the store is expected to scope by team at
  integration. No broader access was granted in the meantime (manager sees
  all leads via the current store, same as the pre-existing dashboard).

## Blocked

- **Routing for the new admin endpoints**: `server.mjs` routing is owned by
  Phase 2 and was NOT touched, so the new `/api/admin/campaigns/*`,
  `/api/admin/campaigns/:id/page|form`, `/api/admin/leads/:id|bulk|export.csv`,
  and `/api/admin/settings/*` routes are not wired into the local dev server
  yet, and Vercel file routing does not map the nested `:id/page|form` paths
  to `campaign-page.js` / `campaign-form.js` by itself. Handlers dispatch on
  the full request path so they work under any router once wired; the
  coordinator / Phase 2 owns the wiring. The hub UI calls these endpoints and
  will 404 locally until then.
- **Real-database validation**: no real DB in this worktree (same standing
  blocker as the implementation log — Postgres/Docker install needs owner
  approval). All Phase 3 tests use a fake in-memory store and are NOT
  database validation. Campaign create/edit/duplicate/publish via the
  dashboard against a real DB is still to be verified end-to-end (Phase 5).
- **Supabase Auth + JWT roles**: not landed; the transitional mapping
  (legacy ADMIN_TOKEN/session caller = Owner) is explicit in `lib/crm.js`
  `resolveCaller` and in handler comments, and must be removed at the
  Supabase Auth cutover.

## Not implemented

- Nothing from the deliverables list is unimplemented in code; the gaps are
  the integration items above (routing, real `lib/store.js` wiring, real-DB
  verification, `settings` table, Auth cutover).
- No analytics/spend endpoints (Phase 4 owns `api/admin/analytics.js`,
  `api/admin/spend.js`); the hub has no analytics section.
- No user/role management UI (Owner-only capability in the matrix; no
  profiles/Auth backend exists yet to manage).

## Notes for the coordinator

- Files changed/created (all on `feat/p3-adminhub`, never pushed):
  created `lib/scoring.js`, `lib/crm.js`, `api/admin/campaigns.js`,
  `api/admin/campaign-page.js`, `api/admin/campaign-form.js`,
  `api/admin/settings.js`, `admin-hub.test.mjs`, `docs/phase3-log.md`;
  modified `api/admin/leads.js`, `dashboard.html`, `dashboard.js`,
  `dashboard.css`, `package.json` (test script only).
- NOT touched (per file ownership): `server.mjs`, `supabase/migrations/*`,
  `index.html`, `styles.css`, `app.js`, `lib/server-api.js` (import only),
  `docs/implementation-log.md`.
- Zero runtime dependencies added.
- The legacy `GET /api/admin/leads` bulk-decrypt behavior was removed by
  design (contract: metadata-only list, single-lead decrypt). The old
  dashboard relied on it; the new hub does not.
