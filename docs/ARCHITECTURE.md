# One Way Finance Platform — Architecture

## Principles

- One website, one domain, one codebase, one database, one deployment, one admin dashboard.
- Zero runtime dependencies (Node stdlib only). Dev-only dependencies need review (pg-mem: simulated tests only, labeled SIMULATED).
- Zero recurring cost: existing Vercel + Supabase free tier, local JSON store for dev.
- Arabic-first RTL throughout; original landing page is preserved as template `original-v1`.
- Security first: sensitive applicant answers stay AES-256-GCM encrypted; only minimum queryable metadata is relational.

## Runtime topology

```
Public visitor                Admin (Supabase Auth user, role-checked)
     │                                   │
     ▼                                   ▼
Vercel static + serverless API ──► Supabase Postgres (RLS, service_role via API)
     │  (local dev: server.mjs)          │
     └─ /api/* routes in api/            └─ PostgREST (direct access locked down by RLS)
        shared logic in lib/
Local dev: server.mjs + data/*.json (encrypted leads, platform metadata)
```

Two runtimes, one logic: `server.mjs` (local) and `api/*` (Vercel) share pure
helpers from `lib/` (validation, encryption, sessions, rate-limit keys,
security headers). New features are implemented once in `lib/` plus a thin
route in each runtime — never duplicated business logic.

## Hybrid encrypted + relational data

- **Encrypted (AES-256-GCM, existing key `LEADS_ENCRYPTION_KEY`):** all applicant
  answers inside `leads.encrypted` (name, phone, work details, address, credit
  history). Decrypted only on demand for a single lead detail view, never in bulk.
- **Queryable metadata (relational columns on `leads`):** `campaign_id`,
  `status` (11-state enum), `phone_hash` (HMAC-SHA256 with dedicated
  `PHONE_LOOKUP_SECRET` — never unsalted), `assigned_to`, `follow_up_at`,
  `score`, `score_reasons` (JSONB), `attribution` (JSONB: utm_*, fbclid,
  referrer, campaign/ad IDs), `form_schema_version`, `created_at`.
  Metadata, scores, and phone hashes are treated as potentially sensitive:
  never exposed through public endpoints, only to role-authorized admin calls.
- **Key separation (three keys, three purposes):** `LEADS_ENCRYPTION_KEY`
  (AES-256-GCM), `PHONE_LOOKUP_SECRET` (HMAC phone lookup), `RATE_LIMIT_SECRET`
  (HMAC rate-limit keys; HKDF-derived from `ADMIN_TOKEN` only as a transitional
  fallback when unset). No key is reused across purposes.

## Auth + RBAC (target state)

- Supabase Auth users (`auth.users`) + `profiles` table (role). Roles:
  Owner, Administrator, Media Buyer, Sales Manager, Sales Agent, Read-only Analyst.
- Least privilege enforced server-side in the API layer (JWT verified via
  Supabase Auth) and defense-in-depth via RLS policies (anon: nothing;
  authenticated: role-scoped; service_role: full, used only by the API).
- Migration path: the legacy shared `ADMIN_TOKEN` login stays working alongside
  Supabase Auth until cutover is approved. Admin sessions are already random
  session IDs (never the raw token in a cookie) — see Phase 0.
- Every privileged action writes an `audit_log` row (actor, action, entity,
  entity_id, details, timestamp). Sessions expire (30 days max, configurable);
  logout revokes the session.

## Campaign engine

- `campaigns` → `landing_pages` (versioned) + `form_schemas` (versioned).
  A campaign has one slug → public URL `/c/<slug>`. Draft / published /
  paused / archived states. Duplication copies page + form to a new draft.
- Rendering: the server loads the published landing-page version + form schema
  for the slug and renders the original template components with campaign
  content. No physical page per campaign. Original `/` route keeps serving the
  original page (template `original-v1`, campaign slug `original`).
- Attribution: on page view, UTM params / fbclid / referrer are captured
  client-side and submitted with the form into `leads.attribution` (metadata
  only — never applicant answers to any ad platform). Meta Pixel stays
  consent-gated and parameter-free.

## CRM + scoring

- Leads have one of 11 statuses: new, pending_review, contacted, no_answer,
  interested, qualified, not_qualified, documents_pending, approved, rejected,
  converted. Status changes, notes, tags, assignment, and follow-ups are
  recorded in `lead_events` (append-only history).
- Duplicate detection: same `phone_hash` within a campaign (and across
  campaigns, surfaced as "same customer, another campaign") — the encrypted
  phone is never compared in plaintext.
- Scoring is rule-based, explainable (every point carries a reason code), and
  **never a final lending decision** — it only prioritizes human follow-up.
  Rules live in `scoring_rules` (versioned, per campaign or global).
- Filters on encrypted answers are NOT supported by design. The
  privacy-preserving approach: metadata filters (campaign, status, date,
  assignee, score band, attribution) run server-side; answer-dependent
  filtering requires decrypting a bounded, paginated result set on the server
  after metadata filtering, and is documented as limited. Arbitrary
  plaintext search across all answers is explicitly out of scope.

## Analytics

- Funnel events in `lead_events` (page_view, form_start, form_submit,
  status_change) + `ad_spend` (manual entry; Meta read-only sync is a later,
  separately authorized step). Metrics computed server-side from real data
  only: spend, visitors, form starts, submissions, unique/duplicate leads,
  qualified, contacted, converted, CPL, CPQL, CAC, conversion/qualification
  rates, ROAS only when reliable revenue data exists. No fabricated metrics.
- Recommendations are derived from aggregated data and labeled as such;
  verified observations are distinguished from hypotheses.

## Privacy / compliance

- Privacy-policy editor flags missing legal info; no policy text, financing
  claim, licensing status, or approval promise is invented or published
  without owner approval.
- No applicant answers are transmitted to Meta or any ad platform, ever.
- Data retention controls + backup/restore procedures are Phase 5
  deliverables; the encryption key has a protected backup before any
  production schema change.
