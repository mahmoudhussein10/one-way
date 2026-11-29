# Integration Notes — Other Agent's Transformation Work

## What we know

- The owner reports another development agent recently started the same transformation using Engine, Builder, and CRM subagents.
- That work **may exist locally and may not have been pushed to GitHub**. It is NOT in `mahmoudhussein10/one-way` (verified 2026-11-29: only `main`, 7 commits, all Oct 2026, original funnel only).
- Our work lives on the isolated branch `feature/centralized-platform`. Nothing on this branch touches `main`.

## Likely conflict areas (when both implementations surface)

| Area | Our implementation (this branch) | Likely overlap |
|---|---|---|
| `server.mjs` | CSP headers, session-ID cookies via `lib/` helpers | Any local-server routing/engine changes |
| `lib/server-api.js` | Session store abstraction, `rateLimitSecret()`/`rateLimitKey()`, `securityHeaders()` | Any shared-helper changes, auth changes |
| `api/admin/session.js`, `api/admin/leads.js` | Session-ID login/logout, async `authorized()` | Any admin auth/lead-list changes |
| `app.js` | sessionStorage idempotency key | Any form changes |
| `supabase/setup.sql` vs `supabase/migrations/001_platform.sql` | New tables extend `leads`; `setup.sql` untouched | Any schema work on `leads` or new tables |
| `dashboard.html/js/css` | Untouched in Phase 0; admin hub is Phase 3 | Any dashboard/CRM UI work |
| `index.html` / `styles.css` | Untouched in Phase 0; becomes template `original-v1` in Phase 2 | Any landing-page/template work |
| `package.json` | Test script extended with `security-fixes.test.mjs`; no new runtime deps | Any dependency additions |

## Integration procedure (when the other work is located)

1. Fetch the other work into a separate branch (never merge into `main`, never force-push).
2. Diff file-by-file against `feature/centralized-platform`; classify each conflict as: identical (keep one), complementary (merge), or contradictory (owner decides).
3. Re-run the full test suite after every merge step; keep `npm test` green.
4. For schema conflicts, reconcile into a single migration sequence (never two migrations creating the same table).
5. For auth conflicts, the Supabase Auth + RBAC design in `docs/SCHEMA_CONTRACT.md` is the target; the token mechanism stays until cutover is approved.
6. Record the resolution in `docs/implementation-log.md` under Implemented.

## Rules for this branch

- Never rebase or rewrite the other agent's history.
- Never assume the other work does not exist because it is absent from the remote.
- Prefer additive changes (new files, new tables, new endpoints) over edits to files the other agent is likely to have touched, where that does not compromise the design.
- All shared contracts live in `docs/SCHEMA_CONTRACT.md` — if the other implementation defines the same table/endpoint differently, the contract is the place to reconcile.
