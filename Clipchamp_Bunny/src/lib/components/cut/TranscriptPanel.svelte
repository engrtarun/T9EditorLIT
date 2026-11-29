<script lang="ts">
  import { project } from '../../stores/project.svelte';
  import { player } from '../../stores/player.svelte';
  import { layout } from '../../stores/layout.svelte';
  import { untrack } from 'svelte';
  import { isTauri, pickVideos } from '../../ipc';
  import { menu } from '../../stores/menu.svelte';
  import { batch } from '../../stores/batch.svelte';
  import { estimateForDuration } from '../../transcript-plan';
  import { fmtShort } from '../../utils';
  import { LANGUAGES, isLanguageSwitch, languageLabel } from '../../languages';
  import { SENSITIVITIES, SENSITIVITY_LABEL, describeProfile } from '../../audio-profile';
  import type { Sensitivity } from '../../audio-profile';
  import type { LineFlag, MenuItem, TranscriptLine } from '../../types';
  import ProjectHealth from './ProjectHealth.svelte';
  import ShapeStrip from './ShapeStrip.svelte';
  import RangeTranscribe from './RangeTranscribe.svelte';
  import TranscriptImport from './TranscriptImport.svelte';
  import WordCutToolbar from './WordCutToolbar.svelte';
  import { toast } from '../../stores/toast.svelte';
  import { watchWordSelection, wordCount, type WordSelection } from '../../word-selection';
  import { wordCutPreview } from '../../stores/wordCutPreview.svelte';
  import { settings } from '../../stores/settings.svelte';
  import { spokenPartsFor } from '../../spoken-word';

  /** The import dialog is mounted only while it is open (zero-RAM isolation). */
  let importing = $state(false);

  /**
   * The ≡ menu on this header. Batch transcript lives here (studio only) —
   * the Home dashboard has no batch button and the top bar is clean again.
   */
  const TRANSCRIPT_MENU: MenuItem[] = [
    { id: 'import', label: 'Transcript import karo', icon: 'disk' },
    { id: 'regenerate', label: 'Dobara transcribe karo', icon: 'spark' },
    {
      id: 'batch',
      label: 'Batch transcript',
      icon: 'plus',
      secondary: 'Kai files, ek waqt me ek'
    },
    { id: 'copy', label: 'Transcript copy karo', icon: 'copy' },
    { id: 'wrap', label: 'Word wrap on/off', icon: 'split' }
  ];

  function openTranscriptMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    menu.show(TRANSCRIPT_MENU, Math.round(r.right), Math.round(r.bottom + 4), (id) => {
      if (id === 'import') importing = true;
      else if (id === 'regenerate') regenerate();
      else if (id === 'batch') void batchImport();
      else if (id === 'copy') void copyTranscript();
      else if (id === 'wrap') layout.toggleTranscriptWrap();
    });
  }

  /** Same guarded action the header button uses — one source of truth. */
  function regenerate() {
    const ok = window.confirm(
      `Purana transcript delete ho jayega (${project.lines.length} lines, unke cut/keep faisle bhi) aur chunk 1 se dobara Whisper par jayega — API calls phir lagengi. Aage badhein?`
    );
    if (ok) void project.regenerateTranscript();
  }

  /** Pick many files for the sequential batch worker (Case 4). */
  async function batchImport() {
    if (batch.items.length) {
      batch.open = true;
      batch.minimized = false;
      return;
    }
    const paths = await pickVideos();
    if (!paths.length) return;
    const added = batch.addPaths(paths);
    if (!added) {
      toast.push('info', 'Ye files pehle se queue me hain');
      return;
    }
    toast.push('info', `${added} file batch queue me — chalao ya list se hatao`);
  }

  async function copyTranscript() {
    const text = project.lines.map((l) => l.text).join('\n');
    if (!text) {
      toast.push('info', 'Copy karne ke liye transcript khaali hai');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      toast.push('info', 'Transcript copy ho gaya');
    } catch {
      toast.push('warn', 'Copy nahi ho paya');
    }
  }

  /* Virtual scroll constants — a 2-hour transcript can be 20k lines.
     Only ~30 rows ever exist in the DOM, so RAM stays flat. */
  const ROW_H = 60;
  const OVERSCAN = 6;

  /*
   * Word wrap changes the row height, so the 60px grid only holds while wrap
   * is off. In wrap mode the rows that are actually rendered are measured and
   * just those heights are kept: a 20k-line transcript stores ~40 numbers, not
   * 20k laid-out rows. Everything else is estimated from its character count.
   */
  let measured = new Map<string, number>();
  let measuredTick = $state(0);

  /** Width the words get: panel minus timestamps, action strip and gaps. */
  const wordWidth = $derived(Math.max(120, layout.transcriptWidth - 66 - 16 - 104));

  function estimateRow(line: TranscriptLine): number {
    if (!layout.transcriptWrap) return ROW_H;
    const cols = Math.max(10, Math.floor(wordWidth / 6.1));
    const rows =
      Math.ceil(line.text.length / cols) +
      (line.translatedText ? Math.ceil(line.translatedText.length / cols) : 0);
    // 16px per text line, plus the badge line and the row's padding/border.
    return Math.max(44, rows * 16 + 18);
  }

  /** Cumulative row offsets for the current view (the scrollbar's truth). */
  const geometry = $derived.by(() => {
    const n = view.length;
    const offsets = new Array<number>(n + 1);
    void measuredTick; // a fresh measurement invalidates the offsets
    const wrap = layout.transcriptWrap;
    let y = 0;
    for (let i = 0; i < n; i++) {
      offsets[i] = y;
      y += wrap ? (measured.get(view[i].id) ?? estimateRow(view[i])) : ROW_H;
    }
    offsets[n] = y;
    return { offsets, total: y };
  });

  /** Index of the row that owns `y` — the last row whose top is at or above it. */
  function indexAt(y: number): number {
    const offsets = geometry.offsets;
    let lo = 0;
    let hi = offsets.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (offsets[mid] <= y) lo = mid;
      else hi = mid - 1;
    }
    return Math.max(0, lo);
  }

  /**
   * A rendered row reports its real height. Only rows in the DOM are measured,
   * so the map never outgrows the virtual window. A row that grew above the
   * viewport would push the text under the pointer down a frame later, so the
   * delta is paid back into `scrollTop` immediately.
   */
  function measureRow(
    node: HTMLElement,
    params: { id: string; est: number }
  ): { update: (next: { id: string; est: number }) => void; destroy: () => void } {
    let est = params.est;
    let last = -1;

    const record = () => {
      if (!layout.transcriptWrap) return;
      const h = Math.round(node.offsetHeight);
      if (h <= 0) return;
      if (last >= 0 && Math.abs(last - h) <= 1) return;
      const prev = measured.get(params.id) ?? est;
      const el = scroller;
      if (el && node.offsetTop < el.scrollTop) {
        el.scrollTop = Math.max(0, el.scrollTop + (h - prev));
      }
      last = h;
      measured.set(params.id, h);
      measuredTick++;
    };

    const observer = new ResizeObserver(record);
    observer.observe(node);
    record();
    return {
      update(next) {
        params = next;
        est = next.est;
        record();
      },
      destroy() {
        observer.disconnect();
      }
    };
  }

  /* A narrower/wider panel re-wraps every row, so heights measured for the old
     column are not valid for the new one. */
  let lastWordWidth: number | null = null;
  $effect(() => {
    const w = wordWidth;
    if (lastWordWidth === null) {
      lastWordWidth = w;
      return;
    }
    if (w === lastWordWidth) return;
    lastWordWidth = w;
    measured = new Map();
    measuredTick++;
  });

  type Filter = 'all' | 'flagged' | 'cut';
  let filter = $state<Filter>('all');
  let scrollTop = $state(0);
  let viewportH = $state(640);
  let scroller: HTMLDivElement | null = $state(null);
  /**
   * The rendered window is pinned while a word selection is being dragged.
   * Auto-scroll during a drag changes `scrollTop`; letting the virtual slice
   * follow it swaps the rows under the pointer mid-gesture, which is what made
   * the screen "jump" and the toolbar flip sides. Cleared with the selection.
   */
  let frozenRows = $state<{ start: number; end: number } | null>(null);

  /**
   * The words the user dragged over inside one line.
   *
   * A cut that only exists in the audio would be invisible here, so this is a
   * deliberate two-step: drag the words, check the toolbar anchored to them,
   * then press Cut. Nothing changes until that click, and the toolbar names the
   * exact words and the millisecond range that will go.
   */
  let selCut = $state<
    | ({
        lineId: string;
        fromSec: number;
        toSec: number;
        snapped: boolean;
        words: number;
      } & Pick<WordSelection, 'from' | 'to' | 'text' | 'rect'>)
    | null
  >(null);

  const shorten = (s: string) => (s.length > 48 ? `${s.slice(0, 48).trimEnd()}…` : s);

  /**
   * Follow the live selection, not the mouse release.
   *
   * `watchWordSelection` reads `selectionchange`, so the toolbar appears on
   * the first word of the drag and its milliseconds update as the selection
   * grows. `project.previewWordCut` is the same call the commit uses, which is
   * why the range shown here is the range that gets cut.
   */
  $effect(() => {
    const stop = watchWordSelection(
      () => scroller,
      (hit) => {
        if (!hit) {
          if (selCut) selCut = null;
          frozenRows = null;
          wordCutPreview.clear('transcript');
          return;
        }
        const plan = project.previewWordCut(hit.lineId, hit.from, hit.to);
        if (!plan) {
          if (selCut) selCut = null;
          frozenRows = null;
          wordCutPreview.clear('transcript');
          return;
        }
        // Freeze the virtual window for the duration of the drag. The
        // selection's own auto-scroll changes `scrollTop`, which would
        // otherwise rebuild the rendered slice under the pointer and make the
        // toolbar jump between rows ("screen hilti hai"). The frozen range is
        // exactly what is mounted now — no new row mounts, so nothing reflows
        // and no measured height can nudge `scrollTop` mid-drag.
        if (!frozenRows) frozenRows = { start: startIdx, end: endIdx };
        selCut = {
          lineId: hit.lineId,
          from: hit.from,
          to: hit.to,
          text: hit.text,
          rect: hit.rect,
          fromSec: plan.fromSec,
          toSec: plan.toSec,
          snapped: plan.snapped,
          words: wordCount(hit.text)
        };
        // Publish the range for the timeline. Same plan the commit uses, so
        // the blue band and the removed audio cannot disagree.
        wordCutPreview.set(
          'transcript',
          [{ fromSec: plan.fromSec, toSec: plan.toSec }],
          hit.text,
          plan.approx,
          plan.snapped
        );
      }
    );
    return () => {
      stop();
      // A mode switch or a project close tears the panel down mid-selection.
      // The band belongs to this selection, so it goes with it.
      wordCutPreview.clear('transcript');
      frozenRows = null;
    };
  });

  function applySelCut() {
    const picked = selCut;
    if (!picked) return;
    const res = project.cutWords(picked.lineId, picked.from, picked.to);
    if (!res.ok) {
      toast.push('warn', 'Selection cut nahi ho saka — words dobara select karo.');
      return;
    }
    selCut = null;
    frozenRows = null;
    wordCutPreview.clear();
    window.getSelection()?.removeAllRanges();
    const tail = res.snapped ? ' · audio gap par snap' : '';
    toast.push(
      'cut',
      res.rows > 1
        ? `${res.rows} clips banengi — “${shorten(res.text)}” cut${tail}`
        : `Line cut — “${shorten(res.text)}”${tail}`
    );
  }

  function dismissSelCut() {
    selCut = null;
    frozenRows = null;
    wordCutPreview.clear();
    window.getSelection()?.removeAllRanges();
  }

  const view = $derived.by(() => {
    // `orderedLines` is the final-video order — dragging a clip on the
    // timeline reorders these rows live.
    const src = project.orderedLines.length ? project.orderedLines : project.lines;
    // Marks hidden means the "AI Flagged" filter has nothing to show. It is a
    // display switch, not a deletion: the flags stay in the data, and turning
    // the marks back on restores this list without another Gemini call.
    if (filter === 'flagged')
      return settings.aiMarksVisible ? src.filter((l) => l.flag !== 'none') : [];
    if (filter === 'cut') return src.filter((l) => l.keep === 'cut');
    return src;
  });

  /* ------------------------------------------------------- spoken word */
  /**
   * The transcript line under the playhead, by binary search on the source
   * clock. `player.currentTime` is source seconds (the transcript is always
   * the main source's), so no clean-view conversion belongs here.
   */
  const spokenLineId = $derived.by(() => {
    const lines = project.lines;
    const t = player.currentTime;
    let lo = 0;
    let hi = lines.length - 1;
    let hit: TranscriptLine | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const l = lines[mid];
      if (l.startSec <= t) {
        hit = l;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return hit && t <= hit.endSec ? hit.id : null;
  });

  /** Only the live row is tokenised; the shared helper keeps both surfaces in
   *  lockstep and guarantees the pieces rejoin to the exact source string. */
  function spokenParts(line: TranscriptLine) {
    return spokenPartsFor(line, player.currentTime, spokenLineId);
  }

  const cursorPos = $derived.by(() => {
    const cur = project.lines[project.cursor];
    if (!cur) return 0;
    const i = view.findIndex((l) => l.id === cur.id);
    return i >= 0 ? i : 0;
  });

  const startIdx = $derived(
    frozenRows ? frozenRows.start : Math.max(0, indexAt(scrollTop) - OVERSCAN)
  );
  const endIdx = $derived(
    frozenRows
      ? frozenRows.end
      : Math.min(view.length, indexAt(scrollTop + viewportH) + OVERSCAN + 1)
  );
  const slice = $derived(view.slice(startIdx, endIdx));
  const padTop = $derived(geometry.offsets[startIdx] ?? 0);
  const padBottom = $derived(
    Math.max(0, geometry.total - (geometry.offsets[endIdx] ?? geometry.total))
  );

  const FILTERS: Array<{ id: Filter; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'flagged', label: 'AI Flagged' },
    { id: 'cut', label: 'Cut' }
  ];

  const FLAG_LABEL: Record<LineFlag, string> = {
    none: '',
    fumble: 'AI Fumble',
    repeat: 'AI Repeat',
    'wrong-example': 'AI Wrong Example',
    silence: 'Silence'
  };

  const FLAG_CHIP: Record<LineFlag, string> = {
    none: '',
    fumble: 'border-nc-red/40 bg-nc-red/10 text-nc-red',
    repeat: 'border-nc-red/40 bg-nc-red/10 text-nc-red',
    'wrong-example': 'border-nc-red/40 bg-nc-red/10 text-nc-red',
    silence: 'border-nc-mut-2/40 bg-nc-panel-2 text-nc-mut'
  };

  /** Restart the flag chip's pop animation whenever the flag it shows changes. */
  function flagFlash(node: HTMLElement): { destroy: () => void } {
    const anim = node.animate(
      [
        { transform: 'scale(0.6)', opacity: 0 },
        { transform: 'scale(1.18)', opacity: 1, offset: 0.3 },
        { transform: 'scale(1)', opacity: 1, offset: 0.5 }
      ],
      { duration: 2400, easing: 'ease-out', fill: 'forwards' }
    );
    return { destroy: () => anim.cancel() };
  }

  /* Live "kab se chal raha hai" clock.
     Splitting the audio reports no progress of its own — the Rust call just
     returns when it is done — so a ticking clock is the only honest evidence
     that the run is alive rather than hung. */
  let now = $state(Date.now());
  let runStart = 0;
  $effect(() => {
    if (project.pipeline === null) {
      runStart = 0;
      return;
    }
    if (!runStart) runStart = Date.now();
    const id = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(id);
  });
  const elapsed = $derived(runStart ? fmtShort((now - runStart) / 1000) : '');

  /** "00:12–00:57, 03:20–03:45 +2 aur" — where the transcript has holes. */
  const missingLabel = $derived.by(() => {
    const spans = project.partialTranscript?.missing ?? [];
    if (!spans.length) return '';
    const shown = spans
      .slice(0, 3)
      .map((r) => `${fmtShort(r.startSec)}–${fmtShort(r.endSec)}`)
      .join(', ');
    return spans.length > 3 ? `${shown} +${spans.length - 3} aur` : shown;
  });

  /**
   * The cost card the playbook asks for (Case 2): duration is already probed,
   * and the splitter's default is 300 s, so the numbers are arithmetic — no
   * audio is touched and no API is called to show them.
   */
  const preClickEstimate = $derived(estimateForDuration(project.media?.durationSecs ?? 0));

  /**
   * Where an imported transcript's words stop. A transcript made from a
   * shorter take is legitimate — it simply cannot describe the rest of the
   * video — but then the banner must say so instead of letting the tail look
   * as if nothing was said there.
   */
  const importCovered = $derived.by(() => {
    const info = project.importedTranscript;
    if (!info || info.estimated) return 0;
    let end = 0;
    for (const line of project.lines) end = Math.max(end, line.endSec);
    return end;
  });
  const importGap = $derived(
    project.durationSec > 0 && importCovered > 0 ? project.durationSec - importCovered : 0
  );

  function jump(line: TranscriptLine) {
    // A transcript line belongs to the main source: previewing an extra clip
    // would seek the wrong video, so jump back to the main cut first.
    project.activateClip(null);
    project.cursor = project.lines.findIndex((l) => l.id === line.id);
    player.seek(line.startSec);
  }
  function toggle(line: TranscriptLine) {
    project.toggleLine(line.id);
  }

  /** Top and height of one row, without subscribing to unrelated measurements. */
  function rowSpan(i: number): { top: number; height: number } {
    const { offsets } = untrack(() => geometry);
    const top = offsets[i] ?? 0;
    return { top, height: (offsets[i + 1] ?? top) - top };
  }

  // Keep the keyboard cursor visible without the user scrolling.
  $effect(() => {
    const p = cursorPos;
    const el = scroller;
    if (!el) return;
    const { top, height } = rowSpan(p);
    if (top < el.scrollTop + height || top > el.scrollTop + el.clientHeight - height * 2) {
      el.scrollTo({ top: Math.max(0, top - el.clientHeight / 2), behavior: 'smooth' });
    }
  });

  // When playback moves the cursor, follow it only if the user is not scrolling.
  $effect(() => {
    const p = cursorPos;
    const el = scroller;
    if (!el) return;
    const { top, height } = rowSpan(p);
    if (top >= el.scrollTop && top <= el.scrollTop + el.clientHeight - height * 2) return;
    el.scrollTo({ top: Math.max(0, top - el.clientHeight / 2), behavior: 'smooth' });
  });
</script>

<!-- TRANSCRIPT PANEL (right box of the diagram) -->
<aside
  data-focus="panel"
  tabindex="-1"
  class="flex min-h-0 shrink-0 flex-col border-l border-nc-line bg-nc-panel outline-none"
  style="width:{layout.transcriptWidth}px"
>
  <div class="flex h-11 shrink-0 items-center gap-2 border-b border-nc-line px-3">
    <h2 class="text-xs font-bold tracking-wider">TRANSCRIPT</h2>
    <span class="rounded bg-nc-panel-2 px-1.5 py-0.5 font-mono text-[10px] text-nc-mut"
      >{view.length} {view.length === 1 ? 'line' : 'lines'}</span
    >
    <span class="rounded bg-nc-green/10 px-1.5 py-0.5 font-mono text-[10px] text-nc-green"
      >✓ {project.keptCount}</span
    >
    <span class="rounded bg-nc-red/10 px-1.5 py-0.5 font-mono text-[10px] text-nc-red"
      >✕ {project.cutCount}</span
    >
    {#if project.selectedIds.length}
      <span class="rounded bg-nc-brand/15 px-1.5 py-0.5 font-mono text-[10px] text-nc-brand"
        >{project.selectedIds.length} selected</span
      >
    {/if}
    <div class="flex-1"></div>
    <!--
      VS Code's Alt+Z, as a visible control. The header has the room; the
      filter row already carries three filters, Import and Regenerate.
    -->
    <button
      onclick={() => layout.toggleTranscriptWrap()}
      aria-pressed={layout.transcriptWrap}
      class="flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[9.5px]
             font-medium transition-colors
             {layout.transcriptWrap
        ? 'border-nc-brand/50 bg-nc-brand/15 text-nc-brand'
        : 'border-nc-line-2 text-nc-mut hover:border-nc-brand hover:text-nc-brand'}"
      title="Word wrap on/off — Alt+Z. Lambi lines poori dikhengi, row badi hogi."
    >
      <svg
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M3 6h18M3 12h15a3 3 0 1 1 0 6h-4" />
        <path d="M16 16l-2 2 2 2M3 18h7" />
      </svg>
      Wrap
    </button>
  </div>

  <div class="flex h-8 shrink-0 items-center gap-1 border-b border-nc-line px-2">
    {#each FILTERS as f (f.id)}
      <button
        onclick={() => (filter = f.id)}
        class="rounded px-2 py-0.5 text-[10px] font-medium
               {filter === f.id
          ? 'bg-nc-brand text-nc-bg'
          : 'text-nc-mut hover:bg-nc-panel-2 hover:text-nc-txt'}"
      >
        {f.label}
      </button>
    {/each}
    <div class="flex-1"></div>
    <!--
      The free path. It sits outside the `isTauri()` guard on purpose: importing
      words needs no daemon and no key, so a browser preview can do it too.
    -->
    <button
      onclick={() => (importing = true)}
      class="rounded border border-nc-brand/40 bg-nc-brand/10 px-1.5 py-0.5 text-[9.5px] font-semibold
             text-nc-brand transition-colors hover:bg-nc-brand/20"
      title="ElevenLabs ya kisi bhi tool ka transcript paste/import karo — API key nahi chahiye"
    >
      ↓ Import
    </button>
    <!--
      The only delete-words action in the app, so it asks first and names what
      is lost. Without it a transcript generated by a broken run (an expired
      key, a wrong language pin) could not be re-read without deleting the
      whole project.
    -->
    {#if project.lines.length && isTauri()}
      <button
        onclick={regenerate}
        disabled={project.planRunning}
        class="rounded border border-nc-line-2 px-1.5 py-0.5 text-[9.5px] font-medium text-nc-mut
               transition-colors hover:border-nc-red hover:text-nc-red disabled:opacity-50"
        title="Saved transcript aur uske cut/keep hata kar dobara transcribe karo"
      >
        Regenerate
      </button>
    {/if}
    <!-- ≡ : transcript-wide actions, batch transcript included. Replaces the
         old keyboard-hint span (the shortcut sheet already lists those keys). -->
    <button
      type="button"
      onclick={openTranscriptMenu}
      class="grid h-5 w-5 shrink-0 place-items-center rounded text-nc-mut transition-colors
             hover:bg-nc-panel-2 hover:text-nc-txt"
      title="Transcript options — batch transcript bhi yahin hai"
      aria-label="Transcript options"
      aria-haspopup="menu"
    >
      <svg
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <path d="M4 6h16M4 12h16M4 18h16" />
      </svg>
    </button>
  </div>

  <!--
    An extra clip is a *different file*. The Cut pipeline (transcript, cut map,
    phantom cut, export) is built around the project's main source, so this
    panel can never show that clip's words. Saying it here — at the moment the
    preview switches to the clip — is honest; a "generate" button would promise
    text the renderer has nowhere to put.

    The main source has no such banner: its transcript is this panel's job.
  -->
  {#if project.activeClip}
    <div class="shrink-0 border-b border-nc-line bg-nc-panel-2/60 px-2.5 py-1.5">
      <p class="text-[10px] leading-snug text-nc-mut">
        <span class="font-semibold tracking-wider text-nc-mut-2">EXTRA CLIP</span>
        “{project.activeClip.name}” alag media hai — transcript sirf main source ka hota hai, is
        clip ke words yahan nahi aayenge. Ise timeline par trim ya split se kaato; kisi bhi
        transcript line par click karne se preview main source par wapas aa jayega.
      </p>
    </div>
  {/if}

  <!--
    The language chip, the override, and what the local measurement said
    about this recording.

    The detector guesses and the user knows: the chip shows what the daemon
    settled on, and the dropdown is the one click that says "no, it is
    English". A pinned language is never second-guessed by the daemon - it is
    only reported back when the text came back in a different script, which
    is the one case worth interrupting the user for.
  -->
  {#if !project.pipeline && (project.language || project.languageOverride || project.audioProfile)}
    <div
      class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-nc-line bg-nc-panel-2/60 px-2.5 py-1.5"
    >
      <label class="flex items-center gap-1.5 text-[10px] text-nc-mut">
        <span class="font-semibold tracking-wider text-nc-mut-2">LANG</span>
        <select
          value={project.languageOverride ?? ''}
          onchange={(e) => project.setLanguageOverride(e.currentTarget.value || null)}
          class="max-w-[140px] rounded border border-nc-line-2 bg-nc-panel px-1 py-0.5 text-[10.5px] text-nc-txt"
          title="Language pin — a pinned language is never second-guessed"
        >
          <option value="">
            Auto{project.language ? ` (${languageLabel(project.language)})` : ''}
          </option>
          {#each LANGUAGES as l (l.code)}
            <option value={l.code}>{l.label}</option>
          {/each}
        </select>
      </label>

      <label class="flex items-center gap-1.5 text-[10px] text-nc-mut">
        <span class="font-semibold tracking-wider text-nc-mut-2">SILENCE</span>
        <select
          value={project.sensitivity}
          onchange={(e) => project.setSensitivity(e.currentTarget.value as Sensitivity)}
          class="rounded border border-nc-line-2 bg-nc-panel px-1 py-0.5 text-[10.5px] text-nc-txt"
          title="Kitna zyada dead air cut ho — threshold is measured per file"
        >
          {#each SENSITIVITIES as s (s)}
            <option value={s}>{SENSITIVITY_LABEL[s]}</option>
          {/each}
        </select>
      </label>

      {#if project.audioProfile}
        <span
          class="font-mono text-[9.5px] text-nc-mut-2"
          title="Is file ka apna noise floor, voice level aur silence threshold"
        >
          {describeProfile(project.audioProfile)}
        </span>
      {/if}

      <div class="flex-1"></div>

      {#if project.lines.length && isTauri()}
        <button
          onclick={() => void project.translateTranscript('en')}
          class="rounded border border-nc-line-2 px-1.5 py-0.5 text-[10px] font-medium text-nc-mut
                 transition-colors hover:border-nc-brand hover:text-nc-brand"
          title="Source text ke neeche English translation — source text kabhi badalta nahi"
        >
          Translate
        </button>
      {/if}
    </div>
  {/if}

  <!--
    Where the words came from. The app's own transcript is bought from the API;
    an imported one may carry no timestamps at all, in which case every cut is
    a guess spread over the media. That difference is a property of the whole
    transcript, so it is stated once here — and the button next to it is the
    way to import a better file.
  -->
  {#if project.importedTranscript && !project.pipeline}
    <div
      class="flex shrink-0 items-start gap-2 border-b border-nc-line bg-nc-brand/5 px-2.5 py-1.5"
    >
      <span
        class="mt-0.5 shrink-0 rounded bg-nc-brand/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-nc-brand"
      >
        {project.importedTranscript.label}
      </span>
      <div class="min-w-0 flex-1">
        <p
          class="truncate text-[10.5px] leading-snug text-nc-mut"
          title={project.importedTranscript.source}
        >
          Import: <span class="text-nc-txt">{project.importedTranscript.source}</span>
          <span class="font-mono">
            · {project.importedTranscript.lines}
            {project.importedTranscript.lines === 1 ? 'line' : 'lines'}</span
          >
          {#if project.importedTranscript.speakers > 1}
            <span class="font-mono">· {project.importedTranscript.speakers} speakers</span>
          {/if}
          {#if !project.importedTranscript.estimated}
            <span class="text-nc-mut-2">· exact timings</span>
          {/if}
        </p>
        {#if project.importedTranscript.estimated}
          <!--
            Only the defect gets a second line. "Timings exact hain" is
            reassurance, not information — it can live in the row's tooltip,
            while an estimated timing is a real risk to the cuts and must be
            read before the user trusts a single frame boundary.
          -->
          <p class="mt-0.5 text-[9.5px] leading-snug text-amber-300/90">
            Timings file me nahi the — har line ka time words ke hisaab se baanta gaya hai
            (estimated). Exact cuts ke liye SRT/VTT/JSON import karo.
          </p>
        {:else if importGap > 2}
          <!--
            The user's question, answered where the words are: an imported file
            made from a shorter take is valid, but the rest of the video then
            has no rows — and no row means the auto-cutter leaves it alone.
          -->
          <p class="mt-0.5 text-[9.5px] leading-snug text-amber-300/90">
            Words {fmtShort(importCovered)} tak hain, video {fmtShort(project.durationSec)} ki hai — aage
            ke hisse bina transcript ke rahenge, wahan kuch auto-cut nahi hoga.
          </p>
        {/if}
        {#if project.importedTranscript.dropped > 0}
          <p class="mt-0.5 text-[9.5px] leading-snug text-nc-mut">
            {project.importedTranscript.dropped}
            {project.importedTranscript.dropped === 1 ? 'line' : 'lines'} video ke end ke baad ki
            {project.importedTranscript.dropped === 1 ? 'thi' : 'thin'} — chhod di
            {project.importedTranscript.dropped === 1 ? 'gayi' : 'gayin'}.
          </p>
        {/if}
      </div>
      <button
        onclick={() => (importing = true)}
        class="shrink-0 rounded border border-nc-line-2 px-1.5 py-0.5 text-[9.5px] font-medium text-nc-mut
               transition-colors hover:border-nc-brand hover:text-nc-brand"
        title="Doosri file import karo (purani lines replace hongi)"
      >
        Badlo
      </button>
    </div>
  {/if}

  {#if project.languageWarning}
    <div class="shrink-0 border-b border-amber-400/30 bg-amber-400/10 px-3 py-1.5">
      <p class="text-[10.5px] leading-snug text-amber-300">
        {project.languageWarning}
      </p>
    </div>
  {/if}

  <!--
    The import gate and the video's shape sit above the rows: they are facts
    about the whole file, not about one line. Both collapse, so a 46px row
    budget is not spent on badges the user has already read.
  -->
  <ProjectHealth />
  <ShapeStrip />

  <!--
    A transcript with holes must say so at the top of the panel, not only in
    the session that discovered them. The daemon deliberately keeps the chunks
    that worked (throwing away 48 good minutes over one bad chunk would be
    worse), but a silent gap in the text is indistinguishable from "nothing was
    said here" unless it is named.
  -->
  {#if project.partialTranscript && !project.pipeline}
    <div class="shrink-0 border-b border-amber-400/30 bg-amber-400/10 px-3 py-2">
      <p class="text-[11px] font-semibold leading-snug text-amber-300">
        Transcript adhoora hai — {project.partialTranscript.failedChunks.length} audio chunk padhe nahi
        ja sake
      </p>
      <p class="mt-0.5 text-[10px] leading-relaxed text-nc-mut">
        Missing: <span class="font-mono text-nc-txt">{missingLabel}</span>
      </p>
      <button
        onclick={() => void project.retryMissingTranscript()}
        class="mt-1.5 rounded border border-amber-400/50 bg-amber-400/10 px-2 py-1 text-[10.5px]
               font-semibold text-amber-200 transition-colors hover:bg-amber-400/20"
      >
        Adhoore hisse dobara try karo
      </button>
      <span class="ml-2 text-[9.5px] text-nc-mut-2">
        Sirf yeh chunks — baaki words dobara nahi bheje jaayenge.
      </span>
      {#if project.partialTranscript.error}
        <p class="mt-1 truncate text-[9.5px] text-nc-mut-2" title={project.partialTranscript.error}>
          {project.partialTranscript.error}
        </p>
      {/if}
    </div>
  {/if}

  <!--
    The bulk undo for the automatic silence pass. One mistaken cut is fixed by
    the per-line ✓ button; a whole pass the user disagrees with is not, and an
    auto-cut that cannot be taken back is not safe to offer.
  -->
  {#if !project.pipeline && project.aiCutCount > 0}
    <div
      class="flex shrink-0 items-center gap-2 border-b border-nc-line bg-nc-panel-2/80 px-3 py-1.5"
    >
      <span class="min-w-0 flex-1 text-[10.5px] leading-snug text-nc-mut">
        AI ne <span class="font-semibold text-nc-txt">{project.aiCutCount}</span> lines silence ki wajah
        se cut ki.
      </span>
      <button
        onclick={() => project.restoreAiCuts()}
        class="shrink-0 rounded border border-nc-green/50 px-2 py-0.5 text-[10px] font-semibold
               text-nc-green transition-colors hover:bg-nc-green/10"
      >
        Sab wapas lao
      </button>
    </div>
  {/if}

  <!-- virtualised window -->
  <div
    bind:this={scroller}
    bind:clientHeight={viewportH}
    onscroll={(e) => (scrollTop = e.currentTarget.scrollTop)}
    class="nc-scroll relative min-h-0 flex-1"
  >
    <div style="height:{padTop}px"></div>

    <!--
      Live run status. Shown *above* the rows so the user keeps reading the
      transcript that already exists while autocorrect/AI flags finish.
    -->
    {#if project.pipeline && view.length > 0}
      <div class="border-b border-nc-line bg-nc-panel-2/70 px-3 py-2">
        <div class="flex items-center justify-between gap-2">
          <span class="truncate text-[11px] text-nc-txt">{project.pipeline.stage}</span>
          <span class="shrink-0 font-mono text-[10px] text-nc-mut"
            >{elapsed} · {Math.round(project.pipeline.fraction * 100)}%</span
          >
        </div>
        <div class="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-nc-panel">
          <div
            class="h-full rounded-full bg-nc-brand transition-[width] duration-300"
            style="width:{Math.max(3, Math.round(project.pipeline.fraction * 100))}%"
          ></div>
        </div>
        {#if project.pipeline.lastLine}
          <p class="mt-1.5 truncate text-[10px] italic text-nc-mut-2">
            “{project.pipeline.lastLine}”
          </p>
        {/if}
      </div>
    {/if}

    <!--
      A run that saved its Whisper output but failed later leaves real rows
      plus a reason. Offer the cheap retry: the words are already paid for.
    -->
    {#if !project.pipeline && project.loadError && view.length > 0}
      <div class="border-b border-nc-red/30 bg-nc-red/5 px-3 py-2">
        <p class="text-[11px] leading-relaxed text-nc-red">{project.loadError}</p>
        <button
          onclick={() => void project.refineTranscript()}
          class="mt-1.5 rounded border border-nc-red/40 px-2 py-1 text-[10.5px] font-semibold
                 text-nc-red transition-colors hover:bg-nc-red/10"
        >
          Autocorrect + AI flags dobara chalao
        </button>
        <span class="ml-2 text-[10px] text-nc-mut-2">Whisper dobara nahi chalega.</span>
      </div>
    {/if}
    {#each slice as line, si (line.id)}
      {@const idx = startIdx + si}
      {@const isCursor = idx === cursorPos}
      {@const cut = line.keep === 'cut'}
      <div
        use:measureRow={{ id: line.id, est: estimateRow(line) }}
        style={layout.transcriptWrap ? '' : `height:${ROW_H}px`}
        class="group relative flex gap-2 border-b border-nc-line/60 px-2 transition-colors
               {layout.transcriptWrap ? 'items-start py-1.5' : 'items-center overflow-hidden'}
               {isCursor ? 'bg-nc-brand/8' : 'hover:bg-nc-panel-2'}
               {project.isSelected(line.id) ? 'bg-nc-brand/12' : ''}"
      >
        {#if isCursor}
          <span class="absolute inset-y-0 left-0 w-[3px] bg-nc-brand"></span>
        {/if}

        <button
          data-line-id={line.id}
          onclick={(e) => {
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              project.toggleSelect(line.id);
              return;
            }
            // A drag that selected words is an edit gesture, not a seek.
            const sel = window.getSelection();
            if (sel && !sel.isCollapsed) return;
            jump(line);
          }}
          class="flex min-w-0 flex-1 items-start gap-2 text-left"
          title="Jump preview here · Ctrl+click to multi-select · drag text to cut just those words"
        >
          <span class="mt-[2px] w-[66px] shrink-0 font-mono text-[9px] leading-4 text-nc-mut-2">
            <span class="block">{fmtShort(line.startSec)}</span>
            <span class="block text-nc-mut-2/70">– {fmtShort(line.endSec)}</span>
          </span>
          <span class="min-w-0 flex-1">
            <!--
              `dir="auto"` decides the reading direction from the text itself,
              so an Urdu or Arabic line reads right-to-left inside a
              left-to-right panel — and a mixed line does not flip the whole
              row. The font stack (app.css) carries the fallbacks, so
              Devanagari, Arabic and CJK never render as tofu boxes.
            -->
            <span
              class="select-text text-xs leading-4 {layout.transcriptWrap
                ? 'break-words'
                : 'line-clamp-2'} {cut
                ? 'nc-slash text-nc-mut line-through decoration-nc-red/70'
                : 'text-nc-txt'}"
              dir="auto"
              data-line-text
            >
              {#each spokenParts(line) as part, i (i)}<!--
                  The word under the playhead is bold. It is a span, not a
                  replacement string, so `data-line-text`'s textContent stays
                  byte-identical to `line.text` and word selection keeps its
                  character offsets.
                -->{#if part.spoken}<b
                    class="t9-spoken-word rounded-[3px] px-[1px] font-bold"
                    data-spoken-word>{part.text}</b
                  >{:else}{part.text}{/if}{/each}
            </span>
            {#if line.translatedText}
              <!--
                The translation is always secondary. The source text is what
                was said and what the cut decisions are made on; the
                translation is a second reading of the same line.
              -->
              <span
                class="mt-0.5 block text-[10.5px] leading-4 italic text-nc-mut {layout.transcriptWrap
                  ? 'break-words'
                  : 'truncate'}"
                dir="auto"
                title="Translation — source text neeche, original upar"
              >
                {line.translatedText}
              </span>
            {/if}
            <!--
              Every chip (flag, tag, loop count, crosstalk, retake, language)
              lives in ONE non-wrapping row. The row has a fixed height for the
              virtual list, so a second chip line used to paint over the row
              below it - the badge row must never wrap.
            -->
            <span class="mt-0.5 flex flex-nowrap items-center gap-1 overflow-hidden">
              {#if settings.aiMarksVisible && line.flag !== 'none'}
                <span
                  use:flagFlash
                  class="shrink-0 rounded border px-1 py-[1px] text-[8px] font-bold tracking-wider
                         {FLAG_CHIP[line.flag]}"
                >
                  {FLAG_LABEL[line.flag]}
                  {line.confidence < 0.6 ? ` · ${(line.confidence * 100) | 0}%` : ''}
                </span>
              {/if}
              <!--
                Cases 22-24 and 26, as one badge row: a non-speech tag becomes an
                icon, a collapsed loop shows how many copies it held, crosstalk
                and a retake ask for a decision instead of pretending to know.
              -->
              {#if line.tags?.length}
                <span
                  class="shrink-0 rounded border border-nc-line-2 bg-nc-panel-2 px-1 py-[1px] text-[8px] text-nc-mut"
                  dir="auto"
                  title="Non-speech sound: {line.tags.join(', ')}"
                >
                  {project.tagIcons(line)}
                </span>
              {/if}
              {#if line.repeatCount && line.repeatCount > 1}
                <span
                  class="shrink-0 rounded border border-nc-line-2 bg-nc-panel-2 px-1 py-[1px] text-[8px] font-bold text-nc-mut"
                  title="Whisper ne ye line {line.repeatCount} baar repeat ki — baaki copies collapsed hain"
                >
                  ×{line.repeatCount}
                </span>
              {/if}
              {#if line.crosstalk}
                <span
                  class="shrink-0 rounded border border-amber-400/40 bg-amber-400/10 px-1 py-[1px] text-[8px] font-bold tracking-wider text-amber-300"
                  title="Do awaazein overlap kar rahi hain — auto-cut ise kabhi nahi chhuega"
                >
                  2 VOICES
                </span>
              {/if}
              {#if line.needsConfirm}
                <!--
                  The badge only asks. The answer lives in the right-hand
                  action strip: a button nested inside the row's jump button is
                  invalid markup, and a click would mean two things at once.
                -->
                <span
                  class="shrink-0 rounded border border-amber-400/40 bg-amber-400/10 px-1 py-[1px] text-[8px] font-bold tracking-wider text-amber-300"
                  title="Ye take ho sakta hai ki galti se bola gaya ho — right side se decide karo"
                >
                  {line.repeatKind === 'stutter' ? 'STUTTER?' : 'RETAKE?'}
                </span>
              {/if}
              {#if isLanguageSwitch(line.language, project.language)}
                <!--
                  The badge appears only on the odd line out: a chip on every
                  line of a Hindi video is noise, a chip on the one English
                  line is information.
                -->
                <span
                  class="shrink-0 rounded border border-nc-line-2 bg-nc-panel-2 px-1 py-[1px] text-[8px]
                         font-bold tracking-wider text-nc-mut"
                  title="Ye line is language me hai jo baaki transcript se alag hai"
                >
                  {languageLabel(line.language)}
                </span>
              {/if}
            </span>
          </span>
        </button>

        <div class="flex shrink-0 items-center gap-1">
          {#if line.needsConfirm}
            <!-- The user's answer to a retake suggestion (case 26). -->
            <button
              onclick={() => project.resolveLine(line.id, 'cut')}
              class="rounded border border-nc-red/40 px-1 py-[1px] text-[8px] font-bold text-nc-red hover:bg-nc-red/10"
              title="Pehla take cut karo"
            >
              cut
            </button>
            <button
              onclick={() => project.resolveLine(line.id, 'keep')}
              class="rounded border border-nc-green/40 px-1 py-[1px] text-[8px] font-bold text-nc-green hover:bg-nc-green/10"
              title="Rakho — ye take sahi hai"
            >
              keep
            </button>
          {/if}
          <!--
            The escape hatch for every detector that cannot be trusted: a
            whisper, a crosstalk overlap, a hook that reads as silence. The
            automatic silence pass skips a pinned line; the user can still cut
            it by hand.
          -->
          <button
            onclick={() => project.toggleProtected(line.id)}
            class="grid h-6 w-6 place-items-center rounded border transition-colors
                   {line.protected
              ? 'border-nc-brand bg-nc-brand/15 text-nc-brand'
              : 'border-nc-line-2 text-nc-mut-2 hover:border-nc-brand hover:text-nc-brand'}"
            title="Is line ko kabhi auto-cut mat karo"
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
            >
              <path d="M12 17v5M9 3h6l-1 6 3 3H7l3-3-1-6z" />
            </svg>
          </button>
          <button
            onclick={() => project.setLine(line.id, 'keep')}
            class="grid h-6 w-6 place-items-center rounded border transition-colors
                   {line.keep === 'keep'
              ? 'border-nc-green bg-nc-green/15 text-nc-green'
              : 'border-nc-line-2 text-nc-mut-2 hover:border-nc-green hover:text-nc-green'}"
            title="Keep ✓ (V)"
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="3"
            >
              <path d="M4 12l5 5L20 6" />
            </svg>
          </button>
          <button
            onclick={() => toggle(line)}
            class="grid h-6 w-6 place-items-center rounded border transition-colors
                   {line.keep === 'cut'
              ? 'border-nc-red bg-nc-red/15 text-nc-red'
              : 'border-nc-line-2 text-nc-mut-2 hover:border-nc-red hover:text-nc-red'}"
            title="Cut ✕ (X)"
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="3"
            >
              <path d="M5 5l14 14M19 5L5 19" />
            </svg>
          </button>
        </div>
      </div>
    {/each}
    <div style="height:{padBottom}px"></div>

    {#if view.length === 0}
      <!--
        No lines at all (as opposed to "this filter is empty"): the import
        never asked the cloud for a transcript. Offer it — the user's click
        is the permission; nothing is called on its own.
      -->
      {#if project.pipeline}
        <!--
          The user pressed the button: show what the daemon is really doing.
          Chunks finished, lines written so far, and the newest line — the
          three honest answers to "kitna ban gaya?".
        -->
        <div class="p-5">
          <p class="text-xs font-semibold text-nc-txt">{project.pipeline.stage}</p>
          <div class="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-nc-panel-2">
            <div
              class="h-full rounded-full bg-nc-brand transition-[width] duration-300"
              style="width:{Math.max(3, Math.round(project.pipeline.fraction * 100))}%"
            ></div>
          </div>
          <div class="mt-2 flex items-center justify-between font-mono text-[10px] text-nc-mut">
            <span>{elapsed} · {Math.round(project.pipeline.fraction * 100)}%</span>
            {#if project.pipeline.total}
              <span>{project.pipeline.completed ?? 0}/{project.pipeline.total}</span>
            {:else if project.pipeline.lines !== undefined}
              <span
                >{project.pipeline.lines}
                {project.pipeline.lines === 1 ? 'line' : 'lines'}</span
              >
            {/if}
          </div>
          {#if project.pipeline.lines}
            <p class="mt-2 text-[11px] text-nc-mut">
              {#if project.pipeline.lines === 1}
                1 transcript line ban chuki hai
              {:else}
                {project.pipeline.lines} transcript lines ban chuki hain
              {/if}
            </p>
          {/if}
          {#if project.pipeline.lastLine}
            <p
              class="mt-3 border-l-2 border-nc-brand/40 pl-2 text-left text-[11px] leading-relaxed
                     text-nc-mut-2 italic"
            >
              “{project.pipeline.lastLine}”
            </p>
          {/if}
          <p class="mt-3 text-[10px] leading-relaxed text-nc-mut-2">
            Lines aate hi panel me dikhengi — poore hone ka intezaar nahi.
          </p>
        </div>
      {:else if project.lines.length === 0}
        <!--
          No lines at all (as opposed to "this filter is empty"): the import
          never asked the cloud for a transcript — or it asked, and the honest
          answer was "no speech here".
        -->
        {#if project.noSpeech}
          <!--
            The daemon read every chunk and heard no words: the audio is music,
            ambience or a silent recording. A result, not an error — amber,
            calm, and with the one honest way forward.

            "Music" is its own answer, though, and it gets its own card: for a
            music track the waveform *is* the tool, so the panel says what to
            do instead of offering a retry that can never find words.
          -->
          <div class="p-6 text-center">
            <div
              class="mx-auto w-fit rounded-lg border border-amber-400/40 bg-amber-400/10 px-3
                     py-1.5 text-[11.5px] font-semibold text-amber-300"
            >
              {#if project.music}🎵 Ye ek music project hai{:else}🎵 Koi speech nahi mili{/if}
            </div>
            <p class="mt-3 text-[11.5px] leading-relaxed text-nc-mut">
              {#if project.music}
                Is audio me bolne wala koi nahi hai — sirf music/ambience. Transcript isliye nahi
                bana, aur banane ka koi faayda bhi nahi.
              {:else}
                Is audio me sirf music/ambience hai — Whisper ne koi words nahi suna, isliye
                transcript nahi bana. Fake "Thank you." jaisi lines ab drop ho jaati hain.
              {/if}
            </p>
            {#if project.audioProfile}
              <p class="mt-2 font-mono text-[10px] text-nc-mut-2">
                {describeProfile(project.audioProfile)}
              </p>
            {/if}
            <p class="mt-2 text-[10.5px] text-nc-mut-2">
              Silence scanning aur cut tools bina transcript ke bhi kaam karte hain — waveform
              timeline se kaam chal jayega.
            </p>
            {#if isTauri()}
              <button
                onclick={() => void project.generateTranscript()}
                disabled={project.planRunning}
                class="mt-3 rounded-lg bg-nc-brand px-3 py-1.5 text-[12.5px] font-semibold
                       text-white transition-[filter] duration-150 hover:brightness-110
                       disabled:cursor-progress disabled:opacity-70"
              >
                {#if project.planRunning}
                  … shuru ho raha hai
                {:else}
                  Phir bhi try karo
                {/if}
              </button>
            {/if}
            <button
              onclick={() => (importing = true)}
              class="mt-2 block w-full text-[11px] font-medium text-nc-brand transition-colors hover:underline"
            >
              ya transcript paste / import karo
            </button>
          </div>
        {:else}
          <div class="p-6 text-center">
            <p class="text-xs leading-relaxed text-nc-mut">
              Is video ka transcript abhi generate nahi hua.
              {#if isTauri()}
                Button dabao — tabhi API call hogi.{/if}
            </p>
            {#if project.loadError}
              <p class="mt-2 text-[11px] leading-relaxed text-nc-red">{project.loadError}</p>
            {/if}
            {#if isTauri()}
              <button
                onclick={() => void project.generateTranscript()}
                disabled={project.planRunning}
                class="mt-3 rounded-lg bg-nc-brand px-3 py-1.5 text-[12.5px] font-semibold
                       text-white transition-[filter] duration-150 hover:brightness-110
                       disabled:cursor-progress disabled:opacity-70"
              >
                {#if project.planRunning}
                  … shuru ho raha hai
                {:else}
                  {project.loadError ? 'Dobara try karo' : 'Transcript generate karo'}
                {/if}
              </button>
              {#if preClickEstimate.calls}
                <p class="mt-2 font-mono text-[10px] leading-relaxed text-nc-mut">
                  ~{fmtShort(preClickEstimate.audioSecs)} audio · {preClickEstimate.calls} Whisper calls
                  · ~{fmtShort(preClickEstimate.etaSecs)} wait (estimate)
                </p>
              {/if}
              <p class="mt-1 text-[10.5px] text-nc-mut-2">
                Pehla chunk turant banega — poora video ek saath nahi. Har chunk SQLite me save hota
                hai.
              </p>
              <RangeTranscribe />
              <button
                onclick={() => (importing = true)}
                class="mt-2 block w-full text-[11px] font-medium text-nc-brand transition-colors hover:underline"
              >
                ya apna transcript paste / import karo — API ki zaroorat nahi
              </button>
            {:else}
              <button
                onclick={() => (importing = true)}
                class="mt-3 rounded-lg bg-nc-brand px-3 py-1.5 text-[12.5px] font-semibold
                       text-white transition-[filter] duration-150 hover:brightness-110"
              >
                Transcript paste / import karo
              </button>
              <p class="mt-2 text-[10.5px] leading-relaxed text-nc-mut-2">
                AI transcript desktop app me banta hai — yahan paste ya file import se kaam chalta
                hai.
              </p>
            {/if}
          </div>
        {/if}
      {:else}
        <div class="p-6 text-center">
          <p class="text-xs text-nc-mut">Is filter me koi line nahi hai.</p>
          {#if filter !== 'all'}
            <button
              onclick={() => (filter = 'all')}
              class="mt-2 rounded border border-nc-line px-2.5 py-1 text-[11px] text-nc-mut
                     transition-colors hover:border-nc-brand/50 hover:text-nc-txt"
            >
              Sab dikhao (filter hatao)
            </button>
          {/if}
        </div>
      {/if}
    {/if}
  </div>

  {#if selCut}
    <!--
      The confirmation lives at the selection (Descript's selection toolbar),
      so the action is where the eye is instead of in a footer. Fixed-position,
      because the transcript scroller would clip it. "Cut" is the only thing
      that mutates: dragging words is a question, not an edit.
    -->
    <WordCutToolbar
      text={selCut.text}
      fromSec={selCut.fromSec}
      toSec={selCut.toSec}
      snapped={selCut.snapped}
      words={selCut.words}
      rect={selCut.rect}
      oncancel={dismissSelCut}
      oncut={applySelCut}
    />
  {/if}

  <!--
    Incremental transcript footer.

    The first click buys one chunk; this bar is where the rest is decided.
    "Agla chunk" is one more call, "Sab banao" walks the pending ones, "Rok do"
    stops after the chunk already in flight. The plan (and every finished
    chunk's words) is in SQLite, so closing the app does not lose the money
    already spent — reopening resumes at this exact count.
  -->
  {#if project.transcriptPlan}
    <div class="shrink-0 border-t border-nc-line bg-nc-panel-2/80 px-3 py-2">
      <div class="flex items-center justify-between gap-2">
        <span class="font-mono text-[10px] text-nc-mut">
          Transcript <span class="font-semibold text-nc-txt"
            >{project.planDone}/{project.planTotal}</span
          > chunks
        </span>
        {#if project.planRunning}
          <button
            onclick={() => project.stopTranscript()}
            class="shrink-0 rounded border border-nc-red/40 bg-nc-red/10 px-2 py-0.5 text-[10px]
                   font-semibold text-nc-red transition-colors hover:bg-nc-red/20"
          >
            Rok do
          </button>
        {:else if !project.planComplete}
          <span class="font-mono text-[9.5px] text-nc-mut-2">
            {fmtShort(project.planEstimate.audioSecs)} · {project.planEstimate.calls} calls
          </span>
        {/if}
      </div>

      {#if project.planRunning}
        <div class="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-nc-panel">
          <div
            class="h-full rounded-full bg-nc-brand transition-[width] duration-300"
            style="width:{Math.max(3, Math.round((project.pipeline?.fraction ?? 0.05) * 100))}%"
          ></div>
        </div>
        <p class="mt-1 truncate text-[10px] text-nc-mut-2">
          {project.pipeline?.stage ?? 'Chunk chal raha hai…'}
        </p>
      {:else if project.planComplete}
        <div class="mt-1.5 flex items-center gap-2">
          <p class="min-w-0 flex-1 text-[10px] leading-snug text-nc-mut">
            Saare chunks SQLite me hain — spelling autocorrect aur AI flags baaki hain.
          </p>
          <button
            onclick={() => void project.transcribeAllChunks()}
            class="shrink-0 rounded bg-nc-brand px-2 py-1 text-[10.5px] font-semibold text-white
                   transition-[filter] duration-150 hover:brightness-110"
          >
            Finish karo
          </button>
        </div>
      {:else}
        <!--
          Case 10: a plan that stopped because the network/daemon went away
          says so, with evidence — the failure text must actually look like a
          connection problem. "Offline" here means "nothing is lost, the
          remaining chunks are still pending", not an error.
        -->
        {#if project.transcriptOffline}
          <div
            class="mt-1 flex items-start gap-1.5 rounded border border-amber-400/40 bg-amber-400/10 px-2 py-1"
          >
            <span class="shrink-0 text-[10px] font-semibold text-amber-300">Offline</span>
            <span class="min-w-0 text-[9.5px] leading-snug text-nc-mut">
              {project.planPending} chunk pending — network/daemon wapas aane par "Agla chunk" dabao.
              Kuch bhi delete nahi hua; har done chunk SQLite me hai.
            </span>
          </div>
        {:else if project.planFailed.length}
          <p class="mt-1 text-[9.5px] leading-snug text-nc-red">
            {project.planFailed.length} chunk fail hue — "Agla chunk" unhe dobara try karega.
          </p>
        {/if}
        <p class="mt-0.5 text-[9.5px] leading-snug text-nc-mut-2">
          {#if project.nextPlanSpan}
            Agla chunk {fmtShort(project.nextPlanSpan.startSec)}–{fmtShort(
              project.nextPlanSpan.endSec
            )} ({fmtShort(project.nextPlanSpan.endSec - project.nextPlanSpan.startSec)} audio) ·
          {/if}
          har chunk turant SQLite me save hota hai.
        </p>
        <div class="mt-1.5 flex items-center gap-2">
          <button
            onclick={() => void project.nextTranscriptChunk()}
            class="rounded bg-nc-brand px-2 py-1 text-[10.5px] font-semibold text-white
                   transition-[filter] duration-150 hover:brightness-110"
          >
            Agla chunk banao
          </button>
          {#if project.planEstimate.calls > 1}
            <button
              onclick={() => void project.transcribeAllChunks()}
              class="rounded border border-nc-brand/50 px-2 py-1 text-[10.5px] font-semibold
                     text-nc-brand transition-colors hover:bg-nc-brand/10"
            >
              Sab banao ({project.planEstimate.calls})
            </button>
          {/if}
        </div>
        <!--
          The panel keeps the range control reachable after the first chunk:
          a plan that is half-done is exactly when "sirf 20:00-22:00 chahiye"
          matters, and walking every chunk in order to reach it would buy the
          minutes the user did not ask for. Collapsed so the footer stays one
          line tall until it is needed.
        -->
        <details class="mt-1">
          <summary class="cursor-pointer text-[10px] text-nc-mut-2">
            Sirf ek hissa transcribe karna hai?
          </summary>
          <RangeTranscribe />
        </details>
      {/if}
    </div>
  {/if}
</aside>

<!--
  The import dialog lives at the panel's edge so the whole editor keeps one
  owner for the transcript. Mounted only while open: switching modes unmounts
  the panel, and the dialog must not survive as a stray overlay.
-->
{#if importing}
  <TranscriptImport onclose={() => (importing = false)} />
{/if}

<style>
  /* Spoken word under the playhead: warm, quiet, legible. The glow is a
     halo, not a highlighter — it never hides the letters or steals focus. */
  .t9-spoken-word {
    color: #ffdcae;
    background: rgba(224, 169, 79, 0.14);
    box-shadow: inset 0 0 0 1px rgba(224, 169, 79, 0.28);
    text-shadow:
      0 0 5px rgba(224, 169, 79, 0.5),
      0 0 11px rgba(224, 169, 79, 0.22);
  }
  @media (prefers-reduced-motion: no-preference) {
    .t9-spoken-word {
      transition:
        color 140ms ease-out,
        background 140ms ease-out;
    }
  }
</style>
