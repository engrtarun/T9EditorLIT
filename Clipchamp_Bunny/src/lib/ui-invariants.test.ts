/**
 * Source-level regression guards for the six UI bugs fixed in `0fb971a`.
 *
 * WHY SOURCE-LEVEL
 * ----------------
 * These bugs were all one-line omissions in Svelte markup (a missing
 * `pointer-events-auto`, a raw `tab.url` in a placeholder, a command that
 * forgot to open the browser). A DOM test would need a browser; the omission
 * itself is visible in the file, so the file is what we assert on.
 *
 * This is the "old bug came back" jugaad: `npm run test` fails the moment a
 * future edit reintroduces one of them, before it can be shipped.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

const toasts = read('./components/Toasts.svelte');
const urlbar = read('./components/browser/UrlBar.svelte');
const shortcuts = read('./components/ShortcutsHelp.svelte');
const palette = read('./components/CommandPalette.svelte');
const browserKeys = read('./browser-keys.ts');

test('toast pill re-enables pointer events (hover-hold needs a real target)', () => {
  assert.match(toasts, /pointer-events-none/, 'container stays click-through');
  assert.match(
    toasts,
    /pointer-events-auto/,
    'the pill must opt back in, or onpointerenter never fires'
  );
});

test('a blank tab never prints about:blank in the address bar', () => {
  assert.doesNotMatch(
    urlbar,
    /placeholder=\{tab \? tab\.url/,
    'placeholder must check about:blank'
  );
  assert.match(urlbar, /tab\.url !== 'about:blank'/);
});

test('the shortcut sheet teaches Alt+K for the palette, never Ctrl+K', () => {
  assert.doesNotMatch(
    shortcuts,
    /Ctrl \+ K har jagah Command Palette/,
    'Ctrl+K is the address bar in the browser; the palette is Alt+K'
  );
  assert.match(shortcuts, /Alt \+ K har jagah Command Palette/);
});

test('palette Downloads opens the browser before the panel', () => {
  const downloadsCmd = /id: 'browse-downloads'[\s\S]{0,700}?run: \(\) => \{([\s\S]{0,300}?)\}/.exec(
    palette
  );
  assert.ok(downloadsCmd, 'the browse-downloads command must exist');
  assert.match(
    downloadsCmd[1],
    /app\.openBrowser\(app\.view\)/,
    'DownloadsPanel only renders inside BrowserView'
  );
});

test('the palette keeps its Tab trap wired to the tested helper', () => {
  assert.match(palette, /import \{ tabTarget \} from '\.\.\/focus-trap'/);
  assert.match(palette, /onkeydown=\{onDialogKey\}/);
});

test('Alt+K is reachable from a focused page, not just the app shell', () => {
  // The page is a separate native webview: its keydown never reaches
  // App.svelte, so the shim table and the browser map are the only doors.
  assert.match(
    browserKeys,
    /B\('openPalette', \['alt\+k'\]/,
    'the browser map must resolve Alt+K to openPalette'
  );
  const shim = read('../../src-tauri/src/browser_shim.js');
  assert.match(shim, /\['alt\+k', 'openPalette'/, 'the page shim must report Alt+K');
});

test('Alt+K is a global chord, not swallowed by an open overlay', () => {
  // It used to sit AFTER `if (layout.profileOpen) return;` - so the moment the
  // user opened the avatar menu to look for something, Alt+K silently died.
  const app = read('../App.svelte');
  const chord = app.indexOf('layout.commandPaletteOpen = !layout.commandPaletteOpen');
  const guard = app.indexOf('if (layout.profileOpen) return;');
  assert.ok(chord > 0, 'the Alt+K toggle must exist');
  assert.ok(guard > 0, 'the profile guard must exist');
  assert.ok(chord < guard, 'Alt+K must run before the profile/help overlay guards');
});

test('the profile menu has a visible door to the update notes', () => {
  // The history archive is useless if nothing opens it.
  const profile = read('./components/ProfileMenu.svelte');
  assert.match(profile, /whatsNew\.show\(\)/, 'a menu item must open the sheet');
  assert.match(profile, /Update notes/, 'and it must be labelled in plain words');
});

test("What's New renders the running build, never the staged marker", () => {
  const modal = read('./components/WhatsNewModal.svelte');
  assert.match(
    modal,
    /facts\.runningBuildId \|\| facts\.buildId/,
    'lookup follows the running binary'
  );
  assert.match(
    modal,
    /const release = \$derived\(verified \? whatsNewFor\(runningId\) : null\)/,
    'an unknown build must be null, not the placeholder rendered as notes'
  );
});

test("What's New history is capped at three and never repeats the current build", () => {
  const modal = read('./components/WhatsNewModal.svelte');
  assert.match(modal, /older\.slice\(1, 4\)/, 'exactly three older releases');
  assert.match(
    modal,
    /buildId\.toLowerCase\(\) !== runningId\.toLowerCase\(\)/,
    'the current build must be filtered out of history'
  );
});

test("What's New auto-opens once per running build, not only when staged", () => {
  const app = read('../App.svelte');
  assert.match(app, /t9\.whatsnew\.seen/, 'a build is shown once');
  assert.match(app, /runningBuildId \|\| b\?\.buildId/, 'keyed by the running build');
});

test("What's New shows Update Now only when a build is actually staged", () => {
  const modal = read('./components/WhatsNewModal.svelte');
  assert.match(
    modal,
    /\{#if staged\}[\s\S]{0,500}whatsNew\.updateNow\(\)/,
    'no staged binary, no update button'
  );
});
