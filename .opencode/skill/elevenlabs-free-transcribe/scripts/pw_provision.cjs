// pw_provision.cjs — persistent-profile ElevenLabs account provisioning (headless Playwright).
// Generalized from the verified 2026-12-25 speedtest provisioning script.
//
// Usage:
//   node pw_provision.cjs <dir> <tag> <email> login
//   node pw_provision.cjs <dir> <tag> <email> verify <verifyLink>
//   node pw_provision.cjs <dir> <tag> <email> verify --link-stdin      (pipe link on stdin; no shell history)
//   node pw_provision.cjs <dir> <tag> <email> verify --link-file <path>
//   node pw_provision.cjs <dir> <tag> <email> finish
//
// <dir>  work folder; profiles go to <dir>/_profiles/<tag>, saved auth state to <dir>/_states/<tag>.json
// Password is read from this skill's accounts.db (canonical SQLite), falling back to accounts.json
// (account entry, else shared_password); never printed.
// Playwright resolution: PLAYWRIGHT_PATH env, require("playwright") (skill-local node_modules),
// or cwd node_modules (see playwright_resolve.cjs).

const fs = require("node:fs");
const path = require("node:path");
const { loadPlaywright } = require("./playwright_resolve.cjs");

const argv = process.argv.slice(2);
const [dirArg, tag, email, phase] = argv;
let link = argv[4];
if (!dirArg || !tag || !email || !phase) {
  console.error("usage: node pw_provision.cjs <dir> <tag> <email> <login|verify <link>|--link-stdin|--link-file <path>|finish>");
  process.exit(1);
}
if (!["login", "verify", "finish"].includes(phase)) {
  console.error("pw_provision: unknown phase (use login, verify, or finish): " + phase);
  process.exit(1);
}
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(tag)) {
  console.error("pw_provision: tag must be a safe folder name (letters, digits, . _ -)");
  process.exit(1);
}
if (phase === "verify") {
  if (link === "--link-stdin") {
    if (process.stdin.isTTY) {
      console.error("pw_provision: --link-stdin expects the verification link piped on stdin");
      process.exit(1);
    }
    link = fs.readFileSync(0, "utf8").trim();
  } else if (link === "--link-file") {
    const linkFile = argv[5];
    if (!linkFile) { console.error("pw_provision: --link-file needs a path"); process.exit(1); }
    try { link = fs.readFileSync(linkFile, "utf8").trim(); }
    catch (e) { console.error("pw_provision: cannot read link file: " + e.message); process.exit(1); }
  }
  if (!link) { console.error("pw_provision: verify needs the emailed verification link"); process.exit(1); }
  if (!/^https:\/\/(?:[a-z0-9-]+\.)*elevenlabs\.io\//i.test(link)) {
    console.error("pw_provision: verify link must be an https://*.elevenlabs.io/ URL");
    process.exit(1);
  }
}
let PASSWORD = "";
function redactText(s) {
  let out = String(s ?? "")
    .replace(/https?:\/\/[^\s"'<>]+/gi, (m) => {
      if (!/(?:oobcode|apikey|token|access_token|id_token|verifyemail|\/app\/action)/i.test(m)) return m;
      try {
        const u = new URL(m.replace(/&amp;/g, "&"));
        return u.origin + u.pathname + (u.search ? "?[REDACTED]" : "");
      } catch {
        return "[REDACTED_URL]";
      }
    })
    .replace(/((?:oobCode|apiKey|token|code|access_token|id_token)=)[^&\s"'<>]+/gi, "$1[REDACTED]")
    .replace(/((?:oobCode|apiKey|token|code|access_token|id_token)%3D)[^&\s"'<>]*/gi, "$1[REDACTED]");
  if (PASSWORD && PASSWORD.length >= 3) out = out.split(PASSWORD).join("[REDACTED]");
  return out;
}
function safeUrl(u) {
  try { const x = new URL(u); return x.origin + x.pathname; } catch { return redactText(u).slice(0, 200); }
}
function safeResult(r) {
  if (!r) return r;
  return { ...r, url: r.url ? safeUrl(r.url) : undefined };
}
function atomicWriteJson(file, obj) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const text = JSON.stringify(obj, null, 2) + "\n";
  fs.writeFileSync(tmp, text, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.rmSync(file, { force: true });
      fs.renameSync(tmp, file);
    } catch {
      fs.writeFileSync(file, text, "utf8");
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }
}
const DIR = path.resolve(dirArg);
const PROF = path.join(DIR, "_profiles", tag);
const STATES = path.join(DIR, "_states");
const SKILL_DIR = path.join(__dirname, "..");
const PROFILE_NAME = (process.env.ELEVENLABS_PROFILE_NAME || "Tott").trim().slice(0, 40) || "Tott";
function loadAccounts() {
  const dbPath = path.join(SKILL_DIR, "accounts.db");
  const jsonPath = path.join(SKILL_DIR, "accounts.json");
  let dbPassword = null, dbShared = null;
  if (fs.existsSync(dbPath)) {
    try {
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT password FROM accounts WHERE email = ?").get(email);
        if (row && row.password) dbPassword = row.password;
        const meta = db.prepare("SELECT value FROM meta WHERE key = 'shared_password'").get();
        if (meta && meta.value) dbShared = meta.value;
      } finally {
        try { db.close(); } catch {}
      }
    } catch {
      // fall back to accounts.json below
    }
  }
  if (dbPassword) return dbPassword;
  let json = {};
  if (fs.existsSync(jsonPath)) {
    try {
      json = JSON.parse(fs.readFileSync(jsonPath, "utf8").replace(/^\uFEFF/, ""));
    } catch (e) {
      if (dbShared) return dbShared;
      console.error("pw_provision: accounts.json is not valid JSON: " + e.message);
      process.exit(1);
    }
  }
  const accountRow = (json.accounts || []).find((a) => a.email === email);
  return dbShared || (accountRow && accountRow.password) || json.shared_password || null;
}
PASSWORD = loadAccounts();
if (!PASSWORD) {
  console.error("pw_provision: no password for " + email + " and no shared_password in accounts.db/accounts.json — run: node scripts/accounts.mjs set-shared-password <pw> (or accounts.mjs add <email> --password <pw>)");
  process.exit(1);
}
fs.mkdirSync(PROF, { recursive: true });
fs.mkdirSync(STATES, { recursive: true });

const { chromium } = loadPlaywright();
const T0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s][${tag}:${phase}]`, ...a);

async function rejectCookies(page) {
  for (const nm of [/^Reject all$/i, /^Accept all cookies$/i]) {
    const rej = page.getByRole("button", { name: nm }).first();
    if (await rej.isVisible({ timeout: 800 }).catch(() => false)) { await rej.click().catch(() => {}); await page.waitForTimeout(400); return; }
  }
}
async function clickIfVisible(page, role, nameRe, timeout = 1000) {
  const loc = page.getByRole(role, { name: nameRe }).first();
  if (await loc.isVisible({ timeout }).catch(() => false)) {
    await loc.click({ timeout: 5000 }).catch(() => {});
    return true;
  }
  return false;
}
async function trySignIn(page) {
  await page.goto("https://elevenlabs.io/app/sign-in", { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(3000);
  await rejectCookies(page);
  const dlg = page.locator('[role="dialog"]').filter({ hasText: /Email Verification/i }).first();
  if (await dlg.isVisible({ timeout: 1200 }).catch(() => false)) {
    await dlg.getByRole("button", { name: /^Continue$/i }).first().click().catch(() => {});
    await page.waitForTimeout(1200);
  }
  const emailIn = page.locator('input[type="email"], input[placeholder*="Enter email"]').first();
  await emailIn.waitFor({ state: "visible", timeout: 15000 });
  await emailIn.click({ timeout: 6000 });
  await emailIn.fill(email);
  const pwIn = page.locator('input[type="password"]').first();
  const pwVisible = await pwIn.waitFor({ state: "visible", timeout: 3000 }).then(() => true).catch(() => false);
  if (!pwVisible) return { status: "gate" };
  await pwIn.click({ timeout: 6000 });
  await pwIn.fill(PASSWORD);
  await page.waitForTimeout(300);
  const btn = page.getByRole("button", { name: "Sign in", exact: true }).first();
  for (let j = 0; j < 15 && (await btn.isDisabled().catch(() => true)); j++) await page.waitForTimeout(300);
  await btn.click();
  for (let j = 0; j < 70; j++) {
    await page.waitForTimeout(500);
    const url = page.url();
    if (!/\/app\/sign-in/.test(url)) return { status: "leaving", url };
    const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ");
    if (/verification link/i.test(body) && j > 6) return { status: "gate" };
  }
  return { status: "stuck", url: page.url() };
}
async function onboard(page) {
  for (let step = 0; step < 30; step++) {
    const url = page.url();
    if (/\/app\/home/.test(url)) return;
    const creative = page.getByRole("radio", { name: /ElevenCreative/i }).first();
    if (await creative.isVisible({ timeout: 300 }).catch(() => false)) {
      await creative.click().catch(() => {});
      await page.waitForTimeout(250);
      await clickIfVisible(page, "button", /^Continue$/i, 1500);
      await page.waitForTimeout(1200);
      continue;
    }
    const nameBox = page.getByRole("textbox", { name: /What's your name/i }).first();
    if (await nameBox.isVisible({ timeout: 300 }).catch(() => false)) {
      await nameBox.click().catch(() => {});
      await nameBox.fill(PROFILE_NAME).catch(() => {});
      await page.waitForTimeout(200);
      const cb = page.getByRole("checkbox").first();
      if (await cb.isVisible().catch(() => false)) await cb.check().catch(() => cb.click().catch(() => {}));
      await page.waitForTimeout(250);
      await clickIfVisible(page, "button", /^Continue$/i, 1500);
      await page.waitForTimeout(1200);
      continue;
    }
    const personal = page.getByRole("radio", { name: /Personal use \/ exploring/i }).first();
    if (await personal.isVisible({ timeout: 300 }).catch(() => false)) {
      await personal.click().catch(() => {});
      await page.waitForTimeout(250);
      await clickIfVisible(page, "button", /^Continue$/i, 1500);
      await page.waitForTimeout(1200);
      continue;
    }
    const stt = page.getByRole("checkbox", { name: /Speech to text/i }).first();
    if (await stt.isVisible({ timeout: 300 }).catch(() => false)) {
      await stt.check().catch(() => stt.click().catch(() => {}));
      await page.waitForTimeout(250);
      await clickIfVisible(page, "button", /^Continue$/i, 1500);
      await page.waitForTimeout(1500);
      continue;
    }
    const inv = page.locator('input[placeholder="name@company.com"]').first();
    if (await inv.isVisible({ timeout: 300 }).catch(() => false)) {
      for (const inp of await page.locator('input[placeholder="name@company.com"]').all()) await inp.fill("").catch(() => {});
      await page.waitForTimeout(200);
      await clickIfVisible(page, "button", /^Skip$/i, 800);
      await page.waitForTimeout(2000);
      continue;
    }
    if (await clickIfVisible(page, "button", /^Skip$/i, 500)) {
      await page.waitForTimeout(1800);
      continue;
    }
    await page.waitForTimeout(500);
  }
  if (!/\/app\/home/.test(page.url())) {
    const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ");
    throw new Error("onboard stuck url=" + safeUrl(page.url()) + " body=" + body.slice(0, 300));
  }
}
async function finalize(ctx, page) {
  if (/\/app\/onboarding/.test(page.url())) { log("onboarding..."); await onboard(page); }
  await page.waitForTimeout(1800);
  await page.goto("https://elevenlabs.io/app/speech-to-text", { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(4500);
  if (/\/app\/sign-in/.test(page.url())) {
    const r = await trySignIn(page);
    if (r.status === "gate") throw new Error("GATE after verify; need newer link");
    await page.waitForTimeout(1500);
    if (/\/app\/onboarding/.test(page.url())) await onboard(page);
    await page.waitForTimeout(1500);
    await page.goto("https://elevenlabs.io/app/speech-to-text", { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(4500);
  }
  if (/\/app\/sign-in/.test(page.url())) throw new Error("not authenticated (redirected to sign-in)");
  const body = (await page.locator("body").innerText()).replace(/\s+/g, " ");
  const cm = body.match(/([\d,]+)\s+credits remaining/i);
  const state = await ctx.storageState();
  atomicWriteJson(path.join(STATES, tag + ".json"), state);
  if (!cm) log("WARN credits remaining not found; state saved — confirm with probe_states.cjs");
  log("DONE credits=" + (cm ? cm[1] : "not found"), "url=" + safeUrl(page.url()), "total=" + ((Date.now() - T0) / 1000).toFixed(1) + "s");
  console.log("RESULT " + JSON.stringify({ ok: true, tag, email, phase, credits: cm ? cm[1] : null, credits_found: !!cm, needs_probe: !cm }));
}

(async () => {
  const ctx = await chromium.launchPersistentContext(PROF, {
    headless: true,
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  try {
    if (phase === "login") {
      const r = await trySignIn(page);
      log("login attempt result:", JSON.stringify(safeResult(r)), "url=" + safeUrl(page.url()));
      if (r.status === "leaving" || /\/app\/onboarding|\/app\/home/.test(r.url || "")) {
        await page.waitForTimeout(1500);
        if (/\/app\/onboarding/.test(page.url())) await onboard(page);
        await finalize(ctx, page);
      } else {
        const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 220);
        console.log("RESULT " + JSON.stringify({
          ok: false, tag, email, phase, status: r.status,
          needs_verification: r.status === "gate",
          url: safeUrl(page.url()),
          snippet: body,
        }));
        process.exitCode = 1;
      }
    } else if (phase === "verify") {
      if (!link) throw new Error("verify needs link");
      await page.goto(link, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(2400);
      const cont = page.getByRole("button", { name: /^continue$/i }).first();
      if (await cont.isVisible({ timeout: 1200 }).catch(() => false)) {
        log("clicking Continue on Email Verification dialog");
        await cont.click().catch(() => {});
        await page.waitForTimeout(1800);
      }
      // Do not log the link (contains one-time oobCode/apiKey).
      log("after verify link ->", safeUrl(page.url()));
      if (/\/app\/sign-in/.test(page.url())) {
        const r = await trySignIn(page);
        log("post-verify sign-in:", JSON.stringify(safeResult(r)));
        if (r.status === "gate") throw new Error("GATE after verify; need newer link");
        await page.waitForTimeout(1500);
      }
      for (let i = 0; i < 20; i++) {
        if (/\/app\/home|\/app\/onboarding/.test(page.url())) break;
        await page.waitForTimeout(500);
      }
      if (/\/app\/onboarding/.test(page.url())) await onboard(page);
      await finalize(ctx, page);
    } else if (phase === "finish") {
      await page.goto("https://elevenlabs.io/app/speech-to-text", { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(4000);
      if (/\/app\/sign-in/.test(page.url())) {
        const r = await trySignIn(page);
        log("finish sign-in:", JSON.stringify(safeResult(r)));
        if (r.status === "gate") throw new Error("GATE; need link");
        await page.waitForTimeout(1500);
      }
      if (/\/app\/onboarding/.test(page.url())) await onboard(page);
      await finalize(ctx, page);
    } else {
      throw new Error("unknown phase " + phase);
    }
  } catch (e) {
    log("ERROR", redactText(String(e.stack || e)).slice(0, 500));
    await page.screenshot({ path: path.join(STATES, tag + "_" + phase + "_error.png") }).catch(() => {});
    console.log("RESULT " + JSON.stringify({ ok: false, tag, email, phase, error: redactText(String(e)).slice(0, 280), url: safeUrl(page.url()) }));
    process.exitCode = 1;
  } finally {
    await ctx.close();
  }
})();
