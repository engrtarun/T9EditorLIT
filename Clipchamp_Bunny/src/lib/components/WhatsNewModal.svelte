<script lang="ts">
  import { installedBuild } from '../ipc';
  import { whatsNew } from '../stores/whatsnew.svelte';
  import { whatsNewFor } from '../whatsnew';
  import { WHATS_NEW_RELEASES } from '../whatsnew';

  /**
   * The only facts on this sheet: the build the app is actually holding.
   * Read from the on-disk marker every time the sheet opens, so it can never
   * show a stale identity after a deploy. Notes are looked up by that exact
   * build id — an unknown build gets "no verified notes", never an old list.
   */
  let facts = $state<{
    buildId: string;
    runningBuildId: string;
    builtAt: string;
    version: string;
  } | null>(null);
  /**
   * True while the marker is being read. The previous sheet's facts are
   * cleared *before* the open render (see the `$effect.pre` below), so a
   * freshly opened modal can never paint last deploy's identity - that was
   * the glitch where old notes appeared for one frame (or forever, if the
   * read failed) after an update.
   */
  let loading = $state(false);
  let loadError = $state('');

  // Notes describe the build the user is RUNNING, not the marker's staged id:
  // with an update staged, the marker names the new binary while the old one
  // is still on screen, and showing the new build's notes would describe code
  // the user is not using.
  const runningId = $derived(facts ? facts.runningBuildId || facts.buildId : '');
  const verified = $derived(
    !!runningId &&
      WHATS_NEW_RELEASES.some((r) => r.buildId.toLowerCase() === runningId.toLowerCase())
  );
  // `null` (not the UNVERIFIED placeholder) for an unknown build: the
  // placeholder is content, and rendering it as this build's notes made the
  // "no verified notes" state unreachable.
  const release = $derived(verified ? whatsNewFor(runningId) : null);
  /** A newer binary is on disk but the running one is still this build. */
  const staged = $derived(
    !!facts && !!facts.runningBuildId && facts.buildId !== facts.runningBuildId
  );
  const older = $derived(
    WHATS_NEW_RELEASES.filter((r) => r.buildId.toLowerCase() !== runningId.toLowerCase())
  );
  /** The update the user actually installed before this one. */
  const previous = $derived(older[0] ?? null);
  /** Exactly three older releases; the current build never repeats here. */
  const history = $derived(older.slice(1, 4));

  /**
   * The marker has shipped `builtAt` in two shapes: ISO-8601 with a `Z` (CI)
   * and PowerShell's en-US `M/D/YYYY H:mm:ss` of a **UTC** DateTime (the
   * local deploy path). The second one carries no zone, so the browser must
   * not guess: reading it as local time showed "13:01" while the clock said
   * 18:31 IST. Everything is rendered in the user's local time, with the raw
   * value kept in the tooltip so the UTC fact is still there.
   */
  function builtLabel(raw: string): string {
    if (!raw) return 'unknown';
    const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/.exec(raw.trim());
    const d = us
      ? new Date(Date.UTC(+us[3], +us[1] - 1, +us[2], +us[4], +us[5], +us[6]))
      : new Date(raw);
    if (Number.isNaN(d.getTime())) return raw;
    return `${d.toLocaleString()} (local)`;
  }

  $effect.pre(() => {
    if (!whatsNew.open) {
      // Drop the sheet's facts on close as well: the next open must read the
      // marker fresh, and a failed read must not resurrect this build's data.
      facts = null;
      loading = false;
      loadError = '';
      return;
    }
    let dead = false;
    facts = null;
    loading = true;
    loadError = '';
    void installedBuild()
      .then((b) => {
        if (dead) return;
        if (!b) {
          loadError = 'install marker nahi mila';
          return;
        }
        facts = b;
      })
      .catch((e: unknown) => {
        if (!dead) loadError = e instanceof Error ? e.message : String(e);
      })
      .finally(() => {
        if (!dead) loading = false;
      });
    return () => {
      dead = true;
    };
  });
</script>

{#if whatsNew.open}
  <!-- Backdrop -->
  <div
    class="fixed inset-0 z-[120] flex items-center justify-center bg-black/70 backdrop-blur-sm"
    role="dialog"
    aria-modal="true"
    aria-labelledby="whats-new-title"
  >
    <div
      class="relative flex max-h-[88vh] w-[min(760px,94vw)] flex-col overflow-hidden rounded-2xl border border-nc-line bg-nc-panel shadow-2xl"
    >
      <!-- Header -->
      <header class="shrink-0 border-b border-nc-line bg-nc-panel-2 px-6 py-4">
        <div class="flex items-center gap-3">
          <span
            class="grid h-9 w-9 place-items-center rounded-lg bg-nc-brand/15 text-nc-brand"
            aria-hidden="true"
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <path d="M14 2v6h6" />
              <path d="M9 13h6M9 17h4" />
            </svg>
          </span>
          <div class="min-w-0">
            <h1 id="whats-new-title" class="text-[18px] font-semibold leading-tight text-nc-txt">
              What's New
            </h1>
            <p class="text-[12px] text-nc-mut">
              Jo build abhi chal raha hai uske verified notes — identity neeche hai
            </p>
          </div>
        </div>
        {#if loading}
          <p class="mt-3 text-[13px] leading-relaxed text-nc-mut">
            Installed build padhi ja rahi hai...
          </p>
        {:else if loadError}
          <p class="mt-3 text-[13px] leading-relaxed text-nc-mut">
            Build identity read nahi hui ({loadError}) - isliye koi note nahi dikhaya ja raha.
          </p>
        {:else if release}
          <h2 class="mt-3 text-[15px] font-medium text-nc-brand">{release.headline}</h2>
        {:else}
          <p class="mt-3 text-[13px] leading-relaxed text-nc-mut">
            Is build ({facts?.buildId ?? 'unknown'}) ke liye verified notes nahi hain. Exact changes
            dekhne ke liye CI run / commit ka diff dekho.
          </p>
        {/if}
        {#if facts}
          <dl
            class="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-[11px] text-nc-mut"
          >
            <dt>staged build</dt>
            <dd class="break-all text-nc-txt">{facts.buildId}</dd>
            <dt>running</dt>
            <dd class="break-all">{facts.runningBuildId || 'unknown'}</dd>
            <dt>built</dt>
            <dd title={facts.builtAt}>{builtLabel(facts.builtAt)} · v{facts.version}</dd>
          </dl>
          {#if staged}
            <p
              class="mt-3 rounded-lg border border-nc-brand/30 bg-nc-brand/10 px-3 py-2 text-[12px] leading-relaxed text-nc-txt"
            >
              Naya build <span class="font-mono">{facts.buildId}</span> staged hai — “Update Now”
              dabao. Neeche ke notes abhi chal rahe build (<span class="font-mono"
                >{facts.runningBuildId}</span
              >) ke hain, taaki jo screen par hai wahi describe ho.
            </p>
          {/if}
        {/if}
      </header>

      <!-- Body -->
      <div class="flex-1 overflow-y-auto px-6 py-4">
        <div class="space-y-5">
          {#if loading}
            <p class="text-[13px] leading-relaxed text-nc-mut">
              Marker se exact build id padhi ja rahi hai...
            </p>
          {:else if release}
            {#each release.items as item, i (i)}
              <section class="rounded-xl border border-nc-line bg-nc-panel-2/60 p-4">
                <h3 class="flex items-start gap-2 text-[14px] font-semibold text-nc-txt">
                  <span class="mt-0.5 text-nc-brand">•</span>
                  {item.title}
                </h3>
                <p class="mt-1.5 text-[13px] leading-relaxed text-nc-txt/90">
                  {item.detail}
                </p>
                <p class="mt-2 text-[12px] leading-relaxed text-nc-mut">
                  <span class="font-semibold text-nc-brand">Reason:</span>
                  {item.reason}
                </p>
              </section>
            {/each}
          {:else}
            <p class="text-[13px] leading-relaxed text-nc-mut">
              Koi verified note nahi. Notes tabhi add hote hain jab koi change commit ke saath
              verify ho.
            </p>
          {/if}
        </div>

        <!--
          The update the user installed before this one, labelled as such.
          This is what "current version me pichla update" means: it is never
          merged into the current build's block, so §15 still holds.
        -->
        {#if previous && !loading}
          <section class="mt-5 rounded-xl border border-nc-line bg-nc-panel-2/40 p-4">
            <div class="text-[10px] font-semibold uppercase tracking-widest text-nc-mut-2">
              Pichle update me kya aaya
            </div>
            <h3 class="mt-1 text-[14px] font-semibold text-nc-txt">{previous.headline}</h3>
            <div class="font-mono text-[10px] text-nc-mut-2">{previous.buildId}</div>
            <ul class="mt-2 space-y-1.5">
              {#each previous.items as item, i (i)}
                <li class="text-[12px] leading-relaxed text-nc-mut">
                  <span class="text-nc-brand">•</span>
                  <span class="font-medium text-nc-txt">{item.title}</span>
                  — {item.detail}
                </li>
              {/each}
            </ul>
          </section>
        {/if}

        <!--
          The archive: past releases, clearly labelled as HISTORY. It sits
          under the current-build block and never feeds `whatsNewFor`, so the
          "no stale notes" rule (AGENTS §15) still holds - an old note can be
          read here, but it can never masquerade as this build's notes.
        -->
        <details class="mt-5 rounded-xl border border-nc-line bg-nc-panel-2/40 p-3">
          <summary class="cursor-pointer text-[12px] font-semibold text-nc-mut">
            Purane update notes (history) — last {history.length} builds
          </summary>
          <p class="mt-2 text-[11px] leading-relaxed text-nc-mut-2">
            Ye purane builds ke notes hain — sirf history ke liye. Ye is build ke liye "verified"
            nahi hain, isliye upar wale section me inhe kabhi mix nahi kiya jata.
          </p>
          {#each history as r (r.buildId)}
            <section class="mt-3 border-t border-nc-line/50 pt-2">
              <div class="font-mono text-[10px] text-nc-mut-2">{r.buildId}</div>
              <h4 class="text-[12px] font-semibold text-nc-txt">{r.headline}</h4>
              <ul class="mt-1 space-y-1">
                {#each r.items as it, i (i)}
                  <li class="text-[11px] leading-relaxed text-nc-mut">
                    <span class="text-nc-brand">•</span>
                    {it.title}
                  </li>
                {/each}
              </ul>
            </section>
          {/each}
        </details>
      </div>
      <footer
        class="shrink-0 flex items-center justify-end gap-2 border-t border-nc-line bg-nc-panel-2 px-6 py-3"
      >
        <button
          type="button"
          onclick={() => whatsNew.hide()}
          class="rounded-md border border-nc-line bg-nc-panel px-4 py-2 text-[13px] font-medium text-nc-mut transition-colors hover:border-nc-brand/40 hover:text-nc-txt"
        >
          {staged ? 'Skip' : 'Close'}
        </button>
        {#if staged}
          <button
            type="button"
            onclick={() => whatsNew.updateNow()}
            disabled={whatsNew.applying}
            class="rounded-md bg-nc-brand px-4 py-2 text-[13px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {whatsNew.applying ? 'Restarting...' : 'Update Now'}
          </button>
        {/if}
      </footer>
    </div>
  </div>
{/if}
