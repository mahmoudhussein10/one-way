<!--
ELBOSS pull request template.
Rule: no claim without evidence. The verifier re-runs the evidence commands.
If a section does not apply, delete it and say why — do not leave it blank.
-->

## Diff summary

<!-- What changed, file by file, in a few lines. Link the issue and the OpenSpec change. -->
- Closes #
- OpenSpec change: `openspec/changes/<name>/`

## Resume from STATE.md

<!-- Work resumes from `docs/tasks/<issue>-STATE.md`, never from an agent's memory.
     Paste the STATE.md path and its current status line here. -->

- STATE.md:
- Status:

## Verification evidence

<!-- Paste the FULL log tail of each command, not "tests passed". -->

### Tests

```text
# npm test
# (paste output)
```

```text
# npm run test:simulated
# (paste output)
```

### Syntax check

```text
# node --check run over changed .mjs/.js files (CI also runs this)
```

## UI evidence (if applicable)

- [ ] Screenshots at 390px / 768px / 1440px attached
- [ ] axe: 0 critical (paste JSON summary or attach file)
- [ ] Visual-diff result (if a baseline exists)

## Migration / RLS evidence (if applicable)

- [ ] Migration file(s) listed:
- [ ] `supabase db reset` log attached (or simulated-migration output)
- [ ] Two-user RLS test output attached (a policy never tested with a second user is assumed broken)

## Security scan result

- [ ] Semgrep: 0 high (CI runs it; paste the result if run locally)
- [ ] gitleaks: 0 hits
- [ ] `npm audit`: no high+ findings, or listed below with justification

## Codex audit status (when required)

<!-- Required when the change touches money, auth, RLS, PII, migrations, or security.
     Codex is auditor only — it never implements code it audits. -->
- [ ] Not required (no money/auth/RLS/PII/migration/security surface)
- [ ] Requested — audit report linked:
- [ ] Passed — vetoes cleared:

## Human-gate checklist

<!-- The human is the final gate on: spec/ADR, migration, prod deploy, security exception,
     and any change touching money, auth, RLS, or PII. -->
- [ ] No human gate applies to this change
- [ ] Gate required — approval recorded here (who, when, what was approved):
