#!/usr/bin/env node
// prep_audio.mjs — make ElevenLabs Scribe-ready audio from any video/audio file.
//
// FAST PATH (default): one ffmpeg audio decode -> 16 kHz mono s16le PCM,
// cheap RMS/peak gain normalization in Node, Node silence scan (no extra ffmpeg
// decode), sample-exact equal parts snapped to silence ±4 s, short FLAC encodes.
// ~10-30x faster than the old 2-pass loudnorm path on long 5.1 eac3 files.
//
// SLOW HQ PATH (--loudnorm): original 2-pass EBU R128 loudnorm (for short clips
// when maximum loudness fidelity matters).
//
// Usage:
//   node prep_audio.mjs "<source media>" [--max-part-seconds 900] [--force]
//                       [--out-dir <dir>] [--loudnorm]
//
// Progress goes to stderr; final JSON summary goes to stdout.
// Writes <source dir>/transcript/audio/*.flac and
//        <source dir>/transcript/<basename>.manifest.json

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2;
const STARTED = Date.now();

function die(msg) {
  console.error("prep_audio: " + msg);
  process.exit(1);
}
function progress(msg) {
  console.error(`[prep ${((Date.now() - STARTED) / 1000).toFixed(1)}s] ${msg}`);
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
  const a = { source: null, maxPart: 900, force: false, outDir: null, loudnorm: false };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--max-part-seconds") {
      const v = argv[++i];
      if (v === undefined) die("--max-part-seconds requires a number");
      a.maxPart = Number(v);
    }
    else if (arg === "--force") a.force = true;
    else if (arg === "--out-dir") {
      const v = argv[++i];
      if (!v) die("--out-dir requires a path");
      a.outDir = v;
    }
    else if (arg === "--loudnorm") a.loudnorm = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node prep_audio.mjs \"<source media>\" [--max-part-seconds 900] [--force] [--out-dir <dir>] [--loudnorm]");
      process.exit(0);
    } else if (!a.source) a.source = arg;
    else die("unexpected argument: " + arg);
  }
  if (!a.source) die("usage: node prep_audio.mjs \"<source media>\" [--max-part-seconds 900] [--force] [--out-dir <dir>] [--loudnorm]");
  if (!Number.isFinite(a.maxPart) || a.maxPart < 30) die("--max-part-seconds must be a number >= 30");
  return a;
}
function atomicWrite(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, text, "utf8");
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}
function probeDuration(file) {
  const r = run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
  if (r.status !== 0) die("ffprobe failed: " + String(r.stderr || r.stdout || "").trim());
  const d = parseFloat(String(r.stdout || "").trim());
  if (!Number.isFinite(d) || d <= 0) die("could not read duration of: " + file);
  return d;
}
function parseLoudnormJson(stderr) {
  const key = stderr.indexOf('"input_i"');
  if (key === -1) return null;
  const start = stderr.lastIndexOf("{", key);
  const end = stderr.indexOf("}", key);
  if (start === -1 || end === -1) return null;
  try { return JSON.parse(stderr.slice(start, end + 1)); } catch { return null; }
}
function analyzePcm(fd, totalSamples) {
  const buf = Buffer.allocUnsafe(65536 * BYTES_PER_SAMPLE);
  let pos = 0, sumSq = 0, peak = 0;
  while (pos < totalSamples) {
    const samples = Math.min(65536, totalSamples - pos);
    const bytes = samples * BYTES_PER_SAMPLE;
    const read = fs.readSync(fd, buf, 0, bytes, pos * BYTES_PER_SAMPLE);
    const n = Math.floor(read / BYTES_PER_SAMPLE);
    for (let i = 0; i < n; i++) {
      const v = buf.readInt16LE(i * BYTES_PER_SAMPLE);
      sumSq += v * v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
    }
    pos += n;
    if (!read) break;
  }
  return { rms: Math.sqrt(sumSq / Math.max(1, totalSamples)), peak };
}
function detectSilencesFast(fd, totalSamples, rawThreshold, minRunSamples = Math.round(0.12 * SAMPLE_RATE)) {
  const intervals = [];
  const buf = Buffer.allocUnsafe(65536 * BYTES_PER_SAMPLE);
  let pos = 0, runStart = null;
  const step = (idx, silent) => {
    if (silent && runStart === null) runStart = idx;
    else if (!silent && runStart !== null) {
      if (idx - runStart >= minRunSamples) intervals.push([runStart / SAMPLE_RATE, idx / SAMPLE_RATE]);
      runStart = null;
    }
  };
  while (pos < totalSamples) {
    const samples = Math.min(65536, totalSamples - pos);
    const read = fs.readSync(fd, buf, 0, samples * BYTES_PER_SAMPLE, pos * BYTES_PER_SAMPLE);
    const n = Math.floor(read / BYTES_PER_SAMPLE);
    for (let i = 0; i < n; i++) {
      const v = buf.readInt16LE(i * BYTES_PER_SAMPLE);
      step(pos + i, (v < 0 ? -v : v) < rawThreshold);
    }
    pos += n;
    if (!read) break;
  }
  if (runStart !== null && totalSamples - runStart >= minRunSamples) {
    intervals.push([runStart / SAMPLE_RATE, totalSamples / SAMPLE_RATE]);
  }
  return intervals;
}
function boundarySeconds(target, silences, maxShift = 4) {
  let best = null, bestDist = Infinity;
  for (const [s, e] of silences) {
    if (e - s < 0.1) continue;
    const mid = (s + e) / 2;
    const dist = Math.abs(mid - target);
    if (dist <= maxShift && dist < bestDist) { best = mid; bestDist = dist; }
  }
  return best === null ? target : best;
}
function copySampleRangeScaled(srcFd, dstPath, startSample, endSample, gain) {
  const chunk = 8192;
  const inBuf = Buffer.allocUnsafe(chunk * BYTES_PER_SAMPLE);
  const outBuf = Buffer.allocUnsafe(chunk * BYTES_PER_SAMPLE);
  const outFd = fs.openSync(dstPath, "w");
  let pos = startSample;
  try {
    while (pos < endSample) {
      const n = Math.min(chunk, endSample - pos);
      const read = fs.readSync(srcFd, inBuf, 0, n * BYTES_PER_SAMPLE, pos * BYTES_PER_SAMPLE);
      const got = Math.floor(read / BYTES_PER_SAMPLE);
      for (let i = 0; i < got; i++) {
        let s = Math.round(inBuf.readInt16LE(i * BYTES_PER_SAMPLE) * gain);
        if (s > 32767) s = 32767;
        else if (s < -32768) s = -32768;
        outBuf.writeInt16LE(s, i * BYTES_PER_SAMPLE);
      }
      fs.writeSync(outFd, outBuf, 0, got * BYTES_PER_SAMPLE);
      pos += got;
      if (!read) break;
    }
  } finally {
    fs.closeSync(outFd);
  }
}
function encodeFlac(pcmPath, flacPath) {
  const r = run("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "1", "-i", pcmPath,
    "-c:a", "flac", "-compression_level", "5", flacPath,
  ]);
  if (r.status !== 0) die("FLAC encode failed: " + String(r.stderr || "").trim());
}
function ffprobeDuration(file) {
  const r = run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
  if (r.status !== 0) return null;
  const d = parseFloat(String(r.stdout || "").trim());
  return Number.isFinite(d) ? d : null;
}

// ---------- main ----------
const args = parseArgs(process.argv);
const src = path.resolve(args.source);
if (!fs.existsSync(src) || !fs.statSync(src).isFile()) die("source file not found: " + src);
const srcDir = path.dirname(src);
const basename = path.basename(src, path.extname(src));
const transcriptDir = args.outDir ? path.resolve(args.outDir) : path.join(srcDir, "transcript");
const audioDir = path.join(transcriptDir, "audio");
const manifestPath = path.join(transcriptDir, basename + ".manifest.json");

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
const masterPcm = path.join(audioDir, `.${basename}.master.pcm`);
let gain = 1;
let audioFormat;

if (args.loudnorm) {
  // Slow HQ 2-pass EBU R128 path (kept for compatibility)
  progress("loudnorm pass 1/2 (slow)...");
  const pass1 = run("ffmpeg", [
    "-hide_banner", "-nostats", "-i", src,
    "-vn", "-sn", "-dn", "-map", "0:a:0",
    "-af", "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json",
    "-f", "null", "-",
  ]);
  const m = parseLoudnormJson(String(pass1.stderr || ""));
  if (pass1.status !== 0 || !m) die("loudnorm analysis failed: " + String(pass1.stderr || "").slice(-800));
  let measuredFilter = "";
  if (m.input_i && m.input_i !== "-inf") {
    measuredFilter = `:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
  }
  progress("loudnorm pass 2/2 -> 16 kHz mono PCM...");
  const pass2 = run("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error", "-i", src,
    "-vn", "-sn", "-dn", "-map", "0:a:0",
    "-af", `loudnorm=I=-16:TP=-1.5:LRA=11${measuredFilter}`,
    "-ar", String(SAMPLE_RATE), "-ac", "1", "-c:a", "pcm_s16le", "-f", "s16le", masterPcm,
  ]);
  if (pass2.status !== 0) { try { fs.rmSync(masterPcm, { force: true }); } catch {} die("audio extraction failed: " + String(pass2.stderr || "").slice(-800)); }
  audioFormat = "FLAC 16 kHz mono 16-bit, 2-pass loudnorm -16 LUFS / TP -1.5";
} else {
  // Fast single decode + cheap Node gain normalization
  progress(`fast extract: ${sourceDuration.toFixed(1)}s audio -> 16 kHz mono PCM...`);
  const extract = run("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-i", src, "-vn", "-sn", "-dn", "-map", "0:a:0",
    "-ac", "1", "-ar", String(SAMPLE_RATE), "-c:a", "pcm_s16le", "-f", "s16le", masterPcm,
  ]);
  if (extract.status !== 0) { try { fs.rmSync(masterPcm, { force: true }); } catch {} die("audio extraction failed: " + String(extract.stderr || "").slice(-800)); }
  const totalSamples = Math.floor(fs.statSync(masterPcm).size / BYTES_PER_SAMPLE);
  const analysisFd = fs.openSync(masterPcm, "r");
  let stats;
  try { stats = analyzePcm(analysisFd, totalSamples); } finally { fs.closeSync(analysisFd); }
  const { rms, peak } = stats;
  const targetRms = 0.163 * 32768;   // ~= -16 LUFS (RMS approximation)
  const targetPeak = 0.841 * 32768;  // -1.5 dBFS
  gain = rms > 1 && peak > 1 ? Math.max(0.2, Math.min(6, Math.min(targetRms / rms, targetPeak / peak))) : 1;
  progress(`gain ${(20 * Math.log10(gain)).toFixed(2)} dB (RMS ${rms.toFixed(0)}, peak ${peak})`);
  audioFormat = "FLAC 16 kHz mono 16-bit, fast RMS gain normalization (~-16 LUFS, peak -1.5 dBFS)";
}

const totalSamples = Math.floor(fs.statSync(masterPcm).size / BYTES_PER_SAMPLE);
const durationSec = +(totalSamples / SAMPLE_RATE).toFixed(3);
if (totalSamples < SAMPLE_RATE) {
  try { fs.rmSync(masterPcm, { force: true }); } catch {}
  die("audio is shorter than 1 second");
}

const partCount = Math.max(1, Math.ceil(durationSec / args.maxPart - 1e-9));
const masterFd = fs.openSync(masterPcm, "r");
let silences = [];
if (partCount > 1) {
  progress(`silence scan (${(totalSamples / 1e6).toFixed(1)}M samples)...`);
  // -35 dBFS on post-gain audio ≈ 583 int16; convert to raw threshold
  silences = args.loudnorm ? detectSilencesFast(masterFd, totalSamples, 583) : detectSilencesFast(masterFd, totalSamples, 583 / gain);
  progress(`found ${silences.length} silence pauses`);
}

const boundaries = [0];
if (partCount > 1) {
  for (let i = 1; i < partCount; i++) {
    const target = (durationSec * i) / partCount;
    let s = Math.round(boundarySeconds(target, silences) * SAMPLE_RATE);
    const prev = boundaries[boundaries.length - 1];
    const minGap = 5 * SAMPLE_RATE;
    if (s - prev < minGap || totalSamples - s < minGap) s = Math.round(target * SAMPLE_RATE);
    boundaries.push(s);
  }
}
boundaries.push(totalSamples);

const parts = [];
try {
  for (let i = 0; i < partCount; i++) {
    const startSample = boundaries[i], endSample = boundaries[i + 1];
    const samples = endSample - startSample;
    const label = partCount === 1 ? "full" : `part${i + 1}_of_${partCount}`;
    const fileName = partCount === 1 ? `${basename}.flac` : `${basename}_${label}.flac`;
    const flacPath = path.join(audioDir, fileName);
    const partPcm = path.join(audioDir, `.${basename}.${label}.pcm`);
    if (args.loudnorm) {
      const inBuf = Buffer.allocUnsafe(1024 * 1024);
      const outFd = fs.openSync(partPcm, "w");
      let pos = startSample * BYTES_PER_SAMPLE;
      const endByte = endSample * BYTES_PER_SAMPLE;
      try {
        while (pos < endByte) {
          const len = Math.min(inBuf.length, endByte - pos);
          const read = fs.readSync(masterFd, inBuf, 0, len, pos);
          if (!read) break;
          fs.writeSync(outFd, inBuf, 0, read);
          pos += read;
        }
      } finally { fs.closeSync(outFd); }
    } else {
      copySampleRangeScaled(masterFd, partPcm, startSample, endSample, gain);
    }
    progress(`encoding ${fileName} (${(samples / SAMPLE_RATE).toFixed(2)}s)...`);
    encodeFlac(partPcm, flacPath);
    fs.rmSync(partPcm, { force: true });
    const probed = ffprobeDuration(flacPath);
    const expected = samples / SAMPLE_RATE;
    if (probed === null || Math.abs(probed - expected) > 0.05) {
      console.error(`prep_audio: warning: FLAC duration mismatch for ${fileName} (expected ${expected.toFixed(3)}s, got ${probed})`);
    }
    parts.push({
      index: i, label, audio: path.posix.join("audio", fileName),
      start: +(startSample / SAMPLE_RATE).toFixed(3),
      end: +(endSample / SAMPLE_RATE).toFixed(3),
      duration: +expected.toFixed(3), samples,
      flacBytes: fs.statSync(flacPath).size,
      status: "pending", lang: null, json: null, srt: null, vtt: null,
    });
  }
} finally {
  fs.closeSync(masterFd);
  try { fs.rmSync(masterPcm, { force: true }); } catch {}
}

const manifest = {
  version: 2,
  source: src,
  basename,
  generated_at: new Date().toISOString(),
  duration: durationSec,
  source_duration: +sourceDuration.toFixed(3),
  audio_format: audioFormat,
  gain_db: +((20 * Math.log10(gain)) || 0).toFixed(2),
  credits_rate_used_for_planning: 550,
  credits_note: "credits are charged per audio duration, not file size; 15-min parts ~= 8,250 credits",
  parts,
};
atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
progress(`done: ${partCount} part(s), manifest ${manifestPath}`);

console.log(
  JSON.stringify(
    {
      transcriptDir, manifest: manifestPath, basename, durationSec, partCount,
      silenced: silences.length, audioFormat, gainDb: manifest.gain_db,
      elapsedMs: Date.now() - STARTED,
      parts: parts.map((p) => ({
        index: p.index, label: p.label, audio: path.join(transcriptDir, p.audio),
        start: p.start, end: p.end, duration: p.duration, samples: p.samples,
        MB: +(p.flacBytes / (1024 * 1024)).toFixed(2),
      })),
    },
    null, 2
  )
);
