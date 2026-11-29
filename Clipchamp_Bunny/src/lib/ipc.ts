/**
 * The single place that talks to Rust.
 *
 * Every `invoke` call goes through a named wrapper here, so command names and
 * payload shapes are validated in one spot instead of being scattered across
 * components as raw strings.
 *
 * The app runs in two modes:
 *   • **Tauri** — real Rust commands, real FFmpeg, real SQLite.
 *   • **Browser** (`npm run dev` on localhost) — falls back to the media baked
 *     by `tools/generate-media.mjs`, so the UI can be developed and tested
 *     without a Rust toolchain.
 */

import { invoke } from '@tauri-apps/api/core';
import { convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import type { ExportCaps } from './export-presets';
import type {
  ApiCallRow,
  AudioChunk,
  BackgroundState,
  BrowserExtensionsEvent,
  BrowserUblockReply,
  DownloadSettings,
  ExportHistoryRow,
  MediaFlyoutPrefs,
  MemoryStats,
  UsageDayRow,
  MediaInfo,
  SilenceRange,
  SystemDetails,
  SystemSnapshot,
  ThumbnailStrip,
  WaveformData
} from './types';

/** True when we are inside a Tauri webview. */
export const isTauri = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/** Race a promise against a timeout; resolves to null if it does not settle
 *  in time. Used by every IPC helper that must never hang. */
export const withTimeout = async <T>(
  promise: Promise<T>,
  ms: number
): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    clearTimeout(timer);
  }
};

/** Turn a filesystem path into a URL the webview can stream from. */
export function assetUrl(path: string): string {
  return isTauri() ? convertFileSrc(path) : path;
}

/** Path of the bundled demo source, if it can be found. */
export function demoSourcePath(): Promise<string | null> {
  return invoke<string | null>('demo_source_path');
}

/**
 * On-disk path of the background video (`leatTokyo.mp4`).
 *
 * Only the **path** crosses IPC — the webview streams the file through
 * Tauri's `asset://` protocol with HTTP range requests, so the video is never
 * read into memory as a whole. `null` means the file is nowhere to be found
 * and the UI should fall back to its static background.
 */
export function backgroundVideoPath(): Promise<string | null> {
  return invoke<string | null>('background_video_path').catch(() => null);
}

/** The neutral answer when there is no desktop to ask. */
const NO_BACKGROUND: BackgroundState = {
  kind: 'default',
  path: null,
  poster: null,
  label: null,
  width: null,
  height: null,
  seconds: null,
  bytes: null
};

/**
 * What the background layer should paint right now.
 *
 * `default` is the clip that ships with the app; `video`/`image` mean the user
 * pointed it at their own file, which lives in the app's own data folder.
 * Only paths cross IPC — never bytes.
 */
export function backgroundState(): Promise<BackgroundState> {
  return invoke<BackgroundState>('background_state').catch(() => NO_BACKGROUND);
}

/** The native picker, filtered to what can actually become a wallpaper. */
export async function pickBackgroundFile(kind: 'video' | 'image'): Promise<string | null> {
  if (!isTauri()) return null;
  const filters =
    kind === 'video'
      ? [{ name: 'Video', extensions: ['mp4', 'mov', 'mkv', 'webm', 'm4v', 'avi', 'wmv', 'mpg'] }]
      : [{ name: 'Wallpaper', extensions: ['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'bmp'] }];
  const picked = await open({ multiple: false, directory: false, filters });
  return typeof picked === 'string' ? picked : null;
}

/**
 * Turn a picked file into the background.
 *
 * Rust does the work (probe → copy or convert) on a worker thread and reports
 * progress on `background:progress`, so the menu can show a bar. Whatever the
 * user picked, what comes out is something the webview can play: H.264 MP4 at
 * ≤ 1080p, ≤ 3 min, silent. A 4K source is accepted and stored at screen size.
 */
export function backgroundImport(path: string): Promise<BackgroundState> {
  return invoke<BackgroundState>('background_import', { path });
}

/** Back to the clip that ships with the app. */
export function backgroundReset(): Promise<BackgroundState> {
  return invoke<BackgroundState>('background_reset');
}

/** Stop a conversion that is still running. */
export function backgroundCancel(): Promise<void> {
  return invoke<void>('background_cancel').catch(() => {});
}

/** Conversion progress: 0–100 plus the stage the importer is in. */
export function onBackgroundProgress(
  cb: (p: { pct: number; stage: string }) => void
): Promise<() => void> {
  return listen<{ pct: number; stage: string }>('background:progress', (e) => cb(e.payload));
}

/**
 * The local Windows account name — the only real "who is using this app"
 * data that exists (there is no authentication in T9 Editor LIT).
 */
export function accountDisplayName(): Promise<string> {
  return invoke<string>('account_display_name').catch(() => '');
}

/**
 * The one spelling of a path that always identifies the same file.
 *
 * The transcript table is keyed by path, so the *string* has to be stable. A
 * path built from the working directory spells itself differently depending
 * on where the app was launched from — which is how the taskbar launch missed
 * the cache and re-transcribed the video.
 */
export function canonicalSourcePath(path: string): Promise<string> {
  return invoke<string>('canonical_source_path', { path });
}

/** Open the native file picker and return the chosen path. */
export async function pickVideo(): Promise<string | null> {
  if (!isTauri()) return null;
  const picked = await open({
    multiple: false,
    directory: false,
    filters: [{ name: 'Video', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v'] }]
  });
  return typeof picked === 'string' ? picked : null;
}

/** Open the native file picker for **several** files at once. */
export async function pickVideos(): Promise<string[]> {
  if (!isTauri()) return [];
  const picked = await open({
    multiple: true,
    directory: false,
    filters: [
      { name: 'Media', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v'] },
      {
        name: 'Images',
        extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif']
      },
      { name: 'Audio', extensions: ['mp3', 'wav', 'm4a', 'aac', 'flac'] }
    ]
  });
  if (Array.isArray(picked)) return picked;
  return typeof picked === 'string' ? [picked] : [];
}

/**
 * Browser stand-in for the native media picker.
 *
 * A web page cannot know a file's path, so this hands back the `File` objects
 * themselves and the project store imports them as blobs. It exists so the
 * dev preview can use "This PC" without a Rust engine — the desktop build
 * always has real paths and never calls it.
 */
export function pickMediaFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = 'video/*,audio/*,image/*';
    input.style.display = 'none';
    document.body.appendChild(input);
    const done = (files: File[]) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => done(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => done([]));
    input.click();
  });
}

/** A transcript file after the native side has turned it into text. */
export interface ImportedTranscriptFile {
  /** File name, e.g. `transcript.docx`. */
  name: string;
  /** `text`, `docx` or `pdf` — how the text was extracted. */
  kind: string;
  text: string;
  /** Bytes on disk (0 in browser mode). */
  bytes: number;
  /** Full path on the desktop; empty in browser mode. */
  path: string;
}

/** The extensions the import dialog offers, matched by the Rust extractor. */
const TRANSCRIPT_EXTENSIONS = [
  'txt',
  'md',
  'markdown',
  'srt',
  'vtt',
  'json',
  'html',
  'htm',
  'docx',
  'pdf'
];

/**
 * Pick a transcript file and read it into text.
 *
 * Desktop: the native dialog picks the file and Rust turns DOCX/PDF into text.
 * Browser: a hidden file input reads the text formats directly; DOCX/PDF need
 * the desktop extractor and say so instead of failing silently.
 */
export async function pickTranscriptFile(): Promise<ImportedTranscriptFile | null> {
  if (isTauri()) {
    const picked = await open({
      multiple: false,
      directory: false,
      filters: [
        { name: 'Transcript', extensions: TRANSCRIPT_EXTENSIONS },
        { name: 'All files', extensions: ['*'] }
      ]
    });
    if (typeof picked !== 'string') return null;
    return readTranscriptFile(picked);
  }
  const file = await pickTextFileInBrowser();
  if (!file) return null;
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  if (ext === 'docx' || ext === 'pdf') {
    throw new Error(
      `${ext.toUpperCase()} file padhne ke liye desktop app chahiye. Abhi Text, SRT, VTT, JSON ya HTML use karo.`
    );
  }
  return {
    name: file.name,
    kind: 'text',
    text: await file.text(),
    bytes: file.size,
    path: ''
  };
}

/**
 * Read a transcript file at a path the app already knows — the one the
 * in-built browser just saved, for example. Same extractor the picker uses, so
 * DOCX/PDF work here too.
 */
export async function readTranscriptFile(path: string): Promise<ImportedTranscriptFile> {
  if (!isTauri()) {
    throw new Error('File path se transcript padhne ke liye desktop app chahiye.');
  }
  const file = await invoke<Omit<ImportedTranscriptFile, 'path'>>('read_transcript_file', {
    path
  });
  return { ...file, path };
}

/** The browser half of the transcript picker (no native dialog exists). */
function pickTextFileInBrowser(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = TRANSCRIPT_EXTENSIONS.map((ext) => `.${ext}`).join(',');
    input.style.display = 'none';
    document.body.appendChild(input);
    const done = (file: File | null) => {
      input.remove();
      resolve(file);
    };
    input.addEventListener('change', () => done(input.files?.[0] ?? null));
    input.addEventListener('cancel', () => done(null));
    input.click();
  });
}

/**
 * Open the native folder picker — used for the export folder default.
 *
 * Browser mode returns `null`: a web page cannot hand back a real directory
 * path it could write to, and pretending otherwise would only produce a
 * setting that does nothing.
 */
export async function pickFolder(): Promise<string | null> {
  if (!isTauri()) return null;
  const picked = await open({ multiple: false, directory: true });
  return typeof picked === 'string' ? picked : null;
}

/**
 * Open the native file picker for a **picture** — the poster a user wants to
 * put on a library entry.
 *
 * The browser has no dialog plugin, so browser mode returns `null` and the
 * caller keeps the frame the app picked itself.
 */ export async function pickImage(): Promise<string | null> {
  if (!isTauri()) return null;
  const picked = await open({
    multiple: false,
    directory: false,
    filters: [
      { name: 'Image', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif'] },
      { name: 'All files', extensions: ['*'] }
    ]
  });
  return typeof picked === 'string' ? picked : null;
}

/**
 * Pick a picture, in the browser too.
 *
 * The desktop has the native dialog; the browser gets a hidden file input.
 * The browser result is an **object URL**: the picture is streamed by the
 * webview from the blob, so it never lands in the app's heap, and it lives
 * for the session only (there is no app cache to put it in).
 */
export function pickImageFile(): Promise<string | null> {
  if (isTauri()) return pickImage();
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.style.display = 'none';
    document.body.appendChild(input);
    const done = (value: string | null) => {
      input.remove();
      resolve(value);
    };
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) return done(null);
      done(URL.createObjectURL(file));
    });
    input.addEventListener('cancel', () => done(null));
    input.click();
  });
}

/** Is `yt-dlp` available for link imports? */
export function checkYtDlp(): Promise<boolean> {
  return invoke<boolean>('check_yt_dlp');
}

/**
 * Download a video from a URL (YouTube and friends) with `yt-dlp`.
 * The bytes stream straight to disk — they never touch this process's heap.
 */
export function downloadFromUrl(url: string): Promise<string> {
  return invoke<string>('download_from_url', { url });
}

/** Set by the project store once a real file is loaded. */
let currentSourcePath: string | null = null;
export function setSourcePath(path: string | null) {
  currentSourcePath = path;
}

/**
 * The media's URL, set by the project store once it is loaded.
 *
 * On the desktop the path is what the engine needs; in the browser preview
 * there is no path at all, only the URL of the baked demo — and that is what
 * the dev server's export endpoint reads.
 */
let currentSourceUrl: string | null = null;
export function setSourceUrl(url: string | null) {
  currentSourceUrl = url;
}

/** Reveal the current source in Explorer — Clipchamp's "Open file location". */
export async function revealSource(): Promise<boolean> {
  const path = currentSourcePath;
  if (!path || !isTauri()) return false;
  try {
    const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
    revealItemInDir(path);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ media */

/** Inspect a media file via ffprobe. Cached in SQLite by path + size + mtime. */
export function probeMedia(path: string): Promise<MediaInfo> {
  return invoke<MediaInfo>('probe_media', { path });
}

/** Waveform peaks for the timeline, cached as JSON on disk. */
export function extractWaveform(
  path: string,
  outDir?: string,
  bars?: number
): Promise<WaveformData> {
  return invoke<WaveformData>('extract_waveform', { path, outDir, bars });
}

/** ~1 fps JPEG filmstrip for the video lane. */
export function extractThumbnails(
  path: string,
  outDir?: string,
  fps?: number,
  width?: number
): Promise<ThumbnailStrip> {
  return invoke<ThumbnailStrip>('extract_thumbnails', { path, outDir, fps, width });
}

/** Which hardware encoders this box can use (QuickSync / NVENC / AMF). */
export function detectHardware(): Promise<{
  qsv: boolean;
  nvenc: boolean;
  amf: boolean;
  detail: string;
}> {
  return invoke('detect_hardware');
}

/** Liveness check so the UI can say "FFmpeg not found" instead of failing. */
export function checkFfmpeg(): Promise<string> {
  return invoke<string>('check_ffmpeg');
}

/* ----------------------------------------------------------- preview proxy */

/**
 * What the preview surface can do with one source.
 *
 * `native` — the file itself streams into the `<video>`.
 * `remux`  — the picture is already H.264 8-bit, only the container or the
 *            audio is wrong: FFmpeg copies every frame into an MP4 in seconds.
 * `transcode` — WebView2 cannot decode the picture at all (HEVC, 10-bit,
 *            ProRes…), so a small H.264 proxy is built on disk.
 */
export interface PreviewPlan {
  kind: 'native' | 'remux' | 'transcode' | string;
  /** A sentence for the UI — why the preview needs help, or that it does not. */
  reason: string;
  /** An already-built proxy for these exact bytes, if one is cached. */
  proxy: string | null;
  /** Source length in seconds, so the UI can be honest about the wait. */
  seconds: number;
  hasVideo: boolean;
}

/**
 * Ask the engine how this source should be previewed.
 *
 * A header read, not a decode: it costs the same on a 50 MB clip and a 5 GB
 * episode. Call it after `probeMedia`, before the first frame is expected.
 */
export function previewPlan(path: string): Promise<PreviewPlan> {
  return invoke<PreviewPlan>('preview_plan', { path });
}

/**
 * Build the proxy the plan asked for and return its path.
 *
 * Idempotent — an existing proxy for the same bytes comes back instantly. The
 * work runs in a Rust worker with FFmpeg as a child process, so nothing large
 * ever enters this process's heap, and `cancelPreviewProxy` hard-kills it.
 */
export function buildPreviewProxy(path: string): Promise<string> {
  return invoke<string>('build_preview_proxy', { path });
}

/** Stop a proxy that is still encoding (project switched, mode left). */
export function cancelPreviewProxy(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('cancel_preview_proxy').catch(() => {});
}

/** Delete one source's cached proxy — its file changed on disk. */
export function clearPreviewProxy(path: string): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  return invoke<boolean>('clear_preview_proxy', { path }).catch(() => false);
}

/** Encode progress: percent plus the stage (`remux` · `convert` · `done`). */
export function onPreviewProgress(
  cb: (p: { pct: number; stage: string }) => void
): Promise<() => void> {
  return listen<{ pct: number; stage: string }>('preview:progress', (e) => cb(e.payload));
}

/**
 * Live progress from the Rust chunk splitter: how many `chunk_*.wav` files
 * FFmpeg has closed so far. The UI maps it into the transcript bar, so the
 * minute a 49-minute source spends being split is not a frozen 4%.
 */
export interface TranscriptProgress {
  stage: 'extract';
  sourceKey: string;
  completed: number;
  total: number;
}

export function onTranscriptProgress(cb: (p: TranscriptProgress) => void): Promise<() => void> {
  return listen<TranscriptProgress>('transcript-progress', (e) => cb(e.payload));
}

/** Extract mono 16 kHz audio into ~segmentSecs WAV chunks. */
export function extractAudioChunks(
  path: string,
  outDir?: string,
  segmentSecs?: number,
  sourceKey?: string
): Promise<AudioChunk[]> {
  return invoke<AudioChunk[]>('extract_audio_chunks', {
    path,
    outDir,
    segmentSecs,
    sourceKey
  });
}

/**
 * Delete the WAV chunks of one source once Whisper is done with them.
 *
 * The key is the same value `extractAudioChunks` was given, so the Rust side
 * resolves it to the same per-source subdirectory. Best-effort on the caller's
 * side: a cleanup that fails must never fail the pipeline.
 */
export function cleanChunkDir(sourceKey: string, outDir?: string): Promise<number> {
  return invoke<number>('clean_chunk_dir', { sourceKey, outDir });
}

/**
 * Delete **one** chunk WAV as soon as its transcript is saved (Case 6).
 *
 * The whole-plan cleanup only runs at the end, so an interrupted two-hour
 * import used to keep every WAV on disk. Deleting per successful chunk keeps
 * the temp footprint bounded even when the user stops halfway. Rust refuses
 * anything that is not a `chunk_*.wav` inside the app's own folder.
 */
export function removeAudioChunk(path: string): Promise<boolean> {
  return invoke<boolean>('remove_audio_chunk', { path });
}

/**
 * Detect silent spans (dead air) with FFmpeg's `silencedetect` filter.
 * `noiseDb` is the RMS threshold, `minSecs` the floor on what counts as
 * silence. Clipchamp's AI auto-cut uses ~3 s.
 */
export function detectSilence(
  path: string,
  noiseDb?: number,
  minSecs?: number
): Promise<SilenceRange[]> {
  return invoke<SilenceRange[]>('detect_silence', { path, noiseDb, minSecs });
}

/* ------------------------------------------------------------- transcript */

export function defaultDbPath(): Promise<string> {
  return invoke<string>('default_db_path');
}

export interface RustWord {
  word: string;
  start: number;
  end: number;
}

export interface RustTranscriptLine {
  id: string;
  startSecs: number;
  endSecs: number;
  text: string;
  keep: boolean;
  flag: string;
  originalText: string;
  words?: RustWord[];
}

export function loadTranscript(dbPath: string, sourcePath: string): Promise<RustTranscriptLine[]> {
  return invoke('load_transcript', { dbPath, sourcePath });
}

/**
 * A stable fingerprint of the file's bytes: length plus the first and last
 * 256 KiB. Same bytes under a new name produce the same string, so a renamed
 * copy can reuse its old transcript instead of paying Whisper again (Case 3).
 */
export function sourceFingerprint(path: string): Promise<string> {
  return invoke<string>('source_fingerprint', { path });
}

export function rememberSourceFingerprint(
  dbPath: string,
  sourcePath: string,
  contentHash: string,
  sizeBytes: number
): Promise<void> {
  return invoke<void>('remember_source_fingerprint', {
    dbPath,
    sourcePath,
    contentHash,
    sizeBytes
  });
}

/** The transcript already bought for these exact bytes, if any. */
export function transcriptByHash(
  dbPath: string,
  contentHash: string
): Promise<{ sourcePath: string; lines: RustTranscriptLine[] } | null> {
  return invoke<{ sourcePath: string; lines: RustTranscriptLine[] } | null>('transcript_by_hash', {
    dbPath,
    contentHash
  });
}

/**
 * Replace the stored transcript **diff-style**.
 *
 * Returns the number of rows SQLite actually wrote. The persist trail uses it
 * to prove a save (or a no-op autosave tick) — a full 5 000-line re-save used
 * to rewrite the whole table every 750 ms while editing; now one edit is one
 * row.
 */
export function saveTranscript(
  dbPath: string,
  sourcePath: string,
  lines: unknown[]
): Promise<number> {
  return invoke<number>('save_transcript', { dbPath, sourcePath, lines });
}

export function setTranscriptKeep(
  dbPath: string,
  sourcePath: string,
  id: string,
  keep: boolean
): Promise<void> {
  return invoke('set_transcript_keep', { dbPath, sourcePath, id, keep });
}

/* ---------------------------------------------------------------- projects */

export interface RustProject {
  id: string;
  name: string;
  sourcePath: string;
  durationSecs: number;
  lastOpened: number;
}

/**
 * The source path of the project that was opened last, if its file is still
 * on disk.
 *
 * This is what the app opens on start-up: the user's own video, with the
 * transcript that is already in SQLite. No API call, no mock lines.
 */
export function resumeProject(dbPath: string): Promise<string | null> {
  return invoke<string | null>('resume_project', { dbPath });
}

/** Remember a project so it can be reopened later. */
export function saveProject(
  dbPath: string,
  id: string,
  name: string,
  sourcePath: string,
  durationSecs: number,
  lastOpened: number
): Promise<void> {
  return invoke('save_project', {
    dbPath,
    id,
    name,
    sourcePath,
    durationSecs,
    lastOpened
  });
}

/** Every known project, most recently opened first. */
export function loadProjects(dbPath: string): Promise<RustProject[]> {
  return invoke<RustProject[]>('load_projects', { dbPath });
}

/** Mark a project as opened now (updates its position in the list). */
export function updateProjectOpened(
  dbPath: string,
  sourcePath: string,
  lastOpened: number
): Promise<void> {
  return invoke('update_project_opened', { dbPath, sourcePath, lastOpened });
}

/* ------------------------------------------------------------------- trash */

/** A project the user removed from the list. The video file is untouched. */
export interface RustTrashItem {
  id: string;
  name: string;
  sourcePath: string;
  durationSecs: number;
  /** Unix seconds — when the project was moved to the bin. */
  deletedAt: number;
}

/** Move a project out of the list and into the bin. */
export function trashProject(dbPath: string, sourcePath: string): Promise<void> {
  return invoke('trash_project', { dbPath, sourcePath });
}

/** Bring a project back from the bin. */
export function restoreProject(dbPath: string, sourcePath: string): Promise<void> {
  return invoke('restore_project', { dbPath, sourcePath });
}

/** Everything currently in the bin, newest first. */
export function loadTrash(dbPath: string): Promise<RustTrashItem[]> {
  return invoke<RustTrashItem[]>('load_trash', { dbPath });
}

/** Forget a binned project for good — the app's record and its derived cache
 * files (poster, thumb strip, waveform) go with it; never the video file. */
export function purgeTrash(dbPath: string, sourcePath: string): Promise<void> {
  return invoke('purge_trash', { dbPath, sourcePath });
}

/** Empty the bin in one sweep — every binned project's rows *and* derived
 * cache files go. Returns how many projects were removed. */
export function purgeAllTrash(dbPath: string): Promise<number> {
  return invoke<number>('purge_all_trash', { dbPath });
}

/**
 * Drop every binned project older than the retention window.
 *
 * `days <= 0` means "never auto-delete". Returns the number of projects
 * removed. The video files are never touched — only the app's records and
 * its derived cache files.
 */
export function purgeExpiredTrash(dbPath: string, days: number): Promise<number> {
  return invoke<number>('purge_expired_trash', { dbPath, days });
}

/* --------------------------------------------------------------- file sizes */

/** One dashboard card's size, from a plain filesystem stat. */
export interface FileSizeEntry {
  path: string;
  /** `false` when the file has vanished — the card shows a missing state. */
  exists: boolean;
  sizeBytes: number;
}

/**
 * File sizes for a batch of dashboard cards in **one** IPC call.
 *
 * Each card used to spawn an ffprobe child just to read "2.4 GB" — a number
 * `fs::stat` already knows. On a big library that was dozens of probe
 * processes per dashboard visit for zero information.
 */
export function fileSizes(paths: string[]): Promise<FileSizeEntry[]> {
  return invoke<FileSizeEntry[]>('file_sizes', { paths });
}

/* ------------------------------------------------------------------ poster */

/** One poster frame for a dashboard card. */
export interface RustPoster {
  /** Absolute path of the cached JPEG on disk. */
  path: string;
  width: number;
  height: number;
  /** True when the frame was already on disk — no FFmpeg was started. */
  cached: boolean;
}

/**
 * Extract **one** frame from a source, for the dashboard's project cards.
 *
 * Not `extractThumbnails`: that samples the whole video at 1 fps, which means
 * decoding two hours of footage to fill a strip. A card needs a single still,
 * so this seeks straight to it and grabs one frame. The JPEG is cached on
 * disk, keyed by the source's path + size + mtime.
 */
export function extractPoster(path: string, atSecs?: number, width?: number): Promise<RustPoster> {
  return invoke<RustPoster>('extract_poster', { path, atSecs, width });
}

/**
 * Copy a hand-picked picture into the app's cache and return where it landed.
 *
 * The picture is **not** read into memory: the copy is done by the OS, byte
 * for byte, and the app only ever holds the path. The result is a stable file
 * in `<app_data>/cache/thumbs/custom/`, named after the source it belongs to,
 * so re-uploading replaces the old poster instead of piling up copies - and a
 * library that pointed at the user's own Desktop would break the moment they
 * moved the file.
 */
export function importThumbnail(sourcePath: string, imagePath: string): Promise<string> {
  return invoke<string>('import_thumbnail', { sourcePath, imagePath });
}

/**
 * The picture the user chose for this source, if there is one.
 *
 * The dashboard asks for it on every load, so a poster the user picked is
 * still there after a restart. It is a directory read - no image is decoded.
 */
export function customThumbnail(sourcePath: string): Promise<string | null> {
  return invoke<string | null>('custom_thumbnail', { sourcePath });
}

/**
 * Forget the picture the user chose for this source.
 *
 * The cached copy is deleted, not just unlinked: the app's cache is its own,
 * and a poster nobody asked for any more is a stale copy of the user's
 * picture sitting on their disk.
 */
export function clearCustomThumbnail(sourcePath: string): Promise<void> {
  return invoke<void>('clear_custom_thumbnail', { sourcePath });
}

/* ------------------------------------------------------------------ system */

/** How much room is left on the drive that holds the app's data. */
export interface RustDriveSpace {
  /** The drive's mount point, e.g. `C:\`. */
  drive: string;
  totalBytes: number;
  freeBytes: number;
}

/**
 * Free space on the drive that holds the app's data folder.
 *
 * Only the disk list is read — no CPU sampling — so the dashboard can call it
 * while it is still painting.
 */
export function driveSpace(): Promise<RustDriveSpace | null> {
  return invoke<RustDriveSpace | null>('drive_space');
}

/**
 * One reading of every meter the status bar shows: RAM, drive, the app's own
 * disk usage and the network throughput.
 *
 * One call per second is enough for all of them, and it costs the app no
 * memory: the Rust side reads counters and adds up file sizes, nothing else.
 */
export function systemSnapshot(): Promise<SystemSnapshot> {
  return invoke<SystemSnapshot>('system_snapshot');
}

/**
 * Move the machine's clock (and optionally its time zone).
 *
 * Windows only lets a privileged process do this, so it can fail — the real
 * reason comes back as the error message.
 */
export function setSystemClock(timeZone: string | null, utcIso: string): Promise<string> {
  return invoke('set_system_clock', { timeZone, utcIso });
}

/**
 * Reveal any path in Explorer.
 *
 * `revealSource` is the "current project" shortcut; this one is what the
 * dashboard's project menu needs, where there is no current project yet.
 */
export async function revealPath(path: string): Promise<boolean> {
  if (!path || !isTauri()) return false;
  try {
    const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
    revealItemInDir(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Open a finished download with whatever app owns it.
 *
 * "Folder me dikhao" answers *where* the file went; this answers *what* came
 * down — a 45 GB archive is useless until the user can double-click it, and
 * making them walk to Explorer first is a second step that buys nothing.
 */
export async function openPath(path: string): Promise<boolean> {
  if (!path || !isTauri()) return false;
  try {
    const { openPath: openWithShell } = await import('@tauri-apps/plugin-opener');
    await openWithShell(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Downloader settings: the durable copy is Rust's SQLite, the live copy is
 * the Go daemon. The UI edits the row, this wrapper writes it, and the store
 * pushes the resolved answer to `PUT /v1/dl/settings`.
 */
export function dlSettingsGet(): Promise<DownloadSettings> {
  return invoke<DownloadSettings>('dl_settings_get');
}

export function dlSettingsSave(settings: DownloadSettings): Promise<DownloadSettings> {
  return invoke<DownloadSettings>('dl_settings_save', { settings });
}

/**
 * One native OS notification (Rust → Windows notification centre).
 *
 * The app's own toast is part of the webview, so it is invisible when the
 * user is in the editor or in another app — exactly when a long download
 * starts or finishes. Rust owns the call so the frontend needs no extra
 * notification package, and a refused toast is swallowed: it is a courtesy,
 * never part of the download.
 */
export function appNotify(title: string, body: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  // The rejection is NOT swallowed here: Settings' "Test notification" button
  // has to be able to say *why* nothing appeared. Fire-and-forget callers
  // (.catch(() => {})) still stay silent.
  return invoke<void>('app_notify', { title, body });
}

/**
 * Drain the video paths this process was launched with.
 *
 * The Explorer verb ("Edit with T9 Editor LIT") starts the exe with the
 * selected file as an argument. Returns `[]` in the browser preview.
 */
export function takePendingOpens(): Promise<string[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke<string[]>('take_pending_opens').catch(() => []);
}

/** Fire when a **second** launch hands video paths to the running app. */
export function onOpenFiles(cb: (paths: string[]) => void): Promise<() => void> {
  return listen<string[]>('open-files', (e) => cb(e.payload));
}

/** Register the Explorer right-click verb for video files (HKCU, no admin). */
export function registerContextMenu(): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  return invoke<boolean>('register_context_menu').catch(() => false);
}

/** Remove the Explorer right-click verb. */
export function unregisterContextMenu(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('unregister_context_menu').catch(() => {});
}

/* ----------------------------------------------------------------- system */

/** Live RAM reading for the top-bar meter. */
export function getMemoryStats(): Promise<MemoryStats> {
  return invoke<MemoryStats>('get_memory_stats');
}

/** Full machine snapshot for the "PC details" popover. */
export function systemDetails(): Promise<SystemDetails> {
  return invoke<SystemDetails>('system_details');
}

/* ------------------------------------------------------------------ export */

export interface ExportSegment {
  start: number;
  end: number;
  /**
   * Clip loudness, `1` = untouched and `0` = muted. Omitted means `1`.
   * Any other value makes the export re-encode its audio (a stream copy
   * cannot carry a filter) so the file matches what the preview played.
   */
  gain?: number;
}

export interface ExportOptions {
  /** `hybrid` (default) · `copy` (snap to keyframes, never encode) · `encode`. */
  mode: string;
  alignToleranceMs: number;
  /** `original` · `high` · `balanced` · `small`. */
  quality: string;
  /** `video` (default) · `gif` · `mp3`. */
  format: string;
  /** `source` (default) · `480p` · `720p` · `1080p` · `4k`. */
  resolution: string;
  /**
   * Multi-clip sequence canvas: render onto exactly this frame (H.264, 30 fps,
   * AAC 48 kHz stereo) so the parts can be joined with a stream copy.
   */
  canvas?: [number, number] | null;
  /** MP3 bitrate, in kbps: 128 · 192 · 256 · 320. */
  bitrateKbps: number;
  /** MP3 sample rate, in Hz: 44100 · 48000. */
  sampleRate: number;
  /** MP3 channels: 1 (mono) · 2 (stereo). */
  channels: number;
  /** Even out the loudness of an audio export. */
  normalize: boolean;
  /** Apply the timeline's cuts. `false` exports the whole recording. */
  applyCuts: boolean;
  /** ID3 title for an audio export. */
  title?: string | null;
  /* ---- EXPORT.md §3 addendum ---- */
  /** Quick preset id: youtube | shorts | 4k | custom. */
  preset?: string | null;
  /* ---- EXPORT.md §3: engine additions ---- */
  /** Output frame rate; `null`/omitted keeps the source's own. */
  fps?: number | null;
  /** `h264` · `h265` · `av1`; `null`/omitted keeps the source family. */
  codec?: string | null;
  /** `mp4` · `mov` · `mkv` · `webm`; `null`/omitted follows the output extension. */
  container?: string | null;
  /** Drop the sound track entirely. */
  includeAudio?: boolean;
  /** Quality-based rate control (0-51); overrides the quality ladder. */
  crf?: number | null;
  /** Average video bitrate target, in kbps. */
  videoBitrateKbps?: number | null;
  /** Two-pass encode — needs `videoBitrateKbps`. */
  twoPass?: boolean;
}

export interface ExportRequest {
  source: string;
  segments: ExportSegment[];
  output: string;
  options: ExportOptions;
  dbPath: string | null;
}

export interface ExportResult {
  output: string;
  durationSecs: number;
  sizeBytes: number;
  pieceCount: number;
  encoder: string | null;
  warnings: string[];
}

export interface ExportProgress {
  stage: 'scan' | 'cut' | 'concat' | 'audio' | 'mux' | 'gif' | 'done' | string;
  pieceIndex: number;
  pieceCount: number;
  percent: number;
  message: string;
}

/**
 * Run an export.
 *
 * On the desktop this is the Rust engine: the hybrid piece/concat pipeline
 * for a video, a palette render for a GIF and a single filter-graph pass for
 * an MP3 — all of them FFmpeg child processes, none of them in this heap.
 *
 * In the **browser preview** only the audio-only export has an engine: the
 * dev server runs FFmpeg on this machine (see `tools/dev-mp3-api.ts`), so the
 * browser still gets a real MP3. The video and GIF exports need the desktop
 * app's Rust engine, and say so.
 */
export function startExport(request: ExportRequest): Promise<ExportResult> {
  if (isTauri()) return invoke<ExportResult>('start_export', { request });
  return browserExport(request);
}

/** The browser preview's export path — see `startExport`. */
async function browserExport(request: ExportRequest): Promise<ExportResult> {
  if (request.options.format !== 'mp3') {
    throw new Error('video and GIF exports run in the desktop app');
  }
  const source = currentSourceUrl;
  if (!source) throw new Error('no media loaded');

  const res = await fetch('/api/mp3-export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source,
      segments: request.segments,
      options: request.options,
      output: request.output
    })
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(text.trim() || `the dev server refused the export (${res.status})`);
  }

  const blob = await res.blob();
  const name = request.output.split(/[\\/]/).pop() || 't9-editor-lit.mp3';
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // The blob is handed to the browser's download manager now; give it a
  // moment before the URL goes back to the pool.
  setTimeout(() => URL.revokeObjectURL(href), 30_000);

  const duration = Number(res.headers.get('x-t9-duration') ?? 0);
  return {
    output: name,
    durationSecs: Number.isFinite(duration) ? duration : 0,
    sizeBytes: blob.size,
    pieceCount: 1,
    encoder: 'libmp3lame',
    warnings: []
  };
}

export function cancelExport(): Promise<void> {
  return invoke('cancel_export');
}

/**
 * Stitch independently rendered parts into one file — the last step of a
 * multi-clip export.
 *
 * Every part is rendered by the normal engine (the exact pipeline a
 * single-clip export uses), so this only has to join files that already share
 * codec, resolution and audio layout. Parts are removed on success; a failed
 * join leaves them in place so the next attempt can reuse them.
 */
export function concatParts(
  parts: string[],
  output: string,
  cleanup = true
): Promise<ExportResult> {
  if (!isTauri()) throw new Error('multi-clip export runs in the desktop app');
  return invoke<ExportResult>('concat_parts', { parts, output, cleanup });
}

/**
 * Turn a still image into a short clip with silent audio.
 *
 * A picture has no duration and no audio stream, so it cannot go through the
 * cut engine. This gives it the same H.264/AAC shape as the video parts, which
 * keeps the final concat a plain stream copy.
 */
export function stillClip(
  image: string,
  seconds: number,
  output: string,
  width: number,
  height: number
): Promise<ExportResult> {
  if (!isTauri()) throw new Error('image clips export in the desktop app');
  return invoke<ExportResult>('still_clip', { image, seconds, output, width, height });
}

export function planExport(request: ExportRequest): Promise<{
  durationSecs: number;
  estimatedBytes: number;
  pieceCount: number;
  warnings: string[];
}> {
  return invoke('plan_export', { request });
}

export function onExportProgress(cb: (p: ExportProgress) => void): Promise<() => void> {
  if (!isTauri()) return Promise.resolve(() => {});
  return listen<ExportProgress>('export-progress', (e) => cb(e.payload));
}

/** Native "save as" dialog for the rendered file. */
export async function pickOutput(
  defaultName: string,
  filters?: Array<{ name: string; extensions: string[] }>
): Promise<string | null> {
  if (!isTauri()) return null;
  const picked = await save({
    defaultPath: defaultName,
    filters: filters ?? [{ name: 'MP4 video', extensions: ['mp4'] }]
  });
  return picked ?? null;
}

/**
 * What the installed engine can do (EXPORT.md §3).
 *
 * Probed once; a backend that predates the additions answers "command not
 * found" and every flag stays false, so the UI degrades instead of lying.
 */
export async function exportCapabilities(): Promise<Partial<ExportCaps>> {
  if (!isTauri()) return {};
  try {
    return await invoke<Partial<ExportCaps>>('export_capabilities');
  } catch {
    return {};
  }
}

/** Disk space + overwrite check before a render (EXPORT.md B1-3). */
export async function preflightExport(
  path: string,
  estimatedBytes: number,
  allowOverwrite = false
): Promise<{
  freeBytes: number;
  exists: boolean;
  ok: boolean;
  reason: string | null;
} | null> {
  if (!isTauri()) return null;
  try {
    return await invoke('preflight_export', { path, estimatedBytes, allowOverwrite });
  } catch {
    return null;
  }
}

/** Previous exports, newest first (EXPORT.md B1-1). Empty until the engine lands it. */
export async function listExportHistory(limit = 50): Promise<ExportHistoryRow[]> {
  if (!isTauri()) return [];
  try {
    const dbPath = await defaultDbPath().catch(() => null);
    if (!dbPath) return [];
    return await invoke<ExportHistoryRow[]>('list_export_history', { dbPath, limit });
  } catch {
    return [];
  }
}

/** The last export's FFmpeg command + stderr tail (EXPORT.md B1-5), or none. */
export async function readExportLog(): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    return await invoke<string | null>('read_export_log');
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ network */

/**
 * The build sitting in the install folder.
 *
 * `builtAt` changes when a newer build is installed, and `updateReady` is
 * true when that newer build is staged and only a restart is needed.
 */
export function installedBuild(): Promise<{
  builtAt: string;
  version: string;
  buildId: string;
  runningBuildId: string;
  updateReady: boolean;
  /** Release notes the deploy stamped for THIS build (empty when none). */
  notes: { title: string; detail: string; reason: string }[];
  notesBuildId: string;
  notesHeadline: string;
} | null> {
  return invoke<{
    builtAt: string;
    version: string;
    buildId: string;
    runningBuildId: string;
    updateReady: boolean;
    notes: { title: string; detail: string; reason: string }[];
    notesBuildId: string;
    notesHeadline: string;
  } | null>('installed_build');
}

/** Swap the staged build in and relaunch the app. */
export function applyStagedUpdate(): Promise<void> {
  return invoke('apply_staged_update');
}

/**
 * The cloud daemon's health report, straight from the daemon.
 *
 * `null` means the daemon is not running. The `cloud` object carries the real
 * per-provider capability strings (`"ready"`, or the reason it is not).
 */
export function daemonHealth(): Promise<{
  ok?: boolean;
  uptime_secs?: number;
  cloud?: Record<string, string>;
} | null> {
  return invoke<{
    ok?: boolean;
    uptime_secs?: number;
    cloud?: Record<string, string>;
  } | null>('daemon_health');
}

/**
 * Dashboard greeting lines (Hinglish + English).
 *
 * The daemon owns the Groq call and its cache, so repeated app launches inside
 * its TTL cost nothing. `null` means the daemon is not running (or this is the
 * browser preview) — the dashboard keeps its local bank line.
 */
export function greetingLines(): Promise<{
  en: string;
  hi: string;
  generatedAt: string;
  source: 'groq' | 'bank';
  cached: boolean;
} | null> {
  if (!isTauri()) return Promise.resolve(null);
  return invoke<{
    en: string;
    hi: string;
    generatedAt: string;
    source: 'groq' | 'bank';
    cached: boolean;
  } | null>('greeting_lines').catch(() => null);
}

/**
 * Measure real download throughput.
 *
 * The trick that makes this honest: the clock starts when the **first body
 * byte** arrives, not when `fetch` was called. Otherwise DNS + TCP + TLS +
 * TTFB get divided into the transfer time, and a fast link reads as slow —
 * a 40 Mbps line was showing as 2 MB/s for exactly this reason.
 *
 * It also keeps fetching for a fixed window so one slow burst cannot decide
 * the number, and reports MB/s **and** Mbps — the unit a browser shows.
 *
 * On the desktop the reading comes from **Rust**, which asks the daemon over a
 * plain socket. The webview path is only the browser fallback: a browser
 * fetch to the loopback daemon can be swallowed by the webview's own network
 * rules, and the chip would sit on "—" while the daemon was answering.
 */
export async function measureNetworkSpeed(
  windowMs = 3000
): Promise<{ mbps: number; megabytesPerSec: number } | null> {
  // Every path here is on a timer, so it must never hang: a request that
  // never settles would leave the meter stuck on "measuring" and every later
  // attempt would be skipped.
  const withTimeout = async <T>(promise: Promise<T>, ms: number): Promise<T | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    });
    try {
      return await Promise.race([promise, guard]);
    } finally {
      clearTimeout(timer);
    }
  };

  if (isTauri()) {
    // The daemon first, over the webview. The app already talks to the
    // daemon this way, so it is known to work - and it is the reading the
    // daemon actually measured, with its parallel sockets.
    try {
      const res = await withTimeout(
        fetch(`http://127.0.0.1:7878/v1/net/speed?windowMs=${windowMs}`, {
          cache: 'no-store'
        }),
        windowMs + 8000
      );
      if (res?.ok) {
        const data = (await res.json()) as { mbps?: number; megabytesPerSec?: number };
        if (typeof data?.megabytesPerSec === 'number') {
          return { mbps: data.mbps ?? 0, megabytesPerSec: data.megabytesPerSec };
        }
      }
    } catch {
      /* the daemon is not up yet - fall through */
    }

    // Then through Rust, which asks the daemon over a plain socket. No CORS,
    // no content-security policy, no webview rules in the way.
    try {
      const speed = await withTimeout(
        invoke<{ mbps: number; megabytesPerSec: number } | null>('measure_network_speed', {
          windowMs
        }),
        windowMs + 8000
      );
      if (speed && typeof speed.megabytesPerSec === 'number') {
        return speed;
      }
    } catch {
      /* no Rust command on this build - fall through */
    }
  }

  // Browser fallback: a single streaming download, timed from the first byte.
  const endpoint = 'https://speed.cloudflare.com/__down?bytes=8000000';
  let bytes = 0;
  let elapsed = 0;

  try {
    const deadline = performance.now() + windowMs;
    do {
      const res = await withTimeout(fetch(endpoint, { cache: 'no-store' }), 10000);
      if (!res?.ok || !res.body) return null;
      const reader = res.body.getReader();
      const t0 = performance.now();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value?.byteLength ?? 0;
      }
      elapsed += (performance.now() - t0) / 1000;
    } while (performance.now() < deadline);

    if (elapsed <= 0 || bytes <= 0) return null;
    const megabytesPerSec = bytes / 1_048_576 / elapsed;
    return { megabytesPerSec, mbps: megabytesPerSec * 8 };
  } catch {
    return null;
  }
}

/* ==========================================================================
 * Telemetry (SQLite via the stats writer)
 *
 * Every function here is **fire-and-forget**: logging must never slow an
 * edit, block a save, or surface an error to the user. Failures collapse
 * into a resolved promise / no-op — the Rust side itself batches into one
 * background transaction, so a call here costs a single tiny channel send.
 * ========================================================================== */

/** One diagnostic line: `warn` · `error` · `info`, a component, a message. */
export function logAppEvent(level: string, component: string, message: string): void {
  if (!isTauri()) return;
  void invoke('log_app_event', { level, component, message }).catch(() => {});
}

/** One real edit burst (autosave, rename, …) — the user-progress trail. */
export function logEditAction(project: string, action: string, payload: unknown = {}): void {
  if (!isTauri()) return;
  void invoke('log_edit_action', {
    project,
    action,
    payload: JSON.stringify(payload)
  }).catch(() => {});
}

/** One finished transcription run (`done` · `failed`), recorded with its span. */
export function logTranscriptionJob(
  sourcePath: string,
  status: string,
  provider: string,
  audioSecs: number,
  error: string,
  elapsedSecs: number
): void {
  if (!isTauri()) return;
  void invoke('log_transcription_job', {
    sourcePath,
    status,
    provider,
    audioSecs,
    error,
    elapsedSecs
  }).catch(() => {});
}

/** Read a small persisted key (flags, last options); `null` when absent. */
export function statsGet(key: string): Promise<string | null> {
  if (!isTauri()) return Promise.resolve(null);
  return invoke<string | null>('stats_kv_get', { key }).catch(() => null);
}

/** Persist a small key — on-disk, tiny, fire-and-forget friendly. */
export function statsSet(key: string, value: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('stats_kv_set', { key, value }).catch(() => {});
}

/** Pull new rows from the daemon's call log into telemetry.db. Returns inserted count. */
export async function ingestApiCalls(callsPath: string): Promise<number> {
  if (!isTauri() || !callsPath) return 0;
  return invoke<number>('ingest_api_calls', { callsPath }).catch(() => 0);
}

/** N-day usage timeline, grouped by day + service. */
export async function fetchUsageTimeline(days = 30): Promise<UsageDayRow[]> {
  if (!isTauri()) return [];
  return invoke<UsageDayRow[]>('usage_timeline', { days }).catch(() => []);
}

/** Recent calls, optionally filtered by service. */
export async function fetchUsageCalls(service = '', limit = 100): Promise<ApiCallRow[]> {
  if (!isTauri()) return [];
  return invoke<ApiCallRow[]>('usage_calls', { service, limit }).catch(() => []);
}

/* ---------------------------------------------------------------- browser */

/**
 * Show one browser tab: destroy every other tab's webview, then create or
 * navigate this one.
 *
 * The single path for everything that brings a page on screen — new tab,
 * tab switch, address bar, back/forward, reload — so the webview and the
 * tab strip can never disagree about what is displayed. An empty or
 * `about:blank` URL destroys the live webview and shows the speed dial
 * (which is plain DOM in the main webview, costing zero megabytes).
 */
export function browserShow(
  id: string,
  url: string,
  opts?: { keep?: string[]; force?: boolean; resume?: boolean }
): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_show', {
    id,
    url,
    keep: opts?.keep ?? [],
    force: opts?.force ?? false,
    // `resume` = "bring this live page back on screen, do not navigate it".
    // The page, not the store, is where a resumed tab actually is: YouTube
    // moves with history.pushState, so the store's URL can lag behind. Any
    // address-bar submit or reload passes false and still navigates.
    resume: opts?.resume ?? false
  });
}

/** Destroy a tab's webview (tab closed, or the browser view unmounted). */
export function browserHide(id: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_hide', { id }).catch(() => {});
}

/** Esc / the toolbar stop button: stop the page load (native half). */
export function browserStop(id: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_stop', { id }).catch(() => {});
}

/**
 * Tell the native side whether the browser view is mounted.
 *
 * `showActive()` lives in an async chain (SQLite restore + a measured rect),
 * and that chain can resolve *after* the user left the browser. The leaked
 * call used to place a pinned YouTube page at the full content rect over the
 * Home dashboard. Rust refuses `browser_show` while this flag is false, so no
 * late caller can paint a page on a screen that is not the browser.
 */
export function browserSetViewOpen(open: boolean): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_set_view_open', { open }).catch(() => {});
}

/**
 * Write one line into `browser-diag.log` from the UI.
 *
 * The "page khul raha hai…" stall was invisible: nothing is logged between the
 * view mounting and Rust creating a webview, so a chain that stopped halfway
 * looked exactly like a chain that never started. Each stage now says so, with
 * the tab count and the reason a show was skipped. That is what turns "atak
 * jaati hai" into a line with a timestamp in it.
 */
export function browserNote(message: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_ui_note', { message }).catch(() => {});
}

/**
 * The browser view unmounted (back to the editor): sweep every tab webview,
 * kept ones included — the zero-RAM rule applied to leaving the browser.
 */
export function browserViewClosed(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_view_closed').catch(() => {});
}

/** A browser page finished loading (clears the strip's spinner). */
export function onBrowserPage(cb: (p: { id: string; url: string }) => void): Promise<() => void> {
  return listen<{ id: string; url: string }>('browser:page', (e) => cb(e.payload));
}

/** The page set its own <title> — the strip shows it instead of the host. */
export function onBrowserTitle(
  cb: (p: { id: string; title: string }) => void
): Promise<() => void> {
  return listen<{ id: string; title: string }>('browser:title', (e) => cb(e.payload));
}

/** What the owning page reports about its media — the OSD flyout's input. */
export interface BrowserMediaSnapshot {
  /** The tab whose page owns the Windows media session. */
  tab: string;
  /** `none` is the explicit "nothing is playing, take the card away". */
  state: 'none' | 'paused' | 'playing';
  title: string;
  artist: string;
  album: string;
  /** Absolute artwork URL the page published, if any. */
  artwork: string;
  /** Seconds. */
  position: number;
  duration: number;
  rate: number;
  next: boolean;
  prev: boolean;
}

/** A media report from the owning page; the OSD flyout redraws on each heartbeat. */
export function onBrowserMedia(cb: (p: BrowserMediaSnapshot) => void): Promise<() => void> {
  return listen<BrowserMediaSnapshot>('browser:media', (e) => cb(e.payload));
}

/** Current snapshot, so a card that mounts after playback started still paints. */
export function browserMediaState(): Promise<BrowserMediaSnapshot | null> {
  if (!isTauri()) return Promise.resolve(null);
  return invoke<BrowserMediaSnapshot | null>('browser_media_state').catch(() => null);
}

/** One transport action, forwarded into the owning page by Rust. */
export function browserMediaAction(
  action: 'play' | 'pause' | 'stop' | 'next' | 'prev' | 'seek',
  value?: number
): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_media_action', { action, value: value ?? null }).catch(() => {});
}

/** The OSD card's X button: hide and destroy the flyout window now. */
export function mediaFlyoutClose(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('media_flyout_close').catch(() => {});
}

/** Pin the OSD card: it stays on screen instead of hiding after 5 s. */
export function mediaFlyoutPin(pinned: boolean): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(pinned);
  return invoke<boolean>('media_flyout_pin', { pinned }).catch(() => pinned);
}

/** The remembered pin state (survives the idle destroy and an app restart). */
export function mediaFlyoutPinned(): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  return invoke<boolean>('media_flyout_pinned').catch(() => false);
}

/** The media card's on/off switch and auto-hide delay. */
export function mediaFlyoutPrefs(): Promise<MediaFlyoutPrefs> {
  if (!isTauri()) return Promise.resolve({ enabled: true, idleSecs: 5 });
  return invoke<MediaFlyoutPrefs>('media_flyout_prefs').catch(() => ({
    enabled: true,
    idleSecs: 5
  }));
}

/** Save the media card's settings; the returned object is what was applied. */
export function mediaFlyoutSetPrefs(enabled: boolean, idleSecs: number): Promise<MediaFlyoutPrefs> {
  if (!isTauri()) return Promise.resolve({ enabled, idleSecs });
  return invoke<MediaFlyoutPrefs>('media_flyout_set_prefs', { enabled, idleSecs }).catch(() => ({
    enabled,
    idleSecs
  }));
}

/**
 * Move the live webview onto the content rectangle the frontend measured
 * (`[data-focus="browser-content"]`). Keep this in an effect on the
 * container's bounding box: tab strip changes, the downloads panel opening
 * and window resizes all repaint the page in exactly the right hole.
 */
export function browserSetRect(x: number, y: number, width: number, height: number): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_set_rect', { x, y, width, height }).catch(() => {});
}

/**
 * Show/hide the active page while a DOM overlay covers the content rect.
 *
 * A child WebView2 always paints **above** the main webview, so a popover
 * that crosses the page area (the 9-dots tools panel) had its lower half
 * painted over by the page. Hiding parks the webview at 1×1; audio and timers
 * keep running, and showing it again puts it back on the stored rect.
 */
export function browserSetVisible(visible: boolean): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_set_visible', { visible }).catch(() => {});
}

/** A page entered or left the Fullscreen API (YouTube's ⛶) — hide the chrome. */
export function onBrowserFullscreen(
  cb: (p: { id: string; on: boolean }) => void
): Promise<() => void> {
  if (!isTauri()) return Promise.resolve(() => {});
  return listen<{ id: string; on: boolean }>('browser:fullscreen', (e) => cb(e.payload));
}

/** The page navigated itself (link click / redirect) — follow it in the store. */
export function onBrowserNav(cb: (p: { id: string; url: string }) => void): Promise<() => void> {
  return listen<{ id: string; url: string }>('browser:nav', (e) => cb(e.payload));
}

/**
 * An SPA moved the page with `history.pushState` (YouTube video → video).
 * No navigation event fires for that, so `browser_shim.js` reports the URL
 * and Rust re-emits it here. Same shape as `browser:nav` on purpose: the
 * store treats both the same way, so the tab strip can never go stale.
 */
export function onBrowserSpa(cb: (p: { id: string; url: string }) => void): Promise<() => void> {
  return listen<{ id: string; url: string }>('browser:spa', (e) => cb(e.payload));
}

/**
 * A Firefox shortcut pressed while the native page webview had the keyboard.
 * `browser_shim.js` sends the same action names the DOM key map uses, so
 * App.svelte runs one dep table for both paths.
 */
export function onBrowserKey(
  cb: (p: { id: string; action: string; value: number | null }) => void
): Promise<() => void> {
  if (!isTauri()) return Promise.resolve(() => {});
  return listen<{ id: string; action: string; value: number | null }>('browser:key', (e) =>
    cb(e.payload)
  );
}

/** Ctrl+L from a page: give the OS keyboard focus back to the app shell. */
export function browserFocusShell(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_focus_shell').catch(() => {});
}

/** Pin a tab: its webview survives tab switches, so audio keeps running. */
export function browserSetPinned(id: string, pinned: boolean): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_set_pinned', { id, pinned }).catch(() => {});
}

/**
 * A page asked for a new window (target=_blank, Ctrl+click, window.open).
 * Rust denies the native popup and hands the URL here — the store opens it
 * as a tab in the strip, so no link can ever leave the in-built browser.
 */
export function onBrowserPopup(cb: (p: { id: string; url: string }) => void): Promise<() => void> {
  return listen<{ id: string; url: string }>('browser:popup', (e) => cb(e.payload));
}

/**
 * WebView2 wanted to download a file; Rust cancelled its own download and
 * hands the URL here. The store gives it to the daemon's multi-segment
 * downloader.
 */
export function onBrowserDownload(
  cb: (p: { url: string; referer: string | null }) => void
): Promise<() => void> {
  return listen<{ url: string; referer: string | null }>('browser:download', (e) => cb(e.payload));
}

/**
 * A `blob:`/`data:` download (ElevenLabs' export buttons) that WebView2 saved
 * itself. `path` is where it landed, so the import dialog can point at it.
 */
export function onBrowserDownloadSaved(
  cb: (p: { url: string; path: string | null; success: boolean }) => void
): Promise<() => void> {
  return listen<{ url: string; path: string | null; success: boolean }>(
    'browser:download-saved',
    (e) => cb(e.payload)
  );
}

/**
 * WebView2's own extension list for a tab's profile, emitted after the tab
 * becomes visible. This is the only honest answer to "is uBlock running?" -
 * the unpacked folder on disk proves the download, not the load, and wry
 * ignores an `AddBrowserExtension` failure.
 */
export function onBrowserExtensions(cb: (p: BrowserExtensionsEvent) => void): Promise<() => void> {
  return listen<BrowserExtensionsEvent>('browser:extensions', (e) => cb(e.payload));
}

/**
 * Ask the uBOL control bridge (a content script running inside the active
 * tab) to run one action. Rust posts the request into the page shim and the
 * bridge answers through `browser:ublock`. Returns the correlation id.
 *
 * This is the only path that talks to uBOL's service worker from the app
 * shell, and it reuses the tab's existing webview — no second browser process.
 */
export function browserUblockCall(
  what: string,
  args: Record<string, unknown> = {}
): Promise<string> {
  if (!isTauri()) return Promise.reject(new Error('not tauri'));
  return invoke<string>('browser_ublock_call', { what, args });
}

/**
 * One reply from the uBOL control bridge, matched by `id`.
 */
export function onBrowserUblock(cb: (p: BrowserUblockReply) => void): Promise<() => void> {
  return listen<BrowserUblockReply>('browser:ublock', (e) => cb(e.payload));
}

/* ------------------------------------------------- native webview-page keys */

/**
 * Tauri's own core-webview commands behind the Firefox key map (Ctrl+P, the
 * zoom trio, Ctrl+Shift+Del). They target one child webview by its label and
 * are granted per-permission in `capabilities/default.json`.
 */

/** The child webview label for a tab id (mirrors Rust's `label_for`). */
function tabLabel(id: string): string {
  return `tab-${id}`;
}

/** Ctrl+P — the page's own print dialog. */
export function browserPrint(id: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('plugin:webview|print', { label: tabLabel(id) }).catch(() => {});
}

export function browserDevTools(id: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('browser_devtools', { id }).catch(() => {});
}

export function browserToggleMute(id: string): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  return invoke<boolean>('browser_toggle_mute', { id }).catch(() => false);
}

/** Ctrl+= / Ctrl+- / Ctrl+0 — the page zoom (absolute scale, 0.2 … 10). */
export function browserSetZoom(id: string, scale: number): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('plugin:webview|set_webview_zoom', {
    label: tabLabel(id),
    value: scale
  }).catch(() => {});
}

/** Ctrl+Shift+Del's native half — clear the active page's browsing data. */
export function browserClearBrowsingData(id: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke<void>('plugin:webview|clear_all_browsing_data', { label: tabLabel(id) }).catch(
    () => {}
  );
}

/** Command-palette "Ask Gemini" helper. Returns the model's answer and a
 *  navigation target (one of the palette's command ids, or "none"). */
export async function askAi(
  question: string,
  app?: string
): Promise<{ answer: string; nav: string }> {
  try {
    const res = await withTimeout(
      fetch('http://127.0.0.1:7878/v1/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, app })
      }),
      15000
    );
    if (res?.ok) {
      const data = (await res.json()) as { answer?: string; nav?: string };
      return { answer: data.answer ?? '', nav: data.nav ?? 'none' };
    }
    return { answer: '', nav: 'none' };
  } catch {
    return { answer: '', nav: 'none' };
  }
}
