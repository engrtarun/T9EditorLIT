// pw_speedrun.cjs — parallel headless ElevenLabs Scribe speedrun for pre-provisioned accounts.
// Verified 2026-12-25 on a 55:40 video: 4 parts in parallel → 178.6 s wall for 4/4 transcriptions
// + 3/4 exports; v3 adds robust Export-menu handling (a7 menu-click race fix).
//
// Usage:
//   node pw_speedrun.cjs --dir <transcriptDir> --base <basename> [--jobs <jobs.json>] [--raw <rawDir>]
//
// jobs.json (default <transcriptDir>/_speedrun_jobs.json):
//   [
//     { "tag": "a5", "email": "x@y.com", "part": 0, "flac": "audio/<base>_part1_of_4.flac" },
//     ...
//   ]
// - `flac` / optional `state` relative paths resolve against <transcriptDir>.
// - `state` defaults to <transcriptDir>/_states/<tag>.json (Playwright storageState).
// - Outputs land in <rawDir>/<tag>.json/.srt/.vtt + speedtest_result.json (default rawDir=_raw_exports).
//
// Prerequisite: accounts provisioned earlier with pw_provision.cjs (login/verify) or equivalent saved
// storageState; jobs run in parallel with separate browser contexts. No login happens inside the timer.
// Set PLAYWRIGHT_PATH if playwright is not resolvable from here or C:/Users/<user>/Music/tott/node_modules.

const fs = require("node:fs");
const path = require("node:path");

function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_PATH, "playwright", "C:/Users/<user>/Music/tott/node_modules/playwright"];
  for (const c of candidates) {
    if (!c) continue;
    try { return require(c); } catch {}
  }
  throw new Error("playwright not found; set PLAYWRIGHT_PATH to the playwright package folder");
}

function parseArgs(argv) {
  const a = { dir: null, base: null, jobs: null, raw: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--dir") a.dir = argv[++i];
    else if (argv[i] === "--base") a.base = argv[++i];
    else if (argv[i] === "--jobs") a.jobs = argv[++i];
    else if (argv[i] === "--raw") a.raw = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("usage: node pw_speedrun.cjs --dir <transcriptDir> --base <basename> [--jobs <jobs.json>] [--raw <rawDir>]");
      process.exit(0);
    } else {
      console.error("pw_speedrun: unexpected argument: " + argv[i]);
      process.exit(1);
    }
  }
  if (!a.dir || !a.base) {
    console.error("usage: node pw_speedrun.cjs --dir <transcriptDir> --base <basename> [--jobs <jobs.json>] [--raw <rawDir>]");
    process.exit(1);
  }
  return a;
}

const args = parseArgs(process.argv);
const DIR = path.resolve(args.dir);
const BASE = args.base;
const RAW = path.resolve(args.raw || path.join(DIR, "_raw_exports"));
const JOBS_PATH = path.resolve(args.jobs || path.join(DIR, "_speedrun_jobs.json"));
if (!fs.existsSync(JOBS_PATH)) { console.error("pw_speedrun: jobs file not found: " + JOBS_PATH); process.exit(1); }
const jobs = JSON.parse(fs.readFileSync(JOBS_PATH, "utf8"));
if (!Array.isArray(jobs) || !jobs.length) { console.error("pw_speedrun: jobs file must be a non-empty array"); process.exit(1); }
for (const j of jobs) {
  if (!j.tag || !j.email || !Number.isInteger(j.part) || !j.flac) { console.error("pw_speedrun: each job needs tag, email, part (int), flac"); process.exit(1); }
  j.flacPath = path.resolve(DIR, j.flac);
  j.statePath = path.resolve(DIR, j.state || path.join("_states", j.tag + ".json"));
  if (!fs.existsSync(j.flacPath)) { console.error("pw_speedrun: audio missing for " + j.tag + ": " + j.flacPath); process.exit(1); }
  if (!fs.existsSync(j.statePath)) { console.error("pw_speedrun: state missing for " + j.tag + ": " + j.statePath); process.exit(1); }
}
fs.mkdirSync(RAW, { recursive: true });

const { chromium } = loadPlaywright();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const elapsed = () => ((Date.now() - T0) / 1000).toFixed(1);
function log(tag, ...a) { console.log(`[${elapsed()}s][${tag}]`, ...a); }

async function closeLowCredits(page) {
  try {
    const dlg = page.getByRole("dialog").filter({ hasText: /low on credits/i }).first();
    if (await dlg.isVisible({ timeout: 300 }).catch(() => false)) {
      const btn = dlg.getByRole("button", { name: /^Close$/i }).first();
      if (await btn.count()) { await btn.click({ timeout: 1500 }).catch(() => {}); return true; }
    }
  } catch {}
  return false;
}
async function rejectCookies(page) {
  try {
    const rej = page.getByRole("button", { name: /^Reject all$/i }).first();
    if (await rej.isVisible({ timeout: 400 }).catch(() => false)) await rej.click({ timeout: 1200 }).catch(() => {});
  } catch {}
}

async function transcribe(page, job) {
  const t = Date.now();
  await page.goto("https://elevenlabs.io/app/speech-to-text", { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(2400);
  await rejectCookies(page);
  await closeLowCredits(page);
  await sleep(300);
  await closeLowCredits(page);

  const uploadBtn = page.getByRole("button", { name: "Upload", exact: true }).first();
  await uploadBtn.waitFor({ state: "visible", timeout: 30000 });
  await closeLowCredits(page);
  const pageReadyMs = Date.now() - t;

  const existing = await page.evaluate(() => [...document.querySelectorAll('a[href*="/speech-to-text/editor/"]')].map(a => a.getAttribute("href")));
  let creditsBefore = null;
  let bodyBefore = "";
  for (let i = 0; i < 16 && !creditsBefore; i++) {
    bodyBefore = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ");
    const cm = bodyBefore.match(/([\d,]+)\s+credits remaining/i);
    if (cm) creditsBefore = cm[1];
    else await sleep(500);
  }
  if (/\/app\/sign-in/.test(page.url())) throw new Error("not authenticated (redirected to sign-in)");
  log(job.tag, "speech page ready", "credits=" + creditsBefore, "existingLinks=" + existing.length, "pageReadyMs=" + pageReadyMs);

  const flac = job.flacPath;
  const base = path.basename(flac);
  let uploaded = false;
  await closeLowCredits(page);
  try {
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 8000 }),
      uploadBtn.click(),
    ]);
    await chooser.setFiles(flac);
    uploaded = true;
  } catch (e) {
    log(job.tag, "filechooser failed, trying input[type=file]:", String(e).slice(0, 100));
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(300);
    const inp = page.locator('input[type="file"]').first();
    if (await inp.count()) { await inp.setInputFiles(flac); uploaded = true; }
  }
  if (!uploaded) throw new Error("upload failed");
  const transBtn = page.getByRole("button", { name: "Transcribe", exact: true }).first();
  let enabled = false;
  for (let i = 0; i < 90; i++) {
    await sleep(350);
    if (await transBtn.isEnabled().catch(() => false)) { enabled = true; break; }
  }
  const bodyUpload = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ");
  log(job.tag, "uploaded", "enabled=" + enabled, "sawFile=" + bodyUpload.includes(base.split(".")[0]), "uploadMs=" + (Date.now() - t));
  if (!enabled) {
    await page.screenshot({ path: path.join(RAW, job.tag + "_upload_stuck.png") }).catch(() => {});
    throw new Error("Transcribe button not enabled; body=" + bodyUpload.slice(0, 250));
  }
  const upMs = Date.now() - t;
  const clickAt = Date.now();
  await transBtn.click();
  await page.waitForTimeout(700);
  let complete = false, reason = "";
  const deadline = Date.now() + 330000;
  let lastBody = "";
  let pollN = 0;
  while (Date.now() < deadline) {
    await sleep(800);
    pollN++;
    const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ");
    lastBody = body;
    if (/low on credits/i.test(body)) {
      const dlg = page.getByRole("dialog").filter({ hasText: /low on credits/i }).first();
      if (await dlg.isVisible().catch(() => false)) { complete = true; reason = "low-credits-dialog"; break; }
    }
    const cm = body.match(/([\d,]+)\s+credits remaining/i);
    if (cm) {
      const n = Number(cm[1].replace(/,/g, ""));
      const beforeN = creditsBefore ? Number(creditsBefore.replace(/,/g, "")) : null;
      if (beforeN != null && n <= beforeN - 800) { complete = true; reason = "credits-dropped:" + creditsBefore + "->" + cm[1]; break; }
    }
    if (pollN >= 5) {
      const url = page.url();
      if (/\/speech-to-text\/editor\//.test(url)) { complete = true; reason = "editor-redirect"; break; }
      if (/transcription (complete|completed|finished)|transcript ready/i.test(body)) { complete = true; reason = "done-text"; break; }
    }
  }
  if (!complete) {
    await page.screenshot({ path: path.join(RAW, job.tag + "_transcribe_timeout.png") }).catch(() => {});
    throw new Error("transcribe timeout; lastBody=" + lastBody.slice(0, 300));
  }
  const doneAt = Date.now();
  log(job.tag, "TRANSCRIBE DONE in", ((doneAt - clickAt) / 1000).toFixed(1) + "s", "reason=" + reason, "uploadMs=" + upMs);
  await closeLowCredits(page);
  await sleep(400);

  let newHref = null;
  if (/\/speech-to-text\/editor\//.test(page.url())) newHref = new URL(page.url()).pathname;
  for (let i = 0; i < 20 && !newHref; i++) {
    const hrefs = await page.evaluate(() => [...document.querySelectorAll('a[href*="/speech-to-text/editor/"]')].map(a => a.getAttribute("href")));
    newHref = hrefs.find(h => !existing.includes(h)) || null;
    if (!newHref) { await sleep(600); await closeLowCredits(page); }
  }
  if (!newHref) {
    const hrefs = await page.evaluate(() => [...document.querySelectorAll('a[href*="/speech-to-text/editor/"]')].map(a => a.getAttribute("href")));
    newHref = hrefs[0] || null;
  }
  if (!newHref) throw new Error("no editor link found after completion");
  const linkMs = Date.now() - doneAt;
  log(job.tag, "editor href", newHref, "linkWaitMs=" + linkMs);
  return { transcribeSec: (doneAt - clickAt) / 1000, uploadMs: upMs, pageReadyMs, linkWaitMs: linkMs, creditsBefore, reason, href: newHref };
}

async function exportAll(page, job) {
  const t = Date.now();
  const timings = {};

  async function ensureExportMenu() {
    for (let attempt = 0; attempt < 4; attempt++) {
      const jsonItem = page.getByRole("menuitem", { name: /^JSON$/i }).first();
      if (await jsonItem.isVisible().catch(() => false)) return true;
      await closeLowCredits(page);
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(250);
      const btn = page.getByRole("button", { name: "Export", exact: true }).first();
      if (!(await btn.isVisible().catch(() => false))) { await sleep(500); continue; }
      try {
        await btn.click({ timeout: 4000 });
      } catch (e) {
        if (await jsonItem.isVisible().catch(() => false)) return true;
        log(job.tag, "export click attempt", attempt + 1, "failed:", String(e).split("\n")[0].slice(0, 100));
      }
      await sleep(450);
      if (await jsonItem.isVisible().catch(() => false)) return true;
    }
    const jsonItem = page.getByRole("menuitem", { name: /^JSON$/i }).first();
    return await jsonItem.isVisible().catch(() => false);
  }
  async function clickMenu(nameRe) {
    const mi = page.getByRole("menuitem", { name: nameRe }).first();
    if (await mi.isVisible({ timeout: 2000 }).catch(() => false)) { await mi.click({ timeout: 5000 }); return; }
    const txt = page.getByText(nameRe, { exact: true }).last();
    await txt.waitFor({ state: "visible", timeout: 4000 });
    await txt.click({ timeout: 5000 });
  }

  await page.goto("https://elevenlabs.io" + job.href, { waitUntil: "domcontentloaded", timeout: 45000 });
  await rejectCookies(page);
  const exportBtn = page.getByRole("button", { name: "Export", exact: true }).first();
  let foundExport = false;
  for (let i = 0; i < 240; i++) {
    await closeLowCredits(page);
    if (await exportBtn.isVisible().catch(() => false)) { foundExport = true; break; }
    await sleep(400);
  }
  if (!foundExport) throw new Error("Export button not visible after 96s");
  await closeLowCredits(page);
  timings.editorOpenMs = Date.now() - t;
  log(job.tag, "editor open; exporting", "openMs=" + timings.editorOpenMs);

  // ---- JSON ----
  let tStage = Date.now();
  if (!(await ensureExportMenu())) throw new Error("could not open Export menu for JSON");
  await clickMenu(/^JSON$/i);
  await sleep(500);
  const dlBtn = page.getByRole("button", { name: /^Download$/i }).first();
  await dlBtn.waitFor({ state: "visible", timeout: 12000 });
  const [dlJson] = await Promise.all([
    page.waitForEvent("download", { timeout: 30000 }),
    dlBtn.click(),
  ]);
  const jsonName = dlJson.suggestedFilename();
  const jsonPath = path.join(RAW, job.tag + ".json");
  await dlJson.saveAs(jsonPath);
  timings.jsonMs = Date.now() - tStage;
  log(job.tag, "JSON exported", jsonName, fs.statSync(jsonPath).size + "B", "+" + (timings.jsonMs / 1000).toFixed(1) + "s");
  await sleep(500);
  if (await dlBtn.isVisible().catch(() => false)) await page.keyboard.press("Escape").catch(() => {});

  // ---- Generate subtitles ----
  tStage = Date.now();
  await closeLowCredits(page);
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
    timings.subsGenMs = Date.now() - tStage;
    log(job.tag, "subtitles generated?", genDone, "in", (timings.subsGenMs / 1000).toFixed(1) + "s");
    if (!genDone) {
      await page.screenshot({ path: path.join(RAW, job.tag + "_gen_subtitles.png") }).catch(() => {});
      await page.keyboard.press("Escape").catch(() => {});
    }
  } else {
    timings.subsGenMs = 0;
    log(job.tag, "no Generate button (subtitles may already exist)");
    await page.keyboard.press("Escape").catch(() => {});
  }
  await sleep(500);

  // ---- SRT (first attempt may need a retry; allow up to 4) ----
  tStage = Date.now();
  const srtPath = path.join(RAW, job.tag + ".srt");
  let dlSrt = null, srtErr = null;
  const srtTries = [];
  for (let attempt = 0; attempt < 4 && !dlSrt; attempt++) {
    const ta = Date.now();
    try {
      await page.keyboard.press("Escape").catch(() => {});
      await closeLowCredits(page);
      if (!(await ensureExportMenu())) throw new Error("menu not open");
      const [dl] = await Promise.all([
        page.waitForEvent("download", { timeout: 20000 }),
        clickMenu(/^SRT$/i),
      ]);
      dlSrt = dl;
      srtTries.push(Date.now() - ta);
    } catch (e) {
      srtTries.push(-(Date.now() - ta));
      srtErr = String(e).split("\n")[0].slice(0, 120);
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(700);
    }
  }
  if (!dlSrt) throw new Error("SRT download failed: " + srtErr);
  const srtName = dlSrt.suggestedFilename();
  await dlSrt.saveAs(srtPath);
  timings.srtMs = Date.now() - tStage;
  log(job.tag, "SRT exported", srtName, fs.statSync(srtPath).size + "B", "triesMs=" + JSON.stringify(srtTries));
  await sleep(500);

  // ---- VTT ----
  tStage = Date.now();
  const vttPath = path.join(RAW, job.tag + ".vtt");
  let dlVtt = null, vttErr = null;
  const vttTries = [];
  for (let attempt = 0; attempt < 4 && !dlVtt; attempt++) {
    const ta = Date.now();
    try {
      await page.keyboard.press("Escape").catch(() => {});
      await closeLowCredits(page);
      if (!(await ensureExportMenu())) throw new Error("menu not open");
      const [dl] = await Promise.all([
        page.waitForEvent("download", { timeout: 20000 }),
        clickMenu(/^VTT$/i),
      ]);
      dlVtt = dl;
      vttTries.push(Date.now() - ta);
    } catch (e) {
      vttTries.push(-(Date.now() - ta));
      vttErr = String(e).split("\n")[0].slice(0, 120);
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(700);
    }
  }
  if (!dlVtt) throw new Error("VTT download failed: " + vttErr);
  const vttName = dlVtt.suggestedFilename();
  await dlVtt.saveAs(vttPath);
  timings.vttMs = Date.now() - tStage;
  log(job.tag, "VTT exported", vttName, fs.statSync(vttPath).size + "B", "triesMs=" + JSON.stringify(vttTries));
  const exportSec = (Date.now() - t) / 1000;
  timings.exportSec = exportSec;
  log(job.tag, "exports total", exportSec.toFixed(1) + "s");
  return { jsonPath, srtPath, vttPath, jsonName, srtName, vttName, exportSec, timings };
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-blink-features=AutomationControlled"] });
  const results = await Promise.allSettled(jobs.map(async (job) => {
    const ctx = await browser.newContext({
      storageState: job.statePath,
      locale: "en-US",
      viewport: { width: 1440, height: 900 },
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      acceptDownloads: true,
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    const r = { tag: job.tag, email: job.email, part: job.part, stages: {}, error: null };
    try {
      const tr = await transcribe(page, job);
      job.href = tr.href;
      r.stages.transcribeSec = tr.transcribeSec;
      r.stages.uploadMs = tr.uploadMs;
      r.stages.pageReadyMs = tr.pageReadyMs;
      r.stages.linkWaitMs = tr.linkWaitMs;
      r.stages.href = tr.href;
      r.stages.creditsBefore = tr.creditsBefore;
      r.stages.reason = tr.reason;
      const ex = await exportAll(page, job);
      r.stages.exportSec = ex.exportSec;
      r.stages.exportTimings = ex.timings;
      r.files = { json: ex.jsonPath, srt: ex.srtPath, vtt: ex.vttPath };
      r.names = { json: ex.jsonName, srt: ex.srtName, vtt: ex.vttName };
    } catch (e) {
      r.error = String(e && e.stack ? e.stack : e).slice(0, 900);
      try { await page.screenshot({ path: path.join(RAW, job.tag + "_error.png") }); } catch {}
      log(job.tag, "FAILED:", r.error.split("\n")[0]);
      if (job.href) {
        log(job.tag, "transcribe done; recover export with: node pw_export_only.cjs --dir \"" + DIR + "\" --tag " + job.tag + " --href " + job.href);
      }
    }
    r.finishedAt = new Date().toISOString();
    r.totalSec = (Date.now() - T0) / 1000;
    log(job.tag, "finished; total", r.totalSec.toFixed(1) + "s", r.error ? "ERROR" : "OK");
    await ctx.close().catch(() => {});
    return r;
  }));
  await browser.close();
  const out = {
    startedAt: new Date(T0).toISOString(),
    finishedAt: new Date().toISOString(),
    wallSec: (Date.now() - T0) / 1000,
    note: "Timed run from pre-provisioned authenticated states; no login inside timed window.",
    results: results.map((x) => (x.status === "fulfilled" ? x.value : { error: String(x.reason) })),
  };
  fs.writeFileSync(path.join(RAW, "speedtest_result.json"), JSON.stringify(out, null, 2));
  console.log("SUMMARY", JSON.stringify(out.results.map((r) => ({ tag: r.tag, transcribeSec: r.stages && r.stages.transcribeSec, uploadMs: r.stages && r.stages.uploadMs, exportSec: r.stages && r.stages.exportSec, totalSec: r.totalSec, error: r.error && r.error.split("\n")[0].slice(0, 160) }))));
  console.log("WALL_SEC", out.wallSec.toFixed(1));
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
