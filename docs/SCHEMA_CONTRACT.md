# Schema & API Contract — build contract for parallel tracks

This document is the single source of truth for names, shapes, and interfaces.
Parallel tracks build against it; if it must change, the change goes here
first and every affected track is notified. Do not invent a second spelling
of any table, column, endpoint, or status.

## File ownership (avoid worktree conflicts)

| Track | Owns (files) | Must not touch |
|---|---|---|
| Phase 1 — data model | `supabase/migrations/001_platform.sql`, `supabase/seed.sql`, `scripts/apply-migration.mjs`, `migration.simulated.test.mjs`, `lib/phone-lookup.js` | `server.mjs`, `api/*`, `dashboard.*`, `app.js`, `index.html` |
| Phase 2 — dynamic pages | `server.mjs` (routing only), `lib/store.js`, `lib/campaign-engine.js`, `lib/render.js`, `api/campaigns/*.js`, `api/leads.js` (attribution only), `vercel.json`, `campaign-engine.test.mjs` | `supabase/migrations/*`, `dashboard.*`, `lib/server-api.js` except via import |
| Phase 3 — admin hub | `api/admin/*` (new files), `dashboard.html`, `dashboard.js`, `dashboard.css`, `lib/scoring.js`, `lib/crm.js`, `admin-hub.test.mjs` | `server.mjs` routing, `supabase/migrations/*`, `index.html`, `app.js` (except form-schema rendering hook agreed in Phase 2) |
| Phase 4 — intelligence | `lib/analytics.js`, `api/admin/analytics.js`, `api/admin/spend.js`, `docs/META_INTEGRATION.md`, `analytics.test.mjs` | `supabase/migrations/*`, `dashboard.js` (analytics view hooks only, coordinate with Phase 3) |
| Phase 5 — QA | `e2e.test.mjs`, `integration.test.mjs` (real DB), `docs/DEPLOYMENT_READINESS.md` | Implementation files (fix via review, not direct edit) |

## Database — migration `001_platform.sql`

Existing `public.leads` (`id text PK, created_at timestamptz, idempotency_hash
text unique, encrypted jsonb`) is EXTENDED, never recreated. Existing rows
keep working: new columns are nullable or defaulted; `campaign_id` defaults
to the seeded `original` campaign for historical rows.

### New / altered tables

```sql
-- Roles: owner, administrator, media_buyer, sales_manager, sales_agent, analyst
profiles (id uuid PK references auth.users(id), email text not null,
  display_name text, role text not null check (role in (...)), created_at, updated_at)

campaigns (id uuid PK default gen_random_uuid(), slug text unique not null,
  name text not null, objective text, platform text, status text not null
  default 'draft' check (status in ('draft','published','paused','archived')),
  landing_page_id uuid references landing_pages(id),
  form_schema_id uuid references form_schemas(id),
  offer jsonb not null default '{}', tracking jsonb not null default '{}',
  created_by uuid references profiles(id), created_at timestamptz default now(),
  updated_at timestamptz default now(), published_at timestamptz, archived_at timestamptz)

landing_pages (id uuid PK default gen_random_uuid(), campaign_id uuid not null
  references campaigns(id) on delete cascade, template text not null default 'original-v1',
  content jsonb not null default '{}', status text not null default 'draft'
  check (status in ('draft','published')), version int not null default 1,
  created_at, updated_at)

landing_page_versions (id uuid PK default gen_random_uuid(),
  landing_page_id uuid not null references landing_pages(id) on delete cascade,
  version int not null, content jsonb not null, created_by uuid references profiles(id),
  note text, created_at timestamptz default now(),
  unique (landing_page_id, version))

form_schemas (id uuid PK default gen_random_uuid(), campaign_id uuid not null
  references campaigns(id) on delete cascade, name text not null,
  version int not null default 1, fields jsonb not null default '[]',
  steps jsonb not null default '[]', created_at, updated_at)

form_schema_versions (id uuid PK default gen_random_uuid(),
  form_schema_id uuid not null references form_schemas(id) on delete cascade,
  version int not null, fields jsonb not null, created_by uuid references profiles(id),
  created_at timestamptz default now(), unique (form_schema_id, version))

-- leads ALTER: add
--   campaign_id uuid references campaigns(id),
--   status text not null default 'new' check (status in
--     ('new','pending_review','contacted','no_answer','interested','qualified',
--      'not_qualified','documents_pending','approved','rejected','converted')),
--   phone_hash text, assigned_to uuid references profiles(id),
--   follow_up_at timestamptz, score int not null default 0,
--   score_reasons jsonb not null default '[]',
--   attribution jsonb not null default '{}',
--   form_schema_version int
-- indexes: leads(campaign_id), leads(status), leads(phone_hash),
--   leads(created_at desc), leads(assigned_to), leads(follow_up_at)

lead_events (id uuid PK default gen_random_uuid(), lead_id text not null
  references leads(id) on delete cascade, type text not null,
  actor uuid references profiles(id), payload jsonb not null default '{}',
  created_at timestamptz default now())
-- event types: page_view, form_start, form_submit, status_change, note_added,
--   tag_added, assigned, follow_up_set, duplicate_flagged, score_computed

lead_notes (id uuid PK default gen_random_uuid(), lead_id text not null
  references leads(id) on delete cascade, author uuid references profiles(id),
  body text not null, created_at, updated_at)

lead_tags (id uuid PK default gen_random_uuid(), name text unique not null)
lead_tag_links (lead_id text references leads(id) on delete cascade,
  tag_id uuid references lead_tags(id) on delete cascade, primary key (lead_id, tag_id))

scoring_rules (id uuid PK default gen_random_uuid(), campaign_id uuid
  references campaigns(id) on delete cascade, name text not null,
  version int not null default 1, rules jsonb not null default '[]',
  is_active boolean not null default true, created_by uuid references profiles(id),
  created_at, updated_at)

ad_spend (id uuid PK default gen_random_uuid(), campaign_id uuid not null
  references campaigns(id) on delete cascade, spend_date date not null,
  platform text not null, spend numeric(12,2) not null default 0,
  impressions int not null default 0, clicks int not null default 0,
  source text not null default 'manual' check (source in ('manual','meta')),
  created_by uuid references profiles(id), created_at,
  unique (campaign_id, spend_date, platform, source))

admin_sessions (id_hash text primary key, expires_at timestamptz not null,
  created_at timestamptz default now())
-- serves the Phase 0 session-ID login on Vercel; Supabase Auth replaces it at cutover.

audit_log (id uuid PK default gen_random_uuid(), actor uuid references profiles(id),
  action text not null, entity text not null, entity_id text, details jsonb default '{}',
  created_at timestamptz default now())
```

### RLS

- `enable row level security` on every table above.
- `anon`: no policies (no access). `authenticated`: policies scoped by role
  via `profiles.role` for the calling `auth.uid()` (helper
  `public.current_profile_role()` — NOTE: `current_role` is a reserved
  PostgreSQL keyword and cannot be a function name; the helper is
  `current_profile_role()`). `service_role`: full access (the API uses the
  secret key; RLS is defense-in-depth for direct PostgREST access).
- The API layer (service_role) is the enforcement point in production and
  must check the caller's JWT role before every privileged operation.

### Seed (`supabase/seed.sql`)

- Campaign `original` (slug `original`, name `One Way Finance — Original`,
  status `published`, platform `meta`): the original landing page as template
  `original-v1` and the original form as form schema v1. Historical leads
  (those with `campaign_id` null) are backfilled to `original` in `seed.sql`,
  not in migration 001 (the migration cannot backfill to a campaign the
  seed has not created yet) — without deleting or re-encrypting anything.

### Migration 002 — settings (`supabase/migrations/002_settings.sql`)

- `settings (key text PK, value jsonb, updated_at, updated_by uuid FK profiles)`:
  key/value documents for admin settings. The only key in use is
  `privacy_policy` (a DRAFT document; never published by this table).
  RLS: anon none; authenticated read for all staff roles; write for
  owner / administrator only; service_role full.

## Phone lookup (duplicate detection)

- `lib/phone-lookup.js`: `normalizePhone(raw)` — strip spaces/`-`/`()`/`+20`/leading
  `0`, validate `/^1[0125]\d{8}$/` (same rule as `normalizeSubmission`).
- `phoneHash(normalized, secret)` — HMAC-SHA256 with `PHONE_LOOKUP_SECRET`
  (env; tests use an explicit argument, never a hardcoded secret).
  No unsalted hash anywhere. The same function is used by the API and the
  local store so duplicates match across runtimes.

## Local dev store

- `data/leads.json` (existing, encrypted blobs) — records gain metadata
  fields alongside `encrypted`: `campaignId`, `status`, `phoneHash`,
  `assignedTo`, `followUpAt`, `score`, `scoreReasons`, `attribution`,
  `formSchemaVersion`.
- `data/platform.json` — `{ campaigns: [], landingPages: [], formSchemas: [],
  adSpend: [], auditLog: [] }`.
- `lib/store.js` — one interface, two implementations:
  `createLocalStore(rootDir)` and `createSupabaseStore()` with identical
  methods: `getCampaignBySlug`, `getCampaignById`, `getCampaign` (alias of
  `getCampaignById`), `listCampaigns`, `createCampaign`, `updateCampaign`,
  `deleteCampaign`, `getLandingPage`, `createLandingPage`, `saveLandingPageVersion`,
  `publishLandingPage`, `listLandingPageVersions`, `getFormSchema`, `createFormSchema`,
  `saveFormSchemaVersion`, `listFormSchemaVersions`, `saveLead`,
  `listLeads({filters, page, pageSize})`, `getLead`, `updateLead`, `addNote`,
  `listLeadNotes`, `addTag`, `listLeadTags`, `addEvent`, `listLeadEvents`,
  `listEvents({from, to, leadIds})`, `findLeadsByPhoneHash(phoneHash, {excludeLeadId, campaignId})`,
  `recordSpend`, `listSpend`, `getSetting`, `saveSetting`, `audit`.
  Both stores expose a `sessionStore` property (local: the injected memory
  session store; Supabase: `supabaseSessionStore()` from lib/server-api.js)
  so `lib/crm.js` `resolveCaller` can validate session cookies. Phase 2
  implements it; Phase 3/4 consume it. (Integration amendment 2026-11-29:
  the original 15-method list proved incomplete — the handlers need the
  methods above; `lib/store.js` is the single implementation of all of them.)

## Public routing

- `/` → original landing page (unchanged URL, template `original-v1`).
- `/c/<slug>` → published campaign landing page; unknown slug → 404 page;
  draft/paused campaign → 404 for the public (preview is admin-only via
  `/admin/preview?campaign=<id>&version=<n>` or `/api/admin/preview?...` —
  the session cookie is scoped to `Path=/api/admin`, so only the
  `/api/admin/*` path carries it on a plain browser navigation).
- `POST /api/leads` — unchanged contract plus optional `campaignSlug` and
  `attribution` (utm_source, utm_medium, utm_campaign, utm_content,
  utm_term, fbclid, referrer). Server resolves the campaign, stamps
  `campaign_id`, `phone_hash`, `attribution`, `form_schema_version`.
- `GET /api/meta-pixel-config` — unchanged.

## Admin API (Phase 3, prefix `/api/admin`, JWT role-checked)

- `GET/POST /api/admin/campaigns`, `GET/PATCH/DELETE /api/admin/campaigns/:id`,
  `POST /api/admin/campaigns/:id/duplicate`, `POST /api/admin/campaigns/:id/publish|pause|archive`
- `GET/PATCH /api/admin/campaigns/:id/page`, `POST /api/admin/campaigns/:id/page/publish`,
  `POST /api/admin/campaigns/:id/page/versions/:n/rollback`
- `GET/PATCH /api/admin/campaigns/:id/form`, `POST /api/admin/campaigns/:id/form/versions/:n/rollback`
- `GET /api/admin/leads?page&per_page&campaign&status&assignee&score_min&from&to`
  (server-side pagination, metadata filters only; detail decrypts one lead at a time)
- `GET /api/admin/leads/:id`, `PATCH /api/admin/leads/:id` (status, assignee,
  follow_up_at), `POST /api/admin/leads/:id/notes`, `POST /api/admin/leads/:id/tags`,
  `POST /api/admin/leads/bulk` (status/assign/tag), `GET /api/admin/leads/export.csv`
- `GET /api/admin/analytics?campaign&from&to`, `POST /api/admin/spend`
- All admin endpoints return `{ error }` with Arabic messages on failure and
  write `audit_log` rows on mutation.

## Vercel routing for nested admin paths

Vercel file routing does not map `/api/admin/campaigns/:id/...` to
`api/admin/campaigns.js` by itself. Thin wrapper files re-export the
handlers so nested paths resolve (the handlers dispatch on `req.url`):
- `api/admin/campaigns/[id].js` → campaigns handler (get/patch/delete one)
- `api/admin/campaigns/[id]/[action].js` → campaigns handler (duplicate/publish/pause/archive)
- `api/admin/campaigns/[id]/page.js` + `page/[...rest].js` → campaign-page handler
- `api/admin/campaigns/[id]/form.js` + `form/[...rest].js` → campaign-form handler
- `api/admin/leads/[...rest].js` → leads handler (:id, bulk, export.csv)
The local dev server dispatches the same paths directly in `server.mjs`.

## Roles matrix (least privilege)

| Capability | Owner | Administrator | Media Buyer | Sales Manager | Sales Agent | Analyst |
|---|---|---|---|---|---|---|
| Manage users/roles | ✓ | — | — | — | — | — |
| Campaigns create/edit/publish/archive | ✓ | ✓ | ✓ (own) | ✓ | — | — |
| Page/form builder | ✓ | ✓ | ✓ (own) | — | — | — |
| CRM view all leads | ✓ | ✓ | campaign | team (all-leads until a team model exists — integration amendment 2026-11-29) | own | ✓ read |
| Change status / notes / tags | ✓ | ✓ | — | ✓ | ✓ own | — |
| Assign / follow-ups | ✓ | ✓ | — | ✓ | ✓ own | — |
| Export CSV | ✓ | ✓ | — | ✓ | — | ✓ |
| Spend entry | ✓ | ✓ | ✓ | — | — | — |
| Analytics | ✓ | ✓ | ✓ | ✓ | own | ✓ |
| Audit log | ✓ | ✓ | — | — | — | ✓ read |

(Integration amendment 2026-11-29, GAP-1 fix: the analytics and spend
handlers enforce these roles via `guard()`. Sales_agent analytics is
DENIED (403) rather than "own" — "own" is undefined for aggregates until
the Auth cutover defines lead-ownership scoping; fail closed until then.
The code matrix in `lib/crm.js` previously said administrator
`spend_entry: false`; corrected to `true` to match this table.)

## Scoring model (Phase 3, `lib/scoring.js`)

- `scoreLead(leadMetadata, answers, rules)` returns `{ score, reasons: [{code, points, explanation}] }`.
- Rules are data (`scoring_rules.rules`: `[{code, field, operator, value, points, explanation}]`), never code.
  Operators: `eq`, `in`, `gte`, `lte`, `exists`, `missing`.
- Score bands: 0–29 low, 30–59 medium, 60+ high — prioritization only.
  Output always states: "not a final lending decision; human review required."

## Test commands (separate suites, separate counts)

- `npm test` — unit suite (existing + Phase 0–4 unit tests). No database.
- `npm run test:simulated` — pg-mem simulated tests ONLY. Every test name,
  output line, and doc says SIMULATED. Never counted as DB validation.
- `npm run test:integration` — REAL database only (Postgres via apt/Docker,
  or PGlite if explicitly decided — see implementation log). Applies the
  actual `supabase/migrations/*.sql` files; tests RLS per role, Auth flows,
  encryption compatibility, transactions, concurrent idempotent submits.
- `npm run test:e2e` — real DB + running local server + dashboard flows
  (campaign create/edit/duplicate/publish via UI/API, submit, CRM, analytics).
  Page-version model (integration amendment 2026-11-29): every PATCH/rollback
  saves a DRAFT version; only `publishLandingPage` (via
  `POST /api/admin/campaigns/:id/page/publish`) makes a version public. A
  draft edit after publish never leaks to `/c/<slug>` — the public page keeps
  serving the published version until the draft is published. The same rule
  holds in `lib/crm.js`'s Supabase adapter (the Vercel default store):
  draft saves touch only `updated_at` on the row, and its `getLandingPage`
  returns null for an unpublished page unless `{ latest: true }` / `{ version }`
  is passed. `listSafeLead` / `listSafeLeadRow` include the permitted
  `attribution` metadata (UTM/fbclid/referrer) — never applicant answers.
