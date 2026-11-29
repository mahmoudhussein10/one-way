# Production Migration & Rollback Runbook — One Way Finance Platform

> Current takeover findings and gates: [TAKEOVER_READINESS.md](TAKEOVER_READINESS.md). This historical document contains earlier environment assumptions; use the current report where they differ.

**Scope:** upgrade the EXISTING Supabase project ("one way",
`cbcuedwxnjmwcazdlmiy`) and the EXISTING Vercel deployment in place.
No new project, no data migration elsewhere, no production step without
owner approval at the time it runs.

**Branch:** `feature/centralized-platform` (head `0540793` + runbook).
**Migrations:** `supabase/migrations/001_platform.sql`,
`supabase/migrations/002_settings.sql`, then `supabase/seed.sql`.

## 0. Principles

- **Backup before anything.** No migration runs until a verified backup
  of `public.leads` exists (step 2).
- **Additive only.** Migration 001 never recreates or drops the existing
  `leads` table. Its `CREATE TABLE IF NOT EXISTS public.leads` reproduces
  the original columns exactly (verified against `supabase/setup.sql`),
  so on the existing project it is a no-op. Nine metadata columns are
  added only by guarded ALTERs (each checks `information_schema.columns`
  first); all are nullable or defaulted, so existing rows are untouched.
  All indexes are `IF NOT EXISTS`; all policies are preceded by
  `DROP POLICY IF EXISTS`. The files are proven re-runnable (applied
  twice on real PostgreSQL via PGlite, 9/9).
- **Seed is required, and safe.** `seed.sql` is idempotent
  (`ON CONFLICT DO NOTHING`), touches no encrypted data, and only stamps
  `campaign_id` on leads that have none. It creates the `original`
  campaign + `original-v1` template + form schema v1 the platform
  depends on. Run AFTER 001. Never run it before 001.
- **Encryption key is the critical dependency.** The historical leads are
  AES-256-GCM blobs. The production `LEADS_ENCRYPTION_KEY` in Vercel
  MUST be the same key that encrypted them. A new random key would make
  all historical records unreadable. Confirm the key is present and
  unchanged before cutover (presence only — never display or log it).
  The migration itself does not re-encrypt anything.

## 1. Prerequisites (owner)

- [ ] Supabase project resumed from the dashboard (currently paused).
- [ ] Access for inspection/backup: service key via the Secure Vault
      flow, or the owner runs the SQL in the dashboard SQL editor.
- [ ] Production `LEADS_ENCRYPTION_KEY` confirmed available and unchanged.
- [ ] Vercel project connected to Muse (or the owner confirms env vars
      in Vercel Project Settings): `ADMIN_TOKEN`,
      `LEADS_ENCRYPTION_KEY`, `RATE_LIMIT_SECRET`,
      `PHONE_LOOKUP_SECRET`, `SUPABASE_URL`,
      `SUPABASE_SECRET_KEY`, `NEXT_PUBLIC_META_PIXEL_ID`.
- [ ] Branch pushed to `feature/centralized-platform` (done) and the
      Vercel project linked to the GitHub repo (existing deployment).

## 2. Pre-migration checks (read-only)

Run against the live project; record the outputs, do not change anything.

1. Schema drift: compare the live schema with `supabase/setup.sql`
   (tables `leads`, `request_limits`; function
   `consume_request_limit()`). Record any difference before proceeding.
2. Baseline counts: `select count(*) from public.leads;` and
   `select count(*) from public.leads where encrypted is null;`
   (expect 0 nulls). Note the earliest/latest `created_at`.
3. Backup: export the full `public.leads` table (dashboard backup or
   `pg_dump` of the table) to a file the owner controls. Record row
   count + a hash of the file.
4. Backup verification: restore the backup into a scratch database
   (local PGlite is enough) and confirm the row count matches, then
   decrypt a small sample with the production key in a scratch
   process — never log plaintext, only "decrypt OK / count N".
5. Encryption validation: the PGlite suite already proves the format
   round-trips; this step proves the PRODUCTION key opens the
   HISTORICAL blobs.

## 3. Apply (owner approval required, immediately before running)

Method A (preferred): `scripts/apply-migration.mjs` with a `DATABASE_URL`
for the project (psql required, `ON_ERROR_STOP=1` — a failed statement
aborts that file instead of silently continuing).

```sh
node scripts/apply-migration.mjs --url "$DATABASE_URL"   # applies 001, then 002, in order
node scripts/apply-migration.mjs --url "$DATABASE_URL" --file supabase/seed.sql
```

Method B: paste each file, in the same order, into the Supabase
dashboard SQL editor and run it. Same order, same verification.

Order is mandatory: **001 → 002 → seed**. Never seed before 001.

## 4. Post-migration verification (read-only queries + one test lead)

- [ ] `select count(*) from public.leads;` equals the baseline count.
- [ ] New columns exist: `campaign_id, status, phone_hash, assigned_to,
      follow_up_at, score, score_reasons, attribution,
      form_schema_version` on `public.leads`.
- [ ] 16 tables exist; RLS enabled on all 16; 32 policies present.
- [ ] `select * from public.campaigns where slug = 'original';` —
      one row, `status = 'published'`.
- [ ] `select count(*) from public.leads where campaign_id is null;`
      — expect 0 after the seed backfill (historical leads stamped
      `original`).
- [ ] Oldest historical lead still decrypts with the production key.
- [ ] Submit one test application through a preview deployment
      (NOT production) and confirm it appears in the dashboard with
      the right campaign, then delete the test lead.

## 5. Cutover (owner approval required)

1. Merge `feature/centralized-platform` into `main` (owner approves
   the merge; this has never been authorized yet).
2. Vercel deploys `main` automatically (existing integration). Confirm
   the production deployment is green and the original page still
   serves at `/`, plus a campaign page at `/c/original`.
3. Smoke-test production: submit one real-format test application,
   confirm it lands in the dashboard, then delete it.

## 6. Rollback

**Application rollback (fast, first resort):** redeploy the previous
production deployment in Vercel (the pre-platform commit). The old code
only reads `id / created_at / idempotency_hash / encrypted`, so it works
against the migrated schema without changes. No data loss.

**Database rollback (only if the migration itself is bad):**

1. Stop writes: pause the Vercel deployment or put the site in
   maintenance (owner action) so no new leads arrive mid-rollback.
2. Restore `public.leads` from the step-2 backup (full table restore).
   Verify the row count matches the baseline.
3. Drop the new objects in reverse dependency order (all
   `IF EXISTS`, never touch the original `leads` columns):
   `settings`, `scoring_rules`, `ad_spend`, `audit_log`,
   `lead_tag_links`, `lead_tags`, `lead_notes`, `lead_events`,
   `landing_page_versions`, `landing_pages`, `form_schema_versions`,
   `form_schemas`, `campaigns`, `profiles`, `admin_sessions`;
   then the nine added columns on `leads`; then the new policies.
   Do NOT drop `anon` / `authenticated` / `service_role` (they already
   existed on Supabase) and do NOT drop `auth.users`.
4. Re-verify: `public.leads` matches the backup (count + sample
   decrypt), original page + form still submit.
5. Keep the backup file until at least 7 days after a verified
   cutover (or the owner's retention), then delete it per his
   instruction.

**If a migration file fails midway:** the files are idempotent — fix
the cause and re-run the same file; or restore the backup and start
over. Never hand-edit the live schema outside this runbook.

## 7. What this runbook does NOT cover

- Supabase Auth end-to-end (JWT) validation — still gated on the
  Docker/apt decision or a live Auth check after resume.
- True multi-connection concurrency — proven only as unique-constraint
  enforcement on PGlite so far.
- The privacy-policy text and financing claims — still need owner
  approval before publishing (the policy link is a dead `#`).
