---
name: t9-release-notes
description: Write Hinglish release notes for T9EditorLIT updates. Use whenever you are about to ship a change (deploy, PR, or release) so the Update button always carries its docs. Covers whatsnew.pending.json authoring, the deploy gate, style rules, and "no fakeness".
---

# T9EditorLIT release notes — Hinglish, with a guarantee

The `Update` button on the top bar appears only when a **staged build** is on
disk. The guarantee in this project is: **that build never ships without its
docs.** This skill is the contract that makes it true.

## When to use this skill

- You are about to deploy (`deploy.ps1`, `sarkariShip.ps1`, or any CI run).
- You changed behaviour and the user will notice.
- You are writing or editing `Clipchamp_Bunny/whatsnew.pending.json`.
- A deploy just failed with "stale notes NOT stamped" / "notes NOT stamped".

## The file you edit

`Clipchamp_Bunny/whatsnew.pending.json` — id-less by design:

```json
{
  "headline": "Ek line: is build me kya aaya",
  "items": [
    {
      "title": "Short punchy title",
      "detail": "Kya badla, user ko kya mila (20+ chars).",
      "reason": "Kyun zaroori tha (10+ chars)."
    }
  ]
}
```

Rules from `whatsnew-pending.test.ts`:

- `headline` non-empty.
- At least one item.
- Every item: `title` (>3 chars), `detail` (>20 chars), `reason` (>10 chars).
- **Never** include a `buildId` in this file. The deploy stamps the real one.
- **Never** duplicate a build id already in `whatsnew.ts`.

## The deploy gate (the guarantee)

`sarkariKaam.ps1` → `Get-SarkariReleaseNotes` runs **before any file is
copied**. It throws if:

- `whatsnew.pending.json` is missing.
- Its last commit is **not** the commit being deployed → `stale notes NOT stamped`.
- It is invalid JSON.
- It has no usable item or no headline.

So an update can fail, but it can **never ship undocumented**. The error
message tells you exactly what to do. Do not bypass it; write the note.

`deploy.ps1 -Emergency` still enforces this — emergency deploys are exactly
when users most need to know what changed.

## Style rules (Hinglish, boring-free)

1. **Headline** — one line, what changed in user words. Not "refactor X".
   Example: "Update notes ab guarantee ke saath — aur naya UI".
2. **title** — 3-7 words, action-first. "Har update ke saath docs ka guarantee".
3. **detail** — what changed + what the user gets. Use Hinglish. Name the
   surface ("top bar", "sheet", "address bar"). 1-3 sentences.
4. **reason** — the _why_. The bug, the constraint, the user pain. Not a
   restatement of detail.
5. **No fakeness.** Only claim what the diff actually does. If you did not
   verify it, do not write it. If a feature is gone, delete its old note in
   the same commit (AGENTS.md §15).
6. **One note per verified change.** Do not bundle three unrelated fixes
   into one vague item. Do not split one fix into three items.
7. **Specific over generic.** "Bug fix" is banned. "Ctrl+W now refocuses the
   shell after every close" is a note.

## Same-commit rule

The gate compares `git log -1 --format=%H -- Clipchamp_Bunny/whatsnew.pending.json`
with the deployed commit. Therefore:

- Write the note **in the same commit** as the code change.
- If you amend or rebase, re-check the gate will pass.
- Never "update notes later" — that is how stale notes ship.

## What the app does with the notes

- Deploy stamps `notesBuildId`, `notesHeadline`, `notes` into `build.json`.
- `WhatsNewModal` prefers stamped notes for the running build; falls back to
  the bundled `whatsnew.ts` list; unknown build shows an honest
  "no verified notes" state.
- Notes are bound to the **running** build, never the staged marker.
- Offline works: notes travel in the marker, not the internet.

## After shipping

- Add the shipped note to `whatsnew.ts` only if you want it in the
  long-term bundle (optional; stamped notes are the source of truth).
- Never widen the build-id match (prefix/partial ids forbidden).
- Run `npm run verify:fast` before claiming done.
