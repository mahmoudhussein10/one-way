# Change: add-elboss-collaboration-workflow

## Why

The pilot repo (One Way Finance) has no issue templates, no PR template, no
CI, no agent instructions, and no spec-first structure. Agents working on it
have no shared definition of "done", so completion claims are unverifiable
and review depends on whoever happens to look. This change adds the ELBOSS
GitHub collaboration workflow as repo-side files, so the workflow is
versioned, reviewable, and enforced by CI — not carried in any agent's
memory.

## What changes

- `.github/ISSUE_TEMPLATE/` — task, bug, research, security, migration
  templates; blank issues disabled.
- `.github/PULL_REQUEST_TEMPLATE.md` — evidence checklist implementing the
  verification-evidence rule, plus a "Resume from STATE.md" note.
- `.github/workflows/ci.yml` — deterministic, free checks only: syntax
  check, unit tests, simulated migration tests, Semgrep, gitleaks,
  evidence-artefact gate, OpenSpec validate (non-blocking).
- `.github/scripts/check-evidence.mjs` — the evidence gate script.
- `.github/labels.yml` — type / complexity / risk / agent / status label
  taxonomy (no area labels).
- `AGENTS.md` — short root instructions (well under the 32 KiB Codex cap).
- `.agents/hooks/README.md` — documented hook point for a future
  output-compression hook (none exists today; default off).
- `openspec/` starter structure (this change itself, spec-first).
- `docs/decisions/ADR-0001-elboss-github-collaboration-workflow.md`.
- `scripts/run-tests.mjs` — aggregate runner over all 13 runnable plain-node
  test suites on the remote tip (round 3).
- `package.json` — exactly one line changed: `scripts.test` →
  `node scripts/run-tests.mjs` (round 3; test infrastructure, not production
  code — all other fields byte-identical to the remote tip).

## What does NOT change

- No application code, no landing page, no campaign engine, no lead flow.
- No migration, no Supabase change, no production deploy, no spend.
- No push to GitHub from this VM (GitHub App write access is blocked, 403);
  files are staged locally and pushed later via the owner's credentials.
- The pilot base is the remote tip `origin/feature/centralized-platform` at
  `7852f88` (owner, 2026-11-30); the platform branch is never pushed and
  local head `96187df` is superseded (round 3).

## Impact

- Affected specs: `workflow` (new capability — see `specs/workflow/spec.md`).
- Affected code: none. CI becomes the enforcement point for the
  verification-evidence rule on all future PRs.
- Human gate: this change itself needs human approval (it adds the workflow
  and the CI that enforces it) before merge.
