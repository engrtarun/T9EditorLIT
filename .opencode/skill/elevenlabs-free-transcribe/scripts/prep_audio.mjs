#!/usr/bin/env node
// prep_audio.mjs — make ElevenLabs Scribe-ready audio from any video/audio file.
//
// What it does (all values verified against live ElevenLabs UI):
//   - extracts audio, 16 kHz mono 16-bit FLAC, 2-pass loudnorm (-16 LUFS, TP -1.5)
//     (compression/loudness: fast uploads + consistent recognition;
//      credits depend on DURATION, not file size — see SKILL.md)
//   - if duration > --max-part-seconds (default 900 = 15 min), splits into N
//     EQUAL contiguous parts (sample-exact, no gaps/overlap), snapping each
//     boundary to a nearby silence pause when one exists within ±4 s
//   - writes <source dir>/transcript/audio/*.flac and
//     <source dir>/transcript/<basename>.manifest.json
//
// Usage:
//   node prep_audio.mjs "<source media>" [--max-part-seconds 900] [--force]
//   (optional --out-dir <dir> to override <source dir>/transcript)
//
// Output JSON on stdout: { transcriptDir, manifest, basename, durationSec,
//   audioFormat, parts:[{index,label,audio,start,end,duration,samples}], elapsedMs }

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2;

function die(msg) {
  console.error("prep_audio: " + msg);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    ...opts,
  });
  if (r.error) die(`${cmd} failed to start: ${r.error.message}`);
  return r;
}

function parseArgs(argv) {
  const a = { source: null, maxPart: 900, force: false, outDir: null };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--max-part-seconds") a.maxPart = Number(argv[++i]);
    else if (arg === "--force") a.force = true;
    else if (arg === "--out-dir") a.outDir = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log('usage: node prep_audio.mjs "<source media>" [--max-part-seconds 900] [--force] [--out-dir <dir>]');
      process.exit(0);
    } else if (!a.source) a.source = arg;
    else die("unexpected argument: " + arg);
  }
  if (!a.source) die('usage: node prep_audio.mjs "<source media>" [--max-part-seconds 900] [--force] [--out-dir <dir>]');
  if (!Number.isFinite(a.maxPart) || a.maxPart < 30) die("--max-part-seconds must be a number >= 30");
  return a;
}

function probeDuration(file) {
  const r = run("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=nw=1:nk=1",
    file,
  ]);
  if (r.status !== 0) die("ffprobe failed: " + (r.stderr || r.stdout || "").trim());
  const d = parseFloat((r.stdout || "").trim());
  if (!Number.isFinite(d) || d <= 0) die("could not read duration of: " + file);
  return d;
}

function parseLoudnormJson(stderr) {
  const key = stderr.indexOf('"input_i"');
  if (key === -1) return null;
  const start = stderr.lastIndexOf("{", key);
  const end = stderr.indexOf("}", key);
  if (start === -1 || end === -1) return null;
  try {
    return JSON.parse(stderr.slice(start, end + 1));
  } catch {
    return null;
  }
}

function detectSilences(pcmPath, totalSec) {
  const r = run("ffmpeg", [
    "-hide_banner", "-nostats",
    "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "1", "-i", pcmPath,
    "-af", "silencedetect=noise=-35dB:d=0.12",
    "-f", "null", "-",
  ]);
  const intervals = [];
  let cur = null;
  for (const line of String(r.stderr || "").split(/\r?\n/)) {
    let m = line.match(/silence_start:\s*(-?[\d.]+)/);
    if (m) {
      cur = Math.max(0, parseFloat(m[1]));
      continue;
    }
    m = line.match(/silence_end:\s*([\d.]+)/);
    if (m && cur !== null) {
      intervals.push([cur, parseFloat(m[1])]);
      cur = null;
    }
  }
  if (cur !== null && cur < totalSec) intervals.push([cur, totalSec]);
  return intervals;
}

function boundarySeconds(target, silences, maxShift = 4) {
  let best = null;
  let bestDist = Infinity;
  for (const [s, e] of silences) {
    if (e - s < 0.1) continue;
    const mid = (s + e) / 2;
    const dist = Math.abs(mid - target);
    if (dist <= maxShift && dist < bestDist) {
      best = mid;
      bestDist = dist;
    }
  }
  return best === null ? target : best;
}

function copySampleRange(srcFd, dstPath, startSample, endSample) {
  const startByte = startSample * BYTES_PER_SAMPLE;
  const endByte = endSample * BYTES_PER_SAMPLE;
  const outFd = fs.openSync(dstPath, "w");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  let pos = startByte;
  try {
    while (pos < endByte) {
      const len = Math.min(buf.length, endByte - pos);
      const read = fs.readSync(srcFd, buf, 0, len, pos);
      if (!read) break;
      fs.writeSync(outFd, buf, 0, read);
      pos += read;
    }
  } finally {
    fs.closeSync(outFd);
  }
}

function encodeFlac(pcmPath, flacPath) {
  const r = run("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "1", "-i", pcmPath,
    "-c:a", "flac", "-compression_level", "5",
    flacPath,
  ]);
  if (r.status !== 0) die("FLAC encode failed: " + (r.stderr || "").trim());
}

function ffprobeDuration(file) {
  const r = run("ffprobe", [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "default=nw=1:nk=1", file,
  ]);
  if (r.status !== 0) return null;
  const d = parseFloat((r.stdout || "").trim());
  return Number.isFinite(d) ? d : null;
}

// ---------- main ----------
const startedAt = Date.now();
const args = parseArgs(process.argv);
const src = path.resolve(args.source);
if (!fs.existsSync(src) || !fs.statSync(src).isFile()) die("source file not found: " + src);

const srcDir = path.dirname(src);
const basename = path.basename(src, path.extname(src));
const transcriptDir = args.outDir ? path.resolve(args.outDir) : path.join(srcDir, "transcript");
const audioDir = path.join(transcriptDir, "audio");
const manifestPath = path.join(transcriptDir, basename + ".manifest.json");

// Never silently throw away finished transcription state on a re-run.
if (fs.existsSync(manifestPath) && !args.force) {
  let existing = null;
  try { existing = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "")); } catch {}
  const parts = existing?.parts || existing?.chunks || [];
  const done = parts.filter((p) => p.status === "done").length;
  die(
    `manifest already exists (${done}/${parts.length} parts done): ${manifestPath}\n` +
      `  use it as-is, or pass --force to rebuild audio+manifest (resets transcription status)`
  );
}

fs.mkdirSync(audioDir, { recursive: true });

const sourceDuration = probeDuration(src);

// Pass 1 — measure loudness for 2-pass linear loudnorm.
const pass1 = run("ffmpeg", [
  "-hide_banner", "-nostats",
  "-i", src,
  "-vn", "-sn", "-dn", "-map", "0:a:0",
  "-af", "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json",
  "-f", "null", "-",
]);
const measured = parseLoudnormJson(String(pass1.stderr || ""));
if (pass1.status !== 0 || !measured) {
  die("loudnorm analysis failed: " + String(pass1.stderr || "").slice(-800));
}

// Pass 2 — normalized raw 16 kHz mono s16le PCM (exact sample boundaries later).
const masterPcm = path.join(audioDir, `.${basename}.master.pcm`);
let measuredFilter = "";
if (measured.input_i && measured.input_i !== "-inf") {
  measuredFilter =
    `:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}` +
    `:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset}:linear=true`;
}
const pass2 = run("ffmpeg", [
  "-y", "-hide_banner", "-loglevel", "error",
  "-i", src,
  "-vn", "-sn", "-dn", "-map", "0:a:0",
  "-af", `loudnorm=I=-16:TP=-1.5:LRA=11${measuredFilter}`,
  "-ar", String(SAMPLE_RATE), "-ac", "1", "-c:a", "pcm_s16le", "-f", "s16le", masterPcm,
]);
if (pass2.status !== 0) {
  try { fs.rmSync(masterPcm, { force: true }); } catch {}
  die("audio extraction failed: " + String(pass2.stderr || "").slice(-800));
}

const totalSamples = Math.floor(fs.statSync(masterPcm).size / BYTES_PER_SAMPLE);
const durationSec = +(totalSamples / SAMPLE_RATE).toFixed(3);
if (totalSamples < SAMPLE_RATE) die("audio is shorter than 1 second");

// Split plan: equal contiguous parts, each <= maxPart, boundaries snapped to silence.
const partCount = Math.max(1, Math.ceil(durationSec / args.maxPart - 1e-9));
const silences = partCount > 1 ? detectSilences(masterPcm, durationSec) : [];

const boundaries = [0];
if (partCount > 1) {
  for (let i = 1; i < partCount; i++) {
    const target = (durationSec * i) / partCount;
    let t = boundarySeconds(target, silences);
    let s = Math.round(t * SAMPLE_RATE);
    const prev = boundaries[boundaries.length - 1];
    const minGap = 5 * SAMPLE_RATE;
    if (s - prev < minGap) s = Math.round(target * SAMPLE_RATE);
    if (s - prev < minGap || totalSamples - s < minGap) {
      s = Math.round(target * SAMPLE_RATE);
    }
    boundaries.push(s);
  }
}
boundaries.push(totalSamples);

// Encode each part.
const parts = [];
const cleanup = [masterPcm];
const srcFd = fs.openSync(masterPcm, "r");
try {
  for (let i = 0; i < partCount; i++) {
    const startSample = boundaries[i];
    const endSample = boundaries[i + 1];
    const samples = endSample - startSample;
    const label = partCount === 1 ? "full" : `part${i + 1}_of_${partCount}`;
    const fileName = partCount === 1 ? `${basename}.flac` : `${basename}_${label}.flac`;
    const flacPath = path.join(audioDir, fileName);
    const partPcm = path.join(audioDir, `.${basename}.${label}.pcm`);
    copySampleRange(srcFd, partPcm, startSample, endSample);
    encodeFlac(partPcm, flacPath);
    fs.rmSync(partPcm, { force: true });
    const probed = ffprobeDuration(flacPath);
    const expected = samples / SAMPLE_RATE;
    const ok = probed !== null && Math.abs(probed - expected) <= 0.05;
    if (!ok) {
      console.error(`prep_audio: warning: FLAC duration mismatch for ${fileName} (expected ${expected.toFixed(3)}s, got ${probed})`);
    }
    parts.push({
      index: i,
      label,
      audio: path.posix.join("audio", fileName),
      start: +(startSample / SAMPLE_RATE).toFixed(3),
      end: +(endSample / SAMPLE_RATE).toFixed(3),
      duration: +expected.toFixed(3),
      samples,
      flacBytes: fs.statSync(flacPath).size,
      status: "pending",
      lang: null,
      json: null,
      srt: null,
      vtt: null,
    });
  }
} finally {
  fs.closeSync(srcFd);
  for (const f of cleanup) {
    try { fs.rmSync(f, { force: true }); } catch {}
  }
}

const manifest = {
  version: 2,
  source: src,
  basename,
  generated_at: new Date().toISOString(),
  duration: durationSec,
  source_duration: +sourceDuration.toFixed(3),
  audio_format: "FLAC 16 kHz mono 16-bit, 2-pass loudnorm -16 LUFS / TP -1.5",
  credits_rate_used_for_planning: 550,
  credits_note: "credits are charged per audio duration, not file size; 15-min parts ~= 8,250 credits",
  parts,
};
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

console.log(
  JSON.stringify(
    {
      transcriptDir,
      manifest: manifestPath,
      basename,
      durationSec,
      partCount,
      silenced: silences.length,
      audioFormat: manifest.audio_format,
      parts: parts.map((p) => ({
        index: p.index,
        label: p.label,
        audio: path.join(transcriptDir, p.audio),
        start: p.start,
        end: p.end,
        duration: p.duration,
        samples: p.samples,
        MB: +(p.flacBytes / (1024 * 1024)).toFixed(2),
      })),
      elapsedMs: Date.now() - startedAt,
    },
    null,
    2
  )
);
