// probe_states.cjs — parallel read-only ElevenLabs credit probe for saved storageStates.
//
// Usage:
//   node probe_states.cjs <dir> <tag> [tag...]
//
// Reads <dir>/_states/<tag>.json, opens speech-to-text headless, prints JSON
// [{tag, url, credits, ms, snippet}] (credits as shown, e.g. "10,000").
// Never prints passwords/cookies. Set PLAYWRIGHT_PATH if playwright is elsewhere.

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

const [dirArg, ...tags] = process.argv.slice(2);
if (!dirArg || !tags.length) {
  console.error("usage: node probe_states.cjs <dir> <tag> [tag...]");
  process.exit(1);
}
if (tags.some((t) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(t))) {
  console.error("probe_states: tags must be safe state names (letters, digits, . _ -)");
  process.exit(1);
}
function safeUrl(u) {
  try { const x = new URL(u); return x.origin + x.pathname; } catch { return String(u).slice(0, 160); }
}
const STATES = path.join(path.resolve(dirArg), "_states");
const { chromium } = loadPlaywright();

(async () => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-blink-features=AutomationControlled"] });
  const res = await Promise.all(tags.map(async (tag) => {
    const t = Date.now();
    let ctx = null;
    try {
      const statePath = path.join(STATES, tag + ".json");
      if (!fs.existsSync(statePath)) return { tag, error: "state not found: " + statePath, ms: Date.now() - t };
      ctx = await browser.newContext({
        storageState: statePath,
        locale: "en-US",
        viewport: { width: 1440, height: 900 },
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      });
      const page = await ctx.newPage();
      await page.goto("https://elevenlabs.io/app/speech-to-text", { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(4500);
      let body = "";
      for (let i = 0; i < 10; i++) {
        await page.waitForTimeout(1200);
        body = (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ");
        if (/credits remaining/i.test(body)) break;
        if (/\/app\/sign-in/.test(page.url()) && i >= 2) break;
      }
      const cm = body.match(/([\d,]+)\s+credits remaining/i);
      return { tag, url: safeUrl(page.url()), credits: cm ? cm[1] : null, ms: Date.now() - t, snippet: body.slice(0, 160) };
    } catch (e) {
      return { tag, error: String(e).slice(0, 160), ms: Date.now() - t };
    } finally {
      if (ctx) await ctx.close().catch(() => {});
    }
  }));
  console.log(JSON.stringify(res, null, 2));
  await browser.close();
})();
