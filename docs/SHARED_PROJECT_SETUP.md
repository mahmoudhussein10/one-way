# Shared Supabase setup — 29 November 2026

> Current status: the owner explicitly approved production switching on 30 November 2026.
> The official platform is deployed and its complete browser workflow passes.
> See [ONLINE_LAUNCH.md](ONLINE_LAUNCH.md) for live URLs, verification and recovery.

## Authorization and destination

The owner explicitly approved preparing One Way alongside the existing bridge
service in `muse-maus-bridge`, project `bqfcjtrtjunbdlgminlq`, region `eu-central-1`.
This supersedes the original-project-only restriction for this preparation.
It does **not** authorize switching the production website or changing its keys.

The original One Way project `cbcuedwxnjmwcazdlmiy` remains paused and untouched.
Historical customers remain there and have not been copied or decrypted. The
existing Vercel production configuration and encryption key were not changed.

## Existing data backup check

Before any database changes, a consistent application-table snapshot captured:

| Existing table | Rows before | Rows after |
|---|---:|---:|
| `bridge_tasks` | 0 | 0 |
| `bridge_results` | 0 | 0 |
| `supervisor_reports` | 11 | 11 |
| `supervisor_reviews` | 10 | 10 |

The snapshot contains rows, column definitions/defaults/nullability, constraints,
indexes, RLS flags, policies, triggers and original ACL metadata. It was saved
locally with AES-256-GCM and a separately generated local key, neither committed
nor displayed. This is an application-table snapshot, not a full Supabase project,
Storage or Auth backup. Auth had zero users at inspection.

- Encrypted backup: `.recovery/bridge-before-oneway-20261129.enc.json`
- Local backup key: `.recovery/bridge-before-oneway-20261129.key`
- Verification: `.recovery/bridge-before-oneway-20261129.verification.json`
- Encrypted-file SHA-256:
  `dab1317b7b6feeab9514cd69ce2d74f4acab9039974317210687afcc9252b4df`

The snapshot was restored into a disposable loopback PostgreSQL database. All
21 rows and all primary/foreign/check/unique constraints and indexes restored.
PostgreSQL fingerprints of each restored table matched the remote source.
The migration and hardening were then tested on this restored copy; existing
rows and table ACLs were unchanged. The disposable database was removed afterward.
Original production ACL metadata remains in the encrypted backup for recovery;
the local verifier does not claim to recreate the hosted account/role system.

Verifier:

```powershell
node scripts/verify-shared-backup.mjs .recovery/bridge-before-oneway-20261129 --check-bootstrap
```

It requires the existing local PostgreSQL cluster on loopback port 55432. It
never connects to a hosted database or displays backup rows or keys.

## Applied migrations

1. `20261129191438_one_way_platform_shared_bootstrap`
   - Exact source: `supabase/shared-project-bootstrap.sql`.
   - Combines the tested baseline, platform, settings and seed SQL.
   - Adds 17 One Way tables. Does not recreate Supabase Auth stubs or roles.
   - Checks for target-object name collisions before writing.
   - Uses explicit table grants; does not alter existing bridge permissions.
2. `20261129191619_one_way_private_role_helper`
   - Exact source: `supabase/shared-project-hardening.sql`.
   - Moves the new role helper into `one_way_private`, with an empty search path
     and fully qualified references. Existing One Way RLS policies call it there.
   - Removes the temporary public helper and denies anonymous schema access.
   - Does not change bridge objects or expand the exposed API schema list.

Final schema: **21 public tables, RLS on all 21, 32 policies**. This comprises
the original four bridge tables and 17 newly added One Way tables. The `original`
campaign, page and form are seeded. Customer count is zero.

## Live verification check

- Repeated the pre-change snapshot query after both migrations. All four
  original tables have identical data fingerprints, definitions, constraints,
  indexes, ACLs, policies and trigger metadata. No original row changed.
- `anon` has no SELECT/INSERT privileges on all 17 new tables. An actual query
  under `SET LOCAL ROLE anon` was denied with PostgreSQL error `42501`.
- An actual read-only transaction under `authenticated`, without a profile or
  identity, saw zero campaigns, leads and profiles. The role helper returned null.
- A `service_role` transaction inserted a synthetic AES-256-GCM encrypted lead.
  A second insertion using the same idempotency hash was rejected by the unique
  constraint. The returned ciphertext matched the sent ciphertext and decrypted
  successfully locally using the existing local test key. The transaction rolled
  back, and a subsequent query confirmed zero retained leads.
- No production encryption key was fetched or changed. This validates the
  application's encrypted format on the new database, not historical production
  decryption or Supabase Auth signup/login/JWT issuance.

## Security advisor check

The post-bootstrap advisor initially flagged the public SECURITY DEFINER helper.
After the private-schema hardening, there were **no WARN/ERROR findings** from
the security advisor. Six INFO notices remain for RLS tables without client
policies: the four pre-existing bridge tables, `admin_sessions`, and
`request_limits`. Those two new tables intentionally permit server-role access
only, and the bridge policies were preserved.

Reference: [Supabase RLS without policies notice](https://supabase.com/docs/guides/database/database-linter?lint=0008_rls_enabled_no_policy).

## Website connection gate

The new database is prepared; the website has **not** been switched to it.
Existing local previews continue using their isolated test data. The Vercel
production URL, database environment variables, encryption key and deployment
were not modified. The old project was not deleted, resumed or replaced.

Next, configure a separately scoped preview for the new database, keeping the
original production encryption key unchanged and using server-side credentials
through a secure path. Then verify campaign creation, publishing and submission
through that preview. Production environment changes, traffic switching, merge
to `main` and production deployment require separate owner approval after review.
Do not present the new database as containing historical customers.
