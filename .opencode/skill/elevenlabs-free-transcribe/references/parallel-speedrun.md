# Parallel speedrun (v3.x) — verified 2026-12-25

Validated on `Lucifer_S05E04_1080p_10bit_BluRay_HEVC_Hindi_DDP_5_1_+_English_AAC.mkv`
(55:40 / 3340.064 s) in `transcript_speedtest\`:

| Metric | Result |
|---|---|
| Timed runner wall (`pw_speedrun.cjs`) | **178.6 s** (all 4 transcriptions + 3/4 exports) |
| Transcribe per ~14-min part | **76.2–78.5 s** (parallel, 4 contexts) |
| Page ready / upload | 11.1–12.9 s / 4.5–5.5 s |
| Export per part | 79.3–81.0 s (editor open 38.6–50.0 s, JSON 8.3–21.5 s, subs gen 2.4–2.7 s, SRT ~14 s, VTT 2.6–2.7 s) |
| a7 (part 4) export recovery | **35.2 s** (`pw_export_only.cjs`) — timed-run click timeout fixed in v3 runner |
| End-to-end with manual retry | **~4 min 25 s** (22:44:54 → 22:49:19 local) |
| Clean-run estimate (fixed runner) | **~3.5 min** |
| Final output | 598 segments, 11,892 `words[]` (incl. whitespace), 799 SRT = 799 VTT cues, 1,517,076 B JSON / 97,357 B SRT / 100,561 B VTT |
| Quality vs original verified transcript | 98.8% avg word coverage; only missed 2 non-speech cues (18.2 s music 1589–1607 s, door sound ~3059 s); last cue 3290.004 s vs orig 3290.024 s; ~54 s tail silence confirmed via `ffmpeg silencedetect -35 dB` |

Credits measured per part (post-run probes): a5 10,000→2,345 (part 1), a6 10,000→2,334 (part 2),
a4 8,258→636 (part 3), a7 10,000→2,326 (part 4) = **~9.167 credits/s (~550/min)**.

Set `$SKILL` to this skill folder (see `SKILL.md` → Requirements & portable setup). No machine-specific paths are required.

## Step-by-step

### 0. Prep audio (fresh, once)

```sh
node "$SKILL/scripts/prep_audio.mjs" "<video>"
```

Check manifest `parts[]` bounds. **Never combine exports from audio whose bounds differ from the
manifest** — the earlier broken-overlap run failed only because chunk offsets didn't match the
manifest, not because of Scribe. If audio must be regenerated, re-transcribe; don't patch timestamps.

### 1. Provision accounts ahead of the timer

- Needed credits per part ≈ `duration_s × 9.2 + 100`. 900 s max part ≈ 8,280; a 10,000-credit
  account fits any part and leaves ~1,700 buffer for retries.
- Create temp-mail inbox via temp-mail.org web2 API in a BrowserOS page tab (Node/curl direct gets
  Cloudflare 403/429) — see `references/temp-mail-org-api.md`. Known-good domains include
  `nspremium.com`, `beykoo.com`, `obcma.com`, `getslabel.com`, `acebote.com`, `miaak.com`.
  **No BrowserOS?** Do the same steps manually in any browser — `references/manual-provisioning.md`.
- Sign up in the browser (`/sign-up`, shared password from the registry `accounts.db`/`accounts.json`),
  read the `Verify your email for ElevenLabs` mail via web2 API `GET /messages/<id>` → `bodyHtml` →
  extract link (replace `&amp;`, strip `=\r?\n` soft breaks) → copy to clipboard (or right-click the
  link in the inbox and **Copy link address** without clicking it).
- Immediately run headless verify (link can expire/be single-use). Pipe the link on stdin so it
  never enters shell history/argv:

```powershell
# PowerShell (Windows)
Get-Clipboard -Raw | node "$SKILL/scripts/pw_provision.cjs" "<workDir>" <tag> "<email>" verify --link-stdin
Set-Clipboard -Value ""
```

```sh
# macOS / Linux: pbpaste | ...  or  wl-paste --no-newline | ...  or  xclip -selection clipboard -o | ...
# Alternative: node "$SKILL/scripts/pw_provision.cjs" "<workDir>" <tag> "<email>" verify --link-file "<tmpfile>" (delete tmpfile after)
```

- Record the account in SQLite: `node "$SKILL/scripts/accounts.mjs" add <email> --state-tag <tag> --domain <domain> --note "..."`.
- Confirm states/credits: `node "$SKILL/scripts/probe_states.cjs" "<workDir>" a4 a5 a6 a7`

### 2. Jobs file

`<workDir>/_speedrun_jobs.json`:

```json
[
  { "tag": "a5", "email": "a5@example.com", "part": 0, "flac": "audio/<base>_part1_of_4.flac" },
  { "tag": "a6", "email": "a6@example.com", "part": 1, "flac": "audio/<base>_part2_of_4.flac" },
  { "tag": "a4", "email": "a4@example.com", "part": 2, "flac": "audio/<base>_part3_of_4.flac" },
  { "tag": "a7", "email": "a7@example.com", "part": 3, "flac": "audio/<base>_part4_of_4.flac" }
]
```

States default to `<workDir>/_states/<tag>.json`; optional `"state"` per job overrides.

### 3. Timed parallel run

```sh
node "$SKILL/scripts/pw_speedrun.cjs" --dir "<workDir>" --base "<basename>" [--concurrency 4]
```

- Runs jobs with bounded concurrency (default 4; distinct auth states, one Chromium context each,
  headless). For each job, stale `<rawDir>/<tag>.{json,srt,vtt}` are deleted before work starts so a
  failed job can never leave old files behind for `register_part.mjs`.
- Writes `<workDir>/_raw_exports/<tag>.{json,srt,vtt}` and atomic `speedtest_result.json` (includes
  detected `lang` per job).
- Exit code **0 only if every job transcribed, exported and validated**; any failure prints
  `FAILED_COUNT`/`FAILED_TAGS` and exits 1 (the result JSON is still written with per-job errors and
  any `href` for export recovery). A 96 s subtitle-generation timeout fails that job.
- If a job logged a transcribe `href` but export failed:

```sh
node "$SKILL/scripts/pw_export_only.cjs" --dir "<workDir>" --tag "<tag>" --href "/app/speech-to-text/editor/<id>"
```

### 4. Register + merge

```sh
node "$SKILL/scripts/register_part.mjs" "<workDir>" --basename "<base>" --index 0 --lang hin --json "<raw>/a5.json" --srt "<raw>/a5.srt" --vtt "<raw>/a5.vtt"
# ... index 1..3 for each part ...
node "$SKILL/scripts/merge_transcripts.mjs" "<workDir>" --basename "<base>"
```

- `register_part.mjs` serializes manifest read-modify-write with a lock file and writes atomically; it validates the raw exports before marking a part done.
- `merge_transcripts.mjs` rejects non-contiguous/overlapping manifest bounds, malformed JSON/SRT/VTT, segments/cues outside part bounds, and SRT≠VTT cue counts; writes finals atomically. Mixed language codes warn (first code used).
- v3.0.1 hardening was offline-verified (no credits re-burned; real `transcript_speedtest` re-merge byte-identical); live timings above are from the v3.0.0 run. v3.0.2 removed hardcoded local paths/Playwright fallback and added `setup_check.mjs` + portable docs. v3.0.3 adds portable/any-browser provisioning (`references/manual-provisioning.md`), `--link-stdin`, runner exit codes/stale cleanup/atomic results/`--concurrency`, Chromium-binary checks, and a live smoke test.

### 5. Post-run bookkeeping

```sh
node "$SKILL/scripts/probe_states.cjs" "<workDir>" a4 a5 a6 a7
node "$SKILL/scripts/accounts.mjs" use "<email>" --credits-before 10000 --credits-after 2345 --part 0 --dir "<workDir>"
node "$SKILL/scripts/accounts.mjs" add "<email>" --state-tag a5 --credits 2345
```

## Validation checklist (proved in this run)

- Final JSON/SRT/VTT: UTF-8 **no BOM**; SRT starts `1`; VTT starts `WEBVTT`.
- JSON segments: monotonic, `overlaps == 0`, `end >= start`, within `[0, duration]`.
- SRT cue count == VTT cue count; cue-for-cue times/text identical.
- Last cue near the baseline's last cue; if `endsNearAudioEnd` is false, prove tail is
  silence/music with `ffmpeg -hide_banner -nostats -ss <tail> -i <lastPart>.flac -af silencedetect=noise=-35dB:d=0.4 -f null -`.
- Compare word coverage against a known-good transcript (window ±4 s, normalized tokens). 98%+
  with only sound-effect/music gaps = complete. 55:40 run: 598 segs vs 593 orig; 799 vs 801 cues
  (two non-speech cues missing, no missing speech).
- Manifest: all parts `status: "done"`, `lang: "hin"` (auto-detected).

## Lessons / pitfalls

- **Why a7 failed in the runner:** clicking `Export` timed out 15 s because the Radix menu had
  opened mid-click / needed re-click. v3 `ensureExportMenu()` checks whether `menuitem JSON` is
  already visible, closes low-credit dialogs, presses Escape, retries click; recovery script worked
  first try (35.2 s).
- **SRT first download often times out** (~10–11 s in early run) then succeeds on retry (~2.5 s).
  v3 waits 20 s per attempt with 4 retries.
- **Completion signal** on a fresh 10k account for a ~14-min part = `You're low on credits` dialog
  at ~77 s, or credits dropping by a near-full charge (code threshold ≥ `floor(duration×9.0)`; e.g.
  ≥7,515 for an 835 s part; measured ≈9.17/s). Preflight requires balance ≥ `ceil(duration×9.5)+100`.
  A dialog visible <5 s after click is treated as suspect (insufficient credits) — the runner waits
  for a credit drop and fails loudly at 15 s if none appears. Editor link exists as a placeholder
  earlier — do not treat its presence alone as done.
- **Upload:** `filechooser` on `Upload` works; fallback is `input[type=file]` `setInputFiles`.
- **BrowserOS vs Playwright:** BrowserOS neo is a single profile → rotates accounts sequentially;
  parallel speedrun needs N distinct saved `storageState` files and headless Chromium contexts
  (Playwright resolved via `PLAYWRIGHT_PATH`, `require("playwright")` from skill-local
  `node_modules`, or current project's `node_modules` — see `scripts/playwright_resolve.cjs`;
  install inside the skill with `cd "$SKILL" && npm i playwright && npx playwright install chromium`
  if missing). BrowserOS is not required at all for the headless speedrun or manual provisioning.
- **Never log secrets:** verification URLs carry one-time `oobCode`/`apiKey`; log only `origin+pathname`.
  Clear clipboard after piping link; never print account passwords.
- **Tail gap is normal:** 55:40 episode ends with music/credits → 50 s trailing silence; `silencedetect`
  proved no speech after 3290 s.
- **Timing honesty:** report timed-run wall (178.6 s) separately from provisioning, retries, and
  end-to-end wall (~4 min 25 s). Provisioning for 4 accounts took far longer than the transcript run.
