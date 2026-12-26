# Changelog — elevenlabs-free-transcribe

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
