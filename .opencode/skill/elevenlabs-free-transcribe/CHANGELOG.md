# Changelog — elevenlabs-free-transcribe

## v3.0.3 — 2026-12-26

Portability + audit-fix release (Gemini audit of v3.0.2) — a friend or any agent without BrowserOS neo MCP can now provision/run the skill, the parallel runner fails honestly instead of reporting false success, and the v3 headless path was live-smoke-tested.

- **No BrowserOS lock-in (Mode A/B/C):** new `references/manual-provisioning.md` documents any-browser/human provisioning (temp-mail.org or your own inbox, share registry password, copy the verification link *without* clicking it, pipe it via clipboard → stdin, `--link-file` alternative, Windows/macOS/Linux clipboard commands) and shell-only reuse of saved `_states/*.json`. `SKILL.md` adds the capability-mode table and Step 0/Step 2 now point to manual provisioning; BrowserOS neo is optional for the agent-driven UI flow only. All v3 scripts remain pure Node + Playwright.
- **Docs hygiene:** all command examples and paths use `$SKILL` and forward slashes; removed the personal `user-set 2026-12-25` note and the plaintext `accounts.txt` `email:password` backup recommendation (credentials live only in `accounts.db` canonical + `accounts.json` mirror, both ignored). `references/parallel-speedrun.md` and `references/temp-mail-org-api.md` updated for `--link-stdin`, manual alternative, install guidance, and new runner behavior.
- **`.gitignore` in skill root:** excludes `accounts.db*`, `accounts.json`, `accounts.txt`, `_states/`, `_profiles/`, `_raw_exports/`, `_speedrun_jobs.json`, `_speedtest_work/`, `node_modules/`, tmp/lock files.
- **`pw_speedrun.cjs` P0 fixes:** replaced the broken duplicate-`results` parallel implementation with `runPool` + `--concurrency` (default 4); per-job stale `_raw_exports/<tag>.{json,srt,vtt}` cleanup before work; immediate pre-click editor-link scrape (`existingNow`/`knownExisting`) to avoid stale-href false positives; atomic `speedtest_result.json`; `succeeded` count; detected `lang` in result/summary; SIGINT/SIGTERM closes Chromium; prints `FAILED_COUNT`/`FAILED_TAGS` and exits 1 if any job fails; aborts a job after 96 s subtitle-generation timeout. Generalized `closeLowCredits()` to dismiss the recurring low-balance upsell dialog (`Only N% of your monthly credits remaining` → **Remind Me Later**) as well as the completion dialog, and waits up to 30 s for **Upload** readiness (dismissing dialogs each tick; saves `<tag>_page_not_ready.png` on failure).
- **`pw_provision.cjs`:** `verify --link-stdin` and `verify --link-file <path>` (validated before launching Chromium); reads password/account from canonical `accounts.db` first with `accounts.json` fallback (corrupt mirror no longer fatal when DB has the shared password); redacts `PASSWORD` in errors/logs; atomic `storageState` write; reports `credits_found` + `needs_probe` (soft warning when balance text is not found); optional `ELEVENLABS_PROFILE_NAME` (default `Tott`).
- **`playwright_resolve.cjs`:** relative `PLAYWRIGHT_PATH` resolves against cwd; reports `browserOk`/`browserPath`/`browserError`; `loadPlaywright()` throws an actionable error when Chromium is missing (`npx playwright install chromium`).
- **`probe_states.cjs`:** browser/context lifecycle wrapped in `try/finally`, fatal launch errors caught, sanitized URLs. **`pw_export_only.cjs`:** 96 s subtitle-generation timeout guard + generalized low-credits dialog dismissal. **`setup_check.mjs`:** checks `accounts.db` registry presence (counts/shared flag only, no secrets), warns when Playwright is resolved only via cwd, documents skill-local install, notes BrowserOS is optional.

### Verification evidence (2026-12-26)

- Offline: `node --check` passes on all 10 scripts; 61-check synthetic suite passes; 14 fresh-machine checks pass; 31 v3.0.3 checks pass (resolver missing-Chromium error + `setup_check` failures/success via relative `PLAYWRIGHT_PATH`, `pw_provision` stdin/file/bad-link rejection without echoing secrets, DB-first/corrupt-mirror/JSON-fallback password loading with no leak, docs portability/no backslash paths/local-user leaks/personal note, live smoke output checks).
- Negative runner check (live browser, dummy empty state): redirected to sign-in, Upload not visible after 30 s, stale `a1.json/.srt/.vtt` deleted, `FAILED_COUNT 1`, `FAILED_TAGS a1`, exit code 1, atomic `speedtest_result.json` written with `ok:false`, `failedCount:1`.
- Live smoke (single part, no new accounts): 39.829 s clip from `CodeWithHarry_YoutubeVideo_AiMotionsSTYLE.mp4` → `prep_audio.mjs` produced FLAC (gain +4.39 dB, 637,269 samples) in 0.6 s; account `a5` state (pre-run 2,345 credits) run from an unrelated cwd with `PLAYWRIGHT_PATH`: **67.3 s wall**, exit 0 — page ready 4.8 s, upload 9.2 s, transcribe 16.3 s (credits dropped 2,345→1,980), editor open 6.3 s, JSON 52,705 B (2 segments, +3.9 s), subtitles 2.4 s, SRT 2,547 B (14 cues), VTT 2,611 B (14 cues), total 67.1 s, detected `lang: hin`. `register_part.mjs` moved raws into `parts/`; `merge_transcripts.mjs` produced final JSON/SRT/VTT (14 SRT = 14 VTT cues, UTF-8 no BOM). `probe_states.cjs` independently confirmed `a5` = 1,980 credits; `accounts.mjs use` recorded the run and updated `credits_last_known`/mirror. Total credits spent: 365 (one smoke run).
- The first live attempt surfaced the recurring "Only 23% of your monthly credits remaining" dialog blocking Upload; `closeLowCredits()` was fixed in both `pw_speedrun.cjs` and `pw_export_only.cjs` and the rerun succeeded (above). No credits were spent on the blocked attempt.
- Share copy synced to the external share folder with 0 credential/runtime files and 0 local-path leaks; `setup_check.mjs` verified on the share copy.
- Residual risk: the live smoke covered a single 40 s part; a full 4-part/835 s parallel run and real `pw_provision` signup/verify were not re-run live in v3.0.3 (no new accounts created in this release). Transcription/export selectors and timings are unchanged from the verified v3.0.0 full run, apart from the added dialog dismissal/timeout guards.

## v3.0.2 — 2026-12-25

Portable/shareable pass — removed machine-specific paths so another user/PC or a friend's agent can run the skill from any folder.

- **Portable docs:** `SKILL.md` + `references/parallel-speedrun.md` now use `$SKILL` / `<skillDir>` / `<browserDownloads>` / `<vault>` placeholders instead of hardcoded Windows user paths. Added **Requirements & portable setup** (Node ≥ 22.5, `ffmpeg`, `ffprobe`, Playwright + Chromium, optional BrowserOS neo/Bun) and an explicit sharing warning: do **not** share `accounts.db` / `accounts.json` / `accounts.txt` (personal credentials); a fresh machine auto-creates an empty registry.
- **Portable Playwright resolution:** new shared `scripts/playwright_resolve.cjs` (`PLAYWRIGHT_PATH` → `require("playwright")` → current working directory's `node_modules`) used by `pw_provision.cjs`, `pw_speedrun.cjs`, `pw_export_only.cjs`, `probe_states.cjs`; removed the hardcoded per-user Playwright fallback path.
- **New `scripts/setup_check.mjs`:** portable preflight checking Node ≥ 22.5, built-in `node:sqlite`, `ffmpeg`, `ffprobe`, Playwright package + Chromium binary, and registry presence; prints no secrets and exits 1 if anything required is missing.
- **`pw_provision.cjs`:** handles a missing `accounts.json` (fresh machine) with an actionable `set-shared-password` / `add` message instead of an ENOENT crash.
- **Share-ready copy:** synced code/docs to the external share folder **without** personal `accounts.db`/`accounts.json` (credentials stay only in the original skill dir).

### Verification evidence (2026-12-25, offline/synthetic only — no credits spent)

- `node --check` passes on all 10 scripts: `accounts.mjs`, `prep_audio.mjs`, `register_part.mjs`, `merge_transcripts.mjs`, `setup_check.mjs`, `playwright_resolve.cjs`, `probe_states.cjs`, `pw_provision.cjs`, `pw_speedrun.cjs`, `pw_export_only.cjs`.
- `setup_check.mjs` live run: Node v24.18.0 OK, `node:sqlite` OK, ffmpeg OK, ffprobe OK, Playwright resolved via cwd `node_modules`, Chromium binary OK → `SETUP OK`.
- Portability/secret scans: no hardcoded user-profile or local-machine paths remain in skill code/docs; share copy has no `accounts.db`/`accounts.json`, no registry emails/passwords, and passes `setup_check.mjs` there.
- Existing 61-check synthetic suite passes; 14 fresh-machine checks pass (empty registry auto-created by `accounts.mjs`, `pw_provision.cjs` gives the actionable missing-password message, Playwright resolution works via `PLAYWRIGHT_PATH` and cwd `node_modules`).
- Residual risk: no live ElevenLabs/Playwright browser run after v3.0.2 (path/loader/doc-only changes; loader tested for resolution + Chromium binary presence).

## v3.0.1 — 2026-12-25

Audit/hardening pass. No workflow or output-format change; verified v3.0.0 speedtest files and timings are untouched. Fixes confirmed logic/state bugs and removes sensitive examples from docs.

- **`merge_transcripts.mjs`:** validates manifest part objects, unique non-negative integer indexes, numeric contiguous non-overlapping `start`/`end` (rejects overlap/gap, checks `duration` consistency), JSON `segments` shape and segment/word bounds against each part's audio duration, merged overlap and manifest-duration ceiling, malformed SRT/VTT cue timestamps, per-part cue bounds, and SRT=VTT cue-count parity. Warns on mixed `language_code` (first code used). Final JSON/SRT/VTT writes are atomic (temp + rename).
- **`register_part.mjs`:** rewritten manifest update path with a lock file (stale-lock timeout 15 s) and atomic temp+rename write, so concurrent/overlapping part registrations cannot lose another part's `done` state or truncate the manifest. Added argument/index/lang validation.
- **`pw_speedrun.cjs`:** jobs are validated against the manifest before Chromium launches (unique tag/email/state/part/flac; job part exists; `flac` equals manifest `audio`; valid duration). Preflight requires credits ≥ `ceil(duration×9.5)+100`; completion via near-full balance drop uses `floor(duration×9.0)` (e.g. ≥7,515 for an 835 s part) instead of a fixed 800. A low-credits dialog within 5 s of click is treated as suspect/sticky: runner waits for a real drop and fails at 15 s if none arrives. New editor href must not be a pre-existing link; downloaded JSON/SRT/VTT export contents are validated. Each job closes its browser context in `try/finally`.
- **`pw_provision.cjs`:** safe tag regex; `verify` only accepts `https://*.elevenlabs.io/…` links; login gate/stuck flows now print `RESULT {ok:false,…}` and exit 1. Logs/errors/results redact URL query secrets (`safeUrl` = origin+pathname, `redactText` handles percent-encoding) so verification links/oobCodes/apiKeys never get echoed.
- **`probe_states.cjs`, `pw_export_only.cjs`:** safe tag validation; probe output uses origin+pathname URLs; context closed in `finally`; export-only rejects query-string/malformed editor hrefs and validates downloaded export files.
- **`accounts.mjs`:** SQLite `busy_timeout=5000`; atomic `accounts.json` mirror writes; `add` preserves an existing account's stored password unless `--password` is passed and keeps credits/state_tag/domain when flags are omitted; missing/negative numeric flag values rejected; `use` only updates `credits_last_known` when `--credits-after` is given (a pre-run balance no longer overwrites it).
- **`prep_audio.mjs`:** guards missing `--max-part-seconds`/`--out-dir` values; closes analysis fd in `finally`; removes master PCM when source is too short (<1 s); atomic manifest write.
- **Docs/privacy:** `SKILL.md` version → 3.0.1; threshold text aligned with code; real temp-mail addresses and editor ID replaced with placeholders/examples in `SKILL.md` / `CHANGELOG.md` / `references/`.

### Verification evidence (2026-12-25, offline/synthetic only — no credits spent)

- `node --check` passes on all 8 scripts (`accounts.mjs`, `prep_audio.mjs`, `register_part.mjs`, `merge_transcripts.mjs`, `probe_states.cjs`, `pw_provision.cjs`, `pw_speedrun.cjs`, `pw_export_only.cjs`).
- 61 synthetic checks in temp dirs pass: `prep_audio` 40 s clip split into 2 contiguous FLAC parts + existing-manifest refusal + missing-value refusal + <1 s cleanup; concurrent `register_part` on a 2-part synthetic manifest + part organization + no lock/tmp leftovers; `merge_transcripts` positive merge (timestamp shift, BOM-free SRT/VTT) plus rejection cases (manifest overlap/gap, malformed SRT cue, SRT≠VTT cue count, segment out of part bounds, missing `segments`) and mixed-language warning; Playwright CLI validation failures run before any browser launch (bad tags/phases/jobs/flac/manifest, non-elevenlabs verify link rejected without echoing it, bad href/state); `accounts.mjs` password preservation, omitted-flag field preservation, negative/missing value rejection, `use` before-only vs before+after credit semantics, mirror updates, and no password leakage in command output.
- Regression re-merge of the archived v3 speedtest outputs with the hardened `merge_transcripts.mjs` (read-only inputs → temp output) is byte-identical: JSON 1,517,076 B, SRT 97,357 B, VTT 100,561 B (matching SHA-256).
- Residual risk: no live ElevenLabs/Playwright run was done after these changes, to avoid burning credits. Behavior-affecting browser changes are validation/error-path hardening plus the sticky early-dialog guard and existing-link exclusion in `pw_speedrun.cjs`; run a small live smoke test before relying on a new speedrun.

## v3.0.0 — 2026-12-25

Speed upgrade after validating the full pipeline on the same 55:40 `Lucifer_S05E04` video under a 15-min target (result: **~3–4.5 min** with pre-provisioned accounts), plus SQLite account persistence for monthly reuse.

- **SQLite account registry:** `scripts/accounts.mjs` now uses Node's built-in `node:sqlite` → canonical `<skill>/accounts.db` (`meta`, `accounts`, `runs`, `temp_mail_inboxes`; WAL) and mirrors `accounts.json` for compatibility. New commands: `use` (logs a run + credits before/after + updated balance), `credits`, `sync` (idempotent JSON→SQLite import), `reuse` (monthly-reuse candidates sorted by remaining credits / last used); `add` accepts `--state-tag`, `--domain`, `--credits`, `--note`. Existing 14 accounts migrated; live post-run balances stored (a5 2,345; a6 2,334; a4 636; a7 2,326).
- **New Playwright helpers:** `scripts/pw_provision.cjs` (headless login/verify/finish onboarding, persistent profile + saved `_states/<tag>.json`, reads password from accounts.json), `scripts/probe_states.cjs` (parallel credit probe), `scripts/pw_speedrun.cjs` (parallel 4-part timed run with jobs JSON, completion detection, export, result JSON), `scripts/pw_export_only.cjs` (recover export for an already-transcribed part by editor href).
- **Export fixes:** `ensureExportMenu()` handles Radix Export-menu click race (a7 part4 timeout in timed run → recovery in 35.2 s); JSON download timeout 30 s; SRT download timeout 20 s + 4 retries; Generate-subtitles step tolerant when button absent.
- **New references:** `references/parallel-speedrun.md` (verified runbook, timings, validation checklist, lessons); `references/temp-mail-org-api.md` (temp-mail.org web2 API snippets, known-good domains, failed providers).
- **SKILL.md v3:** v3 fast path section, updated measured numbers, SQLite monthly-reuse workflow, gotchas (export race, SRT timeout, manifest/audio mismatch invalidates exports, one-time verification links, timing honesty).

### Verification evidence (2026-12-25, `transcript_speedtest\`)

- Fresh FLAC parts (835.072 / 836.285 / 831.502 / 837.204 s; 4 prep from scratch) re-transcribed with pre-provisioned accounts: a5 (acebote), a6 (miaak), a4 (obcma), a7 (new temp-mail.org `miaak.com` account; verify link pulled through `web2.temp-mail.org` API in BrowserOS page context).
- Timed runner: **178.56 s wall** (22:44:54 → 22:47:54 local; node-reported 178.6 s) — transcriptions 78.2 / 76.2 / 78.5 / 77.5 s; exports 79.3 / 81.0 / 79.6 s (a7 click timeout). Credits: 10,000→2,345 / 10,000→2,334 / 8,258→636 / 10,000→2,326 ≈ 9.167 credits/s.
- a7 export retry: **35.2 s** node time (JSON 7.0 s, subs gen 2.5 s, SRT 13.6 s, VTT 2.6 s) → final merged files 22:49:19 local (**~4 min 25 s** end-to-end from timed-run start).
- Final output: JSON 1,517,076 B / SRT 97,357 B / VTT 100,561 B (UTF-8 no BOM), 4/4 manifest parts done, 598 segments, 11,892 words, 799 SRT = 799 VTT cues, 0 overlaps/negative/out-of-range, last cue 3290.004 s (original v2.2: 3290.024 s); 98.8% avg word coverage vs original (only 18.2 s music cue and door-sound cue missed); tail silence confirmed by `ffmpeg silencedetect -35dB` (~54 s).
- Scripts verified: `node --check` on all new/updated scripts; `accounts.mjs sync/list/reuse/use/add` run live against migrated registry; `pw_provision.cjs verify` live (a7 → state saved, credits confirmed 10,000 by `probe_states.cjs`); `pw_speedrun.cjs` live (3/4+transcribe all 4); `pw_export_only.cjs` verified twice: `pw_export_a7.cjs` recovery live 35.2 s, then the shipped `scripts\pw_export_only.cjs` itself live **22.2 s** against a7 (`/app/speech-to-text/editor/<editorId>`) → JSON 323,380 B (+6.8 s), no Generate button (subtitles cached, +2.9 s), SRT 20,077 B (+2.5 s), VTT 20,741 B (+2.2 s) — byte sizes match the verified files.

## v2.2 — 2026-12-25

Long-video upgrade after live 55:40 `Lucifer_S05E04` (1.33 GB MKV, 5.1 EAC3 + AAC) run across 4 free accounts.

- **`prep_audio.mjs` fast default:** single ffmpeg decode → 16 kHz mono PCM, Node RMS/peak gain normalization (~-16 LUFS RMS, peak -1.5 dBFS), Node silence scan, sample-exact equal parts, short FLAC encodes. 55:40 video → 4 FLAC parts in **15.6 s**. Progress lines go to **stderr** so a guarded shell doesn't look stuck.
- **`--loudnorm` slow HQ path kept optional:** 2-pass EBU R128 on the same 5.1 EAC3 MKV ran **>10 min CPU without finishing pass 1** and was killed; use only for short clips when EBU R128 exactness matters.
- **Account registry v2.1 confirmed:** 4 accounts saved in `accounts.json` emails[]; new accounts use the shared password (user rule 2026-12-25); rotation works sequentially in the same browser profile.
- **SKILL.md updates:** completion signal for long parts = `You're low on credits` dialog (editor link appears early as placeholder); 3-run rotation batching under the 60 s `run` cap; temp-mail inbox must be refreshed at `/en/` not stale `/view/` URLs; `page.fill`/`click` require fresh refs; VTT retry may create `(1)` duplicate; trailing-gap QA with `ffmpeg -sseof -120 silencedetect`.
- **Live verification (2026-12-25):** `<Downloads>\Telegram Desktop\Lucifer_S05E04_1080p_10bit_BluRay_HEVC_Hindi_DDP_5_1_+_English_AAC.mkv` → `transcript\` folder: 4 parts (835.072 + 836.285 + 831.502 + 837.204 = 3340.064 s; FLAC total 57.7 MB), all `hin`, merged 593 segments, **801 SRT cues = 801 VTT cues**, 11,901 `words[]` tokens (5,953 real + 5,948 whitespace), last cue 3290.024 s, trailing audio silence 3285.62 → 3340.064 s (50.04 s gap explained), final JSON 1.45 MB / SRT 95.3 KB / VTT 98.4 KB. Timings: upload 4.4–4.7 s/part, transcribe ~88–100 s/part, ~7,600 credits/part (≈30.6k total across 4 accounts). Tabs from the run closed after completion (only user's YouTube tab left).

## v2.1 — 2026-12-25

Per user instruction (`[REDACTED]`): all new ElevenLabs accounts now use one **shared password** stored in `accounts.json` (`shared_password`), and every created email is appended to a deduplicated `emails[]` array so the same IDs can be reused when the 10,000-credit monthly limit resets.

- Added `accounts.json` (shared password + `emails[]` + `accounts[]` + spare `temp_mail_inboxes[]`).
- Added `scripts/accounts.mjs` (`list|add|set-shared-password`); updates registry without printing passwords.
- Updated SKILL.md Step 2 signup/save steps and gotchas to use the shared password + registry.

## v2 — 2026-12-25

Upgraded per user request: organize output in a `transcript\` folder next to the source, add Scribe-ready audio prep, speed up workflow, document BrowserOS neo features/limits, and add a future-upgrade protocol.

- **New `scripts/prep_audio.mjs`**: 2-pass loudnorm (-16 LUFS / TP -1.5), 16 kHz mono 16-bit FLAC; auto equal-split into ≤15 min sample-exact contiguous parts (boundary snaps to nearby silence ±4 s); writes `<basename>.manifest.json`; refuses to overwrite an existing manifest unless `--force`.
- **New `scripts/register_part.mjs`**: moves downloaded JSON/SRT/VTT into `transcript\parts\` with consistent names, validates contents, marks part done in manifest.
- **Upgraded `scripts/merge_transcripts.mjs`**: supports v2 `parts` manifest + `<transcriptDir>/<basename>` layout while keeping legacy `chunks`/`--out`; reports `trailingGapSec` and `endsNearAudioEnd` with trailing-silence guidance.
- **Output layout**: `<source dir>\transcript\{audio,parts}\` + final `<basename>.json/.srt/.vtt` + `<basename>.manifest.json`; re-runs safe for existing video folders.
- **SKILL.md v2**: measured credits/time baselines, batched browser flow, BrowserOS neo capability/limitation list, verified selectors, future-agent upgrade protocol requiring user permission.

### Verification evidence (2026-12-25)

- Audio prep on 39.851 s 54.83 MB 1080p60 MP4: output 0.71 MB FLAC (39.829 s, 637,270 samples), Node 10.4 s (shell wall 15.2 s).
- Split test (`--max-part-seconds 30`, temp `--out-dir`): 2 FLAC parts 17.364 s + 22.465 s, total 637,270 samples contiguous; synthetic 2-part merge: 4 segments, 28 SRT cues = 28 VTT cues, timestamps shifted correctly.
- Live ElevenLabs run on `<Videos>\CodeWithHarry_YoutubeVideo_AiMotionsSTYLE.mp4`: auto-detect `hin`, credits 9,831 → 9,466 = **365 credits** for 39.829 s (9.17/s ≈ 550/min); upload 4.5 s; transcribe click → done verified ≤29.5 s; downloads 52,785 B JSON / 2,567 B SRT / 2,631 B VTT (each 3.6–3.8 s); merge 0.18 s.
- Quality: 2 segments, 223 real tokens (+222 whitespace tokens = 445 `words[]`), 14 SRT cues = 14 VTT cues, last cue 36.72 s; audio trailing silence 36.66–39.83 s (3.17 s) explains gap; leading 2.66 s silence produced one bracketed `[अस्पष्ट बातचीत की आवाज़]` segment. Transcript coherent Hinglish/Hindi with English tech terms preserved.
- Final outputs: `<Videos>\transcript\CodeWithHarry_YoutubeVideo_AiMotionsSTYLE.{json,srt,vtt}`, audio in `transcript\audio\`, raws in `transcript\parts\`, manifest in `transcript\`.

## v1 — 2026-12-25

Initial skill created from live-verified flow: temp-mail.org + ElevenLabs free account rotation, browser upload/transcribe, JSON/SRT/VTT export, ffmpeg chunk split + merge script. Verified on 18.4 s Punjabi clip (169 credits, `pan`). Registered in vault.
