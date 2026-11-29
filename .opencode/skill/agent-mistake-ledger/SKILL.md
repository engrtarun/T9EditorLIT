---
name: agent-mistake-ledger
description: Records and consults agent mistakes so they are not repeated. Use when you hit a bug, a deploy fails, a test regresses, when editing a file with known pitfalls, or before shipping a change. Covers reading docs/AGENT_MISTAKES.md, appending an entry in the same commit as the fix, and adding a guard test in ui-invariants.test.ts.
---

# Agent Mistake Ledger — T9EditorLIT

Agents do not hide mistakes. Every bug that cost us time is written down so the
next agent learns from it. "Sharmaane nahi, sikhna hai."

## Canonical file

`docs/AGENT_MISTAKES.md` (repo root). Read it before non-trivial work; append to
it the moment you fix a bug, in the **same commit** as the fix.

## When to read

- Before editing a component that has an entry (grep the file for the component
  name, e.g. `CommandPalette`, `browser_shim`, `deploy`).
- Before a deploy (`deploy.ps1` / `sarkariShip.ps1`) — check the `M-002`
  encoding rule at minimum.
- When a symptom matches something vague ("Alt+K feels dead", "page froze").

## When to write

The moment you pin a root cause — not after shipping, not "later". Same-commit
rule, same as `whatsnew.pending.json`. A fix without a ledger entry is an
unfinished fix.

## Entry template

Use the template in `docs/AGENT_MISTAKES.md` → "Entry template". Required fields:
id (next `M-NNN`), date, agent, area, symptom, root cause, how it was found,
fix (commit hash), prevention rule, guard test, status.

## Guard tests

If the prevention rule can be checked against source, add a test to
`Clipchamp_Bunny/src/lib/ui-invariants.test.ts` (source-level, `node:test`). A
rule that is only prose rots; a rule that is a test stays true. Run
`npm run test` to confirm it passes on the fixed code and would fail on the
broken code.

## Rules

- Never delete an entry. If wrong, mark `SUPERSEDED by M-XXX` with why.
- Never write "TBD" in root cause or how-it-was-found — that is hiding.
- Do not duplicate AGENTS.md rules verbatim; reference them ("see AGENTS §11").
- Keep entries honest and short. The point is teaching, not auditing.
