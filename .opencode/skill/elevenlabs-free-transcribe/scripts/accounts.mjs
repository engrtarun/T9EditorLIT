#!/usr/bin/env node
// accounts.mjs — manage reusable ElevenLabs free-account emails.
//
// Canonical store: <skill>/accounts.db (local SQLite via Node's built-in node:sqlite).
// Mirror:          <skill>/accounts.json (legacy-readable copy, kept in sync).
//
// Usage:
//   node accounts.mjs list
//   node accounts.mjs add <email> [--password <pw>] [--note <text>] [--credits <n>]
//                           [--state-tag <aN>] [--domain <tempMailDomain>]
//   node accounts.mjs use <email> [--credits-before <n>] [--credits-after <n>]
//                           [--part <n>] [--dir <runDir>] [--note <text>]
//   node accounts.mjs credits <email> <n>
//   node accounts.mjs set-shared-password <pw>
//   node accounts.mjs sync            (import accounts.json entries into SQLite)
//   node accounts.mjs reuse           (monthly-reuse candidates, sorted)
//
// Default password for added accounts = shared_password (in SQLite meta + JSON).
// Never prints passwords. Requires Node >= 22.5 (node:sqlite).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DB_PATH = path.join(SKILL_DIR, "accounts.db");
const JSON_PATH = path.join(SKILL_DIR, "accounts.json");

function die(msg) {
  console.error("accounts: " + msg);
  process.exit(1);
}
function nowIso() {
  return new Date().toISOString();
}
function loadJson() {
  if (!fs.existsSync(JSON_PATH)) return { emails: [], accounts: [], temp_mail_inboxes: [] };
  const j = JSON.parse(fs.readFileSync(JSON_PATH, "utf8").replace(/^\uFEFF/, ""));
  j.emails ||= [];
  j.accounts ||= [];
  j.temp_mail_inboxes ||= [];
  return j;
}
function openDb() {
  const db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS accounts (
      email TEXT PRIMARY KEY,
      password TEXT NOT NULL,
      created_at TEXT NOT NULL,
      note TEXT DEFAULT '',
      state_tag TEXT,
      domain TEXT,
      credits_last_known INTEGER,
      credits_checked_at TEXT,
      last_used_at TEXT,
      status TEXT DEFAULT 'active'
    );
    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      ran_at TEXT NOT NULL,
      part INTEGER,
      run_dir TEXT,
      credits_before INTEGER,
      credits_after INTEGER,
      note TEXT
    );
    CREATE TABLE IF NOT EXISTS temp_mail_inboxes (
      email TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      created_at TEXT NOT NULL,
      note TEXT DEFAULT ''
    );
  `);
  return db;
}
function getMeta(db, key) {
  const r = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return r ? r.value : null;
}
function setMeta(db, key, value) {
  db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
}
function syncFromJson(db, json) {
  if (!getMeta(db, "shared_password") && json.shared_password) setMeta(db, "shared_password", json.shared_password);
  const ins = db.prepare("INSERT OR IGNORE INTO accounts(email, password, created_at, note) VALUES(?, ?, ?, ?)");
  for (const a of json.accounts) {
    if (!a || !a.email || !a.password) continue;
    ins.run(a.email, a.password, a.created_at || nowIso(), a.note || "");
  }
  const insBox = db.prepare("INSERT OR IGNORE INTO temp_mail_inboxes(email, provider, created_at) VALUES(?, ?, ?)");
  for (const box of json.temp_mail_inboxes) {
    const email = typeof box === "string" ? box : box && box.email;
    if (email) insBox.run(email, (box && box.provider) || "temp-mail.org", (box && box.created_at) || nowIso());
  }
}
function mirrorJson(db, json) {
  const shared = getMeta(db, "shared_password");
  if (shared) json.shared_password = shared;
  const rows = db.prepare("SELECT email, password, created_at, note FROM accounts ORDER BY created_at, email").all();
  json.accounts = rows.map((r) => ({ email: r.email, password: r.password, created_at: r.created_at, note: r.note || "" }));
  json.emails = [...new Set([...json.emails, ...rows.map((r) => r.email)])];
  json.temp_mail_inboxes = db.prepare("SELECT email FROM temp_mail_inboxes ORDER BY created_at, email").all().map((r) => r.email);
  const tmpPath = JSON_PATH + ".tmp-" + process.pid + "-" + Date.now();
  fs.writeFileSync(tmpPath, JSON.stringify(json, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmpPath, JSON_PATH);
  } catch {
    fs.writeFileSync(JSON_PATH, JSON.stringify(json, null, 2) + "\n", "utf8");
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
  }
}
function publicAccount(r) {
  return {
    email: r.email,
    created_at: r.created_at,
    note: r.note || "",
    state_tag: r.state_tag || null,
    domain: r.domain || null,
    credits_last_known: r.credits_last_known ?? null,
    credits_checked_at: r.credits_checked_at || null,
    last_used_at: r.last_used_at || null,
    status: r.status || "active",
  };
}
function intOrNull(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

const [cmd, ...rest] = process.argv.slice(2);
const db = openDb();
const json = loadJson();
syncFromJson(db, json);

if (cmd === "list") {
  const rows = db.prepare("SELECT * FROM accounts ORDER BY created_at, email").all();
  const runs = db.prepare("SELECT COUNT(*) AS n FROM runs").get().n;
  console.log(JSON.stringify({
    db: DB_PATH,
    shared_password_set: !!getMeta(db, "shared_password"),
    emails: json.emails,
    accounts: rows.map(publicAccount),
    temp_mail_inboxes: json.temp_mail_inboxes,
    total_accounts: rows.length,
    total_runs: runs,
  }, null, 2));
} else if (cmd === "set-shared-password") {
  const pw = rest[0];
  if (!pw) die("usage: node accounts.mjs set-shared-password <pw>");
  setMeta(db, "shared_password", pw);
  mirrorJson(db, json);
  console.log(JSON.stringify({ ok: true, emails: json.emails.length, shared_password_set: true }));
} else if (cmd === "add") {
  const email = rest[0];
  if (!email || !email.includes("@")) die("usage: node accounts.mjs add <email> [--password <pw>] [--note <text>] [--credits <n>] [--state-tag <tag>] [--domain <dom>]");
  let pw = null; // explicit --password > existing stored password > shared_password
  let note = null, credits = null, stateTag = null, domain = null;
  for (let i = 1; i < rest.length; i++) {
    const need = (flag) => {
      const v = rest[++i];
      if (v === undefined) die(flag + " needs a value");
      return v;
    };
    if (rest[i] === "--password") pw = need("--password");
    else if (rest[i] === "--note") note = need("--note");
    else if (rest[i] === "--credits") {
      credits = intOrNull(need("--credits"));
      if (credits === null) die("--credits needs a non-negative integer");
    }
    else if (rest[i] === "--state-tag") stateTag = need("--state-tag");
    else if (rest[i] === "--domain") domain = need("--domain");
    else die("unexpected argument: " + rest[i]);
  }
  const existing = db.prepare("SELECT * FROM accounts WHERE email = ?").get(email);
  const finalPw = pw || (existing && existing.password) || getMeta(db, "shared_password") || json.shared_password || null;
  if (!finalPw) die("no password set; run set-shared-password first or pass --password");
  const created = existing ? existing.created_at : nowIso();
  const finalNote = note !== null ? note : existing ? existing.note || "" : "";
  db.prepare(`
    INSERT INTO accounts(email, password, created_at, note, state_tag, domain, credits_last_known, credits_checked_at, status)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'active')
    ON CONFLICT(email) DO UPDATE SET
      password = excluded.password,
      note = excluded.note,
      state_tag = COALESCE(excluded.state_tag, accounts.state_tag),
      domain = COALESCE(excluded.domain, accounts.domain),
      credits_last_known = COALESCE(excluded.credits_last_known, accounts.credits_last_known),
      credits_checked_at = COALESCE(excluded.credits_checked_at, accounts.credits_checked_at)
  `).run(email, finalPw, created, finalNote, stateTag, domain, credits, credits === null ? null : nowIso());
  if (!json.emails.includes(email)) json.emails.push(email);
  mirrorJson(db, json);
  console.log(JSON.stringify({ ok: true, email, created: !existing, emails: json.emails, accounts: json.accounts.length }));
} else if (cmd === "use") {
  const email = rest[0];
  if (!email) die("usage: node accounts.mjs use <email> [--credits-before <n>] [--credits-after <n>] [--part <n>] [--dir <runDir>] [--note <text>]");
  const acct = db.prepare("SELECT * FROM accounts WHERE email = ?").get(email);
  if (!acct) die("unknown account (add it first): " + email);
  let before = null, after = null, part = null, runDir = null, note = null;
  for (let i = 1; i < rest.length; i++) {
    const need = (flag) => {
      const v = rest[++i];
      if (v === undefined) die(flag + " needs a value");
      return v;
    };
    if (rest[i] === "--credits-before") {
      before = intOrNull(need("--credits-before"));
      if (before === null) die("--credits-before needs a non-negative integer");
    }
    else if (rest[i] === "--credits-after") {
      after = intOrNull(need("--credits-after"));
      if (after === null) die("--credits-after needs a non-negative integer");
    }
    else if (rest[i] === "--part") {
      part = intOrNull(need("--part"));
      if (part === null) die("--part needs a non-negative integer");
    }
    else if (rest[i] === "--dir") runDir = need("--dir");
    else if (rest[i] === "--note") note = need("--note");
    else die("unexpected argument: " + rest[i]);
  }
  const at = nowIso();
  const r = db.prepare("INSERT INTO runs(email, ran_at, part, run_dir, credits_before, credits_after, note) VALUES(?, ?, ?, ?, ?, ?, ?)").run(email, at, part, runDir, before, after, note || "");
  // Only record credits_last_known when the post-run balance is known; a "before" balance is stale after the run.
  db.prepare(`UPDATE accounts SET last_used_at = ?, credits_last_known = COALESCE(?, credits_last_known), credits_checked_at = CASE WHEN ? IS NOT NULL THEN ? ELSE credits_checked_at END WHERE email = ?`).run(at, after, after, at, email);
  mirrorJson(db, json);
  const stored = db.prepare("SELECT credits_last_known, credits_checked_at FROM accounts WHERE email = ?").get(email);
  console.log(JSON.stringify({ ok: true, email, run_id: Number(r.lastInsertRowid), at, credits_before: before, credits_after: after, credits_last_known: stored.credits_last_known, credits_checked_at: stored.credits_checked_at }));
} else if (cmd === "credits") {
  const email = rest[0];
  const n = intOrNull(rest[1]);
  if (!email || n === null) die("usage: node accounts.mjs credits <email> <n>");
  const acct = db.prepare("SELECT email FROM accounts WHERE email = ?").get(email);
  if (!acct) die("unknown account (add it first): " + email);
  const at = nowIso();
  db.prepare("UPDATE accounts SET credits_last_known = ?, credits_checked_at = ? WHERE email = ?").run(n, at, email);
  console.log(JSON.stringify({ ok: true, email, credits_last_known: n, credits_checked_at: at }));
} else if (cmd === "sync") {
  syncFromJson(db, json);
  mirrorJson(db, json);
  const rows = db.prepare("SELECT COUNT(*) AS n FROM accounts").get().n;
  console.log(JSON.stringify({ ok: true, db: DB_PATH, accounts: rows, emails: json.emails.length, shared_password_set: !!getMeta(db, "shared_password") }));
} else if (cmd === "reuse") {
  const month = new Date().toISOString().slice(0, 7);
  const rows = db.prepare(`SELECT * FROM accounts ORDER BY (credits_last_known IS NULL), credits_last_known ASC, COALESCE(last_used_at, '') ASC, created_at ASC`).all();
  console.log(JSON.stringify({
    current_month: month,
    hint: "Free 10,000-credit balance resets monthly; verify live credits with probe_states.cjs before relying on an account.",
    candidates: rows.map((r) => ({
      ...publicAccount(r),
      last_used_month: r.last_used_at ? String(r.last_used_at).slice(0, 7) : null,
      used_before_current_month: !r.last_used_at || String(r.last_used_at).slice(0, 7) < month,
    })),
  }, null, 2));
} else {
  die("usage: node accounts.mjs list | add <email> [--password <pw>] [--note <text>] [--credits <n>] [--state-tag <tag>] [--domain <dom>] | use <email> [...] | credits <email> <n> | set-shared-password <pw> | sync | reuse");
}
db.close();
