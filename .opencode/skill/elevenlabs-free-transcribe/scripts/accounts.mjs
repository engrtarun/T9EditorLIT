#!/usr/bin/env node
// accounts.mjs — manage reusable ElevenLabs free-account emails.
//
// Usage:
//   node accounts.mjs list
//   node accounts.mjs add <email> [--password <pw>] [--note <text>]
//   node accounts.mjs set-shared-password <pw>
//
// Default password for added accounts = accounts.json.shared_password
// (user-set on 2026-12-25). Keeps a deduplicated emails[] array for monthly
// credit-reset reuse and an accounts[] log. Never prints passwords.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "accounts.json");

function load() {
  if (!fs.existsSync(DB)) throw new Error("accounts.json not found: " + DB);
  return JSON.parse(fs.readFileSync(DB, "utf8").replace(/^\uFEFF/, ""));
}
function save(data) {
  fs.writeFileSync(DB, JSON.stringify(data, null, 2) + "\n", "utf8");
}
function die(msg) {
  console.error("accounts: " + msg);
  process.exit(1);
}

const [cmd, ...rest] = process.argv.slice(2);
const data = load();
data.emails ||= [];
data.accounts ||= [];
data.temp_mail_inboxes ||= [];

if (cmd === "list") {
  console.log(JSON.stringify({
    shared_password_set: !!data.shared_password,
    emails: data.emails,
    accounts: data.accounts.map((a) => ({ email: a.email, created_at: a.created_at, note: a.note || "" })),
    temp_mail_inboxes: data.temp_mail_inboxes,
    total_accounts: data.accounts.length,
  }, null, 2));
} else if (cmd === "set-shared-password") {
  const pw = rest[0];
  if (!pw) die("usage: node accounts.mjs set-shared-password <pw>");
  data.shared_password = pw;
  save(data);
  console.log(JSON.stringify({ ok: true, emails: data.emails.length, shared_password_set: true }));
} else if (cmd === "add") {
  const email = rest[0];
  if (!email || !email.includes("@")) die("usage: node accounts.mjs add <email> [--password <pw>] [--note <text>]");
  let pw = data.shared_password;
  let note = "";
  for (let i = 1; i < rest.length; i++) {
    if (rest[i] === "--password") pw = rest[++i];
    else if (rest[i] === "--note") note = rest[++i];
  }
  if (!pw) die("no password set; run set-shared-password first or pass --password");
  if (!data.emails.includes(email)) data.emails.push(email);
  if (!data.accounts.some((a) => a.email === email && a.password === pw)) {
    data.accounts.push({ email, password: pw, created_at: new Date().toISOString(), note });
  }
  save(data);
  console.log(JSON.stringify({ ok: true, email, emails: data.emails, accounts: data.accounts.length }));
} else {
  die("usage: node accounts.mjs list | add <email> [--password <pw>] [--note <text>] | set-shared-password <pw>");
}
