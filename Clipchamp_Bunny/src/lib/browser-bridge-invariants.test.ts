/**
 * Invariants for the page↔host bridge and the diag log (issues #3 and #5).
 *
 * These are all regressions that compile perfectly and fail only at runtime,
 * on a page nobody can reproduce on demand — so the source itself is what we
 * assert on:
 *
 *   - a broken `chrome.webview` bridge must be re-probed and reported, never
 *     swallowed by an early `return` (the shim went deaf on youtube.com with
 *     no error anywhere — WebView2Feedback#5239);
 *   - YouTube's inline `var ytInitialPlayerResponse = {...}` must be pruned
 *     too, not only `JSON.parse` (the first load uses neither the hook nor
 *     the other path);
 *   - `media event` diag lines are gated on a state transition (75k heartbeat
 *     lines filled the log once) and the log itself rotates;
 *   - a silent bridge is logged host-side (`shim silent`), and the origin
 *     trial known to break WebView2 messaging stays disabled.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const shim = readFileSync(
  fileURLToPath(new URL('../../src-tauri/src/browser_shim.js', import.meta.url)),
  'utf8'
);
const browserRs = readFileSync(
  fileURLToPath(new URL('../../src-tauri/src/browser.rs', import.meta.url)),
  'utf8'
);
const smtcRs = readFileSync(
  fileURLToPath(new URL('../../src-tauri/src/smtc.rs', import.meta.url)),
  'utf8'
);

test('shim re-probes the bridge instead of returning silently when it is missing', () => {
  // The old code captured the bridge once and `return`ed from the whole IIFE
  // when it was absent — every page-side job died with it, no log line.
  assert.ok(
    !shim.includes("if (!bridge || typeof bridge.postMessage !== 'function') return;"),
    'browser_shim.js must not bail out early on a missing bridge'
  );
  // send() must look the bridge up again on failure (pages redefine
  // `window.chrome`; the object can also appear late).
  const probes = shim.match(/bridge = window\.chrome && window\.chrome\.webview/g) || [];
  assert.ok(probes.length >= 2, 'send() must re-probe chrome.webview, not only capture it once');
  assert.ok(shim.includes('console.warn'), 'a dead bridge must be loud in the page console');
});

test('shim announces itself once per document (the host probes for it)', () => {
  assert.ok(
    shim.includes("send({ t9: 'hello'"),
    'no hello message means the host can never tell a deaf bridge from a quiet page'
  );
  assert.ok(
    browserRs.includes('shim silent'),
    'browser.rs must log the probe failure — silence is the bug we are fixing'
  );
  assert.ok(
    browserRs.includes('shim_seen') && browserRs.includes('shim_nav'),
    'the probe needs both timestamps: last message vs last navigation'
  );
});

test('shim prunes the inline YouTube player response, not only JSON.parse', () => {
  assert.ok(
    shim.includes('JSON.parse = function'),
    'the JSON.parse prune hook is gone — every fetch-path player response would carry ads'
  );
  assert.ok(
    shim.includes("Object.defineProperty(window, 'ytInitialPlayerResponse'"),
    'the first watch-page load assigns ytInitialPlayerResponse inline (measured: 0 ' +
      'inline JSON.parse, adPlacements present) — without this setter the ad request ' +
      'is fired and YouTube reads our 403 as "adblocker on"'
  );
});

test('media event diag lines are gated on a transition, with tests', () => {
  assert.ok(smtcRs.includes('fn is_media_transition'), 'the transition helper was removed');
  assert.ok(
    /if changed \{\s*\n\s*diag\(&format!\("media event/.test(smtcRs),
    'the media event diag line must sit behind `if changed` — every heartbeat is ~1.5s'
  );
  assert.ok(smtcRs.includes('mod transition_tests'), 'the gate needs its tests');
});

test('the diag log rotates and WebView2 messaging stays protected', () => {
  assert.ok(
    browserRs.includes('with_extension("log.1")'),
    'browser-diag.log must rotate at 4 MB or a heartbeat bug fills the disk again'
  );
  assert.ok(
    browserRs.includes(
      '--origin-trial-disabled-features=DocumentPolicyIncludeJSCallStacksInCrashReports'
    ),
    'the origin trial that swallows WebView2 postMessage must stay disabled (issue #3)'
  );
});
