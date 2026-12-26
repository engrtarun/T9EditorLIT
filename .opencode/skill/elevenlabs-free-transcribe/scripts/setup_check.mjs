#!/usr/bin/env node
// setup_check.mjs — verify a machine has everything this skill needs.
// Portable: works from any folder/user; prints no passwords or account emails.
//
// Usage:
//   node scripts/setup_check.mjs
//
// Checks: Node >= 22.5, built-in node:sqlite, ffmpeg, ffprobe, Playwright
// package resolution + Chromium browser binary, and accounts.json state.
// Exit code 0 only when all required runtime prerequisites pass.
// If Playwright resolves only from the current project's node_modules, the report
// notes that it works only from that folder (install inside $SKILL for portability).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function binVersion(bin) {
  const r = spawnSync(bin, ["-version"], { encoding: "utf8", timeout: 10000 });
  if (r.error) return { ok: false, detail: r.error.code || r.error.message };
  if (r.status !== 0) return { ok: false, detail: "exit " + r.status };
  const first = String(r.stdout || r.stderr || "").split(/\r?\n/)[0].trim();
  return { ok: true, detail: first.slice(0, 120) };
}

const nodeVer = process.versions.node;
const [maj, min] = nodeVer.split(".").map(Number);
const nodeOk = maj > 22 || (maj === 22 && min >= 5);

let sqliteOk = false;
try {
  const { DatabaseSync } = await import("node:sqlite");
  sqliteOk = typeof DatabaseSync === "function";
} catch {}

const ffmpeg = binVersion("ffmpeg");
const ffprobe = binVersion("ffprobe");

let pw = { mod: null, source: null, errors: [] };
try {
  const r = require("./playwright_resolve.cjs").resolvePlaywright();
  pw = { mod: r.mod, source: r.source, errors: r.errors || [] };
} catch (e) {
  pw.errors = [e.message];
}
let browserOk = false;
if (pw.mod) {
  try {
    const exe = pw.mod.chromium.executablePath();
    browserOk = !!exe && fs.existsSync(exe);
  } catch {}
}

const acctPath = path.join(SKILL_DIR, "accounts.json");
const dbPath = path.join(SKILL_DIR, "accounts.db");
let registry = "absent — fresh machine; initialize with accounts.mjs set-shared-password <pw> or accounts.mjs add ...";
if (fs.existsSync(dbPath)) {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const n = db.prepare("SELECT COUNT(*) AS n FROM accounts").get().n;
      const meta = db.prepare("SELECT value FROM meta WHERE key = 'shared_password'").get();
      registry = `present (db: ${n} account(s), shared_password_set=${!!(meta && meta.value)})`;
    } finally { try { db.close(); } catch {} }
  } catch (e) {
    registry = "accounts.db present but unreadable: " + e.message;
  }
} else if (fs.existsSync(acctPath)) {
  try {
    const j = JSON.parse(fs.readFileSync(acctPath, "utf8").replace(/^\uFEFF/, ""));
    registry = `present (json mirror: ${(j.accounts || []).length} account(s), shared_password_set=${!!j.shared_password})`;
  } catch (e) {
    registry = "invalid JSON: " + e.message;
  }
}

const pwNote = pw.mod
  ? (pw.source === "playwright from cwd node_modules"
    ? " — resolved via cwd node_modules (works only while cwd is this project; install in $SKILL or set PLAYWRIGHT_PATH for portability)"
    : " — resolved via " + pw.source)
  : " — install inside the skill folder (`cd \"$SKILL\"; npm i playwright; npx playwright install chromium`) or set PLAYWRIGHT_PATH (tried: " + pw.errors.join("; ") + ")";
const lines = [
  `${nodeOk ? "OK  " : "FAIL"} node ${nodeVer}${nodeOk ? "" : " (need >= 22.5)"}`,
  `${sqliteOk ? "OK  " : "FAIL"} node:sqlite built-in`,
  `${ffmpeg.ok ? "OK  " : "FAIL"} ffmpeg${ffmpeg.ok ? " — " + ffmpeg.detail : " — " + ffmpeg.detail + " (install ffmpeg and add to PATH)"}`,
  `${ffprobe.ok ? "OK  " : "FAIL"} ffprobe${ffprobe.ok ? " — " + ffprobe.detail : " — " + ffprobe.detail + " (install ffprobe and add to PATH)"}`,
  `${pw.mod ? "OK  " : "FAIL"} playwright package${pwNote}`,
  `${browserOk ? "OK  " : "FAIL"} chromium browser binary${browserOk ? "" : " — run `cd \"$SKILL\" && npx playwright install chromium` (or install where PLAYWRIGHT_PATH points)"}`,
  `INFO accounts registry: ${registry}`,
  "INFO BrowserOS neo MCP + browseros-neo skill: optional; only needed for the agent-driven BrowserOS UI flow (v3 headless scripts + manual provisioning need no BrowserOS)",
];
console.log(lines.join("\n"));

const requiredOk = nodeOk && sqliteOk && ffmpeg.ok && ffprobe.ok && !!pw.mod && browserOk;
console.log(requiredOk ? "SETUP OK" : "SETUP FAILED — fix FAIL lines above");
if (!requiredOk) process.exit(1);
