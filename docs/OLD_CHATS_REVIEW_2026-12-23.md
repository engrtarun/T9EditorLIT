# Purani Chats Ka Nichod — T9 Editor LIT (Nov 2026)

> **Kab check kiya:** 2026-12-23
> **Source:** `C:\Users\pocot\Downloads\T9 Editor LIT OLD CHATS\` ke 5 JSON exports.
> **Rule:** Yahan jo "aaj dikha" likha hai wo repo/installed app se verify kiya gaya hai; purani chat ka dawa apne aap me proof nahi hai.
> **Secrets:** Koi API key yahan copy nahi ki gayi hai.
> **Follow-up:** Isi din ke session export (`old-t9-editor-chat-files.json`) me
> aage ke fixes aur rule/skill ka kaam hua — final status §6 me hai.

---

## 1. Ek line me

Purani 5 chats me se **do ne asli code/feature diya** (API usage gauge + 52-case edge playbook),
**ek ne idea diya jo baad me ban gaya** (ElevenLabs Scribe + Groq + Gemini accuracy mode),
**ek ne doc complete kiya** (Part 2, cases 41–52), aur **ek sirf ek MP3 convert karta tha**.
Repo aaj us se aage badh chuka hai: cases 11–40 implement ho chuke hain, par Part 2 ke
P0/P1 items me se kai abhi bhi khule hain.

---

## 2. Paanch chats — kya hua, kya nahi

### A. `api-usage-and-rate-limits.json` (Nov 1–3, 397 msgs)

**Kya kiya:**

- Live measure kiya: Groq response headers deta hai (`x-ratelimit-limit-requests`,
  `limit-tokens`, remaining, reset); Gemini quota headers nahi deta, sirf `usageMetadata`
  aur AI Studio me limits dikhti hain.
- Go daemon me API usage recorder + key CRUD + hot swap banaya:
  `go/internal/cloud/usage.go`, `go/internal/config/keysfile.go`,
  `go/internal/api/keys.go`, `go/internal/api/usage.go`.
- Frontend: `ApiUsageGauge.svelte`, `UsageDialog.svelte`, `UsageChip.svelte`,
  `usage-store.svelte.ts`, `usage-format.ts`; gauge ring 168px → **112px**;
  editor tool row me legend (`Keep ...`) ke bagal me **22px mini quota chip**.
- Keys UI se save karne par `.env` nahi chheda jata — overlay
  `%LOCALAPPDATA%\Programs\T9EditorLIT\keys.local.env` likha jata hai; keys
  response me masked aati hain.
- Nov 2 ko commit `e311d4d` push + CI deploy — **mode: live**, build `ci-e311d4d`
  (baad me app updated, aaj installed build `ci-7addd32`, Dec 1 2026).

**Aaj repo me:** `ApiUsageGauge.svelte` me `h-[112px]`, `WaveTimeline.svelte` me
`<UsageChip />`, `GET /v1/usage` + `GET/PUT/DELETE /v1/keys...` routes maujood hain.
`usage.go` limits ko **response headers se** padhta hai (hardcoded nahi), isliye
provider limit badalne par gauge khud adjust hota hai.

**Nahi/still true:** Gemini ke liye live limit % abhi bhi "—" dikhta hai (API headers
nahi deta). Actual provider limits waqt ke saath badalte hain — Dec 2026 docs
Groq ke liye alag numbers dikha rahe hain (neeche §4).

### B. `api-resarch-bugs.json` (Nov 11, 35 msgs)

**Kya kiya:**

- `InShot_20261111_195238486.mp4` (5.3 GB, 49:50, 1080p VFR 29.998 fps,
  yuvj420p, 14 Mbps) ka live analysis: 6 MB opus audio copy, silencedetect,
  ebur128/astats, Groq free transcript.
- Findings: 274 silence periods, 46 bade dead zones, 52.9% speech,
  −21.4 LUFS, true peak −0.2 dBFS, 354 segments / 4,999 words,
  350/354 Devanagari, hallucination zones, 5× retake cluster (544–558 s).
- `docs/EDGE_CASES_40.md` banaya: Section 0 live evidence, 5 principles,
  cases 1–30 general, 31–40 InShot-type. **Analysis only, koi app code nahi.**

**Aaj repo me:** file tracked hai, ab **3,074 lines / 62 cases** ki hai; baad ke
agents ne cases 11–40 ke liye code bhi likha (Part 3 + Part 4).

### C. `free-transcript-tools-with-gemini.json` (Nov 11, 59 msgs, Plan mode)

**Kya kiya:**

- Current stack samjha: Groq Whisper large-v3 primary, Groq gpt-oss-120b autocorrect,
  Gemini 2.5 Flash sirf flags, local VAD.
- 3-phase idea: fallback chain (Groq → Deepgram/Gladia → ElevenLabs Scribe → AssemblyAI),
  **Best-of-2** (Groq + Scribe parallel + Gemini merge), confidence-based routing.
- Live ElevenLabs test (user key screenshot se): 2-min clip → HTTP 200, credits
  2,468 → 2,601 = **133 credits / 2 min (~66.5/min)**; Hinglish quality Whisper se
  kaafi behtar; word timestamps + logprob; `hin` 97%.
- Multi-account 11labs jugaad ko **ToS/ban risk** bataya; multi-provider rotation
  ya Groq + Scribe low-confidence suggested.
- **Koi implementation nahi hui** (Plan mode). Exposed ElevenLabs key rotate karne
  ko kaha gaya; temp `key.txt` delete kiya gaya.

**Aaj repo me (baad me bana):** `go/internal/cloud/eleven.go` (ElevenLabs primary
transcriber, account pool), `keypool.go`, `merge.go` (per-chunk Groq + Scribe readings
→ Gemini reconciliation, default `accuracy` mode), tests `eleven_test.go`,
`keypool_test.go`, `merge_test.go`. Installed `keys.local.env` me ElevenLabs key
configured hai (`eleven.pool.json` bhi hai). **Par:**

- Review ke waqt app ka default model `scribe_v1` tha (`ELEx...` env se override hota
  hai). Dec 2026 docs ke mutabik `scribe_v1` deprecated/outclassed hai; latest
  `scribe_v3` (Scribe v2 bhi) available hai. **Follow-up:** `cee74fa` me default
  `scribe_v3` ho gaya (§6).
- `docs/TODO.md` §7: review ke waqt ElevenLabs STT ka in-app-browser
  upload/record/export flow user ne broken report kiya tha, **open** tha.
  **Follow-up:** launcher/browser-open flow fix + evidence `cee74fa`/`73083e8`
  me aa gaya; real upload/transcribe/export working key ke bina pending hai (§6).

### D. `edge-case-40-md-me-suggestions-add-karna.json` (Nov 11–12, 28 msgs)

**Kya kiya:**

- `docs/EDGE_CASES_40.md` me **Part 2 — MiMO V2.6 Addendum** append kiya (original
  40 cases untouched): M0–M7, review table, **B1–B12** bugs, hybrid verification
  matrix, Groq+Scribe+Gemini ensemble design, **cases 41–52**, HLD + P0/P1/P2 build
  order.
- Chat ke end me file git me **untracked** thi aur commit/start P0 ka jawab nahi mila.

**Aaj repo me:** Part 2 maujood hai; file tracked hai (later commits se).
Part 2 ke P0/P1/P2 me se kai cheezein abhi bhi khuli hain (neeche §3).

### E. `premixed-ko-short4enhanceaudio-mp3-karna.json` (Nov 13, 7 msgs)

- `C:\Users\pocot\Downloads\premixed` (extensionless, pehle se MP3, 4:43, 48 kHz
  stereo 128 kbps) ko lossless `ffmpeg -c:a copy` se
  `C:\Users\pocot\Downloads\short4enhanceAudio.mp3` (4.33 MB) banaya.
- `premixed (1)` (285 MB asli WAV, 24:46) aur `premixed.mp3` (288 MB, asli WAV,
  25:00) ko chhoda gaya tha (baad me convert karna ho to WAV→MP3 me `-c:a copy`
  nahi chalega, proper encode chahiye).
- **Aaj:** `short4enhanceAudio.mp3` Downloads/Desktop/Music me nahi mila —
  lagta hai move/rename/delete ho gayi. Kaam us waqt ho gaya tha, par output
  ab us path par nahi hai.

---

## 3. Aaj repo me kya sach me maujood hai (verified 2026-12-23)

| Cheez                               | Aaj status                                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Installed app                       | `ci-cee74fa` (installed 2026-12-23 15:57Z), daemon `go-0f796a3470e1a848`, mode `live` (`%LOCALAPPDATA%\Programs\T9EditorLIT\build.json`)                |
| Working tree                        | latest commit `b29ba9c` on `main` (do unrelated modified Rust files chhod kar)                                                                          |
| API usage gauge/keys                | Done + shipped; files/routes present; usage panel me Groq Dec 2026 table + ElevenLabs Refresh quotas button (`cee74fa`)                                 |
| `docs/EDGE_CASES_40.md`             | Tracked, 3074 lines, 62 cases, Part 1 + Part 2 + Part 3 + Part 4                                                                                        |
| Cases 11–20                         | Part 3 — implemented (per-language badge, translate, language pin, fonts/dir, music verdict, adaptive threshold, protect pin, etc.)                     |
| Cases 21–40                         | Part 4 — implemented (gap tiers, crosstalk, tags, loop collapse, retakes, remux gate, bloat/VFR/color report, lexicon, shape strip, etc.)               |
| ElevenLabs + Groq + Gemini ensemble | Code present (`accuracy` default), key pool present                                                                                                     |
| ElevenLabs default model            | `scribe_v3` (fixed in `cee74fa`; `ELEVENLABS_STT_MODEL` se override hota hai)                                                                           |
| TODO §7 browser ElevenLabs flow     | Launcher/browser-open flow fixed + verified on installed app (`cee74fa`, evidence `73083e8`); real upload/transcribe/export working key ke bina blocked |

**Implement hone ke bawajood honest gaps (docs me likhe):**

- Proxy transcode nahi (rang metadata detect hota hai, preview colour shift nahi rukta).
- Watermark/overlay sirf measure/advice, filmstrip mask/crop wired nahi.
- A/V offset sirf measure/display, export me apply nahi.
- Remux nayi copy banata hai; use source banana manual hai.
- Annotation fields (`crosstalk`, `needsConfirm`, `repeatCount`, `lexiconHits`)
  SQLite me persist nahi hote; reopen par sirf tags re-derive hote hain.
- Audio-only ke liye dedicated grey card nahi.
- Medium gaps ka `includeMedium` code me hai par UI toggle nahi.
- LUFS/ebur128/afftdn/loudnorm, local ONNX VAD, tail padding, transcript table ke
  naye columns (Rust schema) — Part 3 ke honest gaps.

**Part 2 (MiMO) ke abhi bhi khule items (verify kiya, code me nahi mile):**

- **B1 / Case 43 span-map:** `ChunkRequest` me sirf scalar `offset_secs` hai; concat
  speech spans ke liye multi-span map nahi. (Case 1 ka speech-span packing bhi nahi.)
- **B3 / Case 49 word-gate:** `vad.go` me sirf `BacksSegment` hai; word-level
  `BacksWord` gate abhi bhi nahi — 0–14.1 s wale hallucinated segment ka word-level
  check nahi hota.
- **B5 / Case 50 prompt hygiene:** `server.go` me `transcriptTail(merged, 300)`
  seedha raw tail leta hai; repeated/low-confidence lines sanitize nahi hoti.
- **B6 / Case 45 cache key:** audio-hash + model + language + prompt-version wala
  cache abhi nahi hai (`sha256` cache key code nahi mila).
- **B7 / 2-of-3 hallucination detector:** `cloud.go` ka filter abhi bhi
  `no_speech_prob > 0.6 && avg_logprob <= -1.0` (AND) hai; 30-second repetition /
  silence-overlap window detector nahi. (`postpass.CollapseLoops` baad me repeat
  loops collapse karta hai, par upstream filter strengthen nahi hua.)
- **PII redaction (Case 48):** code me PII redaction nahi mila; Gemini/Groq ko
  raw transcript text ja sakta hai. (ElevenLabs API me `entity_redaction` feature
  exist karta hai, par app ne use nahi kiya.)
- **P0/P1/P2 me se:** medium-gap UI toggle (partial), smart render decision,
  estimate card pipeline pricing, elst/offset cross-check, atomic render sweep —
  abhi open/partial.

---

## 4. Provider limits — Dec 2026 me kya badla (official docs)

> Sources (fetched 2026-12-23):
>
> - Groq rate limits: https://console.groq.com/docs/rate-limits
> - Gemini rate limits: https://ai.google.dev/gemini-api/docs/rate-limits
> - ElevenLabs models: https://elevenlabs.io/docs/models
> - ElevenLabs STT docs: https://elevenlabs.io/docs/overview/capabilities/speech-to-text
> - ElevenLabs pricing: https://elevenlabs.io/pricing/api
> - ElevenLabs STT endpoint: https://elevenlabs.io/docs/api-reference/speech-to-text/convert

- **Groq (docs table, default/Free tab):** `whisper-large-v3` / `whisper-large-v3-turbo`
  → 10 RPM, 100 RPD, 1.8K audio-sec/hour, 7.2K audio-sec/day;
  `openai/gpt-oss-120b` → 10 RPM, 100 RPD, 8K TPM, 200K TPD. Ye Nov 1 ke live headers
  (1000 RPD, 8K TPM) se alag hain — limits badalte rehte hain; gauge headers padhta hai.
  Groq headers (`x-ratelimit-*`) abhi bhi documented hain.
- **Gemini:** limits AI Studio / account tier par depend karti hain; docs me view-limit
  link AI Studio par hai, API response headers me quota expose hone ka zikr nahi.
  Naya `gemini-transcribe-1` model bhi docs me hai (free tier: 30 RPM / 100K TPM /
  300 RPD) — optional experiment, abhi app Gemini ko merge/correct ke liye use karta hai.
- **ElevenLabs Free plan:** pricing page ke FAQ ke mutabik free me **4.5 hours Scribe
  batch** (2.5 hours realtime) included hai. Ye Nov ke measured ~2.5–3 ghante (10k credits
  @ ~66.5 credits/min) se behtar dikhta hai. Scribe v3/v2 batch list price $0.20/hour;
  **silence bhi bill hoti hai** — audio-first + dead-zone skip isliye paise/credit bachata hai.
- **ElevenLabs models:** `scribe_v3` latest (27% fewer word errors than v2, 90+ languages,
  word-level timestamps, secondary language codes, keyterms); `scribe_v2` bhi hai;
  `scribe_v1` deprecated/outclassed list me hai. Review ke waqt app default `scribe_v1`
  tha; follow-up `cee74fa` me default `scribe_v3` ho gaya (real accuracy/cost test
  working key ke bina pending hai). API endpoint `POST /v1/speech-to-text` multipart `file` + `model_id`
  abhi bhi wahi hai; response me words ke saath `logprob`, `start`, `end` milte hain.
- **ElevenLabs ToS:** 4–5 free accounts ka pool banana old chat ne risk bataya tha;
  docs me iska koi safe endorsement nahi mila. Ek account + multi-provider fallback
  ya paid starter ($1 first month / $6) zyada safe route hai.

---

## 5. Ab sach me zaroori kya hai (priority order)

1. **Security first:** agar Nov 11 ke screenshot wali ElevenLabs key rotate nahi hui
   hai to abhi rotate karo; keys sirf app ke overlay/`.env` me rakho, chat me kabhi paste
   na karo. (Is doc me koi key value nahi hai. Note: 2026-12-23 session export me bhi
   ek key-like string ek shell command me logged hai — value copy nahi ki gayi; agar wo
   real hai to use bhi rotate karo.)
2. **ElevenLabs model upgrade** — **done (default):** `scribe_v3` default ho gaya
   (`cee74fa`). Real Hinglish accuracy/cost comparison working key ke bina pending hai
   (current key provider ne disable kiya hai; `ELEVENLABS_STT_MODEL` se override hota hai).
   Free plan ka current 4.5h Scribe batch docs ke hisaab se kaafi hai; silence skip
   already cost bachata hai.
3. **Part 2 ke P0 correctness fixes** (sab free, Zero-RAM, no new provider):
   - **B3 word-level gate** (silence par baithe hallucinated words drop) — live proof
     uthi hui problem hai.
   - **B5 prompt tail hygiene** (repeat/low-confidence lines prompt me na jayein, warna
     30-sec loops wapas aate hain).
   - **B7 2-of-3 hallucination filter** (confidence + VAD + 30s repetition/silence window).
   - **B6 audio-hash cache key**, **B1 span-map** (jab speech-span packing karo),
     **B8 medium-gap UI toggle**.
4. **Persist karo:** annotation fields (`crosstalk`, `needsConfirm`, `repeatCount`,
   `lexiconHits`) SQLite me; `includeMedium` UI toggle; A/V offset apply; proxy colour
   metadata fix — jo P6/M6 gaps me listed hain.
5. **TODO §7:** launcher/browser-open flow fix + installed-build evidence ho gaya
   (`cee74fa`, `73083e8`). Baaki: working ElevenLabs key ke saath real upload →
   transcribe → export aur blob-download handoff verify karna (current key disabled hai).
6. **PII redaction before cloud text passes** (Gemini/Groq autocorrect/merge) — privacy
   case 48.
7. **Premixed MP3:** user ne 2026-12-23 ko kaha — **is kaam ki ab zarurat nahi.**
8. **API usage gauge:** Usage panel me Groq ka Dec 2026 official table + ElevenLabs
   `Refresh quotas` probe button add ho gaya (`cee74fa`). Groq live headers auto update;
   ElevenLabs/Gemini manual probe/console hi source hain (Gemini "—" by design, fake 0%
   nahi).

---

## 6. Follow-up (2026-12-23 shaam) — kya ship hua, kya open hai

**Source:** `C:\Users\pocot\Downloads\old-t9-editor-chat-files.json` (opencode session
export, 2026-12-23). Ye wahi review session hai jisne ye doc banaya; usme aage ke fixes
aur GitHub Issues rule bhi kiye gaye.

**Commits (main):**

- `cee74fa` — `scribe_v3` default, honest usage quotas (Groq Dec 2026 table +
  ElevenLabs Refresh quotas), pre-mount browser show deferral (mistake ledger M-004).
- `73083e8` — `docs/TODO.md` §7 me installed-app evidence (build `ci-cee74fa`).
- `b29ba9c` — mandatory GitHub Issues rule (`AGENTS.md` §17, "no issue, no work"),
  issue forms, `docs/GITHUB_ISSUES_WORKFLOW.md`, repo-local `.opencode/skill/github-issues/`
  (MIT, adapted from `github/awesome-copilot`), guard test `agent-workflow.test.ts`,
  mistake ledger M-005. Tracked in issue #2.

**Installed app (verified):** build `ci-cee74fa`, daemon `go-0f796a3470e1a848`,
mode `live`. Launcher/browser-open fixed; configured ElevenLabs key provider ne disable
kiya hua hai (`401 detected_unusual_activity`, 1 account / 0 ready), isliye real
transcription ke liye fresh/working key chahiye.

**Purani chats se ab bhi open (priority order):**

1. Working ElevenLabs key ke saath real upload → transcribe → export + blob-download
   handoff verify karna.
2. Part 2 P0: B3 word-level gate, B5 prompt-tail hygiene, B7 2-of-3 hallucination
   filter, B6 audio-hash cache key, B1 span-map, B8 medium-gap UI toggle, Case 48 PII
   redaction.
3. Persistence + remaining gaps (§3): SQLite annotation fields, A/V offset apply,
   proxy colour metadata, etc.
4. Provider limits: Groq auto headers; ElevenLabs manual refresh probe; Gemini no
   quota headers ("—" by design).
