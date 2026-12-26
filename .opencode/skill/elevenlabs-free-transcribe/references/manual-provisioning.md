# Manual / any-browser provisioning (no BrowserOS neo MCP required)

Use this for **Mode B** (any browser or agent browser tool + Playwright) and **Mode C** (shell only,
existing saved states). The v3 headless scripts (`pw_provision.cjs`, `probe_states.cjs`,
`pw_speedrun.cjs`, `pw_export_only.cjs`) are plain Node + Playwright and never call BrowserOS APIs.
BrowserOS neo is optional — use it only for the Mode A agent-driven UI flow.

## 0. Prerequisites

- `node "$SKILL/scripts/setup_check.mjs"` prints `SETUP OK` (Node ≥ 22.5, ffmpeg/ffprobe, Playwright +
  Chromium binary). Install Playwright inside the skill folder once if needed:
  `cd "$SKILL" && npm i playwright && npx playwright install chromium`.
- The skill registry has a password to sign up with:
  - fresh machine: `node "$SKILL/scripts/accounts.mjs" set-shared-password "<your-password>"` (this
    auto-creates an empty `accounts.db` + `accounts.json` mirror in `$SKILL`), or
  - existing machine: reuse the stored `shared_password` (canonical `accounts.db`, mirrored in
    `accounts.json`). Never print/copy it into chat, docs, issues, or media folders.
- Credentials live only in `$SKILL/accounts.db` and `$SKILL/accounts.json` (both gitignored). Never
  share them with another PC/person.

## 1. Create an account in any browser

Do this in a normal browser (or your agent's browser tool). No BrowserOS profile is involved.

1. Open `https://temp-mail.org/en/` (or use an email inbox you control) and copy the address.
   - Tip: `temp-mail.org` returns the same address until you clear its cookies and reload. Clear
     cookies for `temp-mail.org` and reload to get a fresh inbox.
   - Known-good temp-mail.org domains for ElevenLabs signup: `nspremium.com`, `beykoo.com`,
     `obcma.com`, `getslabel.com`, `acebote.com`, `miaak.com`.
   - API alternative (Mode A/BrowserOS page context only): `POST https://web2.temp-mail.org/mailbox`
     → `{mailbox, token}`; see `references/temp-mail-org-api.md`. Direct Node/curl to
     `temp-mail.org` / `web2.temp-mail.org` gets Cloudflare 403/429.
2. Open `https://elevenlabs.io/sign-up`, fill the email and the registry's password, and click
   **Sign up**. Confirm the page says a verification link was sent.
3. Go back to the inbox and find the mail from `no-reply@elevenlabs.io` with subject
   **Verify your email for ElevenLabs**.
   - **Do NOT click the verification link in this manual browser** — it is one-time/time-sensitive,
     and the headless profile needs to consume it. Right-click the **Verify email** button/link and
     choose **Copy link address** (or read the `href` from the mail HTML).
   - The link contains a one-time `oobCode`/`apiKey`. Do not paste it into chat, a terminal command
     line, a file that stays around, or logs. Hand it to `pw_provision.cjs` via stdin (preferred) or
     a temporary `--link-file`.
4. If pre-provisioning several accounts in parallel (one per part), repeat for each account,
   using a distinct tag per account (e.g. `a5`, `a6`, `a7`, `a4`).

## 2. Headless verify + onboarding (pipe link, never argv)

Clipboard → stdin examples (link never enters shell history/argv):

```powershell
# PowerShell (Windows)
Get-Clipboard -Raw | node "$SKILL/scripts/pw_provision.cjs" "<workDir>" <tag> "<email>" verify --link-stdin
Set-Clipboard -Value ""
```

```sh
# macOS
pbpaste | node "$SKILL/scripts/pw_provision.cjs" "<workDir>" <tag> "<email>" verify --link-stdin
pbcopy < /dev/null
# Linux (Wayland / X11)
wl-paste --no-newline | node "$SKILL/scripts/pw_provision.cjs" "<workDir>" <tag> "<email>" verify --link-stdin
xclip -selection clipboard -o | node "$SKILL/scripts/pw_provision.cjs" "<workDir>" <tag> "<email>" verify --link-stdin
```

Alternatives:

- Save the copied link to a temp file and delete it right after:
  `node "$SKILL/scripts/pw_provision.cjs" "<workDir>" <tag> "<email>" verify --link-file "<tmpfile>"`
- Passing the link as an argument still works but may be recorded in shell history or process
  listings — prefer stdin or `--link-file`.

What `verify` does: opens only `https://*.elevenlabs.io/...` links, clicks **Continue** on the
**Email Verification** dialog if shown, signs in with the registry password if redirected to
`/app/sign-in`, completes onboarding (`ElevenCreative` → profile name from
`ELEVENLABS_PROFILE_NAME` or default `Tott` → `Personal use / exploring` → `Speech to text` →
`Skip` pricing), then writes `<workDir>/_states/<tag>.json` (Playwright `storageState`).
It prints `RESULT {"ok":true,...,"credits":"10,000","credits_found":true,"needs_probe":false}` on
success. A missing displayed balance is a soft warning:
`credits:null`, `credits_found:false`, `needs_probe:true`, still exit 0 — confirm with
`probe_states.cjs`. Gate/stuck/error exits 1 with `RESULT {ok:false,...}`; recovery phases:
`login` or `finish` (both read the password from `accounts.db` first, then `accounts.json`).

Verify the saved state and live balance (read-only, parallel, no BrowserOS):

```sh
node "$SKILL/scripts/probe_states.cjs" "<workDir>" <tag1> <tag2> ...
```

Expect `{"tag":"...","url":"https://elevenlabs.io/app/speech-to-text","credits":"10,000",...}`.

## 3. Record the account (SQLite canonical, mirror kept for compatibility)

```sh
node "$SKILL/scripts/accounts.mjs" add "<email>" --state-tag <tag> --domain <domain> --credits 10000 --note "<purpose>"
```

- `accounts.db` (SQLite via Node `node:sqlite`) is canonical; `accounts.json` is mirrored
  automatically. Passwords are never printed.
- Never create `accounts.txt` or other plaintext password files in media/transcript folders.
- Next month: `accounts.mjs reuse`, `probe_states.cjs` — reuse accounts whose credits reset before
  creating new ones.

## 4. Transcribe without BrowserOS

Once `<workDir>/_states/<tag>.json` exists, the rest is headless:

1. Audio prep: `node "$SKILL/scripts/prep_audio.mjs" "<media>"` (or `--out-dir <workDir>` for a
   test) → `<workDir>/<base>.manifest.json`.
2. Write `<workDir>/_speedrun_jobs.json` — one job per part, distinct tag/email/state:
   `[{"tag":"a5","email":"a5@example.com","part":0,"flac":"audio/<base>_part1_of_4.flac"}, ...]`.
3. Run: `node "$SKILL/scripts/pw_speedrun.cjs" --dir "<workDir>" --base "<base>"` (optional
   `--concurrency 4`). Exit 0 only if every job transcribed + exported + validated; otherwise
   `FAILED_COUNT` > 0 and exit 1. Stale `_raw_exports/<tag>.{json,srt,vtt}` are cleared per job
   before work starts; the result JSON is written atomically.
4. Register raws with `register_part.mjs --json "<rawDir>/<tag>.json" --srt ... --vtt ...` then merge
   with `merge_transcripts.mjs`. Full runbook: `references/parallel-speedrun.md`.

## Mode C — shell only, saved states already exist

Skip steps 1–3 above and reuse an existing `<workDir>/_states/<tag>.json`:

```sh
node "$SKILL/scripts/setup_check.mjs"
node "$SKILL/scripts/probe_states.cjs" "<workDir>" <tag1> <tag2> ...
# write _speedrun_jobs.json, then:
node "$SKILL/scripts/pw_speedrun.cjs" --dir "<workDir>" --base "<base>"
```

No browser MCP, no BrowserOS skill, and no logged-in browser window are required.

## Safety checklist

- Never print/log verification links (`oobCode`/`apiKey`), passwords, cookies, or `_states/*.json`
  contents (states are session cookies). Only `probe_states.cjs`'s sanitized output is safe.
- Clear the clipboard and delete any temporary link file right after `verify`.
- Do not re-use another account's state for a different part/job; one distinct authenticated
  account per part (the runner rejects duplicate tag/email/state/part).
- If `pw_provision.cjs` exits 1 with `GATE`/`stuck`, request a fresh verification email and retry
  with a new link; do not keep retrying an expired/used link.
