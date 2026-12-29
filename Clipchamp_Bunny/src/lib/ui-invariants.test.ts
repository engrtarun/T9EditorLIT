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
  assert.match(modal, /past\.slice\(1, 4\)/, 'exactly three older releases');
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

/* --------------------------------------------------------------------------
 * eb54a2a follow-up: four keyboard/stacking bugs found by reading the code
 * -------------------------------------------------------------------------- */

test("What's New is a real modal: focus, Tab trap, Escape, backdrop", () => {
  const modal = read('./components/WhatsNewModal.svelte');
  assert.match(modal, /tabindex="-1"/, 'the sheet itself must be focusable');
  assert.match(modal, /panel\.focus\(\)/, 'focus moves into the sheet on open');
  assert.match(modal, /tabTarget\(/, 'Tab wraps inside the sheet');
  assert.match(modal, /onkeydown=\{onKey\}/, 'the sheet handles its own keys');
  assert.match(modal, /e\.key === 'Escape'[\s\S]{0,200}whatsNew\.hide\(\)/, 'Escape closes');
  assert.match(modal, /onclick=\{onBackdrop\}/, 'the backdrop is a close target');
});

test("What's New sits above every other overlay, not under the palette", () => {
  const modal = read('./components/WhatsNewModal.svelte');
  const z = /z-\[(\d+)\]/.exec(modal);
  assert.ok(z, 'the sheet declares a z-index');
  assert.ok(Number(z[1]) >= 450, `z-index ${z?.[1]} must clear the palette (420)`);
});

test('App gives the update sheet the keyboard while it is open', () => {
  const app = read('../App.svelte');
  assert.match(
    app,
    /if \(whatsNew\.open\) \{[\s\S]{0,200}whatsNew\.hide\(\)/,
    'Escape/other keys must not leak to the app behind the sheet'
  );
  assert.match(
    app,
    /whatsNew\.hide\(\);\s*layout\.commandPaletteOpen = !layout\.commandPaletteOpen/,
    'Alt+K closes the sheet before opening the palette'
  );
});

test('the address bar cancels on Escape and follows the active tab', () => {
  const bar = read('./components/browser/UrlBar.svelte');
  assert.match(bar, /onkeydown=\{onInputKey\}/, 'the input owns its Escape');
  assert.match(bar, /e\.key !== 'Escape'/, 'only Escape is handled here');
  assert.match(bar, /draft = url;\s*return;/, 'first Escape restores the real URL');
  assert.match(bar, /nextDraft\(/, 'the tab-change rule lives in the tested helper');
});

test('the deploy stamps release notes for the build it installs', () => {
  const deploy = readFileSync(
    new URL('../../../sarkari_deploy/sarkariKaam.ps1', import.meta.url),
    'utf8'
  );
  assert.match(deploy, /whatsnew\.pending\.json/, 'notes are authored next to the change');
  assert.match(deploy, /notesBuildId/, 'the marker carries the exact build id');
  assert.match(deploy, /log -1 --format=%H -- \$notesRel/, 'stale notes are detected by commit');
  assert.match(deploy, /stale notes NOT stamped/, 'and refused, never shipped as new');
});

// M-009: dialog semantics belong on the panel, not the clickable backdrop.
test('Shortcuts and Settings put dialog semantics on the panel and trap focus', () => {
  for (const file of ['ShortcutsHelp.svelte', 'SettingsPanel.svelte']) {
    const src = read(`./components/${file}`);
    assert.doesNotMatch(
      src,
      /role="dialog"[^>]*onclick=/,
      `${file}: dialog role must not sit on the clickable backdrop`
    );
    assert.match(src, /role="presentation"/, `${file}: backdrop is presentational`);
    assert.match(src, /onkeydown=\{onBackdropKey\}/, `${file}: backdrop has its keyboard handler`);
    assert.match(
      src,
      /bind:this=\{panel\}[\s\S]{0,300}role="dialog"[\s\S]{0,300}tabindex="-1"/,
      `${file}: focusable modal panel owns the dialog role`
    );
    assert.match(src, /onPanelKey/, `${file}: panel handles Tab`);
    assert.match(src, /panel\.focus\(\)/, `${file}: focus moves into the dialog on open`);
    assert.match(src, /tabTarget\(/, `${file}: Tab wraps inside the dialog`);
  }
});

test("What's New prefers the notes the deploy stamped for this build", () => {
  const modal = read('./components/WhatsNewModal.svelte');
  assert.match(modal, /facts\.notesBuildId === runningId/, 'only this build\u2019s stamp is used');
  assert.match(
    modal,
    /const current = \$derived\(stamped \?\? release\)/,
    'stamp wins, bundle is fallback'
  );
});

// M-001: the open-effect must not call open() tracked, or the renderer freezes.
test('command palette open effect uses untrack around open()', () => {
  assert.match(
    palette,
    /untrack\(\(\) => open\(\)\)/,
    'open() reads/writes its own reactive state; running it tracked re-fires this effect'
  );
  assert.match(palette, /import \{ untrack \} from 'svelte'/, 'untrack must be imported');
});

// M-004: open-in-browser from a tool panel navigates before BrowserView mounts.
test('a pre-mount navigation is deferred and replayed, never sent as a refused show', () => {
  const store = read('./stores/browser.svelte.ts');
  const view = read('./components/browser/BrowserView.svelte');
  assert.match(
    store,
    /if \(!this\.viewOpen\) \{[\s\S]{0,200}this\.deferredShow =/,
    'nudge must hold the show while the view is not open'
  );
  assert.match(
    store,
    /showActive\(\): void \{[\s\S]{0,500}const deferred = this\.deferredShow;/,
    'showActive must replay the held navigation after mount'
  );
  assert.match(
    view,
    /await browserSetViewOpen\(true\);\s*if \(dead\) return;\s*browser\.markViewOpen\(\);/,
    'the gate opens only after Rust acknowledges view_open'
  );
  assert.match(view, /browser\.markViewClosed\(\);/, 'unmount must close the gate');
});
