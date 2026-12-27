---
name: ai-usage-stack
description: >
  Token-saving workflow for this repository. Use when exploring code, running
  noisy commands, planning long sessions, or asking which optimization tool to
  use (CodeGraph, RTK, Caveman, billion-context, Ponytail).
---

# AI usage optimization stack

Use the cheapest path that still preserves every technical fact.

## Order of operations

1. **CodeGraph before grep.** If `.codegraph/` exists in the repository root,
   call the CodeGraph MCP tool (`codegraph_explore`) with the symbol names or
   question first. It returns verbatim source and call paths from the local
   SQLite symbol graph. Fall back to text search only when CodeGraph is not
   indexed or the question is outside code (docs, configs, data files).
2. **RTK for noisy shell output.** Route command output through `rtk`
   (`rtk git status`, `rtk npm test`, `rtk npm run lint`) when the binary is on
   `PATH`; `rtk gain` shows the tokens saved. Never wrap commands whose raw
   output an exact copy is needed from (for example `git diff` that will be
   pasted into a patch) — RTK passes through untouched when a filter would lose
   information, and `rtk bypass <command>` forces raw output.
3. **Ponytail while writing code.** Make the smallest complete change: reuse
   what exists, add no unrequested abstraction, and cover callers/tests your
   change breaks. Load the `ponytail` skill for the full ladder.
4. **Caveman when the user wants short replies.** Load the `caveman` skill (or
   `/caveman`) for terse output; keep code, paths, numbers and errors verbatim.
5. **billion-context for long sessions.** Keep the plugin installed globally so
   months-long sessions compress old turns instead of re-reading them.
6. **Compact early, switch models per task.** Compact the context window around
   30–40% usage; plan with the strongest model, implement with the cheapest
   capable model.

## Verify, then report

- State which of these tools actually ran and any command that failed.
- Never claim token savings without `rtk gain` (or host telemetry) output.
- Keep secrets, tokens and `.env` values out of commands and replies.

See `docs/AI_USAGE_OPTIMIZATION.md` for install commands and tool sources.
