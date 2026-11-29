# Online campaign links — 30 November 2026

## Source and hosting

The full platform is tracked on GitHub on `feature/centralized-platform`:
<https://github.com/mahmoudhussein10/one-way/tree/feature/centralized-platform>.
Vercel builds that branch automatically using the existing project and one
serverless router. Published campaign URLs have the form `/c/<slug>`.

Stable branch URL:
<https://one-way-finance-git-feature-centralized-platform-7oda.vercel.app>.

The dashboard now displays the full URL for each published campaign and has a
"نسخ رابط الإعلان" button. Open the dashboard using the stable address above so
copied links use that stable origin. Draft/paused campaigns do not offer a copy
button. Creating a campaign does not create a physical HTML file or Git commit:
its page and form are stored in the shared database and rendered at its URL.

## Configured branch environment check

The following overrides are configured for Preview and
`feature/centralized-platform` only:

- `SUPABASE_URL`: `https://bqfcjtrtjunbdlgminlq.supabase.co`.
- `ADMIN_TOKEN`: dedicated online-preview administrator credential.
- `PHONE_LOOKUP_SECRET`: dedicated lookup HMAC secret.
- `RATE_LIMIT_SECRET`: dedicated limiter HMAC secret.

Generated preview secrets are stored locally in the ignored
`.local/online-preview-secrets.json` for owner access. No values are committed or
printed. The original `LEADS_ENCRYPTION_KEY` remains inherited from Vercel's
existing Preview configuration; it has not been retrieved or replaced.

The remaining required credential is **`SUPABASE_SECRET_KEY` for the active
`muse-maus-bridge` project**. The connected Supabase tools expose publishable
keys, not server-side secret keys. A publishable/anon key cannot replace it
because client access to leads and sessions is deliberately denied.

The owner must add that key securely in the Vercel environment settings:
<https://vercel.com/7oda/one-way-finance/settings/environment-variables>.
Set the target to Preview and the branch to `feature/centralized-platform`.
Do not paste the key into chat, source files or GitHub. Do not replace the
production variable, which still belongs to the paused original database.

## Verification and release gate

The campaign-link UI passed a real headless Chrome test at 390px width: full URL,
read-only field, clipboard copy, success feedback and no horizontal overflow.
The supplied 137 unit regressions and 10 MVP regressions pass.

After the server secret is added, redeploy the branch and verify online admin
login, campaign create/edit/preview/publish, public page submission, CRM record
and export, and anonymous access denial. Use synthetic data during verification.
Until that succeeds, this is not an operational advertising destination.

The original production domain and environment are unchanged. Merge to `main`,
production traffic switching and production deployment remain separate approval
steps after a concrete online preview is tested. Historical customers remain in
the paused original project and are not present in this new database.
