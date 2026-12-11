---
name: Bug
about: Something that is broken — report it with a reproduction, not a guess
title: "[bug] "
labels: ["type: bug", "status: triage"]
---

## Goal

<!-- What is broken, and what "fixed" looks like. -->

## Reproduction

<!-- Exact steps / input / environment. A bug without a reproduction is a rumour. -->
1.
2.

**Expected:**
**Actual:**

## Acceptance criteria

- [ ] Failing test written first (RED commit), then fix (GREEN commit)
- [ ] Regression test named below stays in the suite
- [ ]

## Complexity

<!-- low / medium / high -->

## Risk

<!-- low / medium / high — high if it touches money, auth, RLS, PII, migrations, or production -->

## Agent routing hint

<!-- Suggested role: implementer + a different verifier. Auditor if the bug is security-related. -->

## Evidence required

- [ ] Failing test output before the fix and passing output after, both pasted in the PR
- [ ] `docs/tasks/<issue>-STATE.md` created and kept current
