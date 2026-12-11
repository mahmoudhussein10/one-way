# ADR-0001: ELBOSS GitHub collaboration workflow

- **Status:** Proposed
- **Date:** 2026-12-11
- **Deciders:** Owner (human gate), Chief (ELBOSS)
- **Supersedes:** nothing (first ADR in this repo)

## Context

The pilot repo (`mahmoudhussein10/one-way`, public, runtime zero-dependency
Node + vanilla JS — devDependencies exist for tests only, Vercel + Supabase) has no `.github/` directory, no `AGENTS.md`,
no CI, and no spec-first structure. Work is coordinated in chat and in
agents' private context, so:

- "Done" has no shared, checkable definition; completion claims cannot be
  verified by a second agent.
- There is no enforced place for evidence (test logs, scanner output,
  screenshots, migration logs).
- The ELBOSS multi-agent team (ELBOSS report 2026-12-06, §5–§6) requires a
  verification-evidence rule, one-agent-one-worktree-one-branch-one-diff,
  Codex as auditor-only, and human gates — none of which exists in the repo.
- GitHub write access for the Muse GitHub App is blocked (403 on branch
  creation, 2026-11-29), so the workflow must be preparable locally and
  pushable later via the owner's credentials; it cannot depend on any bot
  having write access today.

## Options considered

### 1. ELBOSS workflow on GitHub (chosen)
Issue templates + PR evidence template + deterministic free CI + OpenSpec
spine + short root `AGENTS.md` + label taxonomy, as specified in
`docs/ELBOSS_COLLABORATION.md` (Track 1) and this change's OpenSpec
proposal (`openspec/changes/add-elboss-collaboration-workflow/`).

### 2. GitHub Spec Kit instead of OpenSpec
Same job (constitution → spec → plan → tasks → implement) but heavier:
needs `uv` + the `specify` CLI, a `specs/` + `.specify/` layout, and is
greenfield-optimised. Rejected: OpenSpec is lighter, brownfield-first, and
Antigravity-native; running both would be two overlapping constitutions.

### 3. BMAD Method as the workflow
Six named personas + four phases + 32 skills. Rejected: it is a second org
chart that competes with ELBOSS's own roles and would fight Antigravity's
Orchestrator/`/swarm` for control. Its PRD/architecture templates may be
cherry-picked later if needed.

### 4. GitHub Projects / manual process only
Track work on a board and rely on discipline. Rejected: no enforcement —
evidence, STATE.md, and gates would be optional and would decay the first
time anyone is in a hurry.

### 5. Status quo (no workflow)
Rejected: it is the current failure mode described in Context.

## Decision

Adopt option 1. The repo gains, as versioned files:

- `.github/ISSUE_TEMPLATE/` (task, bug, research, security; blank issues off)
- `.github/PULL_REQUEST_TEMPLATE.md` (evidence checklist)
- `.github/workflows/ci.yml` (syntax check, `npm test`,
  `npm run test:simulated`, Semgrep, gitleaks, evidence gate, OpenSpec
  validate non-blocking)
- `.github/scripts/check-evidence.mjs` (dependency-free STATE.md gate)
- `.github/labels.yml` (type / complexity / risk / agent / status; no area labels)
- `AGENTS.md` (< 6 KiB, well under the 32 KiB Codex cap)
- `.agents/hooks/README.md` (output-compression hook point, default off;
  no RTK/Downshift integration exists today)
- `openspec/` starter structure and this ADR

## Consequences

- **Positive:** "done" becomes checkable by CI and by a verifier agent;
  every PR carries its evidence; Codex audits against a fixed checklist;
  human gates are named in the template, not remembered.
- **Positive:** zero cost — all CI steps are free tiers, no secrets, no
  deployment, no paid service.
- **Positive:** the workflow itself is spec-first (this change has an
  OpenSpec proposal), so the pattern is demonstrated, not just described.
- **Negative / cost:** every code PR must now carry a STATE.md — small
  overhead, enforced by CI. Docs-only PRs are exempt.
- **Negative / risk:** Semgrep runs via the pipx-installed CLI (the action is archived) and gitleaks is @v3 (verified 2026-12-11, round 2); the first real CI run must still confirm both jobs green — a renamed tag or missing CLI fails CI until pinned again.
  OpenSpec validation is non-blocking until the CLI is installed on runners.
- **Neutral:** labels are applied by a `gh`-CLI script in the Codex package,
  not from `labels.yml` directly — the file is the taxonomy, the script is
  the applicator.
- **Out of scope:** no application code changes, no migration, no deploy,
  no push from this VM.

## Round-3 decision record (2026-12-11)

- **Pilot base is the remote tip.** The base is
  `origin/feature/centralized-platform` at
  `7852f88f9755154633c4eb518db36c2ec32b0891` (owner, 2026-11-30). The remote
  tip already contains the F4 fix in equivalent form, so no re-fix is
  needed; local head `96187df` is superseded (history only). Preserve ALL
  production changes on the remote tip; force-push is FORBIDDEN; the
  platform branch is never pushed.
- **Test runner is part of the change.** The change now also adds
  `scripts/run-tests.mjs` (13-suite aggregate runner — the 9 previously
  chained suites plus `mvp`, `router`, `gateway`, `admin-login`, each
  verified runnable standalone on the remote tip) and modifies
  `package.json` in exactly one line (`scripts.test` →
  `node scripts/run-tests.mjs`). This is test infrastructure, not
  production code: no production behaviour changes, and all other
  `package.json` fields are byte-identical to the remote tip.
- **RTK is warn-only and continue.** RTK is a token-saving tool, not a
  validity requirement — no workflow step requires it and no gate, test,
  or CI job fails if it is absent.
- **Lane registry.** `docs/ELBOSS_COLLABORATION.md` §13 registers the
  existing execution lanes and is the extension point for future free
  execution sources (one registry row + a Relay model entry if needed; no
  change to the matrix, gates, evidence rule, or roles). No new lane is
  implemented now.
