# One Way takeover readiness — 29 November 2026

> Current status: the owner explicitly approved production switching on 30 November 2026.
> The official platform is deployed and its complete browser workflow passes.
> See [ONLINE_LAUNCH.md](ONLINE_LAUNCH.md) for live URLs, verification and recovery.

> Update: the owner approved preparing One Way in the existing active
> `muse-maus-bridge` project. That setup is complete with verified preservation of
> its existing data. See [SHARED_PROJECT_SETUP.md](SHARED_PROJECT_SETUP.md) for
> applied migrations, backup verification and the remaining website connection gate.
> The original project remains paused; production website switching is not approved.

The existing implementation is recovered and operational locally. Production is
**not approved for migration or deployment**. Older phase logs describe earlier
work environments; this report supersedes their readiness claims.

## Recovery check

- The supplied ZIP contains 75 source files, no `.git`, bundle or `HANDOVER.md`.
  The owner confirmed there are no additional transfer files.
- Original history was fetched from `mahmoudhussein10/one-way`. Remote `main`
  pointed to `c86bffd7ab297f0fadd4da80045184922002357b`; seven commits were
  recovered. The transferred source was imported on `feature/centralized-platform`
  in recovery commit `016e408`. Muse's intermediate commits, including the
  reported `d5f5ff7`, cannot be reconstructed from a source-only ZIP.
- Before changes, all 75 files were copied into `.recovery/original-source/` and
  individually verified against the SHA-256 manifest
  `.recovery/original-manifest.json`. That backup remains local and ignored. A new verified full-history Git bundle is
  also available locally at `.recovery/recovered-history.bundle`.
- No second implementation or conflicting Git worktree was present in the
  supplied directory or archive. Other agent work elsewhere remains unknown.
- `index.html`, `styles.css` and `public-logo.png` match the original Git baseline.
  Runtime additions reuse the branding, original form and Meta consent flow.
- Credential-pattern scanning found no private keys, GitHub tokens, AWS keys or
  Supabase secret keys in the transferred source. Only `.env.example` is tracked;
  local keys, test databases, screenshots, leads and backups are ignored and
  excluded from Vercel uploads. Synthetic fixtures remain in tests intentionally.

## Local application check

- Primary preview: <http://127.0.0.1:3000/>; administration:
  <http://127.0.0.1:3000/admin>.
- PostgreSQL/PostgREST preview: <http://127.0.0.1:3001/>; administration:
  <http://127.0.0.1:3001/admin>. Both use synthetic local data and test-only keys.
- The admin login uses the local `ADMIN_TOKEN` in `.env`. Open that file locally
  and copy only its `ADMIN_TOKEN` value into the login field. There is no username.
  Do not copy the encryption key, use production credentials, or share the token.
- Start the primary preview again with `npm start` from the project directory.
  Its isolated data is under `.local/preview-data/`; it does not use Supabase.
- PostgreSQL is a portable 17.11 binary under `.local/tools/`, bound to
  `127.0.0.1:55432`, with password authentication. PostgREST 16.6 is bound to
  `127.0.0.1:5401`. No system service or paid service was installed.
- To restart the database preview, start the existing portable cluster and
  PostgREST first, then run
  `node --env-file=.local/postgres-preview.env server.mjs`. The PostgREST process
  needs the portable PostgreSQL `native/bin` directory on its process PATH.
- `LOCAL_POSTGRES_PREVIEW=1` is a development switch accepting loopback REST
  endpoints only. Production continues using the standard `/rest/v1` path.

## Functional and security fixes

- Connected custom form schemas to public rendering and both submission paths.
  Required fields, allowed choices, Egyptian phone numbers, conditions and
  consent are checked server-side. Hidden/undeclared answers are discarded;
  retained answers stay inside the existing AES-256-GCM payload.
- Preserved the original root form and original-form duplication. The builder
  accepts the transferred `name`/`choice` schema format and emits editable fields.
  Browser idempotency keys are separated by campaign.
- Added owner/admin search by customer name, phone or reference, and filtering
  by a form-answer key/value. At most 5,000 metadata-filtered candidates are
  decrypted per search; larger searches require a narrower campaign/date range.
  Normal list responses continue returning metadata only.
- Added explicit owner/admin customer-data CSV export, including custom answers;
  the normal export remains metadata only. Exports are audited. CSV cells that
  could become spreadsheet formulas are neutralized.
- Corrected FAQ property mismatches, text-offer rendering, descriptive text,
  custom CTA labels and CSP-compatible color overrides. Added authenticated draft
  preview to the serverless routes and linked it from the page editor.
- Campaign image paths must be hosted on this site. Put public PNG/JPEG/WebP/AVIF
  assets under `images/` and use `/images/filename.webp` in the editor. External
  image hosts and file uploads are not enabled. CSP was not broadened.
- Fixed hidden dropdowns inherited from the original stylesheet using a separate
  campaign stylesheet. Reviewed RTL/mobile screenshots at 390px and desktop at
  1440px, with no page overflow or uncaught JavaScript errors in the tested flows.
- Default admin handlers now use the unified Supabase store. Shared-token actor
  identities map to nullable database UUID foreign keys, with legacy identity
  retained in audit details. REST writes explicitly request returned rows.
- Added shared database rate limiting to default campaign/form/page/CRM/settings
  handler guards. Existing server-side owner-token authentication remains the
  MVP mechanism; complex employee Auth/RBAC cutover is not activated.
- Reproduced and fixed **profile self-promotion to owner** in migration 001.
  Profile updates now require owner/admin. Added enforcement assertions to both
  PostgreSQL and PGlite suites. Limited grant/revoke statements to platform tables
  instead of all existing public tables. Migration 002 is now transactional.

## Independently verified tests

| Check | Result | What it proves |
|---|---:|---|
| `npm test` | 137/137 | Supplied unit/handler/store regressions; Windows process paths fixed |
| `npm run test:mvp` | 10/10 | Form validation, original form preservation, safe customer search/export, query decoding, REST actor mapping |
| `npm run test:e2e` | 38/38 | Local HTTP workflow using encrypted JSON storage |
| `npm run test:probe` | 37/37 | Local rates, concurrency, performance smoke and static RTL/assets |
| `npm run test:simulated` | 12/12 | pg-mem/static checks only; 107 unsupported statements skipped |
| `npm run test:integration:pglite` | 9/9 | PostgreSQL WASM engine; migrations, seed, RLS, encryption and transactions |
| `npm run test:integration` with local `DATABASE_URL` | 7/7 | Native PostgreSQL 17; actual migrations, backfill, RLS, transaction rollback, encryption and parallel connections |
| `node --env-file=.local/postgres-preview.env scripts/e2e-rest.mjs` | 12/12 | Actual serverless handlers through real PostgREST/PostgreSQL, persistent admin sessions, publishing, custom forms, search/export, duplication and concurrent idempotency |
| Hosted Vercel preview smoke | 11/11 | Public assets, API routing/method checks, anonymous admin denial, source/SQL/env exclusion |
| `npm run test:router` | 2/2 | Single-function build configuration, rewritten routing and security headers |
| Rewritten router through PostgREST/PostgreSQL | 12/12 | Same real serverless flow through the consolidated Vercel entry point |
| Headless Chrome, encrypted JSON backend | 13/13 | Dashboard UI create/edit/preview/form/publish/submit/CRM/export/duplicate; desktop/mobile |
| Headless Chrome, PostgreSQL/PostgREST backend | 13/13 | Same browser workflow through the production data adapter and native database |

Logs are retained under `.recovery/*-tests.log`, `browser-json.log` and
`browser-postgres.log`. Browser review driver, result JSON and screenshots are in
`.local/`; these are local QA artifacts, not application dependencies.

These counts are deliberately separate. PostgreSQL uses a test-only `auth.uid()`
stub for role tests; PostgREST uses locally generated test JWTs. **Supabase Auth
signup/login/JWT issuance has not been tested.** Persistent legacy admin sessions
are tested. Live historical record decryption with the production key is untested.

## Supabase recovery and migration check

- Existing project: `cbcuedwxnjmwcazdlmiy`, name `one way`, region `eu-west-1`,
  PostgreSQL 17.11. Its management status is **INACTIVE**.
- Organization plan is Free. The accessible project listing shows one active
  project and two paused projects. No project was created, resumed, paused,
  deleted or otherwise modified. After explicit owner approval, a resume request
  was attempted on 29 November 2026 and rejected by Supabase before restoration. The health-advisor call returned no notices;
  this does not establish database health while paused.
- **Confirmed resume blocker:** Supabase returned ForbiddenException: the owner
  has reached the two-active-free-project limit across organizations where they
  are an administrator or owner. This is now a confirmed quota error, replacing
  the earlier read-only inference that no quota block was evident.
- The connected project listing exposes only one active project,
  `muse-maus-bridge` (`bqfcjtrtjunbdlgminlq`), plus paused `mansa` and
  `one way`. Only one organization is visible through this connection. The
  second quota-counted active project is not identified by these tool results;
  do not infer that it is safe to pause the visible project.
- No other project was paused, deleted, transferred or upgraded. The owner must
  free a slot by pausing an appropriate project through their dashboard, or
  resolve the quota discrepancy with Supabase support. No paid upgrade was
  initiated. Live schema inspection, customer counts and a verified production
  backup cannot proceed while One Way remains paused.
- Supabase documents restoration of paused projects within 90 days:
  [project pausing](https://supabase.com/docs/guides/platform/free-project-pausing).
  The actual resume request returned the active-free-project quota error above.
- Native PostgreSQL and PGlite each applied 001, 002 and seed twice successfully.
  The migration schema has 16 tables with RLS and 32 policies. Adding the original
  baseline `request_limits` table produces **17 total public tables with RLS**,
  still 32 policies. The original reported 16 excluded that baseline table.
- Existing `leads.id`, `created_at`, `idempotency_hash` and `encrypted` are
  preserved. Metadata columns are additive. Seed backfill changes only null
  `campaign_id`; historical encrypted blobs are not re-encrypted or deleted.
- Destructive DDL review found no DROP TABLE, DROP COLUMN, TRUNCATE or DELETE
  in the migration/seed sequence. Policies are dropped and recreated, and grants
  change on platform tables: those are security changes requiring review against
  the actual production schema. No live compatibility conclusion is possible
  until that schema is inspected.
- Order: **001 → 002 → seed**. Before approval to apply: resume, inspect schema
  drift, record lead counts/date range, export a protected database backup,
  restore it locally and compare counts, and verify a sample decrypts with the
  unchanged production key. Never log customer plaintext or keys.
- Rollback preference is the previous application deployment with the additive
  schema retained. Do not drop new tables or restore an older lead table after
  new submissions arrive without first backing up/reconciling those submissions.
  Production backup/restore validation remains blocked by paused-project access.

## Vercel configuration and deployment check

- Existing team `7oda`; project `one-way-finance`, ID
  `prj_U1zzj9r8ntSzAX9b2o5elLdHKJtW`.
- Preserved domain: <https://one-way-finance.vercel.app>.
- Existing READY production deployment:
  `one-way-finance-ovkfx1j9r-7oda.vercel.app`, deployment
  `dpl_6bw9ZbtaroKDBAZN7SAA1wLMj7Nq`, Git commit `c86bffd` on `main`.
- Environment metadata was inspected with decryption disabled:

| Name | Configured targets |
|---|---|
| `ADMIN_TOKEN` | Production, Preview, Development |
| `LEADS_ENCRYPTION_KEY` | Production, Preview, Development |
| `SUPABASE_URL` | Production, Preview, Development |
| `SUPABASE_SECRET_KEY` | Production only |
| `NEXT_PUBLIC_META_PIXEL_ID` | Production, Preview, Development |
| `RATE_LIMIT_SECRET` | Missing |
| `PHONE_LOOKUP_SECRET` | Missing |

The original encryption-key variable is still present as sensitive, with no
updated timestamp in its returned metadata. Its value was not retrieved or
changed; historical decryption is therefore not yet confirmed. Do not replace it
with a newly generated key. Back it up through an owner-controlled secure path.

`PHONE_LOOKUP_SECRET` is required for duplicate-customer lookup. Rate limiting has
an existing HKDF fallback from the admin token, but a separate `RATE_LIMIT_SECRET`
should be configured. Preview has no Supabase server secret and must not be
treated as a working database preview. Prefer the tested local synthetic preview
until a separately scoped safe hosted preview is prepared.

No production environment, domain or deployment was changed. The initial automatic
feature preview for `bf2cbf7` completed its build but deployment failed with
`exceeded_serverless_functions_per_deployment` (Hobby permits 12 functions).
Commit `c7b6bdf` consolidates the existing handlers behind `api/router.js` and
explicitly builds one Node function plus allowlisted public static assets. The
original handler files and public API URLs are preserved. Rewritten routing was
verified through the real local REST/database workflow (12/12). The consolidated automatic preview reached READY. Commit `40f1fa4` corrects the
explicit builder output suffix in rewrites. Hosted smoke checks passed 11/11 at
<https://one-way-finance-h2q3mz8wo-7oda.vercel.app> (commit `40f1fa4`). This
checks routing and public assets only: the Preview database secret is absent and
the production database remains paused. A successful preview build is not
production acceptance.

## Remaining owner actions

1. Resume approval was received and used. Supabase rejected the request because
   the owner has reached the two-active-free-project quota. Free an appropriate
   slot in the dashboard, or ask Supabase support to resolve the discrepancy
   between its quota error and the one active project visible to this connection.
   After that, retry resuming only `one way`, then perform read-only schema/history
   checks and verified backups. Migration approval remains separate.
2. Preserve and securely back up the existing production encryption key; permit
   an in-process historical decrypt check without displaying its value.
3. After live schema/backup review, separately approve migrations and production
   environment changes. Then validate the deployment preview before approving a
   production deployment or merge to `main`.
4. Supply approved privacy-policy/contact/retention text and financing claims.
   The existing policy link remains a placeholder. No policy or financial claim
   approval was invented during this takeover.

Advanced analytics, AI, scoring extensions, multi-tenancy, employee-role rollout
and Meta Marketing API work were left outside this MVP takeover.
