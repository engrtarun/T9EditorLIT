# Changelog — elevenlabs-free-transcribe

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
