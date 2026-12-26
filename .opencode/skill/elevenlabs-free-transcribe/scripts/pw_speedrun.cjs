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
// Exit code: 0 only when every job transcribed, exported and validated; 1 if any job failed
// (see _raw_exports/speedtest_result.json + FAILED_COUNT/FAILED_TAGS; recover exported-less jobs with pw_export_only.cjs).
// Playwright resolution: PLAYWRIGHT_PATH env, require("playwright") (skill-local node_modules),
// or cwd node_modules (see playwright_resolve.cjs).

const fs = require("node:fs");
const path = require("node:path");
const { loadPlaywright } = require("./playwright_resolve.cjs");

function parseArgs(argv) {
  const a = { dir: null, base: null, jobs: null, raw: null, concurrency: 4 };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--dir") a.dir = argv[++i];
    else if (argv[i] === "--base") a.base = argv[++i];
    else if (argv[i] === "--jobs") a.jobs = argv[++i];
    else if (argv[i] === "--raw") a.raw = argv[++i];
    else if (argv[i] === "--concurrency") {
      const v = Number(argv[++i]);
      if (!Number.isInteger(v) || v < 1) {
        console.error("pw_speedrun: --concurrency must be an integer >= 1");
        process.exit(1);
      }
      a.concurrency = v;
    }
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("usage: node pw_speedrun.cjs --dir <transcriptDir> --base <basename> [--jobs <jobs.json>] [--raw <rawDir>] [--concurrency <N>]");
      process.exit(0);
    } else {
      console.error("pw_speedrun: unexpected argument: " + argv[i]);
      process.exit(1);
    }
  }
  if (!a.dir || !a.base) {
    console.error("usage: node pw_speedrun.cjs --dir <transcriptDir> --base <basename> [--jobs <jobs.json>] [--raw <rawDir>] [--concurrency <N>]");
    process.exit(1);
  }
  return a;
}

function fail(msg) {
  console.error("pw_speedrun: " + msg);
  process.exit(1);
}
function normPath(p) {
  const r = path.resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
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
async function runPool(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = next++;
      if (idx >= items.length) return;
      out[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return out;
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
const BASE = args.base;
const RAW = path.resolve(args.raw || path.join(DIR, "_raw_exports"));
const JOBS_PATH = path.resolve(args.jobs || path.join(DIR, "_speedrun_jobs.json"));
const MANIFEST_PATH = path.join(DIR, BASE + ".manifest.json");
if (!fs.existsSync(JOBS_PATH)) fail("jobs file not found: " + JOBS_PATH);
let jobs;
try { jobs = JSON.parse(fs.readFileSync(JOBS_PATH, "utf8").replace(/^\uFEFF/, "")); }
catch (e) { fail("invalid jobs JSON: " + e.message); }
if (!Array.isArray(jobs) || !jobs.length) fail("jobs file must be a non-empty array");
if (!fs.existsSync(MANIFEST_PATH)) fail("manifest not found: " + MANIFEST_PATH + " (speedrun requires the prep_audio manifest; use pw_export_only.cjs for export recovery)");
let manifest;
try { manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8").replace(/^\uFEFF/, "")); }
catch (e) { fail("invalid manifest JSON: " + e.message); }
const manifestParts = manifest.parts || manifest.chunks || [];
if (!Array.isArray(manifestParts) || !manifestParts.length) fail("manifest has no parts: " + MANIFEST_PATH);

const seen = { tag: new Map(), email: new Map(), state: new Map(), part: new Map(), flac: new Map() };
for (const j of jobs) {
  if (!j || typeof j !== "object") fail("each job must be an object");
  if (typeof j.tag !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(j.tag)) fail("invalid job tag (use letters, digits, . _ -): " + JSON.stringify(j.tag));
  if (typeof j.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(j.email)) fail("invalid job email for " + j.tag);
  if (!Number.isInteger(j.part) || j.part < 0) fail("job " + j.tag + " needs integer part >= 0");
  if (typeof j.flac !== "string" || !j.flac) fail("job " + j.tag + " needs flac");
  j.flacPath = path.resolve(DIR, j.flac);
  j.statePath = path.resolve(DIR, j.state || path.join("_states", j.tag + ".json"));
  if (!fs.existsSync(j.flacPath)) fail("audio missing for " + j.tag + ": " + j.flacPath);
  if (!fs.existsSync(j.statePath)) fail("state missing for " + j.tag + ": " + j.statePath);

  const mp = manifestParts.find((p) => Number(p.index) === j.part);
  if (!mp) fail("job " + j.tag + " part " + j.part + " not found in manifest " + MANIFEST_PATH);
  if (!mp.audio) fail("manifest part " + j.part + " has no audio path");
  const manifestAudio = path.resolve(DIR, mp.audio);
  if (normPath(manifestAudio) !== normPath(j.flacPath)) {
    fail("job " + j.tag + " flac does not match manifest part " + j.part + ": job=" + j.flacPath + " manifest=" + manifestAudio);
  }
  const dur = Number(mp.duration ?? (Number(mp.end) - Number(mp.start)));
  if (!Number.isFinite(dur) || dur <= 0) fail("manifest part " + j.part + " has invalid duration");
  j.manifestDuration = dur;
  j.minCredits = Math.ceil(dur * 9.5) + 100;           // enough to start (~5% margin over measured 9.17/s)
  j.expectedDrop = Math.max(1, Math.floor(dur * 9.0)); // near-full charge; never treat a small partial drop as done

  const keys = [
    ["tag", j.tag],
    ["email", j.email.toLowerCase()],
    ["state", normPath(j.statePath)],
    ["part", String(j.part)],
    ["flac", normPath(j.flacPath)],
  ];
  for (const [k, v] of keys) {
    if (seen[k].has(v)) fail(`duplicate ${k} in jobs: ${v} (also used by job ${seen[k].get(v)})`);
    seen[k].set(v, j.tag);
  }
}
if (seen.part.size < manifestParts.length) {
  console.error("pw_speedrun: note: jobs cover " + seen.part.size + "/" + manifestParts.length + " manifest parts (partial run)");
}
fs.mkdirSync(RAW, { recursive: true });

const { chromium } = loadPlaywright();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const elapsed = () => ((Date.now() - T0) / 1000).toFixed(1);
function log(tag, ...a) { console.log(`[${elapsed()}s][${tag}]`, ...a); }

async function closeLowCredits(page) {
  let closed = false;
  try {
    const dialogs = page.locator('[role="dialog"]');
    const n = await dialogs.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const dlg = dialogs.nth(i);
      if (!(await dlg.isVisible().catch(() => false))) continue;
      const text = await dlg.innerText().catch(() => "");
      // Matches both the completion dialog ("You're low on credits...") and the recurring
      // low-balance reminder shown on page load ("Only N% of your monthly credits remaining...").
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
  } catch {}
  return closed;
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
  let uploadReady = false;
  for (let i = 0; i < 60; i++) {
    await closeLowCredits(page);
    if (await uploadBtn.isVisible().catch(() => false)) { uploadReady = true; break; }
    await sleep(500);
  }
  if (!uploadReady) {
    await page.screenshot({ path: path.join(RAW, job.tag + "_page_not_ready.png") }).catch(() => {});
    throw new Error("Upload button not visible after 30s (login/state issue or blocking dialog); url=" + page.url().replace(/\?.*$/, ""));
  }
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
  if (!creditsBefore) throw new Error("could not read 'credits remaining' on speech-to-text page; verify login/state with probe_states.cjs");
  const beforeN = Number(creditsBefore.replace(/,/g, ""));
  if (Number.isFinite(beforeN) && beforeN < job.minCredits) {
    throw new Error(`insufficient credits: ${creditsBefore} available < ${job.minCredits} needed for part ${job.part} (${job.manifestDuration}s) — rotate or provision another account`);
  }
  log(job.tag, "speech page ready", "credits=" + creditsBefore, "need>=" + job.minCredits, "existingLinks=" + existing.length, "pageReadyMs=" + pageReadyMs);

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
  // Re-scrape links right before Transcribe click: the recents table can finish hydrating after upload.
  const existingNow = await page.evaluate(() => [...document.querySelectorAll('a[href*="/speech-to-text/editor/"]')].map((a) => a.getAttribute("href")));
  const knownExisting = new Set([...existing, ...existingNow]);
  const clickAt = Date.now();
  await transBtn.click();
  await page.waitForTimeout(700);
  let complete = false, reason = "";
  const deadline = Date.now() + 330000;
  let lastBody = "";
  let earlyDialog = false;
  while (Date.now() < deadline) {
    await sleep(800);
    const body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ");
    lastBody = body;
    const cm = body.match(/([\d,]+)\s+credits remaining/i);
    const nNow = cm ? Number(cm[1].replace(/,/g, "")) : null;
    const dropped = nNow != null && Number.isFinite(beforeN) && nNow <= beforeN - job.expectedDrop;
    if (dropped) {
      complete = true;
      reason = "credits-dropped:" + creditsBefore + "->" + cm[1];
      break;
    }
    if (/low on credits/i.test(body)) {
      const dlg = page.getByRole("dialog").filter({ hasText: /low on credits/i }).first();
      if (await dlg.isVisible().catch(() => false)) {
        if (Date.now() - clickAt < 5000) earlyDialog = true;
        if (earlyDialog) {
          // A dialog immediately after click usually means insufficient credits, not done.
          // Wait for an actual displayed charge drop; if none arrives, fail loudly.
          if (Date.now() - clickAt >= 15000) {
            throw new Error(`low-credits dialog ${((Date.now() - clickAt) / 1000).toFixed(1)}s after click with no credit drop — account lacks credits for part ${job.part}; rotate/re-provision (credits=${creditsBefore}, need>=${job.minCredits})`);
          }
        } else {
          complete = true;
          reason = "low-credits-dialog";
          break;
        }
      }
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
  if (/\/speech-to-text\/editor\//.test(page.url())) {
    const p = new URL(page.url()).pathname;
    if (!knownExisting.has(p)) newHref = p;
  }
  for (let i = 0; i < 20 && !newHref; i++) {
    const hrefs = await page.evaluate(() => [...document.querySelectorAll('a[href*="/speech-to-text/editor/"]')].map(a => a.getAttribute("href")));
    newHref = hrefs.find(h => !knownExisting.has(h)) || null;
    if (!newHref) { await sleep(600); await closeLowCredits(page); }
  }
  if (!newHref) {
    const hrefs = await page.evaluate(() => [...document.querySelectorAll('a[href*="/speech-to-text/editor/"]')].map(a => a.getAttribute("href")));
    newHref = hrefs.find(h => !knownExisting.has(h)) || null;
  }
  if (!newHref) throw new Error("no new editor link found after completion (pre-existing links are not reused)");
  if (!/^\/app\/speech-to-text\/editor\/[A-Za-z0-9_-]+$/.test(newHref)) throw new Error("unexpected editor href format: " + newHref);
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
  const jStat = validateExportFile("json", jsonPath);
  timings.jsonMs = Date.now() - tStage;
  log(job.tag, "JSON exported", jsonName, jStat.size + "B", jStat.info, "+" + (timings.jsonMs / 1000).toFixed(1) + "s");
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
      throw new Error("subtitle generation timeout after 96s; recover export later with pw_export_only.cjs");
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
  const sStat = validateExportFile("srt", srtPath);
  timings.srtMs = Date.now() - tStage;
  log(job.tag, "SRT exported", srtName, sStat.size + "B", sStat.info, "triesMs=" + JSON.stringify(srtTries));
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
  const vStat = validateExportFile("vtt", vttPath);
  timings.vttMs = Date.now() - tStage;
  log(job.tag, "VTT exported", vttName, vStat.size + "B", vStat.info, "triesMs=" + JSON.stringify(vttTries));
  const exportSec = (Date.now() - t) / 1000;
  timings.exportSec = exportSec;
  log(job.tag, "exports total", exportSec.toFixed(1) + "s");
  return { jsonPath, srtPath, vttPath, jsonName, srtName, vttName, exportSec, timings };
}

(async () => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-blink-features=AutomationControlled"] });
  const shutdown = async () => {
    await browser.close().catch(() => {});
    process.exit(130);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  let results;
  try {
    results = await runPool(jobs, args.concurrency, async (job) => {
      const r = { tag: job.tag, email: job.email, part: job.part, stages: {}, files: null, names: null, lang: null, error: null };
      let ctx = null;
      let page = null;
      // Drop stale exports for this tag so a failed job cannot leave old raw files for register_part.
      for (const ext of [".json", ".srt", ".vtt"]) {
        try { fs.rmSync(path.join(RAW, job.tag + ext), { force: true }); } catch {}
      }
      try {
        ctx = await browser.newContext({
          storageState: job.statePath,
          locale: "en-US",
          viewport: { width: 1440, height: 900 },
          userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          acceptDownloads: true,
        });
        page = await ctx.newPage();
        page.setDefaultTimeout(15000);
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
        try {
          const parsed = JSON.parse(fs.readFileSync(ex.jsonPath, "utf8").replace(/^\uFEFF/, ""));
          r.lang = parsed.language_code || null;
        } catch {}
      } catch (e) {
        r.error = String(e && e.stack ? e.stack : e).slice(0, 900);
        try { if (page) await page.screenshot({ path: path.join(RAW, job.tag + "_error.png") }); } catch {}
        log(job.tag, "FAILED:", r.error.split("\n")[0]);
        if (job.href) {
          log(job.tag, "transcribe done; recover export with: node \"$SKILL/scripts/pw_export_only.cjs\" --dir \"" + DIR + "\" --tag " + job.tag + " --href " + job.href);
        }
      } finally {
        if (ctx) await ctx.close().catch(() => {});
      }
      r.finishedAt = new Date().toISOString();
      r.totalSec = (Date.now() - T0) / 1000;
      log(job.tag, "finished; total", r.totalSec.toFixed(1) + "s", r.error ? "ERROR" : "OK");
      return r;
    });
  } finally {
    await browser.close().catch(() => {});
  }
  const failed = results.filter((r) => !r || r.error || !r.files || !r.files.json || !r.files.srt || !r.files.vtt);
  const out = {
    startedAt: new Date(T0).toISOString(),
    finishedAt: new Date().toISOString(),
    wallSec: (Date.now() - T0) / 1000,
    ok: failed.length === 0,
    succeeded: results.length - failed.length,
    failedCount: failed.length,
    note: "Timed run from pre-provisioned authenticated states; no login inside timed window.",
    results,
  };
  atomicWriteJson(path.join(RAW, "speedtest_result.json"), out);
  console.log("SUMMARY", JSON.stringify(out.results.map((r) => ({ tag: r.tag, part: r.part, lang: r.lang || null, transcribeSec: r.stages && r.stages.transcribeSec, uploadMs: r.stages && r.stages.uploadMs, exportSec: r.stages && r.stages.exportSec, totalSec: r.totalSec, error: r.error && r.error.split("\n")[0].slice(0, 160) }))));
  console.log("FAILED_COUNT", failed.length);
  if (failed.length) {
    console.log("FAILED_TAGS", failed.map((r) => (r && r.tag) || "unknown").join(","));
    process.exitCode = 1;
  }
  console.log("WALL_SEC", out.wallSec.toFixed(1));
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
