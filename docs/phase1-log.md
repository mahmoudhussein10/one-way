# Phase 1 — Core Data Model — Log

Branch: `feat/p1-datamodel` (based on `feature/centralized-platform` @ 0585029).
Worktree: `/home/hatch/workspace/one-way-wt-p1`. No push. No production touch.

## Implemented

- `supabase/migrations/001_platform.sql` (658 lines) — all contracted
  tables: `profiles`, `campaigns`, `landing_pages`,
  `landing_page_versions`, `form_schemas`, `form_schema_versions`,
  `leads` EXTENDED (11-status check + `campaign_id`, `phone_hash`,
  `assigned_to`, `follow_up_at`, `score`, `score_reasons`,
  `attribution`, `form_schema_version` + 6 indexes), `lead_events`,
  `lead_notes`, `lead_tags`, `lead_tag_links`, `scoring_rules`,
  `ad_spend`, `admin_sessions`, `audit_log`; `public.current_profile_role()`
  helper (see deviation below); RLS enabled on all 15 tables; 30
  role-scoped policies for `authenticated`, none for `anon`,
  `service_role` full access. Idempotent-safe (IF NOT EXISTS /
  OR REPLACE / guarded DO blocks / DROP POLICY IF EXISTS); circular
  campaign↔page/form FKs resolved by deferred ALTER. On plain Postgres
  it creates `anon`/`authenticated`/`service_role` roles and a minimal
  `auth.users` + null-returning `auth.uid()` stub only if missing —
  no-ops on Supabase.
- `supabase/seed.sql` (173 lines, idempotent) — campaign `original`
  (slug `original`, published, platform `meta`), template `original-v1`
  landing page with the live hero copy, form schema v1 matching the
  existing form fields (all 12 fields incl. conditional `showWhen`
  rules), v1 version snapshots, campaign pointers, and backfill of
  historical leads (`campaign_id` null → `original`) without deleting
  or re-encrypting anything.
- `scripts/apply-migration.mjs` — applies `supabase/migrations/*.sql`
  in order via `psql` (ON_ERROR_STOP=1), `--url`/`--file` flags or
  `DATABASE_URL`; no hardcoded credentials. If `psql` is absent it
  exits 3 with a clear message that real-DB execution needs the
  owner-approved apt install, and never pretends success.
- `migration.simulated.test.mjs` — SIMULATED suite (pg-mem), 11 tests,
  every name/output line says SIMULATED. Covers tables/columns,
  defaults, unique constraints, FKs, role + campaign + lead status
  check constraints (incl. all 11 lead statuses accepted, a bad one
  rejected), version uniqueness, ad_spend uniqueness. Static text
  checks only for RLS (15 tables, 30 policies, anon has none —
  enforcement NOT tested).
- `integration.test.mjs` — real-DB-only skeleton. Skips (exit 0,
  "SKIPPED: no real database configured") without `DATABASE_URL`;
  also skips hosted Supabase URLs. When pointed at a local Postgres
  it applies the ACTUAL migration + seed files, checks idempotent
  re-application, RLS enabled on 15 tables, seed + backfill without
  re-encryption, AES-256-GCM round-trip via `lib/server-api.js`,
  transaction rollback atomicity, 5-way concurrent inserts on one
  `idempotency_hash` (1 wins, 4× 23505), and RLS per role via a
  test-only `auth.uid()` reading `request.jwt.claims` (stub only;
  skipped when real Supabase Auth is present).
- `package.json` scripts: `test:simulated`, `test:integration`,
  `test:e2e` (placeholder, prints "E2E suite lands in Phase 5",
  exit 0). Existing `test` script untouched.
- Dev dependencies reviewed before install (zero runtime deps added):
  `pg-mem@3.0.14` (MIT) — README read; experimental in-memory
  emulation, home-made SQL parser, best-effort replication;
  `pg@8.23.1` (MIT) — node-postgres client, used only by the
  integration suite. Recorded in `package.json`/`package-lock.json`.

## Tested

- `npm test` — **20 tests, all pass, exit 0** (eligibility 4,
  meta-pixel-config 2, tracking 6, security-fixes 8).
- `npm run test:simulated` — **11 SIMULATED tests, all pass, exit 0**
  (pg-mem). Counted separately; NOT database validation.
- `npm run test:integration` — **0 real tests run: SKIPPED, exit 0**
  ("SKIPPED: no real database configured"). Real count is 0.
- `npm run test:e2e` — placeholder prints, exit 0.
- `scripts/apply-migration.mjs` (no psql on this VM) — exits 3 with
  the clear "psql is not installed" message; nothing applied, nothing
  faked.
- pg-mem limits found while writing the suite (all documented in the
  test file header): no RLS/policies/grants (unparseable), no plpgsql
  DO blocks, no `gen_random_uuid()` (registered from node:crypto;
  quirk: pg-mem reuses one generated value, so tests pass explicit
  ids), no parameter binding on INSERT/UPDATE (helper substitutes
  literals), parameterized `information_schema` queries crash, seed
  file cannot run under pg-mem (join-alias + ON CONFLICT handling).
  The simulated loader therefore applies the migration's CREATE
  TABLE/INDEX statements from the real file, skips 99 statements
  (5 DO blocks, 1 helper function, 18 GRANT/REVOKE, 15 RLS-enables,
  60 policy statements), and reproduces the DO-block ALTER end state
  as plain statements labelled SIMULATED ALTER EMULATION (drift risk
  noted in the file).

## Partially implemented

- Real-database validation: migration, seed, and integration suite
  are written and ready, but have never run against a real Postgres
  (see Blocked). The migration's plpgsql DO blocks and RLS policies
  have been reviewed by reading only — no real engine has executed
  them yet. No production-readiness claim is made.

## Blocked

- Real database install (apt): `apt-get install postgresql` /
  `docker.io` still needs explicit owner approval (approval request
  timed out 2026-11-29; see `docs/implementation-log.md`). Until
  then: no `psql`, no local Postgres, no Docker, no real integration
  run. Final acceptance stays gated on the real DB.

## Not implemented

- Supabase Auth end-to-end flow (signup/login/JWT issuance) — needs
  a local Supabase stack or scratch project; the integration suite
  simulates `auth.uid()` only on plain Postgres and documents the gap.
- `lib/phone-lookup.js` — already exists from Phase 0 (owned by
  Phase 1 per the contract but pre-existing; no changes needed).
- E2E suite (Phase 5).

## Contract deviations (for the coordinator to amend in SCHEMA_CONTRACT.md)

1. Helper name: the contract's `public.current_role()` cannot exist —
   `CURRENT_ROLE` is a reserved keyword in PostgreSQL (docs
   Appendix C, "SQL Key Words") and cannot be a function name. The
   helper is `public.current_profile_role()`; all policies call it
   schema-qualified.
2. Backfill location: the contract says historical leads are backfilled
   "in the migration", but the migration cannot backfill to a campaign
   the seed has not created yet. Backfill lives in `supabase/seed.sql`
   per the Phase 1 task.
3. Roles matrix simplification: no team model exists in the contract,
   so Sales Manager sees all leads (not "team") and Media Buyer sees
   leads of campaigns they created. Team scoping needs a contract
   change, not a migration change.

## PGlite evaluation (max 30 lines)

- What it is: `@electric-sql/pglite` v0.6.1, Apache-2.0, real
  PostgreSQL (PG 17/18) compiled to WebAssembly, packaged as a
  TypeScript library; runs in-process in Node with zero install and
  zero cost (~3.7 MB gzipped); in-memory or on-disk persistence.
- Could it run the integration suite? Mostly yes: it is genuine
  Postgres code (not a reimplementation), so it would execute the
  actual migration files, constraints, transactions, and RLS
  policies. The `pg` driver can talk to it (v0.5.13+ exposes a
  node-postgres-compatible connection object).
- What it would NOT validate: the Supabase Auth end-to-end flow
  (no Auth, no PostgREST, no JWT issuance — same gap as plain
  Postgres); true multi-backend concurrency (WASM cannot fork, so
  it runs Postgres single-user mode: one connection, queries
  serialized — the concurrent-submits test would still exercise
  the unique constraint but not real parallel backends); no
  background workers; only pre-compiled extensions; 0.x status.
- Decision: NOT installed (neither runtime nor devDependency).
  Evaluated option only. Real-DB validation still prefers the
  owner-approved apt Postgres or Docker Supabase route; PGlite
  remains a fallback if the owner declines the install but wants
  real-Postgres SQL validation sooner.
