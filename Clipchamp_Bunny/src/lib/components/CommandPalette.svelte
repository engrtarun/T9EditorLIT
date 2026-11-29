<script lang="ts">
  /**
   * The command palette — Alt+K from anywhere in the app (Ctrl+K belongs to
   * the browser's address bar, Firefox's own search key).
   *
   * Research (2026): command palettes are the single most-expected power-user
   * affordance in a SaaS product with more than a handful of features. A menu
   * does not scale; a palette does. Every action in T9 lives behind one
   * keystroke here, plus the user's recent projects, so nothing is more than
   * three keystrokes away.
   *
   * It is a real focus trap: Esc closes, ↑/↓ move, Enter runs, Tab cycles
   * inside the dialog and never reaches the page behind it, a wheel over the
   * backdrop does not scroll the page, and closing puts focus back on the
   * control that opened it. Reduced Motion drops the entrance animation.
   */
  import { app } from '../stores/app.svelte';
  import { layout } from '../stores/layout.svelte';
  import { mode } from '../stores/mode.svelte';
  import { project } from '../stores/project.svelte';
  import { toast } from '../stores/toast.svelte';
  import { appearance } from '../stores/appearance.svelte';
  import { browser } from '../stores/browser.svelte';
  import { downloads } from '../stores/downloads.svelte';
  import { defaultDbPath, loadProjects, askAi } from '../ipc';
  import type { RustProject } from '../ipc';
  import { tabTarget } from '../focus-trap';
  import { fly, fade } from 'svelte/transition';
  import { untrack } from 'svelte';
  import { backOut, cubicOut } from 'svelte/easing';

  interface Cmd {
    id: string;
    label: string;
    hint?: string;
    group: string;
    run: () => void;
  }

  let query = $state('');
  let active = $state(0);
  let inputEl = $state<HTMLInputElement | null>(null);
  let panelEl = $state<HTMLElement | null>(null);
  /** Where focus was before the palette opened — restored when it closes. */
  let restoreTo: HTMLElement | null = null;
  let projects = $state<RustProject[]>([]);
  let loadingProjects = $state(false);
  /** Ask-Gemini state for the palette's AI row. */
  let aiAnswer = $state('');
  let aiLoading = $state(false);
  let aiNav = $state('none');
  let aiError = $state('');

  const reduceMotion = $derived(
    typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
  );

  const baseCommands = $derived<Cmd[]>([
    {
      id: 'new-project',
      label: 'New project',
      hint: 'Create',
      group: 'Actions',
      run: () => {
        app.openNewProject();
        close();
      }
    },
    {
      id: 'go-home',
      label: 'Go to Home',
      hint: 'Dashboard',
      group: 'Navigate',
      run: () => {
        app.goHome('home');
        close();
      }
    },
    {
      id: 'go-cloud',
      label: 'Go to T9 Cloud',
      hint: 'AI APIs · keys',
      group: 'Navigate',
      run: () => {
        app.goHome('cloud');
        close();
      }
    },
    {
      id: 'go-trash',
      label: 'Go to Trash',
      hint: 'Bin',
      group: 'Navigate',
      run: () => {
        app.goHome('trash');
        close();
      }
    },
    {
      id: 'open-browser',
      label: 'Open browser',
      hint: 'Ctrl+Shift+B',
      group: 'Navigate',
      run: () => {
        app.openBrowser(app.view);
        close();
      }
    },
    {
      id: 'open-editor',
      label: 'Open editor',
      hint: 'Workspace',
      group: 'Navigate',
      run: () => {
        app.openEditor();
        mode.set('cut');
        close();
      }
    },
    {
      id: 'settings',
      label: 'Open settings',
      hint: 'Preferences',
      group: 'App',
      run: () => {
        layout.settingsTab = 'general';
        layout.settingsOpen = true;
        close();
      }
    },
    {
      id: 'shortcuts',
      label: 'Keyboard shortcuts',
      hint: 'Ctrl+/',
      group: 'App',
      run: () => {
        layout.helpOpen = true;
        close();
      }
    },
    {
      id: 'browse-history',
      label: 'Browsing history',
      hint: 'Ctrl+H',
      group: 'Browser',
      run: () => {
        app.openBrowser(app.view);
        browser.historyOpen = true;
        close();
      }
    },
    {
      id: 'browse-downloads',
      label: 'Downloads',
      hint: 'Ctrl+J',
      group: 'Browser',
      run: () => {
        // The panel lives inside BrowserView, so the browser has to be on
        // screen before opening it — same rule as Browsing history above.
        app.openBrowser(app.view);
        downloads.open = true;
        close();
      }
    },
    {
      id: 'motion',
      label: appearance.motion === 'reduced' ? 'Turn motion on' : 'Turn motion off',
      hint: 'Accessibility',
      group: 'App',
      run: () => {
        const next = appearance.motion === 'reduced' ? 'standard' : 'reduced';
        appearance.motion = next;
        toast.push('info', next === 'reduced' ? 'Motion off' : 'Motion on');
        close();
      }
    }
  ]);

  const projectCommands = $derived<Cmd[]>(
    projects.slice(0, 8).map((p) => ({
      id: `project-${p.id}`,
      label: p.name,
      hint: 'Open project',
      group: 'Recent projects',
      run: () => {
        project.discardPending();
        app.openEditor();
        mode.set('cut');
        if (isTauri()) {
          void project
            .loadFromBackend(p.sourcePath)
            .then(() => {})
            .catch((e) =>
              toast.push('warn', `Project khul nahi paya: ${e instanceof Error ? e.message : e}`)
            );
        } else {
          void project.loadBaked();
        }
        close();
      }
    }))
  );

  /** Open tabs — jump straight to one from any screen. */
  const tabCommands = $derived<Cmd[]>(
    browser.tabs.map((t) => ({
      id: `tab-${t.id}`,
      label: t.title || t.url,
      hint: t.pinned ? 'Pinned tab' : 'Open tab',
      group: 'Open tabs',
      run: () => {
        browser.select(t.id);
        app.openBrowser(app.view);
        close();
      }
    }))
  );

  /** Visited pages (exact URL + time) — open again from the palette. */
  const historyCommands = $derived<Cmd[]>(
    browser.historyLog.map((h) => ({
      id: `hist-${h.url}`,
      label: h.title || h.url,
      hint: new Date(h.at).toLocaleString(),
      group: 'History',
      run: () => {
        app.openBrowser(app.view);
        browser.navigate(h.url);
        browser.historyOpen = false;
        close();
      }
    }))
  );

  /** Active downloads — one click opens the panel. */
  const downloadCommands = $derived<Cmd[]>(
    downloads.items.map((d) => ({
      id: `dl-${d.id}`,
      label: d.filename,
      hint: 'Download',
      group: 'Downloads',
      run: () => {
        app.openBrowser(app.view);
        downloads.open = true;
        close();
      }
    }))
  );

  const allCommands = $derived([
    ...baseCommands,
    ...tabCommands,
    ...projectCommands,
    ...historyCommands,
    ...downloadCommands
  ]);

  function isTauri(): boolean {
    return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  }

  function score(cmd: Cmd, q: string): number {
    if (!q) return 1;
    const label = cmd.label.toLowerCase();
    const hint = (cmd.hint ?? '').toLowerCase();
    const needle = q.toLowerCase().trim();
    if (label === needle) return 100;
    if (label.startsWith(needle)) return 80;
    if (label.includes(needle)) return 60;
    if (hint.includes(needle)) return 40;
    // fuzzy: every char of needle appears in order
    let i = 0;
    for (const ch of label) {
      if (ch === needle[i]) i++;
      if (i === needle.length) return 20;
    }
    return 0;
  }

  const filtered = $derived(
    allCommands
      .map((c) => ({ c, s: score(c, query) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || a.c.label.localeCompare(b.c.label))
      .map((x) => x.c)
  );

  $effect(() => {
    // keep active index in range whenever the list changes
    if (active >= filtered.length) active = Math.max(0, filtered.length - 1);
  });

  $effect(() => {
    query;
    active = 0;
  });

  async function loadProjectsNow() {
    if (loadingProjects) return;
    loadingProjects = true;
    try {
      const db = await defaultDbPath();
      const list = await loadProjects(db);
      projects = list.slice(0, 8);
    } catch {
      projects = [];
    } finally {
      loadingProjects = false;
    }
  }

  function open() {
    // Remember the trigger: a modal that drops focus on <body> when it closes
    // makes the keyboard user start over from the top of the page.
    const here = typeof document === 'undefined' ? null : document.activeElement;
    restoreTo = here instanceof HTMLElement && here !== document.body ? here : null;
    query = '';
    active = 0;
    aiAnswer = '';
    aiNav = 'none';
    aiLoading = false;
    aiError = '';
    void loadProjectsNow();
    // Focus has to land AFTER the native webview is parked (when the palette
    // opens over the browser): parking is async IPC, so a single rAF was too
    // early and typing went nowhere. window.focus() re-claims OS keyboard
    // focus for the main webview, and the retries cover the parking round-trip.
    const focusInput = () => {
      // Never churn focus once the input already owns it: re-focusing a
      // focused input while the user is typing resets the caret and drops
      // keystrokes (the "typed letter disappears" bug).
      if (document.activeElement === inputEl) return;
      try {
        window.focus();
      } catch {
        /* ignore */
      }
      inputEl?.focus();
      if (document.activeElement !== inputEl) {
        setTimeout(focusInput, 80);
      }
    };
    requestAnimationFrame(() => focusInput());
    setTimeout(() => {
      if (document.activeElement !== inputEl) focusInput();
    }, 120);
  }

  /** Ask Gemini from the palette: answer + optional nav to a screen. */
  async function askGemini(): Promise<void> {
    if (aiLoading) return;
    aiLoading = true;
    aiAnswer = '';
    aiError = '';
    aiNav = 'none';
    const r = await askAi(query, app.view);
    aiLoading = false;
    if (!r.answer) {
      aiError = 'Gemini nahi mila — daemon check karo (Settings → Usage).';
      return;
    }
    aiAnswer = r.answer;
    aiNav = r.nav ?? 'none';
  }

  function runAiNav(): void {
    if (!aiNav || aiNav === 'none') return;
    const cmd = allCommands.find((c) => c.id === aiNav);
    if (cmd) {
      cmd.run();
      close();
    }
  }

  function close() {
    layout.commandPaletteOpen = false;
    const back = restoreTo;
    restoreTo = null;
    if (back && back.isConnected) requestAnimationFrame(() => back.focus());
  }

  /** Every focusable node inside the palette, in tab order. */
  function focusables(): HTMLElement[] {
    const root = panelEl;
    if (!root) return [];
    return Array.from(
      root.querySelectorAll<HTMLElement>('input, button, [href], [tabindex]:not([tabindex="-1"])')
    ).filter((el) => !el.hasAttribute('disabled') && el.getClientRects().length > 0);
  }

  /**
   * Dialog-level keys. Escape works from anywhere inside (not only the
   * input), and Tab wraps at the edges — the trap the header promised.
   */
  function onDialogKey(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== 'Tab') return;
    const nodes = focusables();
    if (nodes.length === 0) return;
    const here = document.activeElement as HTMLElement | null;
    const target = tabTarget({
      shift: e.shiftKey,
      atFirst: here === nodes[0],
      atLast: here === nodes[nodes.length - 1],
      inside: !!here && !!panelEl?.contains(here)
    });
    if (target === 'native') return;
    e.preventDefault();
    (target === 'first' ? nodes[0] : nodes[nodes.length - 1]).focus();
  }

  /** A wheel over the backdrop must not scroll the page behind the palette. */
  function onBackdropWheel(e: WheelEvent) {
    if (!(e.target as HTMLElement | null)?.closest('[data-pal-scroll]')) e.preventDefault();
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      active = Math.min(filtered.length - 1, active + 1);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      active = Math.max(0, active - 1);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (aiLoading) return;
      if (filtered.length === 0 && query.trim()) {
        void askGemini();
        return;
      }
      const cmd = filtered[active];
      if (cmd) cmd.run();
      return;
    }
  }

  // reset active when query changes
  $effect(() => {
    query;
    active = 0;
  });

  $effect(() => {
    const shouldOpen = layout.commandPaletteOpen;
    // open() reads/writes its own reactive state (loadingProjects, query,
    // active...). Running it tracked made THIS effect depend on every one of
    // them: each loadProjectsNow() completion re-fired the effect, which
    // called open() again, which reset query='' mid-typing — and in the
    // browser (sync invoke failure) it spun until the main thread died.
    // Dependency must be commandPaletteOpen and nothing else.
    if (shouldOpen) untrack(() => open());
  });
</script>

{#if layout.commandPaletteOpen}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class="fixed inset-0 z-[420] flex items-start justify-center bg-black/55 backdrop-blur-sm pt-[14vh]"
    transition:fade={{ duration: reduceMotion ? 1 : 140 }}
    tabindex="-1"
    onkeydown={onDialogKey}
    onwheel={onBackdropWheel}
    onclick={(e) => {
      if (e.target === e.currentTarget) close();
    }}
    role="dialog"
    aria-modal="true"
    aria-label="Command palette"
  >
    <div
      bind:this={panelEl}
      class="w-full max-w-xl overflow-hidden rounded-2xl border border-nc-line bg-nc-panel shadow-[0_30px_80px_rgba(0,0,0,.6)]"
      transition:fly={{
        y: reduceMotion ? 0 : -12,
        duration: reduceMotion ? 1 : 180,
        easing: backOut
      }}
    >
      <div class="flex items-center gap-2 border-b border-nc-line px-4 py-3">
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          class="text-nc-mut"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" />
        </svg>
        <input
          bind:this={inputEl}
          bind:value={query}
          type="text"
          placeholder="Type a command or search a project…"
          class="min-w-0 flex-1 bg-transparent text-[14px] text-nc-txt outline-none placeholder:text-nc-mut-2"
          aria-label="Command search"
          autocomplete="off"
          spellcheck="false"
          onkeydown={onKey}
        />
        <kbd class="rounded border border-nc-line bg-nc-bg px-1.5 py-0.5 text-[10px] text-nc-mut"
          >Esc</kbd
        >
      </div>

      <div data-pal-scroll class="max-h-[52vh] overflow-y-auto overscroll-contain py-2">
        {#if aiLoading}
          <div class="px-4 py-8 text-center text-[12px] text-nc-mut">Gemini soch raha hai…</div>
        {:else if aiAnswer}
          <div class="px-4 py-3 text-[13px] leading-relaxed text-nc-txt">
            {aiAnswer}
            {#if aiNav && aiNav !== 'none'}
              <div class="mt-3">
                <button
                  type="button"
                  onclick={runAiNav}
                  class="pal-row flex w-full items-center gap-3 rounded-lg bg-nc-brand/15 px-3 py-2 text-left text-[13px] text-nc-txt transition-colors hover:bg-nc-brand/25"
                >
                  <span class="text-nc-brand">→</span>
                  <span>{aiNav} kholo</span>
                </button>
              </div>
            {/if}
            <div class="mt-3 text-[11px] text-nc-mut-2">Esc se band karo, ya phir type karo.</div>
          </div>
        {:else if aiError}
          <div class="px-4 py-8 text-center text-[12px] text-nc-red">{aiError}</div>
        {:else if filtered.length === 0}
          <div class="px-4 py-8 text-center text-[12px] text-nc-mut">
            Koi match nahi — Enter dabao, Gemini se poocho.
          </div>
        {:else}
          {#if query.trim()}
            <button
              type="button"
              onclick={() => void askGemini()}
              class="pal-row flex w-full items-center gap-3 px-4 py-2 text-left text-[13px] transition-colors text-nc-mut hover:bg-nc-brand/10 hover:text-nc-txt"
            >
              <img
                src="/assets/gemini-logo.png"
                alt=""
                width="16"
                height="16"
                class="rounded-[3px]"
              />
              <span class="min-w-0 flex-1 truncate">Ask Gemini: "{query}"</span>
              <kbd
                class="rounded border border-nc-line bg-nc-bg px-1.5 py-0.5 text-[10px] text-nc-mut"
                >Enter</kbd
              >
            </button>
          {/if}
          {#each filtered as cmd, i (cmd.id)}
            <button
              type="button"
              class="pal-row flex w-full items-center gap-3 px-4 py-2 text-left text-[13px] transition-colors
                     {i === active
                ? 'bg-nc-brand/15 text-nc-txt'
                : 'text-nc-mut hover:bg-nc-panel-2 hover:text-nc-txt'}"
              style="animation-delay: {Math.min(i, 12) * 16}ms"
              onmouseenter={() => (active = i)}
              onclick={() => cmd.run()}
            >
              <span class="min-w-0 flex-1 truncate">{cmd.label}</span>
              {#if cmd.hint}
                <span class="shrink-0 text-[10px] text-nc-mut-2">{cmd.hint}</span>
              {/if}
            </button>
          {/each}
        {/if}
      </div>

      <div
        class="flex items-center justify-between border-t border-nc-line px-4 py-2 text-[10px] text-nc-mut-2"
      >
        <span>↑↓ navigate · Enter run · Esc close</span>
        <span>Alt+K to open</span>
      </div>
    </div>
  </div>
{/if}

<style>
  /* Rows cascade in with the browser's own quick easing; each one is a few
     milliseconds behind the last so the list reads as one gesture. */
  .pal-row {
    animation: pal-row-in 220ms cubic-bezier(0.22, 0.61, 0.36, 1) both;
  }
  @keyframes pal-row-in {
    from {
      opacity: 0;
      transform: translateY(-6px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .pal-row {
      animation: none;
    }
  }
</style>
