# Phase — Integration: store interface (lib/store.js)

Worktree: `feat/integration-store` (based on `feature/centralized-platform` @ 2d8fd06).
Scope: extend `lib/store.js` ONLY (both implementations) so one store object
serves every Phase 3/4 admin handler. No handler, server, migration, or
dashboard file was touched. No push, no production, no Supabase project.

## Implemented

All 11 method groups from the task, on BOTH `createLocalStore` and
`createSupabaseStore` (identical 34-key method set + `sessionStore`, verified
by test):

1. `getCampaign(id)` / `getCampaignById(id)` — alias pair, null when missing.
2. `deleteCampaign(id)` — local: removes campaign + its landing pages +
   form schemas from `platform.json`, returns true (false when missing).
   Supabase: `DELETE campaigns?id=eq.…`, relying on `ON DELETE CASCADE`
   for pages/forms. NOTE: `leads.campaign_id` has no `ON DELETE` action in
   migration 001, so deleting a campaign that still has leads will fail on
   real Supabase with an FK violation (pre-existing schema behaviour, not
   introduced here); the local store leaves such leads with a dangling
   `campaignId`.
3. `createLandingPage(campaignId, content, actorId)` — v1 draft page +
   version row; returns the page object (`id`, `campaignId`/`campaign_id`,
   `content`, `version`, `status`). Deviation from `lib/crm.js`'s adapter
   (documented): if a page already exists for the campaign, the merged
   content is saved as a new version on it instead of inserting a second,
   unreachable page row — required because `getLandingPage()` only surfaces
   published content, so the admin PATCH flow calls `createLandingPage` for
   campaigns whose page exists but is still a draft.
4. `listLandingPageVersions(pageId)` — newest first:
   `[{version, content, status, note, createdBy/created_by, createdAt/created_at}]`
   (Supabase: raw `landing_page_versions` rows).
5. `createFormSchema(campaignId, name, fields, steps, actorId)` and
   `saveFormSchemaVersion(formSchemaId, fields, steps, actorId)` — version
   bump + version row + updated schema returned. Supabase matches the
   adapter (incl. the Arabic 'نموذج الطلب غير موجود.' error); local throws
   `Error('Form schema not found.')`.
6. `listFormSchemaVersions(formSchemaId)` — newest first, same shape as (4)
   with `fields`/`steps`.
7. `getSetting(key)` / `saveSetting(key, value)` — local: `settings` object
   in `data/platform.json` (added to `seedPlatform`/`emptyPlatform`).
   Supabase: the `settings` table per the migration-002 contract
   (`key` PK, `value` jsonb) — GET-then-PATCH/POST exactly as in the
   adapter. The table does not exist in this worktree yet (coordinator adds
   `supabase/migrations/002_settings.sql`); until then the Supabase methods
   fail with a database error, as the adapter's note already states.
   `saveSetting` does NOT send `updated_by` (the draft's `updatedBy` is the
   legacy caller id `legacy-admin`, not a uuid, and the adapter doesn't send
   it either).
8. `addTag(leadId, tag)`, `listLeadTags(leadId)`, `listLeadNotes(leadId)`,
   `listLeadEvents(leadId)` — local: `leadTags` / `leadTagLinks` arrays in
   `platform.json` (added to seed/empty). `listLeadTags` returns an array of
   tag NAME STRINGS (not objects) — this is what the adapter, the admin-hub
   fake store, and `dashboard.js` (renders each entry as text) all consume;
   the task brief's `[{id?, name}]` shape was checked against those three
   consumers and does not match them. `addTag` is idempotent (re-tagging is
   a no-op; Supabase tolerates the 409 on the link insert). Notes/events
   newest first; local list outputs carry snake_case aliases
   (`created_at`, `lead_id`, `created_by`) because `dashboard.js` reads them.
9. `findLeadsByPhoneHash(phoneHash, {excludeLeadId, campaignId} = {})` —
   list-safe metadata rows only (no `encrypted` blob), metadata columns
   selected on Supabase.
10. `listEvents({from, to, leadIds} = {})` — date-range + lead-id filtering,
    oldest first, `payload` included (Supabase mirrors
    `lib/analytics-store.js`: day bounds, `lead_id=in.(…)` chunked by 100,
    paged fetch; one deliberate deviation: an explicitly empty `leadIds`
    array returns `[]` instead of every event in the range).
11. `sessionStore` — local: `options.sessionStore` passed through
    (`null` when not passed — deliberately NOT defaulted to a fresh
    in-memory store, which could never validate a session the server
    created). Supabase: `supabaseSessionStore()` from `lib/server-api.js`.
    NOTE: `server.mjs` does not yet pass its `adminSessions` instance into
    `createLocalStore` (that file is out of scope for this task), so
    session-cookie auth via the local store still needs that one-line wiring
    by the coordinator.

### Compatibility fixes to the existing 15 methods (behaviour-preserving supersets — required for one store to serve every handler; the object-form behaviour and all pre-existing tests are unchanged)

- `addNote` / `addEvent` / `audit` accept BOTH the Phase 2 object form
  (`addNote(id, {author, body})`, `audit({actor, action, …})`) AND the
  positional form the handlers and `lib/crm.js` use
  (`addNote(id, author, body)`, `addEvent(id, type, actor, payload)`,
  `audit(actor, action, entity, entityId, details)`). `audit` also accepts
  the spend handler's snake_case object form (`entity_id`, no actor).
- `saveLandingPageVersion` accepts BOTH `saveLandingPageVersion(campaignId,
  content, opts)` (Phase 2) AND `saveLandingPageVersion(pageId, content,
  actor, note)` (handlers/adapter). Page-id mode updates the page row in
  place (content + version, status unchanged — adapter semantics); campaign
  mode touches the row only when `opts.status === 'published'`, so saving a
  draft never leaks draft content to the public page.
- `updateLead` / `updateCampaign` / `recordSpend` accept snake_case patch
  keys (`assigned_to`, `follow_up_at`, `published_at`, `campaign_id`,
  `spend_date`, …) as well as camelCase; `createCampaign` honours the
  handlers' nested `landingPage: {content, template}` /
  `formSchema: {name, fields, steps}` and `createdBy`.
- `listLeads` accepts flat filter keys (`campaignId`, `status`, …) as well
  as a `filters` object, `perPage` as an alias of `pageSize`, and a
  `campaignIds` array filter (media-buyer scoping in `leads.js`).
- Date-only `to` bounds are inclusive of the whole day in `listLeads` /
  `listEvents` (analytics passes `YYYY-MM-DD` ranges; previously a
  date-only `to` excluded that entire day).
- Same-millisecond timestamps in newest-first note/event lists break ties
  by insertion order (later insert = newer).

## Tested

- `store.test.mjs` (new, 19 tests, 0 failures): local store in temp dirs +
  Supabase store with a stubbed global `fetch` (request-construction
  checks). Covers every method above incl. both calling conventions,
  snake_case patches, flat filters, and the identical method set on both
  stores.
- `npm test`: exit 0 — 107 tests total, 0 failures:
  eligibility 4, meta-pixel-config 2, tracking 6, security-fixes 8,
  campaign-engine 15, admin-hub 34, analytics 19, store 19.
- `npm run test:simulated`: exit 0 — 11 tests, 0 failures (SIMULATED only).
  NOTE: this worktree had no `node_modules`; the suite initially failed
  with `ERR_MODULE_NOT_FOUND: pg-mem` (pre-existing, unrelated to this
  change). Ran `npm install` (dev deps already declared in package.json,
  no package.json change, `node_modules/` is gitignored) to run it.
- Extra smoke check (ephemeral script in /tmp, not committed): the real
  admin handlers driven against the real local store with a Bearer admin
  token — campaign create, page PATCH (v2 via the createLandingPage
  upsert), form PATCH (v2) + form rollback (v3), lead note/tag/bulk,
  lead detail decrypt, settings draft round-trip: all PASS (15/16 checks).
  The one FAIL is the analytics-handler gap below.

## Partially implemented

- Admin page GET/rollback for DRAFT (unpublished) pages: `getLandingPage()`
  with no options returns only published content by design (public-page
  semantics — changing it would leak drafts to the public site, and the
  handlers pass no options). So for a draft page, admin GET page returns
  `{page: null, versions: []}` and page rollback 404s, even though the
  versions exist in the store (verified in the smoke check). Page PATCH
  still works (via the `createLandingPage` upsert). Form GET/rollback are
  unaffected (schemas have no published/draft gate). Fix needs a
  coordinator decision (handler-side flag or a dedicated admin read) —
  not a store-side change I could make without breaking public behaviour.
- `getScoringRules` / `getCaller` from `lib/crm.js`'s adapter were NOT
  ported: no handler calls `store.getScoringRules` or `store.getCaller`
  (verified by grep); `resolveCaller` falls through to legacy session auth
  without `getCaller`.

## Blocked

- `api/admin/analytics.js` cannot be served by `lib/store.js` as written
  (smoke check: `leads.map is not a function` → 500). Two mismatches, both
  on the handler side of the boundary: (1) it treats `listLeads()`'s return
  as a plain ARRAY (`leads.map(...)`, `for (const lead of leads)`), while
  `lib/store.js` (and `server.mjs`, `api/admin/leads.js`, and the existing
  tests) require the paginated object `{leads, total, page, pageSize}`;
  (2) it passes no pagination, so even with the shape fixed it would
  silently compute metrics on at most the default 20 rows, while its
  default store (`lib/analytics-store.js`) fetches ALL rows. No store-side
  fix exists that doesn't break the other callers or make `listLeads`
  return two shapes. Coordinator decision needed: keep analytics on its
  own `createSupabaseAnalyticsStore`, or adapt the handler to the
  paginated object shape (handler change — out of scope here).

## Not implemented

- Nothing from the task list is unimplemented. `getScoringRules` /
  `getCaller` (above) are adapter extras no handler calls via the store.

## Files changed

- `lib/store.js` (+734/−78 lines net across the file): new methods +
  compatibility supersets, shared normalizers, `settings`/`leadTags`/
  `leadTagLinks` in the local platform shape.
- `store.test.mjs` (new, 19 tests).
- `package.json`: `test` script appends `&& node store.test.mjs`.
- `docs/phase-int-log.md` (this file).
- Not committed to `docs/implementation-log.md` (per task).
