# Online operation — 30 November 2026

The owner explicitly approved the production database switch and deployment after
reviewing the working hosted preview. The official platform is now operational.

## Official links

- Website: https://one-way-finance.vercel.app/
- Administration: https://one-way-finance.vercel.app/admin
- Original public campaign: https://one-way-finance.vercel.app/c/original
- New campaigns: /c/<campaign-slug>, copied from the published campaign card.

Open administration on the official domain. Create or duplicate a campaign,
customize the page and form, save, preview, publish the page version, then publish
the campaign. Use the displayed full URL or the copy-ad-link button for customers.

The online administrator login code is available to the owner in the ignored local
file .local/online-admin-login.txt. It is a dedicated online credential; no value
is committed, logged in this report, or embedded in the browser. No username is
required. The local development login remains separate.

The owner-selected online login code is verified against a salted scrypt hash in
the server-only ADMIN_LOGIN_HASH secret. The independent high-entropy ADMIN_TOKEN
continues to protect internal Bearer authentication and derived system keys.
Changing the login code does not change the database encryption key. Login rate
limits and revocable HttpOnly session cookies remain enabled.

## Deployment check

- Vercel team: 7oda; project: one-way-finance.
- Production deployment: dpl_9ss8AodpAC5iywb5SvxwD8xgR8sm, READY.
- Deployed application commit: c5371d30663935e858bcd8e5749ab10956c8d43f.
- Source branch: feature/centralized-platform. main remains c86bffd; it was not merged.
- Official domain retained. The original LEADS_ENCRYPTION_KEY variable was
  preserved without reading or replacing its value.
- Production connects to bqfcjtrtjunbdlgminlq (muse-maus-bridge), which the owner
  approved for One Way alongside the existing bridge tables.
- The previous production admin token value remains stored in its original
  Vercel variable for Preview/Development; a dedicated online token serves Production.
- The previous Supabase server secret remains untouched but is not used by the
  gateway connection. The original paused project and historical customers remain
  untouched; those customers have not been migrated into the new database.

## Authenticated database connection

Supabase Edge Function one-way-data (version 1) uses its platform-provided database
credential internally. Vercel authenticates with a separate random 48-byte gateway
credential; only its SHA-256 verifier is stored in the function source.

The gateway permits only the 17 One Way tables and consume_request_limit RPC.
Existing bridge tables, arbitrary functions/schemas, browser-origin requests,
missing/wrong credentials and unsupported HTTP methods are denied. Incoming
schema, authorization and API-key headers are not forwarded. Project credentials
are never returned, copied to Vercel, or exposed to the browser. Gateway responses
are not cached. Production and branch Preview use the configured server token.

verify_jwt is false because the function performs its own server-token
verification. This does not enable anonymous data access: unauthenticated live
requests were verified to return 401, and authenticated bridge-table requests 404.

Sources: supabase/functions/one-way-data/handler.js and index.ts.
The standard direct-Supabase-key connection is still supported by the app.

## Independent verification check

- Original unit suite: 137/137. The date-bound event test now derives its dates
  from its fixtures, so it continues working after 29 November.
- MVP regressions: 10/10; router checks: 2/2; new gateway security tests: 5/5.
- Hosted Preview browser workflow: 13/13.
- Official Production browser workflow: 13/13.
- Browser workflows cover login, campaign creation, custom page/offer/FAQ/color,
  authenticated draft preview, form builder, publishing, conditional form
  submission, CRM search and answer filters, phone/WhatsApp actions, customer CSV,
  duplication and mobile layouts. No uncaught browser JavaScript errors occurred.
- Five concurrent hosted submissions with one idempotency key produced exactly
  one created lead and four duplicate replies.
- Official root, admin and /c/original return 200. Anonymous admin API/preview
  access returns 401. Environment, server source and Edge Function source paths
  return 404 on the website.

Synthetic Preview/Production/concurrency test lead IDs were removed explicitly.
Four exact test campaigns/copies were removed only if they had no remaining
leads. Final checks confirmed zero test leads, the original campaign published,
and existing bridge rows unchanged (11 reports, 10 reviews).

Evidence is retained in ignored .recovery/browser-online.log,
.recovery/browser-production.log, .recovery/gateway-tests.log and local QA result
files. The encrypted pre-migration bridge backup remains preserved.

## Operations and recovery

The production release was created from the tested feature-branch deployment.
Do not push older main code to Production or merge branches without owner approval.
Future releases should use a reviewed commit from the recovered platform branch
until a main merge is explicitly authorized.

The pre-platform deployment dpl_6bw9ZbtaroKDBAZN7SAA1wLMj7Nq remains the application
rollback reference. Its old database remains paused, so rolling back the app alone
would restore its old database connectivity problem. Do not delete records or
restore an old backup over new leads as an application rollback.

The original financing/privacy content is preserved. Historical customer recovery,
Supabase Auth employee rollout and advanced analytics remain outside this release.
