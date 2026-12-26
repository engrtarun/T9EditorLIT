# temp-mail.org API (for ElevenLabs verification) — verified 2026-12-25

Use this when provisioning fresh ElevenLabs accounts. **Mode A (BrowserOS agent): call the API from
inside a BrowserOS `page.evaluate` on the open `https://temp-mail.org/en/` tab** — direct Node/curl
requests to `temp-mail.org`, `web2.temp-mail.org` or `papi2.temp-mail.org` get Cloudflare 403/429.
**No BrowserOS?** Use the same site manually in any browser (`references/manual-provisioning.md`).

## Create a mailbox (web2 API)

```js
// inside BrowserOS neo run: page = temp-mail.org tab (p.evaluate on page context)
const r = await fetch("https://web2.temp-mail.org/mailbox", {
  method: "POST",
  headers: { "content-type": "application/json" },
  credentials: "include",
  body: "{}",
});
const j = await r.json(); // { mailbox: "<mailbox>@miaak.com", token: "<205-char bearer token>" }
sessionStorage.setItem("tm_mailbox", JSON.stringify(j));
```

Base URL is derived by the site JS: `atob([api_url.slice(0,7), api_url.slice(9)].join(""))`
from `api_url = 'aHR0cHMf56Ly93ZWIyLnRlbXAtbWFpbC5vcmc='` → `https://web2.temp-mail.org`.
`papi_url = 'https://papi2.temp-mail.org/rpc/'` is separate JSON-RPC (see below).

## Check mailbox / list messages

```js
const { token } = JSON.parse(sessionStorage.getItem("tm_mailbox"));
const auth = { authorization: "Bearer " + token };

// GET /mailbox          → { mailbox: { ... } } (200 when token valid)
// GET /messages         → { mailbox: {...}, messages: [ { _id, from, subject, receivedAt, bodyPreview, attachmentsCount } ] }
// GET /messages/<id>    → full message incl. bodyHtml (verification link lives here)
const list = await (await fetch("https://web2.temp-mail.org/messages", { headers: auth, credentials: "include" })).json();
const id = list.messages[0]._id;
const msg = await (await fetch("https://web2.temp-mail.org/messages/" + encodeURIComponent(id), { headers: auth, credentials: "include" })).json();
```

Metadata (`/messages`) does **not** contain the verification link — fetch `/messages/<id>` and parse
`bodyHtml`: replace `=\r?\n` soft breaks, `&amp;` → `&`, `\/` → `/`, then match
`https?://...elevenlabs...` (verification URL path is `/app/action?mode=verifyEmail&...`).
Copy link to clipboard via `navigator.clipboard.writeText(link)` (clipboard fallback: textarea +
`execCommand('copy')`), clear clipboard immediately after use. Do not print the link.

## Domains

- temp-mail.org hands out its own pool; `POST /mailbox` returns `mailbox` such as `...@miaak.com`.
- Known-good for ElevenLabs signup/verification (used successfully): `nspremium.com`, `beykoo.com`,
  `obcma.com`, `getslabel.com`, `acebote.com`, `miaak.com`.
- temp-mail.io rejects temp-mail.org domains (separate service/domains, do not mix SDKs).

## Other endpoints seen in the frontend bundle

- `papi2.temp-mail.org/rpc/` JSON-RPC: `user.create_ots` works (`{ots}`), but
  `user.get_sid` returned `4045 SID not found`; prefer web2 API above.
- web2 paths (from obfuscated `functions.js`): `/domains/`, `/mailbox`, `/messages/{id}`,
  `/messages/{id}/source`, `/messages/{id}/attachment/{attachmentId}`, `/offers/active`, `/view/`,
  `/user_agent?ua=`.
- Frontend JS can be fetched with Node when needed:
  `GET https://temp-mail.org/js/functions.js?v=73669a78` etc. with a Chrome UA,
  `referer: https://temp-mail.org/`, `accept-language: en-GB,en;q=0.9`.

## Providers tested & failed (don't waste time re-trying)

| Provider | Result |
|---|---|
| Guerrilla Mail (`guerrillamailblock.com`) | ElevenLabs rejected/ambiguous; inbox only Welcome mail |
| temp-mail.io (`ooynib.com`, `ruutukf.com`) | ElevenLabs invalid; API ignores requested domain; domain list is temp-mail.io's own |
| tempmail.plus (`fexpost.com`, `mailto.plus`, `fexbox.org`) | "already exists" on signup / empty inbox |
| maildrop.cc GraphQL (`api.maildrop.cc/graphql`) | API works but inbox stays empty; not reliable for ElevenLabs |
| api.mail.tm | `/domains` returns `[]` |
| api.mail.gw | fetch failed |
| dropmail.me GraphQL | `legacy_token_disabled` |
| 1secmail | domain list fetch failed |
| tempmail.lol | blocked for India |
| 10minutemail.com | Cloudflare challenge |
| temp-mail.org direct Node/curl | Cloudflare 403/429 (must use BrowserOS page context) |

## Recommended provisioning sequence (Mode A BrowserOS; manual steps: `references/manual-provisioning.md`)

1. BrowserOS tab already on `https://temp-mail.org/en/` → `p.evaluate` create mailbox, save
   `{mailbox, token}` in `sessionStorage`.
2. BrowserOS ElevenLabs tab: `/sign-up` → reject cookies → fill email + shared password
   (registry `accounts.db`/`accounts.json`, copy via clipboard, never print) → `Sign up` → wait
   `Check your email`.
3. temp-mail.org tab: poll `GET /messages` → newest subject `Verify your email for ElevenLabs` →
   `GET /messages/<id>` → extract link → copy to clipboard; clear clipboard after reading.
4. Headless immediately (prefer stdin so the link is not in argv/shell history):
   `Get-Clipboard -Raw | node "$SKILL/scripts/pw_provision.cjs" "<dir>" <tag> "<email>" verify --link-stdin`
   (or `--link-file` / argument) → saves `<dir>/_states/<tag>.json`, prints `RESULT` with credits
   (if `credits:null` / `needs_probe:true`, re-probe with `probe_states.cjs`; fresh account showed
   10,000).
5. `node "$SKILL/scripts/accounts.mjs" add "<email>" --state-tag <tag> --domain <domain> --credits 10000 --note "..."`
   (SQLite canonical `accounts.db` + `accounts.json` mirror).

## Manual / any-browser alternative

No BrowserOS MCP? Open `https://temp-mail.org/en/` in any browser (or use your own inbox), sign up at
`https://elevenlabs.io/sign-up` with the registry password, right-click the **Verify email** link in
the mail → **Copy link address** (do not click it), then run the same headless `verify --link-stdin`
command. Full steps and clipboard commands for Windows/macOS/Linux: `references/manual-provisioning.md`.
