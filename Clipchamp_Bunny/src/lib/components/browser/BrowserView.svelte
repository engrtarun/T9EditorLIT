<script lang="ts">
  /**
   * The browser view — Firefox's window, inside T9.
   *
   * Firefox 157's toolbar shape: round buttons and a pill-shaped address bar
   * on one chrome surface. The tabs do NOT get a strip of their own any more —
   * they are icon chips in the top bar (TopBar → TabChips), which gives every
   * page 40 px of height back. The content area below is an exact rectangle
   * the native child webview is positioned over (`browser_set_rect` gets this
   * element's bounding box). While no page webview exists — new tab, or the
   * dev preview — the area renders the speed dial / an iframe itself.
   *
   * Switching back to the editor unmounts this whole tree (App.svelte's
   * `{#if}`), which is also when the Rust side suspends every tab webview:
   * the zero-RAM rule, applied to browsing.
   */
  import UrlBar from './UrlBar.svelte';
  import SpeedDial from './SpeedDial.svelte';
  import OfflineHint from './OfflineHint.svelte';
  import DownloadsPanel from './DownloadsPanel.svelte';
  import HistoryPanel from './HistoryPanel.svelte';
  import BrowserMenu from './BrowserMenu.svelte';
  import UBlockPanel from './UBlockPanel.svelte';
  import { browser } from '../../stores/browser.svelte';
  import { newSwipe, swipeFeed } from '../../browser-swipe';
  import { downloads } from '../../stores/downloads.svelte';
  import { ublock } from '../../stores/ublock.svelte';
  import { app } from '../../stores/app.svelte';
  import { layout } from '../../stores/layout.svelte';
  import { menu } from '../../stores/menu.svelte';
  import { chrome } from '../../stores/chrome.svelte';
  import { whatsNew } from '../../stores/whatsnew.svelte';
  import {
    isTauri,
    browserViewClosed,
    browserSetRect,
    browserSetVisible,
    browserSetViewOpen,
    browserNote,
    onBrowserFullscreen
  } from '../../ipc';
  import { onMount } from 'svelte';

  const tab = $derived(browser.active);

  /** Back / forward ride the store's own history stack. */
  const canBack = $derived(browser.canBack());
  const canForward = $derived(browser.canForward());
  /** Brave/Chrome behaviour: the reload button becomes Stop while loading. */
  const loading = $derived(tab?.loading ?? false);

  // Wire the store to the native side once (browserShow + event listeners).
  // The rect effect below measures this element and keeps the child webview
  // aligned with it.
  let contentEl = $state<HTMLDivElement | null>(null);

  /** A page (YouTube's ⛶) is fullscreen — Rust grew its webview over the chrome. */
  let fullscreen = $state(false);

  /**
   * Resolves when the first measured rectangle has actually reached Rust.
   *
   * `browser_show` and `browser_set_rect` are two independent async commands.
   * A tab created in the same tick the view mounts used to reach show first,
   * read 0x0 and be refused - "nayi tab nahi khul rahi". Rust now waits
   * briefly too; this removes the race from the frontend instead of relying
   * on that timeout.
   */
  let rectReady: (() => void) | null = null;
  const rectSent = new Promise<void>((resolve) => {
    rectReady = resolve;
  });

  /** The view is gone; every async continuation must stop touching the page. */
  let dead = false;

  onMount(() => {
    browser.wireTauri();
    // The strip comes back from SQLite (localStorage mirror, then the old pin
    // file) before the first show. No webview is created here: a restored
    // YouTube tab must not start playing behind the dashboard. Only metadata
    // is restored, and the first show waits for the content box to be
    // measured, so `browser_show` can never race a 0x0 rect.
    //
    // Every step checks `dead`. The chain is async (SQLite + a measured rect),
    // and the user can leave the browser before it resolves - that leaked
    // `showActive()` is what put a pinned YouTube page full-screen over the
    // Home tab two seconds *after* the view had closed.
    void (async () => {
      await browserSetViewOpen(true);
      if (dead) return;
      browser.markViewOpen();
      // The strip is metadata; the page is the product. A storage read that
      // never settles used to hold this chain forever: the tab sat on
      // "khul raha hai…" and only the reload button (which calls `nudge`
      // directly) brought it up. Race it - a late restore still lands, it just
      // cannot gate the first paint.
      const restored = await Promise.race([
        browser.restoreSession().then(
          () => 'done' as const,
          (err) => {
            browserNote(`mount -> restore failed: ${String(err)}`);
            return 'failed' as const;
          }
        ),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1500))
      ]);
      if (dead) return;
      browserNote(`mount -> restore ${restored} (tabs ${browser.tabs.length})`);
      await rectSent;
      if (dead) return;
      browserNote('mount -> rect ready, showActive');
      browser.showActive();
    })();
    // One poll at mount: the daemon recovers unfinished downloads from their
    // sidecars, and the toolbar badge must show them without opening the panel.
    downloads.boot();
    // uBlock: disk status from the daemon, runtime truth from WebView2. The
    // folder is already unpacked by the time a tab exists; this only reports.
    ublock.boot();
    // Two-finger swipe → prev/next tab over THIS window's own chrome (the
    // dial, the toolbars). Page content lives in a native child HWND and
    // never reaches this listener — `browser_shim.js` carries the same
    // gesture for that half. Passive on purpose: a gesture must never block
    // a real scroll.
    const swipe = newSwipe();
    const onSwipeWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // pinch-zoom belongs to Chromium
      let dx = e.deltaX;
      let dy = e.deltaY;
      if (e.deltaMode === 1) {
        dx *= 16;
        dy *= 16;
      } else if (e.deltaMode === 2) {
        dx *= window.innerWidth;
        dy *= window.innerHeight;
      }
      const go = swipeFeed(swipe, Date.now(), dx, dy);
      if (go) browser.cycle(go);
    };
    window.addEventListener('wheel', onSwipeWheel, { passive: true });
    // Fullscreen: the chrome's rows are covered by the grown webview anyway,
    // so they only need to stop painting (no layout change — a layout change
    // here would feed a new rect back to Rust mid-fullscreen).
    let offFullscreen: (() => void) | null = null;
    void onBrowserFullscreen(({ id, on }) => {
      if (browser.activeId !== id) return;
      fullscreen = on;
    })
      .then((off) => {
        if (dead) off();
        else offFullscreen = off;
      })
      .catch(() => {
        /* dev preview: no native event bus */
      });
    return () => {
      dead = true;
      offFullscreen?.();
      fullscreen = false;
      window.removeEventListener('wheel', onSwipeWheel);
      ublock.dispose();
      // The whole browser tree unmounts (App.svelte's {#if}): sweep EVERY
      // tab webview (kept ones included) so the 500 MB budget holds while
      // the editor is open. Nothing page-live survives the view. The Ctrl+H
      // panel starts closed next time, like Firefox's own history sidebar.
      browser.historyOpen = false;
      // Closed from the frontend's point of view before Rust even hears
      // about it: any navigation ticked during unmount is deferred, not
      // sent as a doomed browser_show.
      browser.markViewClosed();
      // Tell Rust first, then sweep: a queued `browser_show` from the mount
      // chain must be refused, not turned into a page over the dashboard.
      void browserSetViewOpen(false);
      void browserViewClosed();
    };
  });

  // Last tab closed (Ctrl+W or the ✕): there is nothing left to browse —
  // the browser closes and the screen that opened it comes back. The
  // `hadTabs` guard stops the effect from closing a browser that was
  // opened onto the speed dial with zero tabs.
  let hadTabs = false;
  $effect(() => {
    if (browser.tabs.length > 0) {
      hadTabs = true;
    } else if (hadTabs) {
      void browserNote('screen -> close browser (tab strip emptied)');
      app.closeBrowser();
    }
  });

  // Durable strip: one reactive read covers add/close/switch/navigate, and
  // `persistSession` coalesces the burst into one write per tick. The SQLite
  // copy is the one that survives a crash or a Task Manager kill; the
  // localStorage mirror only makes the next paint instant.
  $effect(() => {
    browser.persistSession();
  });

  // Keep the native webview's rect aligned with the content area. The
  // effect re-runs whenever the container's box changes (tab strip grows,
  // downloads panel opens, window resizes) because the ResizeObserver
  // writes into the `rect` signal.
  let rect = $state({ x: 0, y: 0, width: 0, height: 0 });
  // Debounce: the ResizeObserver fires on every sub-pixel change during a
  // CSS transition (menu / panel open). Each call is an IPC round trip that
  // marshals onto the main thread, and a flood of them is what made the
  // browser feel frozen ("buttons not responding") while a panel animated.
  let rectTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * The last rectangle actually sent. The ResizeObserver also fires for
   * sub-pixel changes that round to the same box; every duplicate was a full
   * IPC trip onto the main thread (the diag log showed dozens a minute for a
   * page that had not moved at all). Whole pixels only — the native side
   * positions whole pixels.
   */
  let lastSent = { x: -1, y: -1, width: -1, height: -1 };

  function applyRect(r: { x: number; y: number; width: number; height: number }) {
    if (r.width <= 0 || r.height <= 0) return;
    const next = {
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(r.width),
      // -1 safety margin so the native webview can never paint over the
      // panel header sitting immediately below the content box. In F11
      // fullscreen nothing sits below the content — it runs to the window
      // edge — and that hairline showed as a 1px line of app background
      // under a full-screen page.
      height: Math.max(1, Math.round(r.height) - (chrome.fullscreen ? 0 : 1))
    };
    if (
      next.x === lastSent.x &&
      next.y === lastSent.y &&
      next.width === lastSent.width &&
      next.height === lastSent.height
    ) {
      return;
    }
    lastSent = next;
    void browserSetRect(next.x, next.y, next.width, next.height).then(() => {
      rectReady?.();
      rectReady = null;
    });
  }

  function pushRect(r: { x: number; y: number; width: number; height: number }) {
    if (rectTimer) clearTimeout(rectTimer);
    rectTimer = setTimeout(() => applyRect(r), 30);
  }
  $effect(() => {
    const el = contentEl;
    if (!el || !isTauri()) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      rect = { x: r.left, y: r.top, width: r.width, height: r.height };
      pushRect(rect);
    });
    ro.observe(el);
    // Seed the first measurement immediately (RO fires async).
    const r = el.getBoundingClientRect();
    rect = { x: r.left, y: r.top, width: r.width, height: r.height };
    pushRect(rect);
    return () => {
      if (rectTimer) clearTimeout(rectTimer);
      ro.disconnect();
    };
  });

  // When the downloads panel toggles, re-measure right away — the native
  // webview must never sit over the panel's header buttons, even for a
  // frame. (The RO above catches it too, but this is synchronous.)
  let rectMountRun = true;
  $effect(() => {
    downloads.open;
    const el = contentEl;
    if (!el || !isTauri()) return;
    // The RO seed above already sends the first rect. A second one in the
    // first frame after a cold create raced `browser_show`'s create+navigate
    // and re-laid the page mid-load (heavy sites came up needing a refresh).
    if (rectMountRun) {
      rectMountRun = false;
      return;
    }
    requestAnimationFrame(() => {
      const r = el.getBoundingClientRect();
      applyRect({ x: r.left, y: r.top, width: r.width, height: r.height });
    });
  });

  // Every DOM overlay that can cross the content rect — the 9-dots tools
  // panel, the top bar's profile popover, the settings / help dialogs, a
  // right-click menu — is painted *under* a native child webview, so its
  // lower half used to disappear behind the page. Park the page while any of
  // them is open; audio and page state survive because nothing is closed.
  let lastVisible: boolean | null = null;
  $effect(() => {
    const open =
      layout.toolsOpen ||
      layout.profileOpen ||
      layout.settingsOpen ||
      layout.helpOpen ||
      browser.searchPickerOpen ||
      ublock.panelOpen ||
      // What's New is app-level (mounted at the root), so it also crosses the
      // page rect: without this the native webview painted over it and only
      // the modal's top edge showed behind the page.
      whatsNew.open ||
      // Alt+K. The palette is app-level too, and it was the one overlay
      // missing from this list: with a page up, the native webview painted
      // straight over the palette, so Alt+K looked like a dead shortcut.
      layout.commandPaletteOpen ||
      !!menu.current;
    if (!isTauri()) return;
    const visible = !open;
    // Only IPC on a real change. At mount (and on every same-state re-run)
    // this used to fire a restore call into the cold-create race above.
    if (visible === lastVisible) return;
    lastVisible = visible;
    // The log used to say only "parked"/"restored", so a page that flashed
    // every second had no named cause. Say *which* overlay asked for it.
    if (open) {
      const which = [
        layout.toolsOpen && 'tools',
        layout.profileOpen && 'profile',
        layout.settingsOpen && 'settings',
        layout.helpOpen && 'help',
        browser.searchPickerOpen && 'search-picker',
        ublock.panelOpen && 'ublock',
        whatsNew.open && 'whats-new',
        !!menu.current && 'menu'
      ]
        .filter(Boolean)
        .join('+');
      browserNote(`overlay -> park (${which})`);
    }
    void browserSetVisible(visible);
  });
  /**
   * The shield button opens the real uBOL control panel for the active tab's
   * host, not the generic browser menu. Host extraction is best-effort — a
   * fresh dial has no URL, and the panel then says so honestly.
   */
  function currentHost(): string {
    try {
      const u = browser.active?.url;
      return u ? new URL(u).hostname : '';
    } catch {
      return '';
    }
  }

  function toggleUblock(): void {
    if (ublock.panelOpen) ublock.closePanel();
    else void ublock.openPanel(currentHost());
  }
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col bg-nc-bg text-nc-txt">
  <!-- ── chrome: address bar only; the tabs live up in the top bar ───────── -->
  <div
    class="shrink-0 border-b border-nc-line bg-nc-panel"
    data-t9-chrome
    role="presentation"
    class:invisible={fullscreen && !chrome.fullscreenRevealed}
    class:hidden={chrome.fullscreen && !chrome.fullscreenRevealed}
    onmouseleave={(e) => {
      const to = e.relatedTarget as Element | null;
      if (to && to.closest('[data-t9-chrome]')) return;
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      if (to === null && e.clientY < r.bottom - 2) return;
      chrome.hideFullscreenChrome();
    }}
  >
    <div class="flex h-10 items-center gap-0.5 px-2 pb-1.5">
      <button
        type="button"
        disabled={!canBack}
        onclick={() => browser.back()}
        class="grid h-8 w-8 place-items-center rounded-full text-nc-mut transition-colors hover:bg-nc-panel-2 hover:text-nc-txt disabled:opacity-35 disabled:hover:bg-transparent"
        title="Back"
        aria-label="Go back"
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
        >
          <path d="M15 5l-7 7 7 7" />
        </svg>
      </button>
      <button
        type="button"
        disabled={!canForward}
        onclick={() => browser.forward()}
        class="grid h-8 w-8 place-items-center rounded-full text-nc-mut transition-colors hover:bg-nc-panel-2 hover:text-nc-txt disabled:opacity-35 disabled:hover:bg-transparent"
        title="Forward"
        aria-label="Go forward"
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
        >
          <path d="M9 5l7 7-7 7" />
        </svg>
      </button>
      <button
        type="button"
        onclick={() => (loading ? browser.stopLoading() : browser.reload())}
        class="relative grid h-8 w-8 place-items-center rounded-full transition-colors hover:bg-nc-panel-2
               {loading ? 'text-nc-brand' : 'text-nc-mut hover:text-nc-txt'}"
        title={loading ? 'Stop loading (Esc)' : 'Reload (Ctrl+R)'}
        aria-label={loading ? 'Stop loading' : 'Reload page'}
      >
        {#if loading}
          <!-- Brave/Chrome: refresh turns into a stop while the page loads. -->
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.1"
            stroke-linecap="round"
          >
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        {:else}
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
          >
            <path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5" />
          </svg>
        {/if}
      </button>

      <!-- Home: Firefox's house, straight to the speed dial. Always live —
           "home" here is the browser's own new-tab page, never a guess. -->
      <button
        type="button"
        onclick={() => browser.goHome()}
        class="grid h-8 w-8 place-items-center rounded-full text-nc-mut transition-colors hover:bg-nc-panel-2 hover:text-nc-txt"
        title="Home — speed dial (Alt+Home)"
        aria-label="Home"
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          stroke-linejoin="round"
        >
          <path d="M4 11.5l8-7 8 7" />
          <path d="M6.5 10v10h4.5v-5.5h2V20h4.5V10" />
        </svg>
      </button>

      <!-- Firefox's fullscreen (F11) - the diagonal-arrows door, right beside
           Home exactly like the user's screenshot. The settings switch hides
           it; the F11 key and the app-top-bar copy are separate switches. -->
      {#if chrome.fullscreenToolbar}
        <button
          type="button"
          onclick={() => void chrome.toggleFullscreen()}
          class="grid h-8 w-8 place-items-center rounded-full transition-colors hover:bg-nc-panel-2
                 {chrome.fullscreen ? 'text-nc-brand' : 'text-nc-mut hover:text-nc-txt'}"
          title={chrome.fullscreen ? 'Exit fullscreen (F11)' : 'Fullscreen — poora window (F11)'}
          aria-label={chrome.fullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
          aria-pressed={chrome.fullscreen}
        >
          {#if chrome.fullscreen}
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M20 10h-6V4M14 10l7-7M4 14h6v6M10 14l-7 7" />
            </svg>
          {:else}
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7" />
            </svg>
          {/if}
        </button>
      {/if}

      <div class="mx-1 min-w-0 flex-1">
        <UrlBar />
      </div>

      <!--
        uBlock Origin Lite's status, where Firefox's shield sits. There is no
        per-page blocked counter to show — filtering happens inside WebView2
        and uBOL exposes no number — so this is the honest version: a shield
        and a live dot (green loaded, red missing, grey unknown). Clicking it
        opens the menu, whose Add-ons section shows the full truth.
      -->
      <button
        type="button"
        onclick={() => toggleUblock()}
        class="relative grid h-8 w-8 place-items-center rounded-full transition-colors hover:bg-nc-panel-2
               {ublock.runtime === 'loaded'
          ? 'text-emerald-400'
          : ublock.runtime === 'missing'
            ? 'text-red-400'
            : 'text-nc-mut hover:text-nc-txt'}"
        title={ublock.runtime === 'loaded'
          ? `uBlock Origin Lite active — click for controls${ublock.version ? ` · v${ublock.version}` : ''}`
          : ublock.runtime === 'missing'
            ? 'Ad blocker WebView2 me load nahi hua — menu me check karo'
            : 'Ad blocker status abhi pata nahi'}
        aria-label="Ad blocker status"
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linejoin="round"
        >
          <path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" />
          {#if ublock.runtime === 'loaded'}
            <path d="M9 12l2 2 4-4" />
          {/if}
        </svg>
        <span
          class="absolute right-1.5 bottom-1.5 h-1.5 w-1.5 rounded-full ring-2 ring-nc-panel
                 {ublock.runtime === 'loaded'
            ? 'bg-emerald-400'
            : ublock.runtime === 'missing'
              ? 'bg-red-400'
              : 'bg-nc-mut-2'}"
        ></span>
      </button>

      <!-- downloads: opens the panel, shows the running count -->
      <button
        type="button"
        onclick={() => downloads.toggle()}
        class="relative grid h-8 w-8 place-items-center rounded-full text-nc-mut transition-colors hover:bg-nc-panel-2 hover:text-nc-txt"
        title="Downloads"
        aria-label="Show downloads"
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
        >
          <path d="M12 4v11M7 11l5 5 5-5M5 20h14" />
        </svg>
        {#if downloads.activeCount > 0}
          <span
            class="absolute -top-0.5 -right-0.5 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-nc-brand px-0.5 text-[9px] leading-none font-bold text-white"
          >
            {downloads.activeCount}
          </span>
        {/if}
      </button>

      <!--
        The Firefox hamburger. Everything that is not an everyday control
        lives here: downloads, history, bookmarks, speed dial, page source,
        the fast download, shortcuts, zoom, uBlock and downloader settings.
        It is a layout sheet, not a popover — the page is a native child
        webview and would paint above any floating menu.
      -->
      <button
        type="button"
        onclick={() => browser.toggleSettings()}
        class="grid h-8 w-8 place-items-center rounded-full transition-colors
               {browser.settingsOpen
          ? 'bg-nc-panel-2 text-nc-brand'
          : 'text-nc-mut hover:bg-nc-panel-2 hover:text-nc-txt'}"
        title="Menu (settings, bookmarks, downloads)"
        aria-label="Open browser menu"
        aria-expanded={browser.settingsOpen}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
        >
          <path d="M4 7h16M4 12h16M4 17h16" />
        </svg>
      </button>
    </div>
  </div>

  <!-- ── the menu sheet (takes layout space, never floats over the page) ── -->
  <UBlockPanel />
  <BrowserMenu />

  <!-- Page-load pulse: Brave's own cue that something is happening, even
       when the page itself is still the old frame. 2px, never a layout jump. -->
  <div
    class="relative shrink-0 overflow-hidden transition-[height] duration-150 {loading
      ? 'h-0.5'
      : 'h-0'}"
    aria-hidden="true"
  >
    {#if loading}
      <div class="t9-loadbar text-nc-brand"></div>
    {/if}
  </div>

  <!-- ── content: the exact rect the native webview covers ───────────── -->
  <div bind:this={contentEl} class="relative min-h-0 flex-1" data-focus="browser-content">
    <!-- Tab-switch wipe: a brand streak that travels the way the finger went.
         `{#key}` remounts it so every switch replays it. It sits over OUR own
         DOM (the dial, the dev iframe) — the native page webview is a child
         HWND and cannot be slid, which is why the header chips carry the same
         motion in every state. -->
    {#key browser.switchSeq}
      {#if browser.switchSeq > 0}
        <div class="pointer-events-none absolute inset-0 z-10 overflow-hidden" aria-hidden="true">
          <div class="t9-switch-wipe" style="--dir: {browser.switchDir}"></div>
        </div>
      {/if}
    {/key}
    {#if !tab || tab.url === 'about:blank'}
      <SpeedDial />
      <!-- "net band hai" — bottom-right of the dial, no text, only while the
           platform says the machine is offline -->
      <OfflineHint />
    {:else if !isTauri()}
      <!--
        Dev preview only: an iframe stands in for the native webview so the
        chrome can be styled against real pages. Most sites refuse framing
        (X-Frame-Options) — that is a preview limitation, not a bug.
      -->
      <iframe
        src={tab.url}
        title={tab.title}
        class="h-full w-full border-0 bg-white"
        sandbox="allow-scripts allow-same-origin allow-forms"
      ></iframe>
    {:else}
      <!--
        Desktop: the Rust side positions `tab-{id}` over this box. This
        text is only honest while the page is actually loading — a live
        webview covers the whole box the moment it is positioned, and a
        finished page that stays "loading" was exactly the invisible-webview
        bug (rect measured as 0×0), so the lie had to go too.
      -->
      <div class="grid h-full w-full place-items-center bg-nc-bg">
        {#if tab.loading}
          <div class="flex flex-col items-center gap-3">
            <span
              class="h-8 w-8 animate-spin rounded-full border-2 border-nc-line border-t-nc-brand"
              aria-hidden="true"
            ></span>
            <p class="text-[13px] text-nc-mut">{tab.title} khul raha hai…</p>
          </div>
        {/if}
      </div>
    {/if}
  </div>

  <!-- ── downloads ───────────────────────────────────────────────────── -->
  <DownloadsPanel />
  <!-- ── history (Ctrl + H) ─────────────────────────────────────────── -->
  <HistoryPanel />
</div>

<style>
  /* Indeterminate, because WebView2 does not expose byte progress. It is
     honest about direction (left → right) without inventing a percentage. */
  .t9-loadbar {
    position: absolute;
    inset: 0;
    background: linear-gradient(
      90deg,
      transparent 0%,
      currentcolor 30%,
      currentcolor 70%,
      transparent 100%
    );
    animation: t9-load-slide 1.1s ease-in-out infinite;
  }

  @keyframes t9-load-slide {
    from {
      transform: translateX(-100%);
    }
    to {
      transform: translateX(100%);
    }
  }

  /* One sweep per tab switch, in `switchDir`'s direction: +1 enters from the
     right and leaves left (next tab), −1 the mirror. `--dir` is a plain
     number, so calc() can multiply it into a percentage. */
  .t9-switch-wipe {
    position: absolute;
    inset: -12% 0;
    background: linear-gradient(
      90deg,
      transparent 0%,
      rgba(77, 141, 255, 0.15) 45%,
      rgba(245, 247, 250, 0.1) 55%,
      transparent 100%
    );
    transform: translateX(calc(var(--dir, 1) * 110%));
    animation: t9-switch-wipe 280ms cubic-bezier(0.2, 0.8, 0.2, 1) forwards;
  }

  @keyframes t9-switch-wipe {
    to {
      transform: translateX(calc(var(--dir, 1) * -110%));
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .t9-loadbar {
      animation-duration: 2.6s;
    }
    .t9-switch-wipe {
      display: none;
    }
  }
</style>
