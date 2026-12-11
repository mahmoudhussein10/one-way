# .github

Automation and templates for the ELBOSS collaboration workflow.

- `ISSUE_TEMPLATE/` — task, bug, research, security templates. Blank issues are disabled.
- `PULL_REQUEST_TEMPLATE.md` — the evidence checklist. No claim without evidence.
- `workflows/ci.yml` — deterministic, free checks only (syntax, unit tests,
  simulated migration tests, Semgrep, gitleaks, evidence gate, OpenSpec
  validate when the CLI is present).
- `scripts/check-evidence.mjs` — the evidence gate. Run locally with
  `node .github/scripts/check-evidence.mjs [--base <ref>] [--state <path>]`.
- `labels.yml` — the label taxonomy (type / complexity / risk / agent /
  status; no area labels). Labels are applied by a script using the GitHub CLI
  (`gh label create ...`) that lives in the Codex package — this file is the
  source of truth, the script is the applicator. Do not hand-create labels in
  the web UI.
