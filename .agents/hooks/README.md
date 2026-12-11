# .agents/hooks — output-compression hook points

## Status: NO integration exists in this repo

There is currently **no** output-compression integration in this repo. Do not
claim such an integration exists.

RTK is installed globally on the owner's Windows machine by Codex
(owner-stated, 2026-12-11; not verified from this VM — that is why the
workspace grep found nothing: it lives on Windows, not in this VM). It is a
Windows-side token optimisation only. No workflow file conflicts with a
global RTK install, and no workflow step requires RTK. **RTK is warn-only
and continue: a token-saving tool, not a validity requirement — no gate,
test, or CI job fails if RTK is absent.** Token optimisation
that DOES exist and is preserved here: Relay/LiteLLM routing, quota-aware
model selection, small models for subagents.

## Where a hook plugs in

If an output-compression hook is added later, it plugs in here:

- ` .agents/hooks/` — hook definitions live in this directory (one file per
  hook, e.g. `compress-output.md` describing trigger, input, output, and
  the model/lane it may call).
- The hook runs **after** an agent produces a long output and **before** that
  output is handed to the next agent or written to a STATE file — it never
  rewrites evidence (test logs, scanner output) and never drops a required
  STATE.md section.
- The hook must be model-agnostic: it calls whatever cheap lane Relay routes
  to, and it must fail open (pass the original output through unchanged) if
  the lane is unavailable.

## Toggle

```sh
# Default: OFF. The hook does nothing unless explicitly enabled.
ELBOSS_COMPRESSION_HOOK=1  # enable (not required by CI, not required by any workflow step)
```

- Default (`ELBOSS_COMPRESSION_HOOK` unset or `0`): no compression, no extra
  calls, no behaviour change.
- CI never enables it and never requires it. No test depends on it.

## Rules for any future hook

1. Never compress or summarise evidence artefacts (full test logs, scanner
   output, migration logs, audit reports).
2. Never send secrets, EGX data, or customer data through the hook's lane.
3. The hook's own definition file is reviewed like code (PR + verifier).
