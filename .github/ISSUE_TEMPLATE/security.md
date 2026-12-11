---
name: Security
about: A vulnerability, a hardening task, or a security review — handled quietly, fixed with evidence
title: "[security] "
labels: ["type: security", "status: triage"]
---

## Goal

<!-- What is at risk and what must be true after the fix. Do NOT paste secrets, tokens, or live exploit details here — describe impact only. -->

## Acceptance criteria

- [ ] Scanner output clean (Semgrep / gitleaks / CodeQL: 0 high), or a named exception approved by the human
- [ ] Two-user RLS/auth test output, if auth or RLS is touched
- [ ]

## Complexity

<!-- low / medium / high -->

## Risk

<!-- high by default for security work unless the reporter justifies otherwise -->

## Agent routing hint

<!-- Suggested role: auditor (Codex, independent) must review; implementer must be a different agent. -->

## Evidence required

- [ ] Scanner output attached to the PR
- [ ] Codex audit status recorded in the PR template
- [ ] `docs/tasks/<issue>-STATE.md` created and kept current
