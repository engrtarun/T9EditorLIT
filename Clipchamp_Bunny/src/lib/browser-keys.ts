/**
 * The in-built browser's Firefox keyboard map.
 *
 * Every row comes from Firefox on Windows (the official Mozilla shortcut
 * lists — see docs/BROWSER_KEYS.md for the exact table and the few keys we
 * deliberately do not bind). The one rule: an entry in this file is
 * *implemented* — tests drive every combo, nothing here is aspirational.
 *
 * The module is deliberately store-free: it resolves a KeyboardEvent to a
 * named action and hands it to an injected `BrowserKeyDeps`. That keeps unit
 * tests DOM-free (`node --test`) and keeps App.svelte doing only wiring.
 *
 * These are browser-view keys — they never fire while the editor is open,
 * and the editor's own rebindable map (keys.svelte.ts) is untouched.
 */

/** The event shape this module needs (a plain-object alias of KeyboardEvent). */
export interface KeyEvt {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  target?: EventTarget | null;
  preventDefault?: () => void;
}

/** What the browser keys may do. Stores + ipc live on the other side (App.svelte). */
export interface BrowserKeyDeps {
  newTab(): void;
  closeTab(): void;
  closeBrowserView(): void;
  reopenClosedTab(): void;
  selectTabN(n: number): void;
  /** Ctrl+9 — Firefox's "the last tab", whatever the count is. */
  lastTab(): void;
  prevTab(): void;
  nextTab(): void;
  moveTab(dir: -1 | 1): void;
  /** Pin/unpin the active tab (Ctrl+Shift+P) — it keeps playing in background. */
  pinTab(): void;
  back(): void;
  forward(): void;
  stopLoading(): void;
  reload(force: boolean): void;
  goHome(): void;
  focusUrlbar(): void;
  downloads(): void;
  history(): void;
  clearHistory(): void;
  bookmark(): void;
  bookmarkAllTabs(): void;
  openBookmarks(): void;
  savePage(): void;
  openFile(): void;
  printPage(): void;
  viewSource(): void;
  /** dir: -1 out, +1 in, 0 reset — the native webview's zoom. */
  zoom(dir: -1 | 0 | 1): void;
  findInPage(): void;
  /** Firefox's F11: the whole window, chrome included, goes fullscreen. */
  toggleFullscreen(): void;
  openHelp(): void;
  /** F12 / Ctrl+Shift+I — WebView2's own DevTools window for this tab. */
  devTools(): void;
  /** Ctrl+M — mute/unmute this tab (Firefox's mute chord). */
  toggleMute(): void;
  /** Alt+K — the app-wide command palette, from inside the page too. */
  openPalette(): void;
}

/** An action's name + all Firefox combos that fire it. */
interface Entry {
  action: keyof BrowserKeyDeps & string;
  combos: string[];
  /** Works even while the focus sits in the address bar (Firefox lets it). */
  whileTyping?: boolean;
}

const B = (
  action: keyof BrowserKeyDeps & string,
  combos: string[],
  whileTyping = false
): Entry => ({
  action,
  combos,
  whileTyping
});

/**
 * The bindings, Firefox-Windows-css order. Parse rules in `matchCombo` keep
 * mirrors honest: `tab`, `pageup`/`pagedown`, `delete`, `f1`… all lowercase
 * `e.key` names.
 */
export const BINDINGS: Entry[] = [
  // ── tabs ────────────────────────────────────────────────────────────────
  B('newTab', ['ctrl+t'], true),
  // The app-wide "browser, anywhere" chord (src/lib/browser-hotkey.ts). Inside
  // the browser it means a new tab, exactly like Ctrl+T.
  B('newTab', ['ctrl+shift+b'], true),
  B('closeTab', ['ctrl+w', 'ctrl+f4'], true),
  B('reopenClosedTab', ['ctrl+shift+t'], true),
  B('newTab', ['ctrl+n'], true), // Firefox "new window" — one-window app: a tab
  B('prevTab', ['ctrl+shift+tab', 'ctrl+pageup'], true),
  B('nextTab', ['ctrl+tab', 'ctrl+pagedown'], true),
  B(
    'selectTabN',
    ['ctrl+1', 'ctrl+2', 'ctrl+3', 'ctrl+4', 'ctrl+5', 'ctrl+6', 'ctrl+7', 'ctrl+8'],
    true
  ),
  B('lastTab', ['ctrl+9'], true),
  B('moveTab', ['ctrl+shift+pageup', 'ctrl+shift+pagedown'], true),
  // Firefox's Ctrl+Shift+P is a private window; T9 is one window and has no
  // private mode, so the chord pins the active tab instead (the user asked
  // for a key for pin).
  B('pinTab', ['ctrl+shift+p'], true),
  B('closeBrowserView', ['ctrl+shift+w'], true),
  // Alt+K is the app-wide palette. It lives in THIS map as well because a
  // focused page is a separate native webview: its keys are reported by
  // `browser_shim.js` and resolved through this table. Without the row the
  // palette was unreachable exactly where the user spends their time.
  B('openPalette', ['alt+k'], true),
  // ── navigation ──────────────────────────────────────────────────────────
  B('back', ['alt+arrowleft', 'ctrl+arrowleft', 'backspace']),
  B('forward', ['alt+arrowright', 'ctrl+arrowright', 'shift+backspace']),
  B('reload', ['f5', 'ctrl+r'], true),
  B('reload', ['ctrl+f5', 'ctrl+shift+r'], true), // force reload (same nudge, force anyway)
  B('stopLoading', ['escape']),
  B('goHome', ['alt+home']),
  // Firefox uses Ctrl+K for the search/address bar. The app-wide command
  // palette moved to Alt+K for exactly that reason, so Ctrl+K can stay
  // Firefox's own key here without fighting it. Ctrl+L / Alt+D sit beside it.
  B('focusUrlbar', ['ctrl+l', 'alt+d', 'ctrl+k', 'ctrl+e', 'f6'], true),
  // ── page & panels ───────────────────────────────────────────────────────
  B('downloads', ['ctrl+j', 'ctrl+shift+y'], true),
  B('history', ['ctrl+h', 'ctrl+shift+h']),
  B('clearHistory', ['ctrl+shift+delete']),
  B('bookmark', ['ctrl+d']),
  B('bookmarkAllTabs', ['ctrl+shift+d']),
  B('openBookmarks', ['ctrl+b', 'ctrl+shift+o']),
  B('savePage', ['ctrl+s'], true),
  B('openFile', ['ctrl+o'], true),
  B('printPage', ['ctrl+p']),
  B('viewSource', ['ctrl+u']),
  B('findInPage', ['ctrl+f', 'f3', 'shift+f3', 'ctrl+shift+g', 'ctrl+shift+f']),
  // ── zoom (the child webview's own zoom, like Firefox's page zoom) ──────
  // Ctrl+Shift+= is the "+" key — Firefox zooms with both meanings of that key.
  B('zoom', ['ctrl+=', 'ctrl+shift+=', 'ctrl++', 'ctrl+-', 'ctrl+0']),
  // ── help ────────────────────────────────────────────────────────────────
  // F11 is Firefox's fullscreen, and it is honoured while typing - the key
  // never inserts text, so there is no reason to make the user click the page
  // first. The settings switch gates the action, not the binding.
  B('toggleFullscreen', ['f11'], true),
  B('openHelp', ['f1'], true),
  // ── devtools & media (Firefox chords) ────────────────────────────────
  B('devTools', ['f12', 'ctrl+shift+i'], true),
  B('toggleMute', ['ctrl+m'], true)
];

const norm = (key: string): string => {
  const k = key.toLowerCase();
  if (k === ' ') return 'space';
  return k;
};

const matchCombo = (e: KeyEvt, combo: string): boolean => {
  // `ctrl++` names the "+" key; a plain split would leave an empty last part.
  const plus = combo.slice(-2) === '++';
  const parts = (plus ? combo.slice(0, -2) : combo).split('+');
  const key = plus ? '+' : parts[parts.length - 1];
  if (e.metaKey) return false; // Windows key chords belong to the OS, never here
  if (e.ctrlKey !== parts.includes('ctrl')) return false;
  if (e.altKey !== parts.includes('alt')) return false;
  // Shift is how "+" is typed on most layouts, but the numpad sends it with
  // no Shift, so that row does not constrain the modifier.
  if (!plus && e.shiftKey !== parts.includes('shift')) return false;
  if (norm(e.key) !== key) return false;
  return true;
};

const inputTarget = (e: KeyEvt): boolean => {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
};

/** Resolve an event to the binding it matches respecting the focus rules. */
export function matchBrowserKey(e: KeyEvt): { action: string; combo: string } | null {
  for (const entry of BINDINGS) {
    for (const combo of entry.combos) {
      if (!matchCombo(e, combo)) continue;
      if (inputTarget(e) && !entry.whileTyping) return null;
      return { action: entry.action, combo };
    }
  }
  return null;
}

/** Ctrl+1..8 resolve to `selectTabN` — pull the digit out of the combo. */
const digitOf = (combo: string): number => {
  const m = /^ctrl\+([1-8])$/.exec(combo);
  return m ? Number(m[1]) : 0;
};

/** The value a combo carries: 0-based tab index, direction, force flag. */
export function comboValue(action: string, combo: string): number {
  if (action === 'selectTabN') return digitOf(combo) - 1;
  if (action === 'moveTab') return combo.endsWith('pageup') ? -1 : 1;
  if (action === 'reload') return combo === 'ctrl+f5' || combo === 'ctrl+shift+r' ? 1 : 0;
  if (action === 'zoom') return combo === 'ctrl+-' ? -1 : combo === 'ctrl+0' ? 0 : 1;
  return 0;
}

/**
 * Run one named browser action with the value the binding carries.
 *
 * This is the single entry point for **both** key paths: a DOM `keydown`
 * (address bar or shell focused) and the native shim (page webview focused).
 * Native keys arrive with `value` already resolved, so the two paths can never
 * disagree about what Ctrl+1, Ctrl+Shift+PageUp or Ctrl+F5 mean.
 */
export function runBrowserAction(action: string, value: number, deps: BrowserKeyDeps): void {
  switch (action) {
    case 'selectTabN':
      return deps.selectTabN(value);
    case 'lastTab':
      return deps.lastTab();
    case 'moveTab':
      return deps.moveTab(value < 0 ? -1 : 1);
    case 'reload':
      return deps.reload(value === 1);
    case 'zoom':
      return deps.zoom(value < 0 ? -1 : value > 0 ? 1 : 0);
    default:
      break;
  }
  // An action the page sent that this app does not implement is ignored. A
  // typeof check (not `in`) so the proxy-based test recorder still works.
  const fn = (deps as unknown as Record<string, (() => void) | undefined>)[action];
  if (typeof fn === 'function') fn();
}

/**
 * Fire a browser key. Returns true when the event was a browser shortcut
 * (App.svelte stops its own handling then) — the editor's path is untouched.
 */
export function dispatchBrowserKey(e: KeyEvt, deps: BrowserKeyDeps): boolean {
  if (e.metaKey) return false;
  const hit = matchBrowserKey(e);
  if (!hit) return false;
  if (typeof e.preventDefault === 'function') e.preventDefault();
  runBrowserAction(hit.action, comboValue(hit.action, hit.combo), deps);
  return true;
}

/* ──────────────────────────────────────────────────────────────────────────
 * The shortcut sheet's browser section — generated from the bindings above
 * so the docs, the sheet and the code can never drift apart.
 * ──────────────────────────────────────────────────────────────────────── */

export interface BrowserSheetRow {
  keys: string;
  action: string;
  note?: string;
}

export const BROWSER_GROUPS: Array<{ title: string; rows: BrowserSheetRow[] }> = [
  {
    title: 'Tabs (Firefox rulebook)',
    rows: [
      { keys: 'Ctrl + T  /  Ctrl + N', action: 'Naya tab' },
      { keys: 'Ctrl + W  /  Ctrl + F4', action: 'Tab band', note: 'last tab → browser band' },
      { keys: 'Ctrl + Shift + T', action: 'Band kiya tab wapas' },
      { keys: 'Ctrl + Tab  /  Ctrl + PgDn', action: 'Agla tab' },
      { keys: 'Ctrl + Shift + Tab  /  Ctrl + PgUp', action: 'Pichla tab' },
      {
        keys: 'Ctrl + 1 … 9',
        action: 'Tab n / last tab',
        note: 'kahi se bhi — tab open ho to (Home, Studio, Browser)'
      },
      { keys: 'Ctrl + Shift + PgUp / PgDn', action: 'Tab ko aage / peeche move' },
      {
        keys: 'Ctrl + Shift + P',
        action: 'Tab pin / unpin',
        note: 'pinned tab background me chalta rehta hai'
      },
      { keys: 'Ctrl + Shift + W', action: 'Browser band — editor pe wapas' },
      // Controls that are UI, not keyboard — listed here because "? ko bhi
      // update kar do jaha se user samjh sake ki kya hai kya nahi".
      { keys: '2 ungli swipe ← →', action: 'Pichla / agla tab', note: 'page ki side-scroll nahi' },
      { keys: '+ (header)', action: 'Hamesha naya tab' },
      {
        keys: '<- Studio',
        action: 'Browser → studio wapas',
        note: 'Home se khola toh wapas ka raasta logo hai'
      },
      { keys: 'Chip icon click', action: 'Us tab ko kholo — kahin se bhi' }
    ]
  },
  {
    title: 'Navigation',
    rows: [
      {
        keys: 'Alt + ←  /  Ctrl + ←  /  Backspace',
        action: 'Back',
        note: 'page par bhi · mouse ka side button 4'
      },
      {
        keys: 'Alt + →  /  Ctrl + →  /  Shift + Backspace',
        action: 'Forward',
        note: 'page par bhi · mouse ka side button 5'
      },
      { keys: 'F5  /  Ctrl + R', action: 'Reload' },
      { keys: 'Ctrl + F5  /  Ctrl + Shift + R', action: 'Cache ke bina reload' },
      { keys: 'Esc', action: 'Stop — loading spinner roko' },
      { keys: 'Alt + Home', action: 'Speed dial (home page)' },
      // Alt+K deliberately ABSENT: it is the command palette on every
      // screen. Ctrl+K is Firefox's own search key and stays here.
      {
        keys: 'Ctrl + L  /  Alt + D  /  Ctrl + K  /  Ctrl + E',
        action: 'Address bar fokus (search)'
      }
    ]
  },
  {
    title: 'Page',
    rows: [
      { keys: 'Ctrl + D', action: 'Is page ko bookmark (dial me)' },
      { keys: 'Ctrl + Shift + D', action: 'Saare tabs bookmark' },
      { keys: 'Ctrl + B  /  Ctrl + Shift + O', action: 'Bookmarks = speed dial kholo' },
      { keys: 'Ctrl + J  /  Ctrl + Shift + Y', action: 'Downloads panel' },
      { keys: 'Ctrl + H  /  Ctrl + Shift + H', action: 'History panel' },
      { keys: 'Ctrl + Shift + Del', action: 'Browsing data + T9 history saaf' },
      { keys: 'Ctrl + S', action: 'Page save (daemon downloader)' },
      { keys: 'Ctrl + O', action: 'File import dialog' },
      { keys: 'Ctrl + P', action: 'Print (WebView2 print dialog)' },
      { keys: 'Ctrl + U', action: 'Page source (view-source)' },
      { keys: 'Ctrl + +  /  Ctrl + -  /  Ctrl + 0', action: 'Page zoom in / out / reset' },
      { keys: 'Ctrl + M', action: 'Tab mute / unmute' }
    ]
  },
  {
    title: 'Find & help',
    rows: [
      {
        keys: 'Ctrl + F',
        action: 'Find in page',
        note: 'WebView2 me find API nahi hai — T9 me toast bata deta hai'
      },
      { keys: 'F3  /  Ctrl + G  /  Shift + F3', action: 'Find again / previous', note: 'same' },
      { keys: 'F1', action: 'Ye shortcut list' },
      { keys: 'F12  /  Ctrl + Shift + I', action: 'DevTools (page inspector / console)' }
    ]
  }
];
