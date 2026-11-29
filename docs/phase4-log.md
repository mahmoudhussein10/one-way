# Phase 4 — Advertising Intelligence — Log

Branch: `feat/p4-analytics` (based on `feature/centralized-platform` @ 0585029).
Date: 2026-11-29. Author: Phase 4 implementer.
Contract: `docs/SCHEMA_CONTRACT.md`. `docs/implementation-log.md` was NOT edited (coordinator merges).

## Implemented

- **`lib/analytics.js`** — pure functions over plain data arrays (no DB, no
  network): `funnelMetrics({leads, events, spend, from, to, revenue})`
  (visitors, form_starts, submissions, unique/duplicate leads, qualified,
  contacted, converted, impressions, clicks, spend, CPL, CPQL, CAC,
  conversion/qualification rates, ROAS); `compareCampaigns()` (rank by cost
  per qualified lead, ties by volume, CPQL-unknown last, input not mutated);
  `funnelDropOff()` (weakest step; accepts raw input or a metrics object);
  `recommendations()` (array of `{type: 'observation'|'hypothesis', text,
  evidence}` — observations only from supplied data, hypotheses explicitly
  labeled in both `type` and text); `validateSpendEntry()` (server-side
  spend validation shared by the route and tests); `spendMatches()`
  (unique-key collision check). Rules: empty input yields zeros/nulls,
  never invented numbers; date filtering inclusive on both ends (bare
  `YYYY-MM-DD` `to` = end of day); ROAS is `null` unless reliable revenue
  data is supplied — never fabricated. Only lead metadata is consumed;
  applicant answers are never an input.
- **`api/admin/analytics.js`** — `GET /api/admin/analytics?campaign&from&to`,
  role-checked via `authorized()` from `lib/server-api.js` (same session
  auth as the other admin routes), same-origin + rate-limit checks matching
  `api/admin/leads.js`. Loads leads metadata + `lead_events` + `ad_spend`
  via an injected store (default: Supabase REST adapter), computes via
  `lib/analytics.js`, returns `{campaign, from, to, metrics, funnel,
  recommendations}` plus a per-campaign `campaigns` ranking when no campaign
  filter is given. Response is aggregates + metadata only; the `encrypted`
  column is never selected. Unknown campaign → 404, bad dates → 400.
- **`api/admin/spend.js`** — `POST /api/admin/spend` (manual spend entry,
  server-side validation, campaign must exist → 404, unique
  (campaign, date, platform, source) enforced → 409, `audit_log` write with
  action `spend_created`; a failed audit write is logged, not silently
  swallowed, and does not lose the spend row) and `GET /api/admin/spend?
  campaign&from&to` (lists entries; campaign accepts slug or uuid).
- **`lib/analytics-store.js`** (supporting file, not in the contract's file
  list) — Supabase REST adapter implementing the contract's store interface
  (`getCampaignById/Slug`, `listLeads`, `listEvents`, `listSpend`,
  `recordSpend`, `audit`). Only metadata columns are selected. PostgREST
  unique-violation (409 / 23505) is mapped to a 409 error. Paginates at
  1,000 rows/request.
- **`docs/META_INTEGRATION.md`** — read-only Meta sync design + feasibility
  report, researched via public web search 2026-11-29: app + Marketing API
  prerequisites, `ads_read` vs `ads_management` (drafting PAUSED only, never
  publish without explicit approval), standard vs advanced access / App
  Review, Limited vs Full access tiers, system-user token handling
  (server-side env vars only, Employee role, "View Performance" task),
  read-only Insights sync design (upsert `source='meta'`, manual rows never
  overwritten, unmapped campaigns quarantined), Conversions API design
  (hashed `ph` only — no email exists in the form; `fbc`/`fbp` unhashed;
  dedup on (`event_id`, `event_name`) 48h; NEVER applicant answers),
  attribution mapping via Meta dynamic URL parameters into
  `leads.attribution` / `campaigns.tracking`, financial-services policy
  notes (Special Ad Category, targeting limits, prohibited products,
  disclosures, lead-form permission, identity verification). States plainly
  what was verified via secondary sources quoting Meta's pages and what was
  NOT verified (Meta's own pages not read directly — no live browser in
  this environment; Egypt-specific rules; late-Oct 2026 tightening reported
  but unconfirmed). Honest status: NO live connection exists; the owner's
  Facebook link to Muse is blocked (`FACEBOOK_ACCOUNT_LINK_REQUIRED`, a
  separate Muse-connector issue); connecting an ad account is a separate
  owner-authorized step.
- **`analytics.test.mjs`** — 19 unit tests with hand-built fixtures, no DB.
- **`package.json`** — `npm test` extended with `node analytics.test.mjs`.
  Zero runtime dependencies added.

## Tested

- `npm test` — **exit 0, 39 tests pass, 0 fail.**
  - Pre-existing: 20 (eligibility 4, meta-pixel-config 2, tracking 6,
    security-fixes 7, phone-lookup 1).
  - New (Phase 4, `analytics.test.mjs`): **19** — funnel counts exact
    (fixture: 22 visitors / 10 form starts / 10 submissions / 9 unique /
    1 duplicate / 1 qualified / 5 contacted / 1 converted / spend 1000),
    empty input zeros/nulls, CPL/CPQL/CAC arithmetic (100 / 1000 / 1000),
    ROAS null without revenue and 5 with revenue 5000 (incl. array form,
    0 with zero revenue, null with zero spend), inclusive date-range
    filtering, campaign ranking + tie-break by volume + no-mutation,
    drop-off identification (fixture + synthetic), drop-off null case,
    recommendations observation/hypothesis labeling (incl. ROAS-not-computed
    observation and empty-input case), spend validation (negative spend,
    bad/impossible dates, negative/non-integer impressions/clicks, bad
    source, missing campaign_id), `spendMatches`, route tests with an
    in-memory fake store: GET analytics metrics + no applicant answers in
    response body, GET analytics without campaign ranks campaigns, 404
    unknown campaign / 400 bad dates, 401 without auth, POST spend 201 +
    audit row + duplicate 409 + 400 negative spend + 404 unknown campaign,
    GET spend filtered list.
- Bug found and fixed during testing: a local variable in `funnelMetrics`
  shadowed the `toMs` date helper (`toMs is not a function`, 8 tests
  failing); renamed to `fromBound`/`toBound`. All green after the fix.

## Partially implemented

- **Dashboard analytics view:** NOT built. `dashboard.js` was not touched
  (Phase 3 owns it; this worktree has no Phase 3 dashboard files).
  Integration hook for the coordinator / Phase 3: the dashboard can call
  `GET /api/admin/analytics?campaign&from&to` (session auth, same as other
  admin calls) and render `metrics` / `funnel.steps` /
  `recommendations[]` (`type` distinguishes observation vs hypothesis) and
  the `campaigns[]` ranking; spend entry can POST to `/api/admin/spend`.
  No dashboard code changes were made here.
- **Fine-grained RBAC on the new routes:** the routes reuse the current
  token/session `authorized()` (the only auth mechanism present in this
  worktree — Supabase Auth + the contract roles matrix are not implemented
  anywhere yet). The contract's spend/analytics role rules (Spend entry:
  Owner/Administrator/Media Buyer; Analytics: all roles incl. Analyst
  read-only) must be enforced at the Supabase Auth cutover; until then any
  valid admin session can call these endpoints. This is the same posture as
  the existing `api/admin/leads.js`.
- **Per-campaign event scoping in the Supabase adapter:** `lead_events`
  has no `campaign_id`, so campaign-scoped analytics fetches the
  campaign's leads first and filters events by lead id (chunked `in.(...)`
  queries). Correct, but it is an extra round-trip per 100 leads; a
  future migration could denormalize `campaign_id` onto `lead_events` if
  volume demands it. Not changed here (migrations are out of scope).

## Blocked

- **Live verification against a real database is impossible in this
  worktree.** Migration 001 (`campaigns`, `lead_events`, `ad_spend`,
  `audit_log`) does not exist here — Phase 1 has not landed in this
  worktree — so the default Supabase store paths (`createSupabaseAnalyticsStore`)
  cannot succeed until Phase 1's migration is applied to a real database.
  The routes fail honestly (500 via `requestError`) in that state; they
  were verified only with the injected fake store. Real-DB verification of
  the analytics/spend endpoints (incl. the DB unique constraint on
  `ad_spend` and RLS per role) is Phase 5 work and is gated on the same
  real-database approval already recorded as blocked in
  `docs/implementation-log.md`.
- **No Meta connection:** see `docs/META_INTEGRATION.md` §1 — no app, no
  token, no ad account; owner's Facebook link to Muse blocked
  (`FACEBOOK_ACCOUNT_LINK_REQUIRED`); connecting an ad account is a
  separate owner-authorized step. No connection was attempted.
- **Meta policy verification limits:** Meta's own docs/Transparency Center
  pages could not be read directly (no live browser in this subagent);
  Egypt-specific financial-ad rules and the reported Oct 2026 tightening
  are unverified — see `docs/META_INTEGRATION.md` §5.2.

## Not implemented

- Meta Marketing API sync job (design only, §2.4 of `docs/META_INTEGRATION.md`).
- Conversions API sender (design only, §3; also needs the Pixel `Lead`
  call to carry the same `eventID` for dedup — the Pixel is currently
  parameter-free by design).
- Dashboard analytics UI (hook documented above; Phase 3 coordination).
- Supabase Auth + per-role enforcement on these routes (cutover work).
- Revenue/ROAS ingestion: `funnelMetrics` accepts a `revenue` input, but
  no revenue source exists in the platform yet, so ROAS stays `null` in
  practice until a reliable revenue feed is defined and approved.
