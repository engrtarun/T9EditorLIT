#!/usr/bin/env node
// Merge per-chunk ElevenLabs transcript exports (JSON + SRT + VTT) into one
// set of files with all timestamps shifted by each chunk's start time.
//
// Usage:
//   node merge_transcripts.mjs <workdir> --out <basepath>
//
// <workdir>/manifest.json:
// {
//   "chunks": [
//     { "index": 0, "start": 0, "end": 900,
//       "lang": "pan",
//       "json": "chunk_000_pan.json",
//       "srt":  "chunk_000_pan.srt",
//       "vtt":  "chunk_000_pan.vtt",
//       "status": "done" }
//   ]
// }
// Writes <basepath>.json, <basepath>.srt, <basepath>.vtt

import fs from "node:fs";
import path from "node:path";

function die(msg) {
  console.error("merge_transcripts: " + msg);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { workdir: null, out: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") args.out = argv[++i];
    else if (!args.workdir) args.workdir = a;
    else die("unexpected argument: " + a);
  }
  if (!args.workdir || !args.out) die("usage: node merge_transcripts.mjs <workdir> --out <basepath>");
  return args;
}

// ---------- time helpers (all internal times are milliseconds) ----------
function parseSrtTime(s) {
  const m = s.trim().match(/^(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return null;
  return ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4].padEnd(3, "0");
}

function parseVttTime(s) {
  // supports HH:MM:SS.mmm, MM:SS.mmm
  const m = s.trim().match(/^(?:(\d{1,3}):)?(\d{2}):(\d{2})\.(\d{3})$/);
  if (!m) return null;
  return (((+(m[1] || 0) * 60 + +m[2]) * 60) + +m[3]) * 1000 + +m[4];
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
  for (let block of text.split(/\n{2,}/)) {
    block = block.trim();
    if (!block) continue;
    if (/^WEBVTT/.test(block)) {
      // drop the header line (and any header metadata) up to the first blank
      const nl = block.indexOf("\n");
      if (nl === -1) continue;
      block = block.slice(nl + 1).trim();
      if (!block) continue;
    }
    if (/^(NOTE|STYLE|REGION)\b/.test(block)) continue;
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

// ---------- main ----------
const { workdir, out } = parseArgs(process.argv);
const manifestPath = path.join(workdir, "manifest.json");
if (!fs.existsSync(manifestPath)) die("manifest not found: " + manifestPath);
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const chunks = (manifest.chunks || []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
if (!chunks.length) die("manifest has no chunks");

const missing = [];
for (const c of chunks) {
  if (c.status && c.status !== "done") missing.push(`chunk ${c.index} status=${c.status}`);
  for (const k of ["json", "srt", "vtt"]) {
    if (!c[k]) missing.push(`chunk ${c.index} has no ${k} file`);
    else if (!fs.existsSync(path.join(workdir, c[k]))) missing.push(`chunk ${c.index} ${k} missing: ${c[k]}`);
  }
}
if (missing.length) die("chunks incomplete:\n  " + missing.join("\n  "));

const abs = (p) => path.resolve(workdir, p);

// ---- JSON ----
let language_code = null;
let segments = [];
for (const c of chunks) {
  const obj = JSON.parse(fs.readFileSync(abs(c.json), "utf8").replace(/^\uFEFF/, ""));
  if (!language_code && obj.language_code) language_code = obj.language_code;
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
const outJson = { language_code: language_code || "und", segments };

// ---- SRT ----
let srtCues = [];
for (const c of chunks) {
  const off = Number(c.start || 0) * 1000;
  for (const cue of parseSrt(fs.readFileSync(abs(c.srt), "utf8"))) {
    srtCues.push({ start: cue.start + off, end: cue.end + off, text: cue.text });
  }
}
srtCues.sort((a, b) => a.start - b.start);
const srtOut =
  srtCues
    .map((cue, i) => `${i + 1}\n${fmtTime(cue.start, ",")} --> ${fmtTime(cue.end, ",")}\n${cue.text}`)
    .join("\n\n") + "\n";

// ---- VTT ----
let vttCues = [];
for (const c of chunks) {
  const off = Number(c.start || 0) * 1000;
  for (const cue of parseVtt(fs.readFileSync(abs(c.vtt), "utf8"))) {
    vttCues.push({ start: cue.start + off, end: cue.end + off, text: cue.text });
  }
}
vttCues.sort((a, b) => a.start - b.start);
const vttOut =
  "WEBVTT\n\n" +
  vttCues
    .map((cue, i) => `cue-${i + 1}\n${fmtTime(cue.start, ".")} --> ${fmtTime(cue.end, ".")}\n${cue.text}`)
    .join("\n\n") +
  "\n";

const outBase = out.replace(/\.(json|srt|vtt)$/i, "");
fs.mkdirSync(path.dirname(path.resolve(outBase)), { recursive: true });
fs.writeFileSync(outBase + ".json", JSON.stringify(outJson, null, 2) + "\n", "utf8");
fs.writeFileSync(outBase + ".srt", srtOut, "utf8");
fs.writeFileSync(outBase + ".vtt", vttOut, "utf8");

console.log(
  JSON.stringify(
    {
      out: {
        json: outBase + ".json",
        srt: outBase + ".srt",
        vtt: outBase + ".vtt",
      },
      chunks: chunks.length,
      language_code: outJson.language_code,
      segments: segments.length,
      srtCues: srtCues.length,
      vttCues: vttCues.length,
      lastEndMs: Math.max(...srtCues.map((c) => c.end), ...vttCues.map((c) => c.end), 0),
    },
    null,
    2
  )
);
