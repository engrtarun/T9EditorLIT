---
name: elevenlabs-free-transcribe
description: Transcribe long videos or audio for free with ElevenLabs Scribe by rotating disposable temp-mail accounts, with Scribe-ready audio prep (16 kHz mono FLAC, fast loudness normalization, equal silence-snapped parts) and organized output in a transcript folder next to the source. Each fresh account gets 10,000 credits (~18 min audio); for long media use the v3 parallel speedrun (4 parts in ~3 min with pre-provisioned accounts) and reuse accounts monthly via the local SQLite registry. Use for "video ka transcript banao", "transcribe with ElevenLabs", "badi video ka transcript", "audio compress karke transcribe karo", "credits khatam ho gaye to naya account", "lambi video transcribe karo", "audio se srt/json/vtt banao", "transcript folder me organize karo", or any long audio/video -> json/srt/vtt task using ElevenLabs.
version: 3.0.3
---

# ElevenLabs free transcription (long videos -> JSON + SRT + VTT)

Turns any local video/audio file into an organized `transcript/` folder **inside the source file's folder**:

```
<source folder>/transcript/
  audio/<basename>.flac                    (single part)
  audio/<basename>_part1_of_N.flac ...     (multiple parts)
  parts/<basename>_<lang>.json/.srt/.vtt   (single part raws)
  parts/<basename>_part1_of_N_<lang>.*     (multi-part raws)
  <basename>.json                          FINAL (word timestamps + speakers)
  <basename>.srt                           FINAL
  <basename>.vtt                           FINAL
  <basename>.manifest.json                 state + offsets (resumable)
```

Accounts are stored only in the skill's registry (`accounts.db` canonical + `accounts.json` mirror) — never write credentials into media/transcript folders.

## Requirements & portable setup

Zero Python. Portable across PCs/users — no machine-specific paths are hardcoded in scripts.

- **Node ≥ 22.5** (`node -v`; the account registry uses built-in `node:sqlite`).
- **`ffmpeg` and `ffprobe`** on `PATH` (`ffmpeg -version`, `ffprobe -version`).
- **Playwright + Chromium** for the v3 headless scripts (see install below).
- **BrowserOS neo MCP + `browseros-neo` skill** — **optional**, only for the agent-driven BrowserOS UI flow. The v3 headless scripts (`pw_provision`, `probe_states`, `pw_speedrun`, `pw_export_only`) and the manual/any-browser provisioning flow (`references/manual-provisioning.md`) work with any coding agent (Claude Code, Codex, Cursor, OpenCode) or a human in a normal browser — no BrowserOS MCP required.
- **Bun** only for the optional OpenCode vault refresh command in the maintenance section.
- **Verify the machine:** `node "$SKILL/scripts/setup_check.mjs"` (checks Node, `node:sqlite`, ffmpeg/ffprobe, Playwright + Chromium binary, registry presence; never prints secrets).

Set `$SKILL` once per shell to this skill folder (or wherever the folder is copied):

```sh
# bash / zsh (Linux/macOS)
SKILL="$HOME/.config/opencode/skills/elevenlabs-free-transcribe"
# PowerShell (Windows)
$SKILL = "$env:USERPROFILE/.config/opencode/skills/elevenlabs-free-transcribe"
```

**Playwright install (recommended once, inside the skill folder)** so it works from any working directory:

```sh
cd "$SKILL"
npm i playwright
npx playwright install chromium
```

Alternatives: install `playwright` in your project and launch commands from that project folder, or set `PLAYWRIGHT_PATH` to an existing `playwright` package folder (or `./node_modules/playwright`; relative paths resolve against the current working directory). Resolution order: `PLAYWRIGHT_PATH` → normal `require("playwright")` from the skill (`$SKILL/node_modules`) → `node_modules` of the current working directory. The cwd fallback only works while launching from that project folder — installing inside `$SKILL` is the portable option for agents that run commands from media folders.

Commands below use `"$SKILL/scripts/..."` with `/` separators, which work in PowerShell, bash, zsh, and Node on Windows/Linux/macOS. Inline `scripts/...` mentions are relative to the skill folder.

**Sharing with another person/PC:** share only the skill code/docs (`SKILL.md`, `CHANGELOG.md`, `scripts/`, `references/`, `.gitignore`). **Do NOT share `accounts.db`, `accounts.json`, or any `accounts.txt`** — they contain personal account emails/passwords (`.gitignore` excludes them). On the new machine, running any `accounts.mjs` command auto-creates a fresh empty registry; set that user's own shared password with `set-shared-password <pw>` (or `add ... --password <pw>`). Transcripts/audio always go into a `transcript/` folder next to the source media, so no path config is needed for outputs.

## Agent capability modes (with or without BrowserOS neo)

| Mode | Your agent has | Provisioning | Transcription |
|---|---|---|---|
| **A — Full auto** | BrowserOS neo MCP + Playwright | BrowserOS tab (`temp-mail.org` web2 API + `/sign-up`) → `pw_provision.cjs verify` | `pw_speedrun.cjs` (headless parallel) |
| **B — Own browser / manual** | Any browser (agent browser tool or human) + Playwright | Sign up in any browser (temp-mail or your own email); copy the verification link without clicking it → pipe to `pw_provision.cjs verify --link-stdin` (or `--link-file`/argument) | `pw_speedrun.cjs` (headless parallel) |
| **C — Shell only, existing accounts** | Node + Playwright, no browser MCP | Reuse saved `_states/*.json` + `probe_states.cjs` (new accounts can still be created manually in any browser) | `pw_speedrun.cjs` (headless parallel) |

Full manual/any-browser steps: `references/manual-provisioning.md`. Once `<workDir>/_states/<tag>.json` exists, everything else is pure Node + Playwright — no BrowserOS API calls or browser MCP needed.

## Measured numbers (verified live 2026-12-25)

- **Credits are charged by audio DURATION, not file size.** Measured: 39.829 s Hinglish/Hindi video cost **365 credits** = **9.17 credits/s ≈ 550 credits/min** (matches UI quote). A free 10,000-credit account = **~18:10 audio max**.
- **Plan parts at ≤ 15 min (900 s) each** → ~8,250 credits, leaving ~1,750 buffer. `prep_audio.mjs` does this automatically with equal parts.
- Compression does NOT lower credits — it makes upload fast/light and recognition consistent: 54.83 MB 1080p60 MP4 → **0.71 MB FLAC** in **10.4 s** Node time (15.2 s shell wall incl. node startup).
- Baseline 39.829 s test (single part, auto-detect language → `hin`): upload **4.5 s**, Transcribe click → verified done **≤29.5 s** (including a polling gap; job itself finished inside that), each download **3.6–3.8 s**, Generate subtitles ~**4 s**, final merge **0.18 s**.
- Quality on test: 2 segments, 223 real word tokens (+222 whitespace tokens in ElevenLabs `words[]` = 445 total), 14 SRT cues = 14 VTT cues, coherent Hinglish/Hindi transcript with English tech terms kept, last cue 36.72 s vs 36.66 s trailing-silence start (3.17 s tail silence explained the gap; no speech missing). Leading 2.66 s silence caused one bracketed `[अस्पष्ट बातचीत की आवाज़]` segment — normal Scribe behavior on silence/music.
- **Long-video baseline (verified live 2026-12-25 on 55:40 / 1.33 GB MKV, 5.1 EAC3 + AAC):** fast prep **15.6 s** → 4 equal FLAC parts (~835 s each, 57.7 MB total, sample-exact contiguous, silence-snapped); upload **4.4–4.7 s**/part; transcribe **~88–100 s** per 14-min part (click → low-credits dialog = done, ≈8–9× realtime on long audio); each part uses ≈ **7,600 credits**; 3 account rotations (one per part). Final merge: **593 segments, 801 SRT cues = 801 VTT cues, 11,901 `words[]` tokens (5,953 real + 5,948 whitespace)**, 1.45 MB JSON, ~95 KB SRT/VTT; transcript ends naturally with song/music bracket then 50 s trailing silence. Total ≈ **30.6k credits** across 4 accounts (10k each).
- **v3 parallel speedrun (verified live 2026-12-25, same 55:40 video, fresh parts):** 4 pre-provisioned accounts in parallel via `scripts/pw_speedrun.cjs` → **178.6 s wall** for 4/4 transcriptions (**76.2–78.5 s** each) + 3/4 exports; a7 export click timed out → `pw_export_only.cjs` recovery **35.2 s**; **~4 min 25 s end-to-end** with manual retry (clean estimate **~3.5 min** with v3 runner fixes). Final: **598 segments, 11,892 `words[]`, 799 SRT = 799 VTT cues**, JSON 1,517,076 B / SRT 97,357 B / VTT 100,561 B; 0 overlaps; last cue 3290.004 s (orig 3290.024 s); **98.8% avg word coverage** vs original (only 2 non-speech cues missed: 18.2 s music, a door sound); tail ~54 s confirmed silence. Credits: 10,000→2,345 / →2,334 / 8,258→636 / →2,326 = **9.167 credits/s**. Details: `references/parallel-speedrun.md`.

## Step 0 — browser session (BrowserOS neo MCP; optional for v3)

Do this only if your agent uses BrowserOS neo MCP for the UI flows in Step 2/3. **No BrowserOS MCP?** Skip straight to Step 1 and use the v3 headless path with manual/any-browser provisioning (`references/manual-provisioning.md`). None of the v3 scripts call BrowserOS APIs.

1. Call `tools["browseros-neo"].tabs({action:"list"})` first after any reconnect; the result carries the task `session` handle and your `groupId`. Pass that `session` on all later calls. Tabs from an earlier dead session show as `other-agent` — do not click them; open your own with `browser.open(url)` (same browser profile, so cookies stay logged in).
2. `name_session({name:"elevenlabs transcribe", category:"other", session})` once.
3. In `run` the sandbox has `browser` + `page` only — no `document`/`fetch`/`location`. Use `page.read()`, `page.snapshot({mode:"interactive"})`, `page.grep`, `page.waitForText`. Use `evaluateInPage` only when those cannot answer (e.g. reading cookie, clicking DOM-generated link href).

## Step 1 — Scribe-ready audio prep (always do this first)

```sh
node "$SKILL/scripts/prep_audio.mjs" "<video-or-audio>"
```

- **Fast default:** one `ffmpeg` decode → 16 kHz mono PCM → cheap RMS/peak gain normalization in Node (~-16 LUFS RMS target, peak -1.5 dBFS, clamped 0.2–6×) → per-part FLAC encode. 55:40 5.1 EAC3 MKV → 4 FLACs in **15.6 s**.
- **`--loudnorm` (optional, slow HQ):** original 2-pass EBU R128 `loudnorm` (`I=-16:TP=-1.5:LRA=11`). Convenient for short clips, but **on a 55-min 5.1 EAC3 MKV it ran >10 min CPU without finishing pass 1** — killed; use fast default for long/multichannel files unless EBU R128 precision is really needed. Long runs print no stdout until the end, so progress goes to **stderr** (`[prep 0.4s] ...`); check stderr if a shell shows "no output".
- Duration ≤ `--max-part-seconds` (default **900 s**) → single `<basename>.flac`; longer → N equal **sample-exact contiguous** FLAC parts (no gaps/overlap), boundary snapped to nearest silence pause within ±4 s when present. `--max-part-seconds 30` for quick split tests (min allowed 30).
- Writes `<transcriptDir>/<basename>.manifest.json` (atomic write) with each part's `index/label/audio/start/end/duration/samples/status`.
- **Safe re-run:** if manifest already exists, script refuses unless `--force` (protects done transcription state). Do not pass `--force` after parts are transcribed. Use `--out-dir <tempDir>` for experiments so the real transcript folder is untouched.
- Output JSON gives `transcriptDir`, `manifest`, `parts[]`; read the manifest: `parts.length`, durations, `audio` relative path.

## v3 fast path — parallel speedrun (verified; preferred for long videos)

For any video longer than a single free account (~18 min), use the parallel runner with pre-provisioned accounts. Full runbook + timings: `references/parallel-speedrun.md`. Temp-mail.org API snippets (Mode A/B): `references/temp-mail-org-api.md`; manual/no-BrowserOS provisioning: `references/manual-provisioning.md`.

1. **Fresh audio prep** with `prep_audio.mjs` (default ≤900 s parts). Manifest `parts[]` bounds are the single source of truth — **never merge exports whose audio chunk offsets differ from the manifest** (an earlier broken-overlap run was invalid for exactly this reason; timestamp-mismatched exports are not fixable by editing timestamps).
2. **Pre-provision N accounts before timing** (N = number of parts; ≈7,600–7,700 credits per 14-min part, fresh account = 10,000). Two ways:
   - **Mode A (BrowserOS agent):** create a temp-mail.org address via its **web2 API from the BrowserOS page context** (`POST https://web2.temp-mail.org/mailbox` with `credentials:'include'` → `{mailbox, token}`; direct Node/curl to temp-mail.org hosts gets Cloudflare 403/429). Known-good domains: `nspremium.com`, `beykoo.com`, `obcma.com`, `getslabel.com`, `acebote.com`, `miaak.com`. Sign up in BrowserOS `/sign-up` using the shared password; poll `GET https://web2.temp-mail.org/messages` (Bearer token) → newest `Verify your email for ElevenLabs` → `GET /messages/<id>` → extract the `elevenlabs.io/app/action?mode=verifyEmail...` link from `bodyHtml` (strip `=\r?\n` soft breaks, `&amp;`→`&`) → copy to clipboard.
   - **Mode B/C (any browser or human):** follow `references/manual-provisioning.md` — create a temp-mail inbox on temp-mail.org (or use an email you control), sign up at `https://elevenlabs.io/sign-up` with the registry's shared password, copy the verification link without clicking it.
   - **Headless verify:** pipe the link on stdin (keeps it out of shell history/argv): `Get-Clipboard -Raw | node "$SKILL/scripts/pw_provision.cjs" "<workDir>" <tag> "<email>" verify --link-stdin` (PowerShell; bash: `pbpaste`/`wl-paste`/`xclip -o`). Accepts only `https://*.elevenlabs.io/...` links, saves `<workDir>/_states/<tag>.json`, finishes onboarding, and prints `RESULT {ok:true,...}` (gate/stuck exits 1 with `RESULT {ok:false,...}`; `credits:null` + `needs_probe:true` is a soft warning → run `probe_states.cjs`). Login-only recovery: phase `login` or `finish`.
   - **Record in SQLite registry:** `node "$SKILL/scripts/accounts.mjs" add "<email>" --state-tag <tag> --domain <domain> --credits 10000 --note "..."`.
   - **Confirm live credits:** `node "$SKILL/scripts/probe_states.cjs" "<workDir>" <tag1> <tag2> ...` (parallel read-only probe, ~12–16 s for 4).
3. **Jobs file** `<workDir>/_speedrun_jobs.json`: array of `{ "tag": "a5", "email": "...", "part": 0, "flac": "audio/<base>_part1_of_4.flac" }` (states default `<workDir>/_states/<tag>.json`). Must use a **distinct authenticated account/state per part**. The runner validates jobs against the manifest before launching Chromium (unique tag/email/state/part/flac, `flac` == manifest `audio`, valid part duration) and validates downloaded JSON/SRT/VTT exports.
4. **Run timed:** `node "$SKILL/scripts/pw_speedrun.cjs" --dir "<workDir>" --base "<basename>" [--concurrency 4]` → clears that tag's stale `_raw_exports/<tag>.{json,srt,vtt}` first, writes `<workDir>/_raw_exports/<tag>.{json,srt,vtt}` + atomic `speedtest_result.json` (includes detected `lang`), prints per-stage timings + `WALL_SEC`. Exit code is 0 only if every job transcribed, exported and validated; otherwise prints `FAILED_COUNT`/`FAILED_TAGS` and exits 1. `--concurrency` defaults to 4. Each job: page ready ~11–13 s, upload ~4.5–5.5 s, transcribe ~76–78 s (preflight requires balance ≥ `ceil(duration×9.5)+100`; complete = `You're low on credits` dialog or credit drop of a near-full charge, code threshold `≥ floor(duration×9.0)` e.g. ~7,515 for an 835 s part; a dialog within 5 s of click is treated as suspect and fails at 15 s if no drop arrives), export ~79–81 s (editor open 25–50 s, JSON 7–21 s, Generate subtitles ~2.5 s, SRT ~14 s, VTT ~2.6 s; a 96 s subtitle timeout fails that job so you can recover with `pw_export_only.cjs`).
5. **Recover a failed export only** (transcribe done, `href` in result): `node "$SKILL/scripts/pw_export_only.cjs" --dir "<workDir>" --tag <tag> --href "/app/speech-to-text/editor/<id>"` (~35 s; validates tag/href; writes `<tag>.json/.srt/.vtt` to `_raw_exports` and validates exports).
6. **Register + merge:** run `register_part.mjs` for each raw part (`--index 0..N-1 --lang hin ...`) then `merge_transcripts.mjs`. `register_part.mjs` serializes manifest updates with a lock file and writes atomically. `merge_transcripts.mjs` enforces manifest bounds/contiguity, segment/cue bounds, malformed timestamps, and per-part SRT=VTT cue counts, then writes finals atomically. Validate: UTF-8 no BOM, 0 overlaps/out-of-range, SRT cues == VTT cues, last cue near baseline, tail via `ffmpeg silencedetect` if `endsNearAudioEnd` false, word coverage vs known-good transcript ≥98%.
7. **Bookkeeping + cleanup:** `probe_states.cjs` → `accounts.mjs use "<email>" --credits-before <n> --credits-after <m> --part <i> --dir "<workDir>"` → `accounts.mjs add "<email>" --credits <m>` (also stores state_tag/domain; re-adding without `--password` preserves the stored password). Clear clipboard; close only your own BrowserOS tabs. Report timed-run wall separately from provisioning/retries/end-to-end.

## Step 2 — credits & account rotation (provisioning / fallback; no BrowserOS required)

**Fast credit check (headless, Mode B/C or any agent):** `node "$SKILL/scripts/probe_states.cjs" "<workDir>" <tag1> <tag2> ...` (read-only, parallel, ~12–16 s for 4; prints `{tag,url,credits,ms,snippet}`). In the BrowserOS UI (Mode A) you can also read `https://elevenlabs.io/app/speech-to-text` (`page.read()`): pattern `"9,831 credits remaining"` (`page.grep("credits remaining")`).

Need ≈ `ceil(partDuration × 9.5) + 100` buffer. Enough → Step 3 or `pw_speedrun.cjs`. Not enough (or Transcribe fails with credits/upgrade/limit) → **provision/rotate**. You need a saved state per parallel job (distinct authenticated account per part). **Mode B/C manual/any-browser flow (no BrowserOS MCP):** follow `references/manual-provisioning.md` — create temp-mail inbox in any browser, sign up with the registry's shared password, copy the verification link (don't click it), pipe it to headless `pw_provision.cjs verify --link-stdin`, then `probe_states.cjs` + `accounts.mjs add`. **Mode A BrowserOS agent flow (optional; one profile = sequential rotation):**

1. **Sign out** old account: click button `"Your profile"` → menu → Log out/Sign out; confirm sign-in screen. Don't clear all browser cookies globally.
2. **New temp-mail address** on `https://temp-mail.org/en/` (reuse tab). Address is the `#mail` input value, not visible text:
   ```js
   // inside run: await page.evaluateInPage(async () => { await ... }) is not for waiting;
   // verified working: clear temp-mail's own cookies, then reload:
   await page.evaluateInPage(() => {
     document.cookie.split(";").forEach(c => {
       const n = c.split("=")[0].trim();
       document.cookie = n + "=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
     });
     location.reload();
   });
   ```
   Wait ~4–5 s (until `#mail` shows a new address with `@`). temp-mail returns the **same old address** until this cookie clear + reload; after reload confirm the address changed.
3. **Sign up** at `https://elevenlabs.io/sign-up`: fill `"Enter email"` + `"Enter password"` using the **shared password from the skill registry (`accounts.db` canonical / `accounts.json` mirror → `shared_password`)** (same for all new accounts — do NOT invent a new password; never print it), click `"Sign up"`; wait for text `Check your email — We've sent a verification link to <email>` / `Resend (Ns)`.
4. **Verify from temp-mail inbox**: **preferred — web2 API from the temp-mail.org page context** (`POST https://web2.temp-mail.org/mailbox` → save `{mailbox, token}` in `sessionStorage`; `GET https://web2.temp-mail.org/messages` with `Authorization: Bearer <token>`; `GET /messages/<id>` → parse link from `bodyHtml`; replace `=\r?\n` soft breaks and `&amp;`; copy to clipboard). See `references/temp-mail-org-api.md`. UI fallback: open mail from `no-reply@elevenlabs.io` subject `Verify your email for ElevenLabs`, find `Verify email →` anchor `href` matching `/app/action?mode=verifyEmail/`. Don't log/print the link (contains one-time `oobCode`/`apiKey`) — pipe it straight to `pw_provision.cjs verify --link-stdin` (or `--link-file`) and clear clipboard after.
5. Navigate ElevenLabs tab to that verification URL → dialog **"Email Verification"** → click `"Continue"`.
6. **Sign in again** on `/app/sign-in`: same email + password → `"Sign in"` → `/app/onboarding`.
7. **Onboarding** (each new account): platform radio `ElevenCreative` → Continue; profile name (default `Tott`, override via `ELEVENLABS_PROFILE_NAME`) + check 18+ checkbox → Continue; purpose radio `Personal use / exploring` → Continue; interests check `Speech to text` → Continue; pricing page click **`"Skip"`** (stays Free) → lands `/app/home?terms=0`.
8. **Save every created account for monthly credit-reset reuse (SQLite canonical):**
   - `node "$SKILL/scripts/accounts.mjs" add "<email>" --state-tag <tag> --domain <tempMailDomain> --credits 10000 --note "<what it was used for>"`
     → writes `$SKILL/accounts.db` (SQLite via Node `node:sqlite`; tables `meta`, `accounts`, `runs`, `temp_mail_inboxes`, WAL) and mirrors `accounts.json` (`shared_password`, `emails[]`, `accounts[]`) for backwards compatibility. Passwords never printed.
   - Other commands: `list` (emails + credits_last_known + state_tag + last_used_at, no passwords), `use <email> --credits-before N --credits-after M --part i --dir <runDir>` (logs a run + updates balance; only `--credits-after` updates `credits_last_known`), `credits <email> <n>`, `sync` (import any legacy `accounts.json` entries into SQLite, idempotent), `reuse` (monthly-reuse candidates sorted by remaining credits/last used), `set-shared-password <pw>`. `add` preserves an existing account's stored password unless `--password` is passed (and keeps credits/state_tag/domain when flags are omitted); missing/negative flag values are rejected.
   - Keep credentials **only** in the skill registry (`accounts.db`/`accounts.json`, both gitignored and never shared). Do not write plaintext password files next to media/transcripts.
   - Report only email(s), never the password in chat. Next month check `accounts.mjs reuse` + `probe_states.cjs` — the same IDs should get 10,000 credits again; reuse them before creating new ones.

## Step 3 — transcribe one part + export all 3 formats (batch fast)

**Speed rules:** do as much as possible per `run` call (hard cap **60 s** per run, so split transcribe polling across calls); never use fixed sleeps after navigation/actions — use `waitForText` / `waitForSelector`; one tab for the whole job.

**Close useless tabs:** after each part export and each account rotation, close done editor tabs, old-account subscription/paywall tabs, and stale duplicate tabs (`tools["browseros-neo"].tabs({action:"close", page, session})`). Never close the user's own tabs (e.g. their YouTube tab). Fewer tabs = less memory, faster snapshots, and no confusion from old low-credits dialogs.

1. `p = await browser.open("https://elevenlabs.io/app/speech-to-text")`; wait for `"Transcribe"` / `"Upload"`. Capture existing editor hrefs first (to identify the new transcript later):
   `existing = await p.evaluateInPage(() => [...document.querySelectorAll('a[href*="/speech-to-text/editor/"]')].map(a => a.getAttribute('href')))`.
2. Find `button "Upload"` ref from `p.snapshot({mode:"interactive"})`; call `await p.upload(uploadRef, [absoluteFlacPath])` (verified for `.flac` and `.mp4`). Wait for filename / `Transcribe` enabled.
3. Click `"Transcribe"`. Wait for `"Processing"` text. Then poll bounded inside repeated `run` calls. **Editor link appears immediately (placeholder) — don't treat it as done.** For a long part on an account with just enough credits, completion is signalled by the **`You're low on credits. Upgrade to continue creating`** dialog (shown when the balance drops below the estimate for the next job), or by `credits remaining` falling by ≈ `duration × 9.17`. Example: 14-min part → ~88–100 s after click; balance went 10,000 → ~2,300. If failure/paywall/credit error appears without progress → rotate (Step 2) and redo this part.
4. Get the new transcript editor URL: the link that appeared for the job (e.g. `/app/speech-to-text/editor/<id>`); navigate `await p.goto("https://elevenlabs.io" + href)` and wait for text `"Export"`. A real transcript editor shows `Export` + subtitle/segment content, not a loading/placeholder state.
5. **Export JSON:** snapshot interactive → click `button "Export"` ref → wait `"JSON"` → click `menuitem "JSON"` → wait dialog `"Include timestamps"` / button `"Download"` → call granular tool:
   `tools["browseros-neo"].download({page: p.id, ref: <Download ref>, session})`
   Saves to the browser downloads folder (`<browserDownloads>/<uploadStem>_<lang>.json` — usually `~/Downloads`; prefer the `path` returned by the download tool), returns `{path, filename, bytes}`. Ignore `outputWriteFailed:true` if shell confirms file exists/non-empty.
6. **Generate subtitles (once per transcript):** Export → `menuitem "SRT"` → dialog **"Generate subtitles"** (defaults 42 chars/line, 2 lines/cue, 7 s/cue) → click `button "Generate"` → wait (bounded snapshot check up to ~30 s) until dialog closes / Subtitles tab is active. Nothing downloads in this step.
7. **Export SRT:** Export → snapshot → `menuitem "SRT"` → direct download via granular `download` with that menuitem ref.
8. **Export VTT:** Export → snapshot → `menuitem "VTT"` → direct download via granular `download` with that menuitem ref. (After subtitles exist, SRT/VTT are direct downloads; JSON always uses its dialog Download button.)
9. **Organize + mark done** (moves downloads into `transcript/parts/`, validates files, updates manifest):
   ```sh
   node "$SKILL/scripts/register_part.mjs" "<transcriptDir>" \
     --basename "<basename>" --index <N> --lang <lang-from-filename> \
     --json "<browserDownloads>/<file>.json" --srt "<browserDownloads>/<file>.srt" --vtt "<browserDownloads>/<file>.vtt"
   ```
   It prints `readyToMerge`; repeat for every part with `index`/`status != done`. Detected language in download suffix (`hin`, `eng`, `pan`, ...).
10. Loop Step 2→3 for the next pending part (check credits first each time; rotate when short). Job is done only when **all parts done** and final 3 files exist.

## Step 4 — merge to final JSON / SRT / VTT

```sh
node "$SKILL/scripts/merge_transcripts.mjs" "<transcriptDir>" --basename "<basename>"
```

- Shifts every JSON segment/word and SRT/VTT cue by each part's `start`; renumbers SRT (`1`) and VTT (`cue-1`); writes `<transcriptDir>/<basename>.json/.srt/.vtt`. Handles single part too.
- Refuses to write finals if manifest bounds overlap/gap/aren't numeric, a part export is malformed or outside its audio bounds, or per-part/merged SRT/VTT cue counts differ; warns when `language_code` differs across parts (uses the first). Final files are written atomically (temp+rename).
- Validate summary: `parts`, `language_code`, `segments`, `words`, `srtCues` == `vttCues`, `lastCueEndSec`, `trailingGapSec`, `endsNearAudioEnd`.
- If `endsNearAudioEnd` is false, don't panic: check trailing audio for silence/music. On the last part only, tail check is fast:
  `ffmpeg -hide_banner -nostats -sseof -120 -i "<last-part>.flac" -af silencedetect=noise=-35dB:d=0.2 -f null -`
  If trailing silence starts at/near last cue end, coverage is complete. 55:40 test: last speech 53:26.8 → bracketed `[लगातार संगीत की आवाज़]` cue to 54:50.0, then audio silence from 54:45.6 → 55:40.1 (54.4 s) → no speech missing. Short test: last cue 36.72 s vs trailing silence 36.66–39.83 s → complete.
- Multi-part boundary QA (cheap, no credits): compare each boundary's `prevEnd` and next `nextStart` (e.g. 55:40 test boundaries at 835.072/1671.358/2502.86 s → gaps 4.09/0.66/0.65 s; texts flow naturally across boundaries).
- Caveats to report: speaker labels restart each part (`Speaker 0` in part 2 may be a different voice); ElevenLabs `words[]` includes whitespace tokens (445 total = 223 real tokens + 222 spaces in the 39.8 s test; 11,901 = 5,953 real + 5,948 whitespace on 55:40 v2.2; 11,892 on v3 speedtest with 598 segments / 799 cues). Leading silence and songs/score can yield bracketed `[संगीत की आवाज़]` / `[लगातार संगीत की आवाज़]` / `[अस्पष्ट बातचीत की आवाज़]` segments — normal Scribe behavior. v3 speedtest: last cue 3290.004 s, ~54 s tail silence, 98.8% word coverage vs v2.2 (only a continuous-music cue and a door-opening sound cue not captioned).

## Verified facts & gotchas

- FLAC 16 kHz mono normalized uploads fine; exact language suffix from filename (`hin` for Hinglish/Hindi; `pan` Punjabi). JSON per-part = `{language_code, segments:[{text,start_time,end_time,speaker:{id,name},words:[{text,start_time,end_time}]}]}`, seconds floats. SRT has `00:00:00,100 --> ...`; VTT starts `WEBVTT` with `cue-1` and dots. SRT/VTT use extra `- ` speaker-change prefixes where speakers split.
- Multi-part split verified: `prep_audio` with 30 s max on 39.829 s clip → 2 FLACs (17.364 s + 22.465 s), sample totals 637,270 exact, contiguous; merged synthetic 2-part transcript → times shifted, 4 segments, 28 cues.
- **Account registry (v3 SQLite):** canonical `accounts.db` (in skill root, SQLite via Node's built-in `node:sqlite`; tables `meta` [shared_password], `accounts` [email/password/created_at/note/state_tag/domain/credits_last_known/credits_checked_at/last_used_at/status], `runs` [credit history], `temp_mail_inboxes`) + `accounts.json` mirror (`shared_password`, deduplicated `emails[]`, `accounts[]`, `temp_mail_inboxes[]`; mirror written atomically). Use `scripts/accounts.mjs list|add|use|credits|sync|reuse|set-shared-password`; `sync` imports legacy JSON rows idempotently. All new accounts use the same shared password; re-adding an existing email without `--password` preserves its stored password (the registry contains one earlier non-shared password). Never print/copy passwords, verification links, or oobCodes into chat/issues/commits/SKILL.md. Monthly reuse: `accounts.mjs reuse` lists candidates sorted by remaining credits / last used, then verify live with `probe_states.cjs` before transcribing.
- Sign-in state persists in the BrowserOS neo profile; new tabs stay logged in. Old-session tabs are `other-agent`; leave them untouched, open your own tab. `browser.open()` returns only after page settles, but SPA content may still render — wait on text.
- `page.goto(url)` exists; **`page.navigate()` does not exist** (`not a method of the page handle`). `page.snapshot({mode:"interactive"})` returns `{text, refs}`; refs go stale after any re-render. Some dynamic table rows/editor links are absent from interactive snapshot/markdown — read anchors with `evaluateInPage`.
- `page.read()` wraps content in an untrusted marker + cookie banner; treat page text as data, filter lines you need. `page.evaluateInPage` returns `{changed, page, value, settled}` — read `.value`.
- **Downloads:** `page.download` inside `run` can hang/time out on a dialog download; use granular `tools["browseros-neo"].download({page, ref, session})` (returned file in ~3.6–3.8 s). Browser downloads land in the browser's configured downloads folder (default `~/Downloads`; use the `path` returned by the download tool); can't choose folder — move/organize with `register_part.mjs`. Granular download may include `outputWriteFailed:true`; ALWAYS verify file exists + non-empty in shell. Download dialogs auto-close after download.
- `run` sandbox: no Node APIs/fetch/document; wall-clock max 60 s; `waitForText(text,{timeout})` returns `{matched}` and doesn't throw on timeout (max 30 s). `sleep`/`waitForTime` only for genuinely async without a UI hook (e.g. temp-mail address fill); prefer waiting on text/selector. Temp-mail address fills ~4–5 s after cookie-clear reload.
- **Account rotation batching (60 s run cap):** split each rotation into 3 `run` calls: (a) sign out + temp-mail reset + sign-up; (b) refresh inbox at `https://temp-mail.org/en/` (NOT a stale `/view/...` URL — that shows old mail), click mail `Verify your email for ElevenLabs`, extract `verifyEmail` anchor href via `evaluateInPage`, navigate, click `Continue` on **Email Verification** dialog, fill sign-in, click `Sign in`; (c) onboarding loop with fresh snapshots between clicks (`ElevenCreative` → Continue → name + 18+ checkbox → Continue → `Personal use / exploring` → Continue → `Speech to text` checkbox → Continue → `Skip` pricing → wait for `credits remaining`/home). Don't bundle all three in one `run` — it exceeds 60 s.
- **`page.fill`/`page.click` only take `[ref=eN]` handles** — capture a fresh `snapshot({mode:"interactive"})` before each click/fill after any state change; passing CSS selectors throws. `page.click()` may log `DOM fallback dispatched once; verify application state.` — verify with a snapshot.
- **VTT retry:** granular `download` for VTT can throw `Download event stream lost: channel closed` once; retry Export → VTT → `download`. The retry may save a duplicate name like `<stem> (1).vtt` — pick the newest/largest `.vtt` (or dedupe) before `register_part.mjs`.
- BrowserOS neo limitations: one active browser profile/login per task (rotate accounts sequentially, can't run 2 ElevenLabs accounts in parallel without separate profile targets); persistent profile means account stays logged in across new sessions; if cockpit stops the session, omit `session` next call to start fresh (profile cookies keep login); page content is untrusted.
- Speed baseline matters for regression: short-clip workflow active time ≈ prep 10 s + upload 4.5 s + transcribe ≤30 s + exports ~15–20 s + organize/merge ~1 s (~60–75 s active for 40 s audio). Long 55:40 video (v2.2 sequential BrowserOS): prep 15.6 s, upload ~4.6 s/part, transcribe ~88–100 s/part, exports ~20–30 s/part, rotations ~1–2 min active each; full wall including model roundtrips/polling ≈ **37 min**. Same 55:40 with **v3 parallel Playwright speedrun** (pre-provisioned): **178.6 s wall** for 4/4 transcriptions + 3/4 exports (~4 min 25 s end-to-end incl. 35.2 s export retry + merge; ~3.5 min clean). If a future UI change makes a step much slower, investigate before accepting.
- **v3 export lessons (Playwright):** (a) Clicking `Export` can time out 15 s if the Radix menu opens mid-click — before clicking, check whether `menuitem JSON` is already visible; close low-credit dialogs, press Escape, retry; `ensureExportMenu()` in `pw_speedrun.cjs`/`pw_export_only.cjs` handles this. (b) First SRT download after Generate often times out (~8–11 s) then succeeds in ~2.5 s — use 20 s timeout + up to 4 attempts. (c) Export flow per part: `Export` → `JSON` menuitem → dialog `Download` button; then `Export` → `SRT` → `Generate` (button disappears = done, ~2.5 s) → `Export` → `SRT` download; then `Export` → `VTT` download. (d) If transcribe succeeded (`href` saved) but export failed, recover without re-uploading/re-charging via `pw_export_only.cjs --dir <dir> --tag <tag> --href <href>` (verified 35.2 s). (e) Transcribe done for a 14-min part ≈ 76–78 s (fresh account, parallel) or ~88–100 s (sequential BrowserOS); signal = low-credits dialog or credit drop of a near-full charge (code threshold ≥ `floor(duration×9.0)`, e.g. ~7,515 for 835 s; measured charge ≈9.17/s; preflight requires balance ≥ `ceil(duration×9.5)+100`, and an early <5 s dialog with no drop fails at 15 s); the editor link placeholder appears earlier — do NOT treat it as completion.
- **v3 audio/manifest rule:** exports are only valid for the manifest bounds they were transcribed against. The archived `_broken_overlap_run` failed because chunk offsets didn't match the manifest (broken overlap chunks), NOT because Scribe was wrong — never patch/merge mismatched exports; regenerate audio + re-transcribe fresh. (Fixed run: 0 overlaps, last cue 3290.004 s, 98.8% word coverage vs original, 799 SRT = 799 VTT cues.)
- **v3 provisioning lessons:** temp-mail.org API only works from the page context (Node/curl gets Cloudflare 403/429); `POST https://web2.temp-mail.org/mailbox` from the temp-mail.org tab returns `{mailbox, token}`; link is only in `GET /messages/<id>.bodyHtml` (not in list metadata), strip `=\r?\n` soft breaks and `&amp;`; verification links are time/one-time sensitive — pipe to headless `pw_provision.cjs verify --link-stdin` (or `--link-file`) immediately and never log them (log origin+pathname only; script redacts query secrets, URL args, and password text; only accepts `https://*.elevenlabs.io/...` links). Headless probe after verify may show `credits:null` + `needs_probe:true` (soft warning, exit 0); re-run `probe_states.cjs` to confirm 10,000. Failed providers list is in `references/temp-mail-org-api.md`. Manual/no-BrowserOS signup steps: `references/manual-provisioning.md`.
- **v3 timing honesty:** always report the timed-run wall separately from provisioning, export retries, and merge; also disclose earlier failed/archived runs. 55:40 final report: timed run 178.6 s (3/4 full exports), a7 retry 35.2 s, end-to-end ~4 min 25 s, provisioning/earlier debugging well over an hour.

## Skill maintenance — future upgrades (when the original agent is gone)

This skill is self-documenting so **any future OpenCode agent (or the user)** can upgrade it. Files:
`<skillDir>/{SKILL.md, CHANGELOG.md, .gitignore, accounts.db, accounts.json, scripts/*.mjs, scripts/*.cjs, references/*.md}`.

- `scripts/*.mjs` — audio/transcript/account CLIs (`prep_audio`, `register_part`, `merge_transcripts`, `accounts`; `accounts.mjs` needs Node ≥ 22.5 for `node:sqlite`). `register_part` lock-serializes manifest updates + writes atomically; `merge_transcripts` validates manifest bounds/segments/cues (incl. SRT/VTT parity) and writes finals atomically.
- `scripts/*.cjs` — Playwright helpers: `pw_provision.cjs` (headless verify/login/finish + storageState; `verify --link-stdin`/`--link-file`/arg, only `https://*.elevenlabs.io/...` links; reads password from `accounts.db` canonical then `accounts.json`; `RESULT {ok:false,...}` + exit 1 on gate/stuck; `credits:null` → `needs_probe:true`), `probe_states.cjs` (parallel credits; safe URL output), `pw_speedrun.cjs` (parallel timed run, `--concurrency` default 4, clears stale raw exports per tag, atomic result JSON, exit 1 if any job failed; includes detected `lang`; subtitles timeout fails job), `pw_export_only.cjs` (export recovery; validates tag/href/exports). They resolve Playwright via shared `scripts/playwright_resolve.cjs` (`PLAYWRIGHT_PATH`, relative env paths resolve against cwd → skill-local `require("playwright")` → cwd `node_modules`) and check the Chromium binary exists before launching; they redact URL query secrets from logs/errors.
- `scripts/setup_check.mjs` — portable machine preflight (`node "$SKILL/scripts/setup_check.mjs"`): checks Node ≥ 22.5, `node:sqlite`, ffmpeg, ffprobe, Playwright package + Chromium binary, registry presence (`accounts.db` canonical / `accounts.json` mirror).
- `references/parallel-speedrun.md` — verified v3 runbook, timings, validation checklist, lessons.
- `references/temp-mail-org-api.md` — temp-mail.org web2 API snippets, domains, failed providers.
- `references/manual-provisioning.md` — manual/any-browser provisioning (no BrowserOS MCP), clipboard/stdin link handoff, Mode B/C workflow.

**Required upgrade protocol — ask the user first, with reasons:**

1. Read `SKILL.md`, `CHANGELOG.md`, and the relevant script; check current on-disk version. Never guess a new selector/flow.
2. Verify what changed against the live UI/script (use `--out-dir` temp dirs for tests; don't burn credits unless needed). Collect concrete evidence: error text, old vs new selector, measured time/credits, or test command output.
3. **Before editing, explain the reason in chat and ask the user for explicit permission** (e.g. *"Skill upgrade karna chahta hoon kyunki <evidence>. Permission do?"*). Wait for a clear yes. Do not silently edit this skill mid-task.
4. After permission: make the minimal change, bump `version:` in frontmatter and add a dated entry to `CHANGELOG.md` with reason + verification commands/results. Keep safety guards intact (manifest overwrite refusal, `--force`, no secrets in skill, permission gate).
5. Re-verify without wasting credits: test `prep_audio.mjs` on a short clip into a temp `--out-dir`, test `merge_transcripts.mjs` on a synthetic 2-part manifest, validate JS syntax (`node --check`). Only do a live ElevenLabs run if the change affects browser flow and credits are available.
6. Refresh the vault registration (only if your OpenCode setup has a vault at `<vault>/wh.ts`, default `~/.opencode/vault/wh.ts`): `bun "<vault>/wh.ts" adopt "$SKILL" --note "upgrade vN: <reason>"` (if already registered, follow with `bun "<vault>/wh.ts" reindex` to refresh the index summary).
7. Report to the user: what changed, why, version, verification evidence, residual risks.
