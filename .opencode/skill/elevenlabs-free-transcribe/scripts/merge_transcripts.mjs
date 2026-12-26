#!/usr/bin/env node
// Merge per-part ElevenLabs transcript exports (JSON + SRT + VTT) into one
// set of files with all timestamps shifted by each part's start time.
//
// v2 layout (written by prep_audio.mjs):
//   <transcriptDir>/<basename>.manifest.json
//     { "parts": [ { "index":0, "start":0, "end":900, "lang":"hin",
//                    "json":"parts/...json", "srt":"parts/...srt", "vtt":"parts/...vtt",
//                    "status":"done" } ] }
//   <transcriptDir>/<basename>.json|.srt|.vtt  (final outputs)
//
// Usage:
//   node merge_transcripts.mjs "<transcriptDir>" --basename "<basename>"
//   node merge_transcripts.mjs "<workdir>" --out "<basepath>"   (legacy: manifest.json + chunks)
//   node merge_transcripts.mjs --manifest "<manifest.json>" --out "<basepath>"
//
// Also supports: manifest keys "parts" or "chunks"; part fields are resolved
// relative to the manifest's directory.

import fs from "node:fs";
import path from "node:path";

function die(msg) {
  console.error("merge_transcripts: " + msg);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { dir: null, basename: null, out: null, manifest: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") args.out = argv[++i];
    else if (a === "--basename") args.basename = argv[++i];
    else if (a === "--manifest") args.manifest = argv[++i];
    else if (!args.dir) args.dir = a;
    else die("unexpected argument: " + a);
  }
  return args;
}

// ---------- time helpers (all internal times are milliseconds) ----------
function parseSrtTime(s) {
  const m = s.trim().match(/^(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return null;
  return ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4].padEnd(3, "0");
}

function parseVttTime(s) {
  const m = s.trim().match(/^(?:(\d{1,3}):)?(\d{2}):(\d{2})\.(\d{1,3})$/);
  if (!m) return null;
  return ((+(m[1] || 0) * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4].padEnd(3, "0");
}

function fmtTime(ms, sep) {
  ms = Math.max(0, Math.round(ms));
  const h = Math.floor(ms / 3600000);
  ms %= 3600000;
  const m = Math.floor(ms / 60000);
  ms %= 60000;
  const s = Math.floor(ms / 1000);
  const frac = (ms % 1000).toString().padStart(3, "0");
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}${sep}${frac}`;
}

// ---------- parsers ----------
function parseSrt(text) {
  text = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cues = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split("\n");
    const tIdx = lines.findIndex((l) => l.includes("-->"));
    if (tIdx === -1) continue;
    const m = lines[tIdx].match(/(\S+)\s*-->\s*(\S+)/);
    if (!m) continue;
    const start = parseSrtTime(m[1]);
    const end = parseSrtTime(m[2]);
    if (start === null || end === null) continue;
    const body = lines.slice(tIdx + 1).join("\n").trim();
    cues.push({ start, end, text: body });
  }
  return cues;
}

function parseVtt(text) {
  text = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cues = [];
  text = text.replace(/^WEBVTT[^\n]*\n?/, "");
  text = text.replace(/^(NOTE|STYLE|REGION)\b[\s\S]*?(?=\n{2,}|$)/gm, "");
  for (let block of text.split(/\n{2,}/)) {
    block = block.trim();
    if (!block) continue;
    const lines = block.split("\n");
    const tIdx = lines.findIndex((l) => l.includes("-->"));
    if (tIdx === -1) continue;
    const m = lines[tIdx].match(/(\S+)\s*-->\s*(\S+)/);
    if (!m) continue;
    const start = parseVttTime(m[1]);
    const end = parseVttTime(m[2]);
    if (start === null || end === null) continue;
    const body = lines.slice(tIdx + 1).join("\n").trim();
    cues.push({ start, end, text: body });
  }
  return cues;
}

// ---------- resolve manifest + output base ----------
const args = parseArgs(process.argv);
let manifestPath = null;
let outBase = null;

if (args.manifest) {
  manifestPath = path.resolve(args.manifest);
  if (args.out) outBase = path.resolve(args.out).replace(/\.(json|srt|vtt)$/i, "");
  else if (args.basename) outBase = path.join(path.dirname(manifestPath), args.basename);
  else die("--manifest requires --out <basepath> or --basename <name>");
} else {
  if (!args.dir) die("usage: node merge_transcripts.mjs <transcriptDir> --basename <basename>");
  const dir = path.resolve(args.dir);
  if (args.basename) {
    manifestPath = path.join(dir, args.basename + ".manifest.json");
    outBase = args.out ? path.resolve(args.out).replace(/\.(json|srt|vtt)$/i, "") : path.join(dir, args.basename);
  } else {
    manifestPath = path.join(dir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      const candidates = fs.readdirSync(dir).filter((f) => /\.manifest\.json$/i.test(f));
      if (candidates.length === 1) manifestPath = path.join(dir, candidates[0]);
    }
    if (args.out) outBase = path.resolve(args.out).replace(/\.(json|srt|vtt)$/i, "");
    else if (/\.manifest\.json$/i.test(manifestPath)) {
      outBase = path.join(path.dirname(manifestPath), path.basename(manifestPath).replace(/\.manifest\.json$/i, ""));
    } else die("provide --basename or --out");
  }
}

if (!fs.existsSync(manifestPath)) die("manifest not found: " + manifestPath);
const manifestDir = path.dirname(manifestPath);
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""));
const parts = (manifest.parts || manifest.chunks || []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
if (!parts.length) die("manifest has no parts/chunks");

const absRel = (p) => path.resolve(manifestDir, p);
const missing = [];
for (const c of parts) {
  if (c.status && c.status !== "done") missing.push(`part ${c.index} status=${c.status}`);
  for (const k of ["json", "srt", "vtt"]) {
    if (!c[k]) missing.push(`part ${c.index} has no ${k} file`);
    else if (!fs.existsSync(absRel(c[k]))) missing.push(`part ${c.index} ${k} missing: ${c[k]}`);
  }
  if (c.audio && !fs.existsSync(absRel(c.audio))) {
    // audio isn't required for merging, just warn when missing
    console.error(`merge_transcripts: warning: audio missing for part ${c.index}: ${c.audio}`);
  }
}
if (missing.length) die("parts incomplete:\n  " + missing.join("\n  "));

// ---- JSON ----
const languages = [];
let segments = [];
for (const c of parts) {
  const obj = JSON.parse(fs.readFileSync(absRel(c.json), "utf8").replace(/^\uFEFF/, ""));
  if (obj.language_code) languages.push(obj.language_code);
  const off = Number(c.start || 0);
  for (const seg of obj.segments || []) {
    const s = { ...seg };
    if (typeof s.start_time === "number") s.start_time = +(s.start_time + off).toFixed(3);
    if (typeof s.end_time === "number") s.end_time = +(s.end_time + off).toFixed(3);
    if (Array.isArray(s.words)) {
      s.words = s.words.map((w) => {
        const nw = { ...w };
        if (typeof nw.start_time === "number") nw.start_time = +(nw.start_time + off).toFixed(3);
        if (typeof nw.end_time === "number") nw.end_time = +(nw.end_time + off).toFixed(3);
        return nw;
      });
    }
    segments.push(s);
  }
}
const uniqLangs = [...new Set(languages)];
const language_code = uniqLangs[0] || "und";
const outJson = { language_code, segments };

// ---- SRT ----
const srtCues = [];
for (const c of parts) {
  const off = Number(c.start || 0) * 1000;
  for (const cue of parseSrt(fs.readFileSync(absRel(c.srt), "utf8"))) {
    srtCues.push({ start: cue.start + off, end: cue.end + off, text: cue.text });
  }
}
srtCues.sort((a, b) => a.start - b.start || a.end - b.end);
const srtOut =
  srtCues
    .map((cue, i) => `${i + 1}\n${fmtTime(cue.start, ",")} --> ${fmtTime(cue.end, ",")}\n${cue.text}`)
    .join("\n\n") + "\n";

// ---- VTT ----
const vttCues = [];
for (const c of parts) {
  const off = Number(c.start || 0) * 1000;
  for (const cue of parseVtt(fs.readFileSync(absRel(c.vtt), "utf8"))) {
    vttCues.push({ start: cue.start + off, end: cue.end + off, text: cue.text });
  }
}
vttCues.sort((a, b) => a.start - b.start || a.end - b.end);
const vttOut =
  "WEBVTT\n\n" +
  vttCues
    .map((cue, i) => `cue-${i + 1}\n${fmtTime(cue.start, ".")} --> ${fmtTime(cue.end, ".")}\n${cue.text}`)
    .join("\n\n") + "\n";

fs.mkdirSync(path.dirname(outBase), { recursive: true });
fs.writeFileSync(outBase + ".json", JSON.stringify(outJson, null, 2) + "\n", "utf8");
fs.writeFileSync(outBase + ".srt", srtOut, "utf8");
fs.writeFileSync(outBase + ".vtt", vttOut, "utf8");

const allEndsMs = [...srtCues.map((c) => c.end), ...vttCues.map((c) => c.end)];
const lastEndMs = allEndsMs.length ? Math.max(...allEndsMs) : 0;
const manifestDuration = Number(manifest.duration || parts[parts.length - 1].end || 0);
const wordCount = segments.reduce((n, s) => n + (s.words?.length || 0), 0);

console.log(
  JSON.stringify(
    {
      out: {
        json: outBase + ".json",
        srt: outBase + ".srt",
        vtt: outBase + ".vtt",
      },
      parts: parts.length,
      language_code,
      detected_languages: uniqLangs,
      segments: segments.length,
      words: wordCount,
      srtCues: srtCues.length,
      vttCues: vttCues.length,
      lastCueEndSec: +(lastEndMs / 1000).toFixed(3),
      manifestDurationSec: manifestDuration,
      trailingGapSec: manifestDuration > 0 ? +(manifestDuration - lastEndMs / 1000).toFixed(3) : null,
      endsNearAudioEnd:
        manifestDuration > 0 ? Math.abs(manifestDuration - lastEndMs / 1000) <= 1.5 : null,
      note: "A trailing gap is normal when the video ends with silence/music. If endsNearAudioEnd is false, check trailing audio with ffmpeg silencedetect before assuming speech is missing.",
    },
    null,
    2
  )
);
