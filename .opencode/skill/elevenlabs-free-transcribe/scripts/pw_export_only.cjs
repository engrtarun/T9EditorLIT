// pw_export_only.cjs — recover JSON/SRT/VTT export for an already-transcribed part.
// Use when transcribe finished (editor href known) but the export step failed in pw_speedrun.cjs.
// Verified 2026-12-25 (a7 part4 recovery: 35.2 s, JSON 7.0s + subs gen 2.5s + SRT 13.6s + VTT 2.6s).
//
// Usage:
//   node pw_export_only.cjs --dir <transcriptDir> --tag <tag> --href </app/speech-to-text/editor/...>
//                           [--raw <rawDir>] [--state <stateJson>]
//
// Defaults: raw=<dir>/_raw_exports, state=<dir>/_states/<tag>.json.
// Playwright resolution: PLAYWRIGHT_PATH env, require("playwright") (skill-local node_modules),
// or cwd node_modules (see playwright_resolve.cjs).

const fs = require("node:fs");
const path = require("node:path");
const { loadPlaywright } = require("./playwright_resolve.cjs");

function parseArgs(argv) {
  const a = { dir: null, tag: null, href: null, raw: null, state: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--dir") a.dir = argv[++i];
    else if (argv[i] === "--tag") a.tag = argv[++i];
    else if (argv[i] === "--href") a.href = argv[++i];
    else if (argv[i] === "--raw") a.raw = argv[++i];
    else if (argv[i] === "--state") a.state = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("usage: node pw_export_only.cjs --dir <transcriptDir> --tag <tag> --href </app/speech-to-text/editor/...> [--raw <rawDir>] [--state <stateJson>]");
      process.exit(0);
    } else { console.error("pw_export_only: unexpected argument: " + argv[i]); process.exit(1); }
  }
  if (!a.dir || !a.tag || !a.href) {
    console.error("usage: node pw_export_only.cjs --dir <transcriptDir> --tag <tag> --href </app/speech-to-text/editor/...> [--raw <rawDir>] [--state <stateJson>]");
    process.exit(1);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(a.tag)) { console.error("pw_export_only: --tag must be a safe filename (letters, digits, . _ -)"); process.exit(1); }
  if (!/^\/app\/speech-to-text\/editor\/[A-Za-z0-9_-]+$/.test(a.href)) { console.error("pw_export_only: --href must be /app/speech-to-text/editor/<id>"); process.exit(1); }
  return a;
}

function validateExportFile(kind, file) {
  const size = fs.statSync(file).size;
  if (!size) throw new Error(`${kind.toUpperCase()} export empty: ${file}`);
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (kind === "json") {
    let obj;
    try { obj = JSON.parse(text); } catch (e) { throw new Error("JSON export invalid: " + e.message); }
    if (!obj || !Array.isArray(obj.segments)) throw new Error("JSON export missing segments array");
    return { size, info: "segments=" + obj.segments.length };
  }
  if (!text.trim()) throw new Error(`${kind.toUpperCase()} export empty: ${file}`);
  if (kind === "srt") {
    if (!text.includes("-->")) throw new Error("SRT export has no cues");
    return { size, info: "cues=" + (text.match(/-->/g) || []).length };
  }
  if (kind === "vtt") {
    if (!text.startsWith("WEBVTT")) throw new Error("VTT export does not start with WEBVTT");
    if (!text.includes("-->")) throw new Error("VTT export has no cues");
    return { size, info: "cues=" + (text.match(/-->/g) || []).length };
  }
  return { size, info: "" };
}

const args = parseArgs(process.argv);
const DIR = path.resolve(args.dir);
const RAW = path.resolve(args.raw || path.join(DIR, "_raw_exports"));
const STATE = path.resolve(args.state || path.join(DIR, "_states", args.tag + ".json"));
const HREF = args.href;
const TAG = args.tag;
if (!fs.existsSync(STATE)) { console.error("pw_export_only: state not found: " + STATE); process.exit(1); }
fs.mkdirSync(RAW, { recursive: true });
const { chromium } = loadPlaywright();
const T0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s][${TAG}:export]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-blink-features=AutomationControlled"] });
  const ctx = await browser.newContext({
    storageState: STATE,
    locale: "en-US",
    viewport: { width: 1440, height: 900 },
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    acceptDownloads: true,
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);

  async function rejectCookies() {
    const rej = page.getByRole("button", { name: /^Reject all$/i }).first();
    if (await rej.isVisible({ timeout: 400 }).catch(() => false)) await rej.click().catch(() => {});
  }
  async function closeLowCredits() {
    let closed = false;
    const dialogs = page.locator('[role="dialog"]');
    const n = await dialogs.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const dlg = dialogs.nth(i);
      if (!(await dlg.isVisible().catch(() => false))) continue;
      const text = await dlg.innerText().catch(() => "");
      if (!/low on credits|credits remaining|upgrade to unlock|remind me later|only \d+% of your monthly credits/i.test(text)) continue;
      for (const nm of [/^Remind Me Later$/i, /^Close$/i, /^Dismiss$/i]) {
        const btn = dlg.getByRole("button", { name: nm }).first();
        if (await btn.isVisible().catch(() => false)) {
          await btn.click({ timeout: 1500 }).catch(() => {});
          await sleep(250);
          closed = true;
          break;
        }
      }
    }
    return closed;
  }
  async function menuOpen() {
    return await page.getByRole("menuitem", { name: /^JSON$/i }).first().isVisible().catch(() => false);
  }
  async function ensureExportMenu() {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (await menuOpen()) return true;
      await closeLowCredits();
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(250);
      const btn = page.getByRole("button", { name: "Export", exact: true }).first();
      if (!(await btn.isVisible().catch(() => false))) { await sleep(500); continue; }
      try {
        await btn.click({ timeout: 4000 });
      } catch (e) {
        if (await menuOpen()) return true;
        log("export click attempt", attempt + 1, "failed:", String(e).split("\n")[0].slice(0, 100));
      }
      await sleep(450);
      if (await menuOpen()) return true;
    }
    return await menuOpen();
  }
  async function clickMenu(nameRe) {
    const mi = page.getByRole("menuitem", { name: nameRe }).first();
    if (await mi.isVisible({ timeout: 2000 }).catch(() => false)) { await mi.click({ timeout: 5000 }); return; }
    const txt = page.getByText(nameRe, { exact: true }).last();
    await txt.waitFor({ state: "visible", timeout: 4000 });
    await txt.click({ timeout: 5000 });
  }

  try {
    await page.goto("https://elevenlabs.io" + HREF, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForTimeout(2500);
    await rejectCookies();
    await closeLowCredits();
    const exportBtn = page.getByRole("button", { name: "Export", exact: true }).first();
    let found = false;
    for (let i = 0; i < 240; i++) {
      await closeLowCredits();
      if (await exportBtn.isVisible().catch(() => false)) { found = true; break; }
      await sleep(400);
    }
    if (!found) throw new Error("Export button not visible after 96s");
    log("editor open");

    // ---- JSON ----
    let t = Date.now();
    if (!(await ensureExportMenu())) throw new Error("could not open Export menu for JSON");
    await clickMenu(/^JSON$/i);
    await sleep(500);
    const dlBtn = page.getByRole("button", { name: /^Download$/i }).first();
    await dlBtn.waitFor({ state: "visible", timeout: 12000 });
    const [dlJson] = await Promise.all([
      page.waitForEvent("download", { timeout: 30000 }),
      dlBtn.click(),
    ]);
    const jsonPath = path.join(RAW, TAG + ".json");
    await dlJson.saveAs(jsonPath);
    const jStat = validateExportFile("json", jsonPath);
    log("JSON", dlJson.suggestedFilename(), jStat.size + "B", jStat.info, "+" + ((Date.now() - t) / 1000).toFixed(1) + "s");
    await sleep(500);
    if (await dlBtn.isVisible().catch(() => false)) await page.keyboard.press("Escape").catch(() => {});
    await sleep(400);

    // ---- Generate subtitles ----
    t = Date.now();
    if (!(await ensureExportMenu())) throw new Error("could not open Export menu for SRT");
    await clickMenu(/^SRT$/i);
    await sleep(500);
    const genBtn = page.getByRole("button", { name: /^Generate$/i }).first();
    if (await genBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
      await genBtn.click();
      let genDone = false;
      for (let i = 0; i < 240; i++) {
        await sleep(400);
        if (!(await genBtn.isVisible().catch(() => false))) { genDone = true; break; }
      }
      if (!genDone) throw new Error("subtitle generation timeout after 96s");
      log("subtitles generated in", ((Date.now() - t) / 1000).toFixed(1) + "s");
    } else {
      log("no Generate button (subtitles may already exist)");
      await page.keyboard.press("Escape").catch(() => {});
    }
    await sleep(500);

    // ---- SRT ----
    t = Date.now();
    const srtPath = path.join(RAW, TAG + ".srt");
    let dlSrt = null, srtErr = null;
    for (let attempt = 0; attempt < 5 && !dlSrt; attempt++) {
      try {
        await page.keyboard.press("Escape").catch(() => {});
        await closeLowCredits();
        if (!(await ensureExportMenu())) continue;
        const [dl] = await Promise.all([
          page.waitForEvent("download", { timeout: 20000 }),
          clickMenu(/^SRT$/i),
        ]);
        dlSrt = dl;
      } catch (e) {
        srtErr = String(e).split("\n")[0].slice(0, 120);
        await page.keyboard.press("Escape").catch(() => {});
        await sleep(700);
      }
    }
    if (!dlSrt) throw new Error("SRT download failed: " + srtErr);
    await dlSrt.saveAs(srtPath);
    const sStat = validateExportFile("srt", srtPath);
    log("SRT", dlSrt.suggestedFilename(), sStat.size + "B", sStat.info, "+" + ((Date.now() - t) / 1000).toFixed(1) + "s");
    await sleep(500);

    // ---- VTT ----
    t = Date.now();
    const vttPath = path.join(RAW, TAG + ".vtt");
    let dlVtt = null, vttErr = null;
    for (let attempt = 0; attempt < 5 && !dlVtt; attempt++) {
      try {
        await page.keyboard.press("Escape").catch(() => {});
        await closeLowCredits();
        if (!(await ensureExportMenu())) continue;
        const [dl] = await Promise.all([
          page.waitForEvent("download", { timeout: 20000 }),
          clickMenu(/^VTT$/i),
        ]);
        dlVtt = dl;
      } catch (e) {
        vttErr = String(e).split("\n")[0].slice(0, 120);
        await page.keyboard.press("Escape").catch(() => {});
        await sleep(700);
      }
    }
    if (!dlVtt) throw new Error("VTT download failed: " + vttErr);
    await dlVtt.saveAs(vttPath);
    const vStat = validateExportFile("vtt", vttPath);
    log("VTT", dlVtt.suggestedFilename(), vStat.size + "B", vStat.info, "+" + ((Date.now() - t) / 1000).toFixed(1) + "s");

    console.log("EXPORT_OK tag=" + TAG + " total=" + ((Date.now() - T0) / 1000).toFixed(1) + "s");
  } catch (e) {
    log("ERROR", String(e).split("\n").slice(0, 3).join(" | ").slice(0, 400));
    await page.screenshot({ path: path.join(RAW, TAG + "_retry_error.png") }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await ctx.close().catch(() => {});
    await browser.close().catch(() => {});
  }
})();
