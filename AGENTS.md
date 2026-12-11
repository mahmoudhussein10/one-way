# AGENTS.md — One Way Finance (pilot repo)

Runtime zero-dependency Node + vanilla JS; devDependencies exist for tests
only (`pg-mem`, `pg`, `@electric-sql/pglite`). Vercel + Supabase.
`npm test` runs all 13 plain-node test suites via `scripts/run-tests.mjs`
(remote tip base `origin/feature/centralized-platform` at `7852f88`; the
runner exits non-zero on any suite failure); `npm run test:simulated` runs
simulated migration tests. There is no lint or typecheck script — do not
invent one.

## Constitution

- Money in integer minor units (piasters). Never `float` for money.
- No secrets in client code. No service-role key in the browser, ever.
- RLS deny-by-default: a table ships with RLS on and no policy means no access.
- Validate at every boundary (explicit validation in `lib/` before any DB write).
- Every change needs a spec + tests + evidence (see below).
- Data boundary: no secrets, production credentials, customer data, or EGX
  data in Issues, PRs, or STATE files — or on any free/unapproved AI route.
  Free Relay lanes are for in-repo work with no secrets only.

## Verification-evidence rule

1. No agent declares a task complete without attaching the evidence that proves it.
2. Code change: `git diff` + full test log tail (never "tests passed").
3. UI change: screenshots (390/768/1440px) + axe 0 critical + visual-diff result.
4. Migration/RLS: migration file + reset log + two-user test output.
5. Bug fix: failing test first (RED), then the fix (GREEN), regression test named.
6. The verifier (a different agent, fresh context) re-runs the evidence
   commands itself. If it cannot reproduce the result, the task is not done.

## Workflow

Issue → spec (OpenSpec) → branch → PR → verify → audit → gate → merge.
One agent = one worktree = one branch = one diff. Work resumes from
`docs/tasks/<issue>-STATE.md`, never from an agent's memory.
Fresh checkout/worktree: run `npm ci` first — dependencies are git-ignored
and worktrees do not carry them. PR base is `feature/centralized-platform`;
never merge to `main`. The owner pushes and merges; agents never do either.
Codex is auditor only — it never implements code it audits.
Human gates: spec/ADR, migration, prod deploy, security exception, and any
change touching money, auth, RLS, or PII.

## Roles (locked)

- Antigravity = central orchestrator (Chief). Chief = Neon as Orchestrator
  planner. Architect = Opus if the picker shows it, else Neon — and Neon
  must never review its own ADR.
- Muse = major implementation worker.
- Codex = independent critical auditor (audit only; veto on security/money
  paths; reports to the human, not the Chief).
- Roles are defined by instructions, tools, and gates — never by model name.
  The model is chosen at dispatch time. If a model is unavailable, the Chief
  re-dispatches; the workflow does not stop.

## Token rules

- Route routine subtasks through Relay / LiteLLM to cheap models; reserve
  paid models for architecture and final security review.
- Small models for subagents; fresh subagent per task, fresh context.
- Never send secrets, EGX data, or customer data through free lanes.

## Output-compression hook point

RTK is installed globally on the owner's Windows machine (owner-stated,
2026-12-11; not verified from this VM). Nothing about it lives in this repo
and no workflow step requires it. **RTK is warn-only and continue: a
token-saving tool, not a validity requirement.** Hook points are documented in
`.agents/hooks/README.md`; the toggle is off by default and CI does not
require it.

## Lane registry

Execution lanes (Antigravity, Codex, Relay) are registered in
`docs/ELBOSS_COLLABORATION.md` §13 — the extension point for future free
execution sources. No new lane is implemented here.

## Full workflow

See `docs/ELBOSS_COLLABORATION.md`. OpenSpec spine:
`openspec/project.md`. Decisions: `docs/decisions/ADR-*.md`.
