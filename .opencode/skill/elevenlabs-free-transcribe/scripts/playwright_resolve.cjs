// playwright_resolve.cjs — portable Playwright loader shared by the v3 helpers.
//
// Resolution order (no machine-specific hardcoded paths):
//   1. PLAYWRIGHT_PATH env var (playwright package folder or module specifier)
//   2. normal Node resolution from this script: require("playwright"), which finds
//      <skillDir>/node_modules/playwright when installed inside the skill folder
//      (or NODE_PATH / a parent node_modules)
//   3. require("playwright") resolved from the current working directory's
//      node_modules (only works while launching from that project folder)
//
// For portability across folders/users, install inside the skill folder:
//   cd "<skillDir>" && npm i playwright && npx playwright install chromium
// or point PLAYWRIGHT_PATH at an existing playwright package folder.

const path = require("node:path");
const { createRequire } = require("node:module");

function resolvePlaywright() {
  const tries = [];
  if (process.env.PLAYWRIGHT_PATH) {
    tries.push({ source: "PLAYWRIGHT_PATH", spec: process.env.PLAYWRIGHT_PATH, req: require });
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
      if (mod && mod.chromium) return { mod, source: t.source, tried: tries.map((x) => x.source), errors };
      errors.push(`${t.source}: loaded but has no chromium export`);
    } catch (e) {
      errors.push(`${t.source}: ${e.code || e.message}`);
    }
  }
  return { mod: null, source: null, tried: tries.map((x) => x.source), errors };
}

function loadPlaywright() {
  const r = resolvePlaywright();
  if (r.mod) return r.mod;
  throw new Error(
    "playwright not found - install it inside the skill folder (`cd \"$SKILL\"; npm i playwright; npx playwright install chromium`), " +
    "install it in the current project and launch from there, or set PLAYWRIGHT_PATH to the playwright package folder. Tried: " + r.errors.join("; ")
  );
}

module.exports = { resolvePlaywright, loadPlaywright };
