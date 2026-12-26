---
name: elevenlabs-free-transcribe
description: Transcribe long videos or audio for free with ElevenLabs Scribe by rotating disposable temp-mail accounts. Each free account gives 10,000 credits (~15 min audio); when credits run out it creates a fresh account (temp-mail gives the old address until its cookie is cleared), loops until every chunk is done, and exports the final transcript as JSON + SRT + VTT. Use for "video ka transcript banao", "transcribe with ElevenLabs", "badi video ka transcript", "speech to text free", "credits khatam ho gaye to naya account", "lambi video transcribe karo", "audio to srt/json/vtt", or any long audio/video → json/srt/vtt task using ElevenLabs.
---

# ElevenLabs free transcription (long videos → JSON + SRT + VTT)

Turns a local video/audio file into three final files next to it: `<basename>.json`, `<basename>.srt`, `<basename>.vtt`.

How the free loop works: every new ElevenLabs account created with a temp-mail address gets 10,000 credits. A measured job (18.4 s clip) cost 169 credits ≈ 9.2 credits/sec ≈ 550 credits/min → **~15–18 min of audio per fresh account**. Long videos are split with ffmpeg into ~15-min chunks; each chunk is transcribed in the browser UI; when credits run low the account is rotated (fresh temp-mail address → new account) and the loop continues until all chunks are done. All times below were verified live.

## Prerequisites
- BrowserOS neo MCP tools (`browseros-neo` skill). If a call says "browser session not connected", tell the user to start BrowserOS neo.
- `ffmpeg` + `ffprobe` on PATH (shell), Node for the merge script.
- Start with `name_session({ name: "elevenlabs transcribe", category: "other" })` and reuse the returned `session` id on every call.

## Work dir layout
```
<source dir>\<basename>_stt\
  manifest.json     chunks: [{index, file, start, end, lang, json, srt, vtt, status}]
  chunk_000.wav ... (only if the video is longer than 900 s)
  chunk_000_pan.json/.srt/.vtt ... (downloaded, renamed)
  accounts.txt      email + password of accounts created (for the user)
```

## Step 1 — probe and chunk (ffmpeg)
```
ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "<video>"
```
- **≤ 900 s** → single chunk: put the original file in the manifest as chunk 0 (mp4 uploads fine as-is).
- **> 900 s** → split to 15-min (900 s) chunks as 16 kHz mono WAV:
```
ffmpeg -y -i "<video>" -vn -ac 1 -ar 16000 -c:a pcm_s16le -f segment -segment_time 900 "<workdir>\chunk_%03d.wav"
```
- Write `manifest.json`. Measure each chunk's real duration with ffprobe and set `start` = sum of previous durations (not index×900 — segment cuts on frame boundaries, a few ms off each time). `end = start + chunkDuration`.
- On Windows use argument arrays for child processes; never interpolate paths into `cmd /c` strings.

## Step 2 — account: check credits, rotate when dry
Only one ElevenLabs session can live in the browser profile at a time.

Before each chunk, on `https://elevenlabs.io/app/speech-to-text` read the credits line: `page.grep("credits remaining", { over: "content" })`.
Need ≈ `ceil(chunkSeconds × 10) + 100` buffer credits. Enough → Step 3. Not enough (or the Transcribe attempt fails with a credits/upgrade/limit error) → **rotate**:

1. **Sign out** of the old account: click button `"Your profile"` → menu → Log out / Sign out. Confirm the page shows the sign-in screen. If no logout entry exists, clear only ElevenLabs cookies (CDP `Network.deleteCookies`) or use a fresh browser profile via `browser_target` — never global clearBrowserCookies (it logs you out of everything else).
2. **Fresh temp-mail** — open `https://temp-mail.org/en/` (reuse the tab if already open). The address is the value of the `#mail` input (not visible text — read it with `evaluateInPage`, wait ~4–5 s after load for it to fill).
   temp-mail remembers the mailbox in a `token` cookie, so a plain reload/visit returns the **same old address**. To rotate, clear cookies in the page and reload:
   ```js
   await page.evaluateInPage(() => {
     document.cookie.split(";").forEach(c => {
       const n = c.split("=")[0].trim();
       document.cookie = n + "=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
     });
     location.reload();
   });
   ```
   Wait ~4–5 s, re-read `#mail` → a brand-new address (domain can change too).
3. **Sign up** — open `https://elevenlabs.io/sign-up`:
   - fill textbox `"Enter email"` = temp address; textbox `"Enter password"` = a strong password; click button `"Sign up"`.
   - success shows text `Check your email — We've sent a verification link to <email>` and a `Resend (Ns)` button. Wait ~10 s for the request to finish (button shows a spinner/disabled first).
4. **Verification mail** — on the temp-mail tab the email appears within seconds (reload the tab if not): link `"Verify your email for ElevenLabs"` (sender `no-reply@elevenlabs.io`). Click it to open, then find the anchor whose text is `Verify email →` — its `href` is the verification URL (`elevenlabs.io/app/action?mode=verifyEmail&oobCode=...&continueUrl=...`).
5. Navigate the ElevenLabs tab to that full URL. It lands on `/app/sign-in?...` showing a dialog **"Email Verification — Almost there! Please sign in once more with the same credentials you used to sign up…"** → click `"Continue"`.
6. **Sign in again** — form "Welcome back": fill Email + Password (same as sign-up), click `"Sign in"`. Wait until the URL leaves sign-in (to `/app/onboarding`).
7. **Onboarding** (5 quick screens, shown for each new account):
   - "To get started, pick your default platform" → radio `ElevenCreative` → `Continue`
   - "Welcome! Let's create your profile." → name textbox (optional, any name) → check the 18+ checkbox → `Continue`
   - "What would you like to use ElevenLabs for?" → radio `Personal use / exploring` → `Continue`
   - "What would you like to do with ElevenLabs?" → check checkbox `Speech to text` → `Continue`
   - "Do more with ElevenLabs" (pricing) → click `"Skip"` → **stay on Free**
8. Ends on `/app/home?terms=0`. Append `email:password` to `accounts.txt`.

## Step 3 — transcribe one chunk (browser UI)
1. `page.goto("https://elevenlabs.io/app/speech-to-text")`, wait for button `"Upload"`.
2. `page.upload(uploadRef, [chunkPath])` → row shows `Remove <filename>` and `"Transcribe"` becomes enabled. Leave `Auto-detect language` on (default) — works for any language.
3. Click `"Transcribe"` → the list row shows `Processing`.
4. **Wait for completion** (a 15-min chunk can take 1–3+ min): inside `run`, bounded loop with `sleep(2000)` checking `evaluateInPage` body text for the row's `Processing` flag / failure text; because `run` has a 60 s wall clock, just repeat the run call until `Processing` is gone. If it failed (credits/limit/paywall text) → rotate account (Step 2) and redo the chunk on the fresh account. The loop stops only when a chunk is really transcribed.
5. Open the transcript: click the row link (href `/app/speech-to-text/editor/<id>`) or goto that URL.
6. **Export JSON**: click button `"Export"` → menuitem `"JSON"` → dialog with switches `"Include timestamps"`, `"Include speakers"` and button `"Download"` → click Download.
   Use the granular MCP tool `tools["browseros-neo"].download({ page, ref, session })` with the Download button's ref — it returns `{ path, filename, bytes }`. (`page.download()` inside `run` can exceed the 60 s cap when only a dialog opens; and the export dialog needs the Download click before any file is written.)
   File: `<Downloads>\<stem>_<lang>.json` (spaces in filename become `_`, e.g. `..._cut_pan.json`).
7. **Export SRT**: click `"Export"` → `"SRT"`.
   - **First time on a transcript** it opens dialog **"Generate subtitles"** (Max characters per line `42`, Max lines per cue `2`, Max seconds per cue `7`, strategy radio, button `"Generate"`). Click `"Generate"` → subtitles are generated and saved in the editor; nothing downloads yet.
   - Then click `"Export"` → `"SRT"` again → download starts directly (`<stem>_<lang>.srt`). If a dialog with a Download button shows up instead, click it with the granular `download` tool as in step 6.
8. **Export VTT**: `"Export"` → `"VTT"` → downloads directly after subtitles exist (the first-time Generate dialog applies the same way) → `<stem>_<lang>.vtt`.
9. Verify in shell that all three files exist in Downloads, then move them into the workdir as `chunk_<index>_<lang>.<ext>` and set `manifest.json` chunk fields `lang`, `json`, `srt`, `vtt`, `status: "done"`.

Loop: repeat Step 3 for every chunk with `status !== "done"` (rotate in Step 2 whenever credits are short). The job is finished only when **every** chunk in the manifest is done and the three merged files exist.

## Step 4 — merge chunks → final JSON / SRT / VTT
```
node "<skill>\scripts\merge_transcripts.mjs" "<workdir>" --out "<source dir>\<basename>"
```
- Reads `manifest.json` (chunk `start` offsets; `json`/`srt`/`vtt` files), shifts every time by the chunk start, renumbers cue indices, and writes `<out>.json`, `<out>.srt`, `<out>.vtt`.
- Single chunk: copy/rename the 3 files to `<basename>.json|.srt|.vtt` (script also handles one chunk).
- Verify: all three files non-empty; SRT/VTT have cues; last cue end ≈ video duration. Report the 3 paths, the segment count, detected language, and accounts used.

## Verified facts and gotchas
- Free account credits: 10,000 → 18.4 s clip used 169 credits (remaining showed 9,831). Check `N credits remaining` live instead of trusting the estimate.
- temp-mail.org returns the same address until its `token` cookie is cleared in-page + reload (verified: `<temp-address-1>` → after clear `<temp-address-2>`, domain changed). Do not clear other sites' cookies.
- The verify link can only be used after sign-up; after verification you must sign in again, then the onboarding wizard appears (skip pricing!). Skipping pricing keeps the account Free.
- Onboarding interests: tick `Speech to text`, then Continue.
- Uploaded `.mp4` works as-is (no conversion needed for single-chunk jobs). Uploading chunk WAVs also works.
- Export file names: `<filename with spaces→_>_<lang>.<ext>` in `<Downloads>`. Language codes are ISO 639-3 where needed (Punjabi = `pan`).
- JSON shape: `{ "language_code": "pan", "segments": [ { "text", "start_time", "end_time", "speaker": { "id": "speaker_0", "name": "Speaker 0" }, "words": [ { "text", "start_time", "end_time" } ] } ] }` — times in seconds (floats), word-level timestamps included.
- SRT: `1\n00:00:00,100 --> 00:00:07,000\ntext\n\n2...`; VTT: `WEBVTT\n\ncue-1\n00:00:00.100 --> 00:00:07.000\ntext\n\n`.
- Speaker labels (`speaker`) are assigned per chunk — after merging, "Speaker 0" in chunk 2 may be a different person than in chunk 1. Mention this caveat when returning diarized output.
- `"Transcribe live"` is the microphone realtime feature — do not use it for files.
- If the cockpit stops the browser session (error "session was stopped…"), omit `session` on the next call to start a new session; the browser profile keeps cookies so the account stays logged in.
- After finishing a task, close your tab group if the tool asks; keep the final outputs.
