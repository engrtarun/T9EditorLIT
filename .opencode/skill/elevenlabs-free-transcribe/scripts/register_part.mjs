#!/usr/bin/env node
// register_part.mjs — organize downloaded ElevenLabs exports into
// <transcriptDir>/parts/ and mark that part done in the manifest.
//
// Usage:
//   node register_part.mjs "<transcriptDir>" --basename "<basename>" \
//     --index 0 --lang hin \
//     --json "<downloads>\<file>.json" --srt "<downloads>\<file>.srt" --vtt "<downloads>\<file>.vtt" \
//     [--keep]   (copy instead of move)
//
// Destination names:
//   single part: parts/<basename>_<lang>.<ext>
//   multi part : parts/<basename>_<label>_<lang>.<ext>   e.g. _part1_of_3_hin.json
//
// Prints JSON summary; exits non-zero if anything is missing/invalid.

import fs from "node:fs";
import path from "node:path";

function die(msg) {
  console.error("register_part: " + msg);
  process.exit(1);
}

function parseArgs(argv) {
  const a = {
    dir: null,
    basename: null,
    index: 0,
    lang: null,
    json: null,
    srt: null,
    vtt: null,
    keep: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const s = argv[i];
    if (s === "--basename") a.basename = argv[++i];
    else if (s === "--index") a.index = Number(argv[++i]);
    else if (s === "--lang") a.lang = argv[++i];
    else if (s === "--json") a.json = argv[++i];
    else if (s === "--srt") a.srt = argv[++i];
    else if (s === "--vtt") a.vtt = argv[++i];
    else if (s === "--keep") a.keep = true;
    else if (!a.dir) a.dir = s;
    else die("unexpected argument: " + s);
  }
  if (!a.dir) die("usage: node register_part.mjs <transcriptDir> --basename <name> --index N --lang <code> --json <f> --srt <f> --vtt <f> [--keep]");
  if (!a.basename) die("--basename is required");
  if (!Number.isInteger(a.index) || a.index < 0) die("--index must be a non-negative integer");
  if (!a.lang) die("--lang is required (e.g. hin, eng, pan)");
  for (const k of ["json", "srt", "vtt"]) if (!a[k]) die(`--${k} is required`);
  return a;
}

function moveOrCopy(src, dst, keep) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (keep) {
    fs.copyFileSync(src, dst);
    return;
  }
  try {
    fs.renameSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
    fs.rmSync(src, { force: true });
  }
}

function validateExt(file, ext) {
  const full = path.resolve(file);
  if (!fs.existsSync(full)) die(`${ext} file not found: ${full}`);
  const size = fs.statSync(full).size;
  if (!size) die(`${ext} file is empty: ${full}`);
  const text = fs.readFileSync(full, "utf8").replace(/^\uFEFF/, "");
  if (ext === "json") {
    let obj;
    try { obj = JSON.parse(text); } catch (e) { die(`invalid JSON in ${full}: ${e.message}`); }
    if (!Array.isArray(obj.segments)) die(`JSON has no segments array: ${full}`);
  } else if (ext === "srt") {
    if (!text.includes("-->")) die(`SRT has no cues: ${full}`);
  } else if (ext === "vtt") {
    if (!text.startsWith("WEBVTT")) die(`VTT does not start with WEBVTT: ${full}`);
    if (!text.includes("-->")) die(`VTT has no cues: ${full}`);
  }
  return { full, size };
}

const args = parseArgs(process.argv);
const transcriptDir = path.resolve(args.dir);
const manifestPath = path.join(transcriptDir, args.basename + ".manifest.json");
if (!fs.existsSync(manifestPath)) die("manifest not found: " + manifestPath);
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""));
const parts = manifest.parts || manifest.chunks || [];
const part = parts.find((p) => Number(p.index) === args.index);
if (!part) die(`manifest has no part with index ${args.index}`);
if (!/^[a-z]{2,8}$/i.test(args.lang)) die("--lang looks invalid: " + args.lang);

const files = {
  json: validateExt(args.json, "json"),
  srt: validateExt(args.srt, "srt"),
  vtt: validateExt(args.vtt, "vtt"),
};

const multi = parts.length > 1;
const label = part.label || (multi ? `part${args.index + 1}_of_${parts.length}` : "full");
const stem = multi
  ? `${args.basename}_${label}_${args.lang}`
  : `${args.basename}_${args.lang}`;
const partsDir = path.join(transcriptDir, "parts");
fs.mkdirSync(partsDir, { recursive: true });

for (const ext of ["json", "srt", "vtt"]) {
  const dst = path.join(partsDir, `${stem}.${ext}`);
  if (path.resolve(files[ext].full) !== path.resolve(dst)) {
    moveOrCopy(files[ext].full, dst, args.keep);
  }
  part[ext] = path.posix.join("parts", `${stem}.${ext}`);
}
part.lang = args.lang;
part.status = "done";
part.completed_at = new Date().toISOString();
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

const done = parts.filter((p) => p.status === "done").length;
console.log(
  JSON.stringify(
    {
      part: args.index,
      label,
      lang: args.lang,
      files: {
        json: path.join(transcriptDir, part.json),
        srt: path.join(transcriptDir, part.srt),
        vtt: path.join(transcriptDir, part.vtt),
      },
      bytes: {
        json: fs.statSync(path.join(transcriptDir, part.json)).size,
        srt: fs.statSync(path.join(transcriptDir, part.srt)).size,
        vtt: fs.statSync(path.join(transcriptDir, part.vtt)).size,
      },
      manifest: manifestPath,
      doneParts: done,
      totalParts: parts.length,
      readyToMerge: done === parts.length,
    },
    null,
    2
  )
);
