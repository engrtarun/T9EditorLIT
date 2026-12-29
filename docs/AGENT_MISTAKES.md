# Agent Mistake Ledger — T9EditorLIT

> **Purpose:** agents do not hide mistakes. Every bug that cost us time is written
> down here — root cause, how it was found, the fix, and the rule that stops it
> from coming back — so the next agent (or the same one, next week) learns from
> it instead of repeating it. "Sharmaane nahi, sikhna hai."
>
> **Canonical file.** Read it before touching a risky area. Append to it the
> moment you fix a bug, in the **same commit** as the fix (same rule as
> `whatsnew.pending.json` — no silent fixes).
>
> **Companion:** `.opencode/skill/agent-mistake-ledger/SKILL.md` (how to read/write)
> and `Clipchamp_Bunny/src/lib/ui-invariants.test.ts` (guard tests that encode the
> prevention rules so a regression fails `npm run test`).

---

## How to use (for agents)

1. **Before work** on a non-trivial change: `grep` this file and `ui-invariants.test.ts`
   for the area you are touching (e.g. `CommandPalette`, `effect`, `browser shim`).
   If a lesson exists, follow its prevention rule.
2. **After a bug**: add an entry using the template below, in the same commit as
   the fix. Do not skip "how it was found" — that is the part that teaches.
3. **If a prevention rule can be checked by code**, add a guard test in
   `ui-invariants.test.ts` (source-level, like the existing ones). A rule that is
   only prose rots; a rule that is a test stays true.
4. Never delete an entry. If a lesson turns out wrong, mark it `SUPERSEDED by M-XXX`
   and explain why — the history of being wrong is itself a lesson.

---

## Entry template

```markdown
## M-NNN — <short title>

- **Date:** YYYY-MM-DD
- **Agent:** <provider/model or session>
- **Area:** <file(s)>
- **Symptom:** what the user saw / what broke
- **Root cause:** the actual why (not the surface symptom)
- **How it was found:** the probe/bisect/log that pinned it (so the next agent can reproduce)
- **Fix:** what changed (commit hash)
- **Prevention rule:** the one-line rule to follow next time
- **Guard test:** name of the test in ui-invariants.test.ts (or "none yet — add one")
- **Status:** OPEN | FIXED (commit) | SUPERSEDED by M-XXX
```

---

## Entries

### M-001 — CommandPalette `$effect` called `open()` tracked, freezing the renderer and wiping typed text

- **Date:** 2026-11-29
- **Agent:** opencode/beam-free
- **Area:** `Clipchamp_Bunny/src/lib/components/CommandPalette.svelte`
- **Symptom:** Alt+K looked dead. In the dev build the page went blank and CDP
  calls timed out; in the installed build the palette opened but every typed
  letter vanished. "Dono jagah try kiya" (Home + browser page) — both paths hit
  the same component.
- **Root cause:** the effect `if (layout.commandPaletteOpen) open();` ran `open()`
  _tracked_. `open()` called `loadProjectsNow()`, which synchronously read
  `loadingProjects` and then wrote it (`true` … `false` after the await). That
  made the effect depend on `loadingProjects`, so every completion of
  `loadProjectsNow()` re-fired the effect, which called `open()` again, which
  reset `query = ''` and `active = 0` mid-typing — and in the browser (where
  `invoke` fails synchronously) the whole thing spun in one microtask until the
  main thread died (`flush_queued_effects` loop, 15.7s CPU).
- **How it was found:** `freeze-probe.mjs` (writing `commandPaletteOpen=true`
  alone froze); `bisect.mjs` (disabling `loadProjectsNow()` inside `open()`
  stopped the freeze); `bisect2.mjs` confirmed the write alone was enough;
  `stack2.mjs` (`Debugger.pause`) captured `loadProjectsNow` → Svelte
  `flush_queued_effects`. The bug shipped in `e7ead47` too — `git show` proved
  the same two lines existed in the installed build.
- **Fix:** wrap the call in `untrack(() => open())` so the effect depends only
  on `commandPaletteOpen`. Added `import { untrack } from 'svelte'`.
  Commit: (this build).
- **Prevention rule:** any `$effect` that calls a function touching its own
  reactive state must wrap that call in `untrack()`; the effect's dependency
  list must be the trigger only, never the side-effect's internals.
- **Guard test:** `command palette open effect uses untrack` in
  `ui-invariants.test.ts`.
- **Status:** FIXED

### M-002 — PowerShell `>` redirect wrote UTF-16 into `whatsnew.pending.json`

- **Date:** 2026-11-29
- **Agent:** opencode/beam-free
- **Area:** `Clipchamp_Bunny/whatsnew.pending.json` (deploy gate
  `sarkari_deploy/sarkariKaam.ps1` → `Get-SarkariReleaseNotes`)
- **Symptom:** a deploy failed with "stale notes NOT stamped" / JSON parse
  errors even though the file looked fine in the editor.
- **Root cause:** `>` in PowerShell writes UTF-16 (with BOM), which
  `ConvertFrom-Json` / the gate did not accept; the file was saved in the wrong
  encoding.
- **How it was found:** deploy ledger showed `FAILED` with the gate message;
  opening the file in a hex editor showed the BOM.
- **Fix:** rewrite the file with an editor tool (UTF-8, no BOM), never redirect
  into it.
- **Prevention rule:** never use shell redirection (`>`) to write JSON/text in
  this repo; use the write/edit tool or `Out-File -Encoding utf8`.
- **Guard test:** none yet — add a pre-deploy encoding check if this recurs.
- **Status:** FIXED

### M-003 — Alt+K freeze was invisible because the in-app browser tab froze too

- **Date:** 2026-11-29
- **Agent:** opencode/beam-free
- **Area:** dev server / `localhost:5174` browser preview
- **Symptom:** the in-app browser tab on localhost:5174 went blank during
  diagnosis, making it look like the dev server was broken.
- **Root cause:** same as M-001 — the effect loop ran on every render of the
  palette, including the dev preview, and pegged the main thread.
- **How it was found:** only reproduced once the fix from M-001 landed and the
  page rendered again; headless Edge CDP probe (not the in-app tab) was the
  reliable reproduction.
- **Fix:** M-001.
- **Prevention rule:** for freeze diagnosis, use a headless Edge CDP probe
  (`msedge.exe --headless=new --remote-debugging-port=...`), not the in-app
  browser tab; the tab shares the renderer you are trying to measure.
- **Guard test:** none (process rule).
- **Status:** FIXED (via M-001)

### M-004 - Tool-panel navigation fired `browser_show` before BrowserView mounted

- **Date:** 2026-12-23
- **Agent:** opencode/deepseek-v4.1-flash-free
- **Area:** `Clipchamp_Bunny/src/lib/stores/browser.svelte.ts`,
  `Clipchamp_Bunny/src/lib/components/browser/BrowserView.svelte`
- **Symptom:** Opening ElevenLabs or another tool from a panel flashed a
  warning toast ("Tab khul nahi paya...") before the page recovered on mount;
  `browser-diag.log` showed
  `show id=... -> refused (browser view is closed)` immediately followed by
  `view -> open` and `showActive -> resume`.
- **Root cause:** `wireTauri()` ran once and left `nudge` wired after the first
  visit, so a later `openEleven()` / `openTool()` navigated synchronously while
  `BrowserView` was still unmounted (`view_open=false` in Rust). The refused
  call rejected and toasted, then the mount chain recovered with
  `showActive()`. Relying on `resume=true` also risked dropping the requested
  URL if a pinned tab's old page was still alive.
- **How it was found:** installed-app `browser-diag.log` showed the refused
  show immediately before `view -> open`, followed by successful recovery;
  tracing `openEleven()` -> `app.openBrowser()` -> `browser.navigate()` against
  `BrowserView`'s `onMount` confirmed the same-tick ordering.
- **Fix:** the store keeps a `viewOpen` gate (opened only after Rust
  acknowledges `browser_set_view_open(true)`, closed on unmount); `nudge` holds
  the latest request in `deferredShow` while closed and `showActive()` replays it
  with its original force/resume flags once the rect is measured.
- **Prevention rule:** never rely on Rust refusing an out-of-order async call
  as control flow; gate native webview calls on the view's mounted/open state
  and replay the intended request from the mount chain.
- **Guard test:** `a pre-mount navigation is deferred and replayed, never sent as a refused show`
  in `ui-invariants.test.ts`.
- **Status:** FIXED

### M-005 - Work could be shipped with no GitHub issue tracking at all

- **Date:** 2026-12-23
- **Agent:** opencode/deepseek-v4.1-flash-free
- **Area:** `AGENTS.md`, `.github/ISSUE_TEMPLATE/`, `.opencode/skill/github-issues/`,
  GitHub Issues
- **Symptom:** features, bugs, and chores were tracked only in chat, `TODO.md`,
  and docs; the repository Issues page had no issues, only default labels, and
  no milestones. An agent could edit and ship without ever touching GitHub
  Issues.
- **Root cause:** no mandatory issue rule in `AGENTS.md`, no issue forms or
  label/milestone taxonomy, no issue-management skill, and no guard test. The
  only reference was "GitHub access is already there" in §12, which explained
  CI/artifacts but not work tracking.
- **How it was found:** audited at the user's request; GitHub API showed zero
  issues (`is:issue`), ten default labels, no milestones, and no
  `.github/ISSUE_TEMPLATE/` directory.
- **Fix:** added top-of-file "no issue, no work" callout and §17 in `AGENTS.md`;
  added `docs/GITHUB_ISSUES_WORKFLOW.md` with official GitHub Docs citations and
  pitfalls; added bug/feature/task YAML issue forms with blank issues disabled;
  seeded area/priority/triage/blocked labels and the `v0.2.x hardening`
  milestone; added the MIT `github-issues` skill from `github/awesome-copilot`
  adapted to OpenCode MCP + PowerShell REST (no `gh` CLI); required
  `Issue #<n>` in deploy work orders and added a guard test.
- **Prevention rule:** search existing issues, create/reuse a typed, labelled,
  milestoned issue **before** editing files; link `Refs #<n>` / `Closes #<n>`
  in commits and `Issue #<n>` in deploy `-Task`; close only with verification
  evidence; never paste secrets into issues.
- **Guard test:** `agent-workflow.test.ts`
  (`AGENTS.md keeps the mandatory no-issue-no-work rule`,
  `issue forms exist, set types, and disable blank issues`,
  `github-issues skill and workflow guide are installed`).
- **Status:** FIXED

---

### M-006 — `media event` diag line logged every 1.5 s heartbeat: 75k of 108k log lines

- **Date:** 2026-12-24
- **Agent:** opencode/mimo-v2.6-flash-free
- **Area:** `Clipchamp_Bunny/src-tauri/src/smtc.rs`, `browser.rs` (`diag`)
- **Symptom:** `browser-diag.log` had 108,147 lines, of which 75,021 were
  `media event <id> -> playing` — one line per position heartbeat while a
  video played. Finding a real error in the log meant scrolling past a wall
  of heartbeats, and the file grew without bound.
- **Root cause:** the diag line `media event {id} -> {state}` was written on
  _every_ report from the shim. The shim deliberately sends position updates
  ~every 1.5 s (for the Windows flyout), so a Rust side that logs each one
  turns a designed throttle into a log flood.
- **How it was found:** triaging the new browser issues (#3/#4/#5) — counting
  line kinds in the log showed media events were 69% of it.
- **Fix:** extracted the pure helper `is_media_transition(prev, next)` in
  `smtc.rs`; the diag line now sits behind `if changed`, so only first
  report / play / pause / title change are logged. `diag()` in `browser.rs`
  also rotates the log at 4 MB (`browser-diag.log.1` kept for post-mortem).
- **Prevention rule:** a diag line on a _high-frequency page path_
  (heartbeat, tick, progress) must be gated on a state transition — never
  emitted per event. Logging infrastructure must have a size cap.
- **Guard test:** `browser-bridge-invariants.test.ts`
  (`media event diag lines are gated on a transition, with tests`,
  `the diag log rotates and WebView2 messaging stays protected`).
- **Status:** FIXED

---

### M-007 — YouTube ad prune hooked `JSON.parse` only; the first watch-page load never calls it, and a broken bridge failed silently

- **Date:** 2026-12-24
- **Agent:** opencode/mimo-v2.6-flash-free
- **Area:** `Clipchamp_Bunny/src-tauri/src/browser_shim.js`, `browser.rs`
- **Symptom:** the embedded browser showed YouTube's "disable adblocker",
  "network error" and "sign in to confirm you're not a bot" flows. The
  native ad shield logged `ad shield -> 1 blocked (.../ptracking...)`
  immediately before the sign-in redirect.
- **Root cause:** two gaps, one page-side and one host-side.
  1. The ad prune only wrapped `JSON.parse`. A fetched watch page ships its
     player response **inline** (`var ytInitialPlayerResponse = {...}`,
     measured: 0 inline `JSON.parse` calls, `adPlacements` present), so the
     first load kept its ad placements → the player fired the ad/tracking
     request → our shield 403'd it → YouTube read the blocked request as an
     adblocker. Separately, the shim captured `window.chrome.webview` once
     and `return`ed from the whole script when it was missing, and
     WebView2Feedback#5239 shows `postMessage` can be accepted and dropped
     with no error — both fail _silently_, so nobody could tell a deaf
     bridge from a quiet page.
- **How it was found:** fetching the watch page HTML directly and counting
  the delivery paths for the player response (issue #3 triage).
- **Fix:** a `defineProperty` setter on `window.ytInitialPlayerResponse`
  prunes the inline assignment too (a global `var x = …` runs against an
  existing window accessor — verified in V8); `send()` re-probes the bridge
  on every call, warns once in the page console instead of returning
  silently, and sends a per-document `hello`; Rust records last-message vs
  last-navigation times and logs `shim silent <tab>` when the hello never
  arrives; `--origin-trial-disabled-features=DocumentPolicyIncludeJSCallStacksInCrashReports`
  is added to `TAB_BROWSER_ARGS`.
- **Prevention rule:** an in-page hook must cover the delivery path the page
  _actually uses_ — verify by fetching the real page and counting, never by
  assuming; and any page→host bridge needs a liveness probe on the host
  side, because "no message" is indistinguishable from "nothing to say".
- **Guard test:** `browser-bridge-invariants.test.ts` (`shim re-probes the
bridge…`, `shim prunes the inline YouTube player response…`).
- **Status:** FIXED

---

### M-008 — measurement session killed the user's own Edge (default profile) mid-use

- **Date:** 2026-12-24
- **Agent:** opencode/mimo-v2.6-flash-free
- **Area:** agent workflow (browser measurement / CDP sessions)
- **Symptom:** while comparing 8K behavior between the embedded browser and
  Edge, `Get-Process msedge | Stop-Process -Force` closed the user's real
  signed-in Edge session (11+ processes) along with the test instance; the
  user's tabs and browsing state were lost.
- **Root cause:** test instances and the user's daily browser share one
  process name and one default profile, so a name-based kill cannot tell them
  apart — and `--remote-debugging-port` is refused on Edge's default profile
  (Chromium 136+ rule), which pushed the session toward profile-sharing
  shortcuts instead of a separate profile.
- **How it was found:** the follow-up CDP connect failed with
  `ECONNREFUSED` and the process list showed the user's Edge gone.
- **Fix:** relaunched the user's Edge (default profile) to restore the
  session, and ran every subsequent probe in a dedicated
  `--user-data-dir=%TEMP%\edge-cdp-profile` instance that is safe to kill.
- **Prevention rule:** never `Stop-Process` a browser by name when the user
  may be using it — measure in a throwaway `--user-data-dir` profile, kill
  only processes whose command line carries that profile path, and restore
  (relaunch) any user session a test took down.
- **Status:** WORKAROUND IN PLACE (separate profile for all CDP tests)

### M-009 - Dialog semantics sat on the clickable backdrop instead of the panel

- **Date:** 2026-12-29
- **Agent:** opencode/deepseek-v4.1-flash-free
- **Area:** `Clipchamp_Bunny/src/lib/components/ShortcutsHelp.svelte`,
  `Clipchamp_Bunny/src/lib/components/SettingsPanel.svelte`
- **Symptom:** `npm run check` reported 4 Svelte a11y warnings: two each in
  `Shortcuts and Settings` (`a11y_interactive_supports_focus` and
  `a11y_click_events_have_key_events`).
- **Root cause:** both modals put `role="dialog"` / `aria-modal="true"` on the
  full-screen backdrop `<div>` together with the backdrop `onclick`. Svelte
  treats that role as interactive, so the non-focusable click target needed a
  focusable element and a keyboard handler; the actual modal panel had no dialog
  role and no focus target.
- **How it was found:** `npm run check` pointed at
  `ShortcutsHelp.svelte:42` and `SettingsPanel.svelte:239`; existing UsageDialog
  and WhatsNewModal showed the house pattern (presentation scrim, focusable
  panel with role dialog, `tabTarget` focus trap).
- **Fix:** moved `role="dialog"`, `aria-modal="true"` and the accessible label
  to the focusable panel (`tabindex="-1"`), made the backdrop `role="presentation"`
  with `tabindex="-1"` and a backdrop keyboard handler, focused the panel on
  open, restored prior focus on close, and reused `tabTarget` for the Tab trap.
  Commit: (this commit).
- **Prevention rule:** put dialog semantics on the focusable modal content, not
  on a clickable backdrop; backdrop click handlers need a presentational role,
  focusable tabindex and matching keyboard handler; never silence these warnings
  with `svelte-ignore`.
- **Guard test:** `Shortcuts and Settings put dialog semantics on the panel and trap focus`
  in `ui-invariants.test.ts`.
- **Status:** FIXED

---

## Open items

- Add a guard test for M-002 (encoding) if it recurs.
- Decide whether the ledger should also be machine-readable (JSON) for a
  future automated check. For now, prose + guard tests is the contract.
