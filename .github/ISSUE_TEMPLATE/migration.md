---
name: Migration
about: A Supabase migration / RLS change — always high risk, always audited
title: "[migration] "
labels: ["type: migration", "risk: high", "needs-codex-audit", "status: triage"]
---

## Goal

<!-- What schema/RLS change, and why. No code is written before the spec (G1) and ADR (G2) are approved. -->

## Schema change

<!-- Tables/columns/policies added, changed, or dropped. Link the migration file when it exists. -->

## Rollback plan

<!-- How this change is undone if it fails in review or after merge. -->

## RLS impact

<!-- Which roles gain or lose access, and which policies enforce it. A policy never tested with a second user is assumed broken. -->

## Two-user test plan

<!-- The two distinct roles that will exercise the policy, and the commands that prove it. -->

## Acceptance criteria

- [ ] Migration file under `supabase/migrations/*.sql`, reviewed by the DB Engineer role
- [ ] `npm run test:integration:pglite` log attached (run `npm ci` first in a fresh worktree)
- [ ] Two-user RLS test output attached
- [ ] Codex audit passed; gates G1 + G2 + G3 + G6 approved by the human

## Complexity

<!-- low / medium / high -->

## Risk

<!-- high — always, for migration work -->

## Agent routing hint

<!-- Suggested role: architect (ADR) + implementer + a different verifier + Codex auditor. -->

## Evidence required

- [ ] Migration file + integration log + two-user RLS test output, pasted in the PR
- [ ] `docs/tasks/<issue>-STATE.md` created and kept current
