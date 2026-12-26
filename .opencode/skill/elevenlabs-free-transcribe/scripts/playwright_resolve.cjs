// playwright_resolve.cjs — portable Playwright loader shared by the v3 helpers.
//
// Resolution order (no machine-specific hardcoded paths):
//   1. PLAYWRIGHT_PATH env var (playwright package folder or module specifier;
//      relative paths resolve against the current working directory)
//   2. normal Node resolution from this script: require("playwright"), which finds
//      <skillDir>/node_modules/playwright when installed inside the skill folder
//      (or NODE_PATH / a parent node_modules)
//   3. require("playwright") resolved from the current working directory's
//      node_modules (only works while launching from that project folder)
//
// For portability across folders/users, install inside the skill folder:
//   cd "<skillDir>" && npm i playwright && npx playwright install chromium
// or point PLAYWRIGHT_PATH at an existing playwright package folder.

const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

function resolvePlaywright() {
  const tries = [];
  const envPath = (process.env.PLAYWRIGHT_PATH || "").trim();
  if (envPath) {
    let spec = envPath;
    if (/^[A-Za-z]:[\\/]/.test(spec) || /^\.{0,2}[\\/]/.test(spec) || (/[\\/]/.test(spec) && !spec.startsWith("@"))) {
      spec = path.resolve(process.cwd(), spec);
    }
    tries.push({ source: "PLAYWRIGHT_PATH", spec, req: require });
  }
  tries.push({ source: 'require("playwright")', spec: "playwright", req: require });
  try {
    const cwdRequire = createRequire(path.join(process.cwd(), "package.json"));
    tries.push({ source: "playwright from cwd node_modules", spec: "playwright", req: cwdRequire });
  } catch {}
  const errors = [];
  for (const t of tries) {
    try {
      const mod = t.req(t.spec);
      if (mod && mod.chromium) {
        let browserOk = false, browserPath = null, browserError = null;
        try {
          browserPath = mod.chromium.executablePath();
          browserOk = !!browserPath && fs.existsSync(browserPath);
          if (!browserOk) browserError = "chromium executable not found at " + browserPath;
        } catch (e) {
          browserError = e.message;
        }
        return { mod, source: t.source, tried: tries.map((x) => x.source), errors, browserOk, browserPath, browserError };
      }
      errors.push(`${t.source}: loaded but has no chromium export`);
    } catch (e) {
      errors.push(`${t.source}: ${e.code || e.message}`);
    }
  }
  return { mod: null, source: null, tried: tries.map((x) => x.source), errors, browserOk: false, browserPath: null, browserError: null };
}

function loadPlaywright() {
  const r = resolvePlaywright();
  if (r.mod) {
    if (!r.browserOk) {
      throw new Error(
        "playwright package resolved via " + r.source + " but Chromium browser binary is missing" +
        (r.browserError ? " (" + r.browserError + ")" : "") +
        " - run `npx playwright install chromium` (from the folder where Playwright is installed, e.g. `cd \"$SKILL\"`)"
      );
    }
    return r.mod;
  }
  throw new Error(
    "playwright not found - install it inside the skill folder (`cd \"$SKILL\"; npm i playwright; npx playwright install chromium`), " +
    "install it in the current project and launch from there, or set PLAYWRIGHT_PATH to the playwright package folder. Tried: " + r.errors.join("; ")
  );
}

module.exports = { resolvePlaywright, loadPlaywright };
