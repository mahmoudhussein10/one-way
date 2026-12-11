# workflow (new capability)

## ADDED Requirements

### Requirement: Issue templates exist for every work type
The repo SHALL provide GitHub issue templates for task, bug, research,
security, and migration work, each capturing goal, acceptance criteria,
complexity, risk, agent routing hint, and evidence required; blank issues
SHALL be disabled.

#### Scenario: Reporter opens a new issue
- **WHEN** a contributor opens a new issue
- **THEN** they are offered exactly the five templates and cannot file a blank issue

### Requirement: PRs carry verifiable evidence
Every pull request SHALL use a template requiring a diff summary, test
command outputs, UI evidence when applicable, migration/RLS evidence when
applicable, a security scan result, Codex audit status when required, and a
human-gate checklist; the template SHALL include a "Resume from STATE.md"
note pointing at `docs/tasks/<issue>-STATE.md`.

#### Scenario: Reviewer opens a PR
- **WHEN** the reviewer reads the PR description
- **THEN** they find the evidence artefacts (or a stated reason a section does not apply) without asking the author

### Requirement: CI runs deterministic free checks only
CI SHALL run, on every pull request: `node --check` over all `.mjs`/`.js`
files, `npm test`, `npm run test:simulated`, Semgrep, gitleaks, and the
evidence-artefact gate; every command SHALL exist in the repo or be a plain
`node` invocation; CI SHALL require no secrets, no paid service, and no
deployment. `npm test` SHALL run `scripts/run-tests.mjs`, which enumerates
all 13 runnable plain-node test suites on the pilot base (the remote tip
`origin/feature/centralized-platform` at `7852f88`) and SHALL exit non-zero
if any suite fails.

#### Scenario: PR with a syntax error
- **WHEN** a PR changes a `.mjs` file with a syntax error
- **THEN** CI fails on the syntax-check step before running tests

### Requirement: Evidence gate enforces STATE.md
A PR that changes code SHALL add or modify a `docs/tasks/<issue>-STATE.md`
containing non-empty `Goal`, `Acceptance criteria`, `Evidence`, and
`Verification` sections; the gate script SHALL have no dependencies of its
own and SHALL pass docs-only PRs with a note.

#### Scenario: Code PR without STATE.md
- **WHEN** a PR changes code files and adds no STATE.md
- **THEN** the evidence gate fails with a message naming the missing file

### Requirement: OpenSpec validation is non-blocking
CI SHALL run `openspec validate --strict` only when the openspec CLI is
available, and SHALL NOT fail the build when the CLI is absent.

#### Scenario: Runner without the openspec CLI
- **WHEN** CI runs on a runner without `openspec` installed
- **THEN** the step logs a skip note and the build continues

### Requirement: Labels follow one taxonomy
The repo SHALL define labels for type, complexity, risk, agent role, and
status, matching the collaboration doc; labels SHALL be applied by a
`gh`-CLI script (Codex package), not by hand in the web UI. There SHALL be
no area labels.

#### Scenario: New label needed
- **WHEN** a new label is needed
- **THEN** it is added to `.github/labels.yml` first and applied by the script
