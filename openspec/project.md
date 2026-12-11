# Project conventions

One Way Finance — runtime zero-dependency Node + vanilla JS (devDependencies
exist for tests only), Vercel + Supabase.

## Stack

- Runtime: Node 22. No build step, no framework, no TypeScript.
- Tests: plain `node` test files (`npm test` = 9 files,
  `npm run test:simulated` = simulated migration tests).
- There is no lint or typecheck script. Do not add CI steps that call one.

## How changes are made

- Spec first: every change starts as an OpenSpec change proposal under
  `openspec/changes/<name>/` (proposal, tasks, specs delta). No code before
  the proposal is approved.
- One agent = one worktree = one branch = one diff.
- Every task keeps `docs/tasks/<issue>-STATE.md` current; work resumes from
  it, never from an agent's memory.
- Verification-evidence rule: no claim without the artefact that proves it;
  the verifier re-runs the evidence commands in fresh context.
- Codex is auditor only — it never implements code it audits.

## Human gates (non-negotiable)

Spec/ADR approval, migration approval, prod deploy approval, security
exception approval, and any change touching money, auth, RLS, or PII.

## Constitution (short form)

Money in integer minor units; no secrets in client code; no service-role key
in the browser; RLS deny-by-default; validate at every boundary. Full text:
`AGENTS.md` and `docs/ELBOSS_COLLABORATION.md`.
