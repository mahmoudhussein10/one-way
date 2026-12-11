# Tasks — add-elboss-collaboration-workflow

- [x] Write issue templates (task, bug, research, security, migration) + disable blank issues
- [x] Write PR template with evidence checklist and STATE.md resume note
- [x] Write CI workflow (syntax, unit tests, simulated tests, Semgrep, gitleaks, evidence gate, OpenSpec validate non-blocking)
- [x] Write `.github/scripts/check-evidence.mjs` (zero dependencies)
- [x] Write label taxonomy (type / complexity / risk / agent / status; no area labels)
- [x] Write root `AGENTS.md` (< 6 KiB, well under the 32 KiB Codex cap)
- [x] Write `.agents/hooks/README.md` (RTK hook point, default off, none exists today)
- [x] Write OpenSpec starter structure (project.md + this change)
- [x] Write ADR-0001
- [x] Seed `docs/tasks/001-elboss-collaboration-workflow-STATE.md`
- [x] Round-3 re-point (2026-12-11): base = remote tip
  `origin/feature/centralized-platform` at `7852f88` (local `96187df`
  superseded); add `scripts/run-tests.mjs` (13-suite runner) and change
  `package.json` `scripts.test` to it (one line; test infrastructure only)
- [ ] Validate: YAML lint on every .yml/.yaml, `node --check` on the script, CI commands verified against package.json, AGENTS.md size confirmed
- [ ] Human gate: owner approves this workflow change before merge
- [ ] Push via owner's local credentials (blocked from this VM — GitHub App 403) and verify CI green on the PR
