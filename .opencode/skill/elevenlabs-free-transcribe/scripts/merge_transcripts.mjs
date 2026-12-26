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
//
// Safety checks (fail instead of writing corrupt finals):
//   - manifest bounds must be numeric, contiguous, non-overlapping, unique indexes
//   - JSON must have a segments array with finite start/end inside part bounds
//   - SRT/VTT timestamps must parse; per-part SRT and VTT cue counts must match
//   - merged segments must not overlap or exceed manifest duration
// Final outputs are written atomically (temp files + rename).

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
    if (a === "--out") {
      const v = argv[++i];
      if (v === undefined) die("--out needs a value");
      args.out = v;
    } else if (a === "--basename") {
      const v = argv[++i];
      if (v === undefined) die("--basename needs a value");
      args.basename = v;
    } else if (a === "--manifest") {
      const v = argv[++i];
      if (v === undefined) die("--manifest needs a value");
      args.manifest = v;
    } else if (!args.dir) args.dir = a;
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
  const bad = [];
  for (const block of text.split(/\n{2,}/)) {
    if (!block.trim()) continue;
    const lines = block.split("\n");
    const tIdx = lines.findIndex((l) => l.includes("-->"));
    if (tIdx === -1) continue;
    const m = lines[tIdx].match(/(\S+)\s*-->\s*(\S+)/);
    if (!m) { bad.push(lines[tIdx]); continue; }
    const start = parseSrtTime(m[1]);
    const end = parseSrtTime(m[2]);
    if (start === null || end === null || end < start) { bad.push(lines[tIdx]); continue; }
    const body = lines.slice(tIdx + 1).join("\n").trim();
    cues.push({ start, end, text: body });
  }
  return { cues, bad };
}

function parseVtt(text) {
  text = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cues = [];
  const bad = [];
  text = text.replace(/^WEBVTT[^\n]*\n?/, "");
  text = text.replace(/^(NOTE|STYLE|REGION)\b[\s\S]*?(?=\n{2,}|$)/gm, "");
  for (let block of text.split(/\n{2,}/)) {
    block = block.trim();
    if (!block) continue;
    const lines = block.split("\n");
    const tIdx = lines.findIndex((l) => l.includes("-->"));
    if (tIdx === -1) continue;
    const m = lines[tIdx].match(/(\S+)\s*-->\s*(\S+)/);
    if (!m) { bad.push(lines[tIdx]); continue; }
    const start = parseVttTime(m[1]);
    const end = parseVttTime(m[2]);
    if (start === null || end === null || end < start) { bad.push(lines[tIdx]); continue; }
    const body = lines.slice(tIdx + 1).join("\n").trim();
    cues.push({ start, end, text: body });
  }
  return { cues, bad };
}

function atomicWriteAll(files) {
  const staged = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const tmp = `${files[i].file}.tmp-${process.pid}-${Date.now()}-${i}`;
      fs.writeFileSync(tmp, files[i].text, "utf8");
      staged.push({ tmp, file: files[i].file });
    }
    for (const s of staged) {
      try {
        fs.renameSync(s.tmp, s.file);
      } catch {
        fs.copyFileSync(s.tmp, s.file);
        try { fs.rmSync(s.tmp, { force: true }); } catch {}
      }
    }
  } catch (e) {
    for (const s of staged) { try { fs.rmSync(s.tmp, { force: true }); } catch {} }
    throw e;
  }
}

function partDurationSec(c) {
  if (Number.isFinite(Number(c.start)) && Number.isFinite(Number(c.end))) return Number(c.end) - Number(c.start);
  if (c.duration !== undefined && c.duration !== null && Number.isFinite(Number(c.duration))) return Number(c.duration);
  return null;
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
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""));
} catch (e) {
  die("invalid manifest JSON: " + e.message);
}
if (!manifest || typeof manifest !== "object") die("manifest is not a JSON object: " + manifestPath);
const rawParts = manifest.parts || manifest.chunks || [];
if (!Array.isArray(rawParts)) die("manifest parts/chunks is not an array: " + manifestPath);
if (rawParts.some((c) => !c || typeof c !== "object")) die("manifest has a non-object part/chunk entry");
const parts = rawParts.slice().sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
if (!parts.length) die("manifest has no parts/chunks");

const absRel = (p) => path.resolve(manifestDir, p);
const missing = [];
for (const c of parts) {
  if (c.status && c.status !== "done") missing.push(`part ${c.index} status=${c.status}`);
  for (const k of ["json", "srt", "vtt"]) {
    if (typeof c[k] !== "string" || !c[k]) missing.push(`part ${c.index} has no ${k} file`);
    else if (!fs.existsSync(absRel(c[k]))) missing.push(`part ${c.index} ${k} missing: ${c[k]}`);
  }
  if (c.audio && typeof c.audio === "string" && !fs.existsSync(absRel(c.audio))) {
    // audio isn't required for merging, just warn when missing
    console.error(`merge_transcripts: warning: audio missing for part ${c.index}: ${c.audio}`);
  }
}
if (missing.length) die("parts incomplete:\n  " + missing.join("\n  "));

// ---- manifest bounds (contiguous, non-overlapping, unique indexes) ----
const seenIdx = new Set();
const hasAnyBounds = parts.some((c) => c.start !== undefined || c.end !== undefined);
const allBounds = parts.every((c) => Number.isFinite(Number(c.start)) && Number.isFinite(Number(c.end)));
const boundsChecked = parts.length > 1 || hasAnyBounds;
if (boundsChecked) {
  if (!allBounds) die("manifest parts need numeric start/end for every part (cannot verify offsets safely)");
  for (const c of parts) {
    if (c.index !== undefined && c.index !== null) {
      const idx = Number(c.index);
      if (!Number.isInteger(idx) || idx < 0) die(`manifest part has invalid index: ${c.index}`);
      if (seenIdx.has(idx)) die(`duplicate manifest part index ${idx}`);
      seenIdx.add(idx);
    }
    const s = Number(c.start), e = Number(c.end);
    if (s < 0 || e <= s) die(`manifest part ${c.index} has invalid bounds start=${s} end=${e}`);
    if (c.duration !== undefined && c.duration !== null) {
      const dur = Number(c.duration);
      if (!Number.isFinite(dur) || Math.abs((e - s) - dur) > 0.01) {
        die(`manifest part ${c.index} duration ${c.duration} does not match end-start ${(e - s).toFixed(3)}`);
      }
    }
  }
  for (let i = 1; i < parts.length; i++) {
    const prev = parts[i - 1], cur = parts[i];
    const pe = Number(prev.end), cs = Number(cur.start);
    if (cs < pe - 0.01) die(`manifest parts overlap: part ${prev.index} ends ${pe}s, part ${cur.index} starts ${cs}s`);
    if (cs > pe + 0.05) die(`manifest parts have a gap: part ${prev.index} ends ${pe}s, part ${cur.index} starts ${cs}s (regenerate audio/manifest instead of patching timestamps)`);
  }
}
const manifestDuration = Number(manifest.duration || parts[parts.length - 1].end || 0);

// ---- JSON ----
const languages = [];
let segments = [];
for (const c of parts) {
  let obj;
  try { obj = JSON.parse(fs.readFileSync(absRel(c.json), "utf8").replace(/^\uFEFF/, "")); }
  catch (e) { die(`part ${c.index} JSON invalid (${c.json}): ${e.message}`); }
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.segments)) {
    die(`part ${c.index} JSON has no segments array: ${c.json}`);
  }
  if (obj.language_code) languages.push(String(obj.language_code));
  const partDur = partDurationSec(c);
  const off = Number(c.start || 0);
  for (const seg of obj.segments) {
    if (!seg || typeof seg !== "object" || typeof seg.start_time !== "number" || typeof seg.end_time !== "number" ||
        !Number.isFinite(seg.start_time) || !Number.isFinite(seg.end_time) || seg.end_time < seg.start_time) {
      die(`part ${c.index} has a segment with invalid start_time/end_time in ${c.json}`);
    }
    if (partDur !== null && (seg.start_time < -0.001 || seg.end_time > partDur + 1.5)) {
      die(`part ${c.index} has a segment outside audio bounds 0..${partDur.toFixed(3)}s (start=${seg.start_time}, end=${seg.end_time}) in ${c.json}`);
    }
    const s = { ...seg };
    s.start_time = +(s.start_time + off).toFixed(3);
    s.end_time = +(s.end_time + off).toFixed(3);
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

// ---- merged JSON sanity (catches mismatched/overlapping exports before writing) ----
let overlaps = 0, prevEnd = -Infinity, maxSegEnd = 0;
for (const s of segments) {
  if (s.start_time < prevEnd - 0.001) overlaps++;
  if (s.end_time > prevEnd) prevEnd = s.end_time;
  if (s.end_time > maxSegEnd) maxSegEnd = s.end_time;
}
if (overlaps) die(`merged JSON has ${overlaps} overlapping segment(s); exports do not match manifest bounds — regenerate audio and re-transcribe`);
if (manifestDuration > 0 && maxSegEnd > manifestDuration + 1) {
  die(`merged JSON last segment ${maxSegEnd}s exceeds manifest duration ${manifestDuration}s — audio/exports mismatch`);
}
const uniqLangs = [...new Set(languages)];
if (uniqLangs.length > 1) {
  console.error("merge_transcripts: warning: mixed language_code across parts: " + uniqLangs.join(", ") + " (using " + uniqLangs[0] + ")");
}
const language_code = uniqLangs[0] || "und";
const outJson = { language_code, segments };

// ---- SRT + VTT (validate cues and cue-count parity per part) ----
const srtCues = [];
const vttCues = [];
for (const c of parts) {
  const off = Number(c.start || 0) * 1000;
  const partDur = partDurationSec(c);
  const ps = parseSrt(fs.readFileSync(absRel(c.srt), "utf8"));
  if (ps.bad.length) die(`part ${c.index} SRT has ${ps.bad.length} malformed cue timestamp line(s): ${ps.bad[0]}`);
  const pv = parseVtt(fs.readFileSync(absRel(c.vtt), "utf8"));
  if (pv.bad.length) die(`part ${c.index} VTT has ${pv.bad.length} malformed cue timestamp line(s): ${pv.bad[0]}`);
  if (ps.cues.length !== pv.cues.length) {
    die(`part ${c.index} SRT has ${ps.cues.length} cues but VTT has ${pv.cues.length} — regenerate/export both formats again`);
  }
  for (const cue of ps.cues) {
    if (partDur !== null && (cue.start < -1 || cue.end > partDur * 1000 + 1500)) {
      die(`part ${c.index} SRT cue outside audio bounds 0..${partDur.toFixed(3)}s: ${fmtTime(cue.start, ",")} --> ${fmtTime(cue.end, ",")}`);
    }
    srtCues.push({ start: cue.start + off, end: cue.end + off, text: cue.text });
  }
  for (const cue of pv.cues) {
    if (partDur !== null && (cue.start < -1 || cue.end > partDur * 1000 + 1500)) {
      die(`part ${c.index} VTT cue outside audio bounds 0..${partDur.toFixed(3)}s: ${fmtTime(cue.start, ".")} --> ${fmtTime(cue.end, ".")}`);
    }
    vttCues.push({ start: cue.start + off, end: cue.end + off, text: cue.text });
  }
}
if (srtCues.length !== vttCues.length) die(`merged cue count mismatch: SRT ${srtCues.length} vs VTT ${vttCues.length}`);
srtCues.sort((a, b) => a.start - b.start || a.end - b.end);
vttCues.sort((a, b) => a.start - b.start || a.end - b.end);
const srtOut =
  srtCues
    .map((cue, i) => `${i + 1}\n${fmtTime(cue.start, ",")} --> ${fmtTime(cue.end, ",")}\n${cue.text}`)
    .join("\n\n") + "\n";
const vttOut =
  "WEBVTT\n\n" +
  vttCues
    .map((cue, i) => `cue-${i + 1}\n${fmtTime(cue.start, ".")} --> ${fmtTime(cue.end, ".")}\n${cue.text}`)
    .join("\n\n") + "\n";

fs.mkdirSync(path.dirname(outBase), { recursive: true });
try {
  atomicWriteAll([
    { file: outBase + ".json", text: JSON.stringify(outJson, null, 2) + "\n" },
    { file: outBase + ".srt", text: srtOut },
    { file: outBase + ".vtt", text: vttOut },
  ]);
} catch (e) {
  die("could not write outputs: " + e.message);
}

const allEndsMs = [...srtCues.map((c) => c.end), ...vttCues.map((c) => c.end)];
const lastEndMs = allEndsMs.length ? Math.max(...allEndsMs) : 0;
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
