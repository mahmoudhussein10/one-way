// check-evidence.mjs — ELBOSS evidence-artefact gate (zero dependencies).
//
// Rule enforced: a PR that changes code must carry a STATE.md evidence file
// (docs/tasks/<issue>-STATE.md) with the required sections filled in.
// Docs-only PRs pass with a note.
//
// COMMIT BEFORE RUNNING THE GATE: the gate only sees committed diffs
// (git diff <base>...HEAD). An uncommitted STATE.md is invisible to it.
// A PR whose committed diff against the base is EMPTY fails — it must not
// pass vacuously. Use --state to validate a specific file directly
// (the verifier path); that path does not use the diff.
//
// Usage:
//   node .github/scripts/check-evidence.mjs [--base <ref>] [--state <path>...]
//   --base   git ref to diff against (default: origin/feature/centralized-platform,
//              the pilot PR base — never main. The origin/ ref is tried
//              FIRST: a local branch of the same name may be a superseded
//              snapshot (fixed 2026-12-11, round 3 — the local
//              feature/centralized-platform at 96187df is stale; the remote
//              tip 7852f88 is the base), and diffing it would print PASS
//              against the wrong diff. If origin/<base> is absent the gate
//              falls back to the bare ref.
//   --state  validate a specific STATE.md file (may repeat); skips the diff logic
//
// Exit 0 = pass, 1 = fail. Prints a clear reason on failure.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

// Sections every STATE.md must contain (heading text, case-insensitive),
// each with non-empty content underneath it.
const REQUIRED_SECTIONS = ["Goal", "Acceptance criteria", "Evidence", "Verification"];

const CODE_FILE = /\.(?:mjs|js|html|css|json)$|^(?:api|lib|scripts|supabase)\//;
const STATE_FILE = /^docs\/tasks\/[^/]+-STATE\.md$/;

function fail(message) {
  console.error(`check-evidence: FAIL — ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { base: "origin/feature/centralized-platform", states: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base" && argv[i + 1]) args.base = argv[++i];
    else if (argv[i] === "--state" && argv[i + 1]) args.states.push(argv[++i]);
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("Usage: node .github/scripts/check-evidence.mjs [--base <ref>] [--state <path>...]");
      process.exit(0);
    } else {
      fail(`unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

function changedFiles(base) {
  // Try the remote-tracking ref FIRST (works in CI, where checkout fetches
  // all remote branches but creates no local branch for the base, and
  // locally after a fetch). A local branch of the same name may be a
  // superseded snapshot — diffing it would print PASS against the wrong
  // diff (fixed 2026-12-11, round 3). Fall back to the base as given only
  // if the origin/ ref does not exist.
  const candidates = [];
  // Never prepend origin/ to HEAD: origin/HEAD is the remote's default
  // branch, a completely different ref — prepending it would make
  // "--base HEAD" diff against origin/main instead of against HEAD itself
  // and break the empty-diff check (F3).
  if (!base.startsWith("origin/") && base !== "HEAD") candidates.push(`origin/${base}`);
  candidates.push(base);
  for (const ref of candidates) {
    try {
      const out = execFileSync("git", ["diff", "--name-only", `${ref}...HEAD`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"], // git's own stderr must not leak into CI logs
      });
      return out.split("\n").map((s) => s.trim()).filter(Boolean);
    } catch {
      // Try the next candidate ref.
    }
  }
  return null;
}

// Split a markdown file into sections keyed by lower-cased heading text.
// Headings may carry a leading "N. " template number (e.g. "## 1. Goal") —
// the number is stripped so template-numbered and plain headings match the
// same required section. Fixed 2026-12-11 (round-2 addendum): a STATE.md
// written with numbered headings previously failed the gate with a
// misleading "missing section" error.
function sectionsOf(text) {
  const sections = new Map();
  let current = null;
  for (const line of text.split("\n")) {
    const m = line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (m) {
      current = m[1].trim().toLowerCase().replace(/^\d+\.\s*/, "");
      if (!sections.has(current)) sections.set(current, []);
    } else if (current !== null) {
      sections.get(current).push(line);
    }
  }
  return sections;
}

function validateStateFile(path) {
  if (!existsSync(path)) fail(`STATE.md missing: ${path}`);
  const text = readFileSync(path, "utf8");
  const sections = sectionsOf(text);
  const problems = [];
  for (const required of REQUIRED_SECTIONS) {
    const body = sections.get(required.toLowerCase());
    if (!body) {
      problems.push(`missing "## ${required}" section`);
    } else if (body.join("\n").trim().length === 0) {
      problems.push(`"## ${required}" section is empty`);
    }
  }
  if (problems.length > 0) {
    fail(`${path}: ${problems.join("; ")}. Required sections: ${REQUIRED_SECTIONS.map((s) => `"## ${s}"`).join(", ")}.`);
  }
  console.log(`check-evidence: OK — ${path}`);
}

function main() {
  const { base, states } = parseArgs(process.argv.slice(2));

  // Explicit files: validate exactly those.
  if (states.length > 0) {
    for (const s of states) validateStateFile(s);
    console.log("check-evidence: PASS");
    return;
  }

  const changed = changedFiles(base);

  // No diff available: the base ref could not be resolved. Fail closed —
  // silently validating whatever STATE.md files happen to be on disk would
  // let a PR with no evidence pass. Fetch the base branch and retry, e.g.:
  //   git fetch origin feature/centralized-platform
  if (changed === null) {
    fail(
      `could not diff against base "${base}"${base.startsWith("origin/") ? "" : ` (also tried "origin/${base}")`}. ` +
        `Make sure the base branch exists locally or fetch it first: git fetch origin feature/centralized-platform`
    );
  }

  // Empty committed diff: FAIL, do not pass vacuously. An uncommitted
  // STATE.md is invisible to git diff, so a pass here would validate nothing.
  // Commit before running the gate.
  if (changed.length === 0) {
    fail(
      `no committed changes relative to base "${base}" (empty diff). ` +
        `The gate only sees committed diffs — commit your changes, including docs/tasks/<issue>-STATE.md, before running the gate.`
    );
  }

  const changedState = changed.filter((f) => STATE_FILE.test(f));
  const changedCode = changed.filter((f) => CODE_FILE.test(f));

  if (changedCode.length === 0) {
    // Docs/workflow-only PR: validate any STATE.md it touches, then pass.
    for (const f of changedState) validateStateFile(f);
    console.log("check-evidence: PASS (no code files changed; evidence gate does not apply)");
    return;
  }

  if (changedState.length === 0) {
    fail(
      `this PR changes code (${changedCode.slice(0, 5).join(", ")}${changedCode.length > 5 ? ` (+${changedCode.length - 5} more)` : ""}) ` +
        `but adds/modifies no docs/tasks/<issue>-STATE.md. Add one with sections: ${REQUIRED_SECTIONS.map((s) => `"## ${s}"`).join(", ")}.`
    );
  }

  for (const f of changedState) validateStateFile(f);
  console.log("check-evidence: PASS");
}

main();
