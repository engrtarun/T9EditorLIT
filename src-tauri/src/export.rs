//! Smart hybrid export engine (Chunk 4).
//!
//! The Cut panel only records *decisions* â€” nothing has touched the 5 GB file
//! yet. This module turns those decisions into a rendered file, in three steps
//! that each respect the zero-RAM rule (AGENTS.md Â§1):
//!
//! 1. **Plan** â€” map every cut point onto the source's I-frame grid (from
//!    [`crate::keyframes`]) and split the kept timeline into pieces.
//!    * piece **starts** on a keyframe â†’ `-c copy`, instant and lossless;
//!    * piece **starts mid-GOP** â†’ only that partial GOP (typically 1â€“2 s) is
//!      re-encoded on QuickSync/NVENC/AMF, the rest of the segment is copied.
//! 2. **Cut** â€” one short-lived `ffmpeg` child per piece, writing into a
//!    work folder beside the destination. Children are hard-killed on Cancel.
//! 3. **Concat** â€” the FFmpeg concat demuxer stitches the pieces with another
//!    stream copy. Progress from both phases rides `-progress pipe:1` out to
//!    the UI as `export-progress` events.
//!
//! Every FFmpeg invocation is a child process; this module never holds media
//! in memory â€” only a few thousand keyframe timestamps and a progress line.

use crate::ffmpeg::{ffmpeg_encoder_usable, ffmpeg_has_encoder, run_streaming};
use crate::keyframes;
use crate::media::MediaInfo;
use crate::transcript;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Emitter, Manager};

/// Tauri event name the UI listens on for live render progress.
pub const EXPORT_EVENT: &str = "export-progress";

/// Cut points in seconds. What the transcript's âœ“/âœ• decisions become once the
/// gaps between kept lines are closed up.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub start: f64,
    pub end: f64,
    /// Playback gain for this range: `1.0` keeps the source audio, `0.0`
    /// mutes it. The timeline's per-clip volume is exactly this number.
    ///
    /// Older callers (and every clip that was never touched) omit it, so the
    /// serde default is `1.0`. Any value other than `1.0` forces the export's
    /// audio to be re-encoded â€” a stream copy cannot carry a filter.
    #[serde(default = "unison")]
    pub gain: f64,
}

/// Default gain: the source, untouched. Serde cannot name `1.0` directly.
fn unison() -> f64 {
    1.0
}

/// Clamp a gain that crossed IPC. A missing or non-finite value means "as
/// recorded"; nothing may turn into NaN inside an FFmpeg filter graph.
pub fn segment_gain(value: f64) -> f64 {
    if value.is_finite() {
        value.clamp(0.0, 1.0)
    } else {
        1.0
    }
}

/// Why a piece exists: a straight bitstream copy, or a short re-encode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PieceKind {
    Copy,
    Encode,
}

/// One unit of work: a contiguous slice of the source plus how to cut it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Piece {
    pub index: usize,
    pub segment_index: usize,
    pub start: f64,
    pub end: f64,
    pub kind: PieceKind,
    pub duration_secs: f64,
    /// Where an encode piece starts *reading*. FFmpeg's input seek lands on the
    /// keyframe at or before the requested time, so a piece is cut from a
    /// little earlier than its first frame and the extra head is trimmed away
    /// in the filter graph. Seeking to the cut point instead leaves the first
    /// encoded frame late by up to a GOP (the 0.03 s "cut is off" bug), because
    /// the decoder has to start on a keyframe either way.
    ///
    /// `None` means "seek exactly to `start`" â€” the fallback when the piece
    /// starts before the first known keyframe.
    #[serde(default)]
    pub roll: Option<f64>,
}

/// What the user asked the engine to do.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportOptions {
    /// `hybrid` (default) Â· `copy` (snap to keyframes, never encode) Â·
    /// `encode` (exact cuts, everything re-encoded).
    pub mode: String,
    /// How close a cut point may sit to a keyframe and still count as aligned.
    pub align_tolerance_ms: f64,
    /// Output quality preset for re-encoded pieces: `original` (near-lossless)
    /// Â· `high` (default) Â· `balanced` Â· `small`. Stream-copied pieces ignore
    /// this â€” they keep the source bits verbatim.
    pub quality: String,
    /// What kind of file comes out: `video` (default) Â· `gif` Â· `mp3`.
    pub format: String,
    /// The video resolution: `source` (default, no rescale) Â· `480p` Â·
    /// `720p` Â· `1080p` Â· `4k`. Only a smaller frame than the source is ever
    /// produced â€” upscaling a 480p recording to 4K would cost a lot of time
    /// and buy nothing.
    pub resolution: String,
    /// Render onto **one exact frame** for a multi-clip sequence: H.264,
    /// 30 fps, yuv420p, AAC 48 kHz stereo. The parts of a sequence come from
    /// different files and are joined with a stream copy, so every one of
    /// them has to agree on the codec, the frame and the audio layout.
    pub canvas: Option<[u32; 2]>,
    /// MP3 bitrate in kbps: 128 Â· 192 (default) Â· 256 Â· 320.
    pub bitrate_kbps: u32,
    /// MP3 sample rate in Hz: 44100 (default) Â· 48000.
    pub sample_rate: u32,
    /// MP3 channel count: 1 (mono) Â· 2 (stereo, default).
    pub channels: u8,
    /// Even out the loudness of an audio export â€” a phone voiceover and a
    /// music bed end up at the same level.
    pub normalize: bool,
    /// Apply the timeline's cuts. `false` exports the whole recording, which
    /// is what "give me the song" means.
    pub apply_cuts: bool,
    /// ID3 title for an audio export.
    pub title: Option<String>,
    /// Quick preset id chosen in the panel: `youtube` · `shorts` · `4k` ·
    /// `custom`. Recorded in the history row; it never changes the render.
    #[serde(default)]
    pub preset: Option<String>,
    /// Output frame rate. `None` keeps the source's own rate.
    #[serde(default)]
    pub fps: Option<f64>,
    /// Encoder family override: `h264` · `h265` · `av1`.
    #[serde(default)]
    pub codec: Option<String>,
    /// Container override: `mp4` · `mov` · `mkv` · `webm`.
    #[serde(default)]
    pub container: Option<String>,
    /// `false` drops the sound track entirely (`-an` + no audio mux).
    #[serde(default)]
    pub include_audio: bool,
    /// Constant-rate-factor override (0-51) for encoded video.
    #[serde(default)]
    pub crf: Option<u8>,
    /// Average video bitrate target, in kbps.
    #[serde(default)]
    pub video_bitrate_kbps: Option<u32>,
    /// Two-pass encode. Only honoured when the render is one encode pass.
    #[serde(default)]
    pub two_pass: bool,
}

impl Default for ExportOptions {
    fn default() -> Self {
        Self {
            mode: "hybrid".to_string(),
            align_tolerance_ms: 40.0,
            quality: "high".to_string(),
            format: "video".to_string(),
            resolution: "source".to_string(),
            canvas: None,
            bitrate_kbps: 192,
            sample_rate: 44100,
            channels: 2,
            normalize: false,
            apply_cuts: true,
            title: None,
            preset: None,
            fps: None,
            codec: None,
            container: None,
            include_audio: true,
            crf: None,
            video_bitrate_kbps: None,
            two_pass: false,
        }
    }
}

/// Pure, unit-testable rate-control state derived from `ExportOptions`.
/// Kept on the plan so the renderer never has to re-read the request.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EncodeTune {
    pub crf: Option<u8>,
    pub video_bitrate_kbps: Option<u32>,
    pub two_pass: bool,
    /// Output frame rate for encoded pieces; `None` keeps the source rate.
    pub fps: Option<f64>,
}

impl EncodeTune {
    /// Bitrate wins when both knobs are set — a CRF flag alongside `-b:v`
    /// silently changes what x264 thinks the user asked for.
    pub fn from_options(opts: &ExportOptions) -> (Self, Vec<String>) {
        let mut warnings = Vec::new();
        let crf = opts.crf.map(|c| c.min(51));
        if let Some(c) = opts.crf {
            if c > 51 {
                warnings.push(format!("CRF {c} is out of range — using 51"));
            }
        }
        if crf.is_some() && opts.video_bitrate_kbps.is_some() {
            warnings.push("CRF and video bitrate were both set — bitrate wins".to_string());
        }
        let two_pass = opts.two_pass && opts.video_bitrate_kbps.is_some();
        if opts.two_pass && opts.video_bitrate_kbps.is_none() {
            warnings.push("two-pass needs a video bitrate — running single pass".to_string());
        }
        let fps = match opts.fps {
            Some(f) if f.is_finite() && (1.0..=240.0).contains(&f) => Some(f),
            Some(f) => {
                warnings.push(format!(
                    "frame rate {f} is out of range — keeping the source"
                ));
                None
            }
            None => None,
        };
        (
            Self {
                crf: if opts.video_bitrate_kbps.is_some() {
                    None
                } else {
                    crf
                },
                video_bitrate_kbps: opts.video_bitrate_kbps,
                two_pass,
                fps,
            },
            warnings,
        )
    }
}

/// Everything both `plan_export` and `start_export` need.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportRequest {
    pub source: String,
    pub segments: Vec<Segment>,
    pub output: String,
    pub options: ExportOptions,
    /// SQLite path for the keyframe cache â€” optional, but without it every
    /// export re-reads the whole source to find its I-frames.
    pub db_path: Option<String>,
}

impl Default for ExportRequest {
    fn default() -> Self {
        Self {
            source: String::new(),
            segments: Vec::new(),
            output: String::new(),
            options: ExportOptions::default(),
            db_path: None,
        }
    }
}

/// The full render recipe â€” also what the panel shows before anything runs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPlan {
    pub source: String,
    pub output: String,
    /// Mode actually used â€” `hybrid` downgrades to `encode` when the source
    /// codec cannot be mixed with re-encoded pieces.
    pub mode: String,
    pub duration_secs: f64,
    pub output_duration_secs: f64,
    pub segments: Vec<Segment>,
    pub pieces: Vec<Piece>,
    pub copy_pieces: usize,
    pub encode_pieces: usize,
    /// Encoder used for micro-encodes, e.g. `h264_qsv`.
    pub encoder: Option<String>,
    /// Keyframes known in the source â€” the size of the grid cuts snap to.
    pub keyframe_count: usize,
    /// Audio is copied when the container accepts it, else encoded to AAC
    /// identically in every piece (a concat must not change codec midway).
    pub audio_copied: bool,
    pub estimated_size_bytes: u64,
    /// Quality preset handed to the encoder for re-encoded pieces.
    pub quality: String,
    /// The resolution that was asked for â€” `source` when nothing was rescaled.
    pub resolution: String,
    /// The FFmpeg scale filter the re-encoded pieces carry, when the export
    /// was asked for a smaller frame than the source has.
    pub scale: Option<String>,
    /// The sequence canvas every piece was rendered onto, when one was asked
    /// for. The parts of a multi-clip export have to share it exactly.
    pub canvas: Option<[u32; 2]>,
    /// Effective rate-control settings (with the impossible combinations
    /// already resolved into warnings).
    pub tune: EncodeTune,
    /// Chosen container, when it overrides the output extension.
    pub container: Option<String>,
    /// `false` means the render carries no audio track.
    pub include_audio: bool,
    pub warnings: Vec<String>,
}

/// What a finished export left on disk.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub output: String,
    pub duration_secs: f64,
    pub size_bytes: u64,
    pub piece_count: usize,
    pub encoder: Option<String>,
    pub warnings: Vec<String>,
}

/// Payload of the `export-progress` event.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgress {
    /// `scan` Â· `cut` Â· `concat` Â· `audio` Â· `mux` Â· `done`. A sequence export
    /// has no `audio`/`mux` stage â€” its parts carry their own sound.
    pub stage: String,
    /// 1-based piece being cut, 0 outside the cutting phase.
    pub piece_index: usize,
    pub piece_count: usize,
    /// 0â€“100 across the whole job.
    pub percent: f64,
    pub message: String,
}

/// Cutting is 85 % of the bar, concat the remaining 15 %: pieces are where the
/// encode time goes, the concat is a disk-bound remux.
const WEIGHT_CUT: f64 = 85.0;
const WEIGHT_CONCAT: f64 = 15.0;

/// A piece shorter than this is not worth a stream copy — it is encoded
/// exactly instead. Kept material is never dropped for being small.
const MIN_PIECE: f64 = 0.05;
/// Two doubles from the same keyframe list must not differ by rounding noise.
const SNAP_EPS: f64 = 1e-6;
/// Seek a copy piece this far past its keyframe so a timestamp rounded down by
/// ffprobe's output precision can never pull the cut back a whole GOP.
const COPY_SEEK_EPS: f64 = 1e-6;
/// How far before a keyframe an encode piece starts reading. One millisecond
/// covers keyframe timestamps printed to microsecond precision.
const ROLL_MARGIN: f64 = 0.001;

/// Files at or below these thresholds are "light": small enough that a full
/// re-encode is fast, so we skip the expensive full-file keyframe scan and
/// render exact cuts in one encode pass. Anything larger is "heavy" and uses
/// the keyframe-cached hybrid path (stream-copy aligned cuts, micro-encode
/// only partial GOPs).
const LIGHT_SIZE_BYTES: u64 = 200 * 1024 * 1024; // 200 MB
const LIGHT_DURATION_SECS: f64 = 300.0; // 5 min

fn is_light(info: &MediaInfo) -> bool {
    info.size_bytes > 0
        && info.size_bytes <= LIGHT_SIZE_BYTES
        && info.duration_secs > 0.0
        && info.duration_secs <= LIGHT_DURATION_SECS
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ pure planning â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/// Sort, de-noise and complete an I-frame list: the start of the file and the
/// end of the file are legal copy boundaries whether or not ffprobe printed
/// them.
pub fn normalise_keyframes(mut times: Vec<f64>, duration: f64) -> Vec<f64> {
    times.retain(|t| t.is_finite() && *t >= 0.0);
    times.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    times.dedup_by(|a, b| (*a - *b).abs() < SNAP_EPS);

    if times.first().is_none_or(|t| *t > 0.0) {
        times.insert(0, 0.0);
    }
    if duration > 0.0 && times.last().is_some_and(|t| duration - *t > SNAP_EPS) {
        times.push(duration);
    }
    times
}

/// The keyframe nearest to `t`, or `None` on an empty grid.
fn nearest_keyframe(t: f64, kfs: &[f64]) -> Option<f64> {
    if kfs.is_empty() {
        return None;
    }
    let idx = kfs.partition_point(|k| *k < t);
    let after = (idx < kfs.len()).then_some(kfs[idx]);
    let before = idx.checked_sub(1).map(|i| kfs[i]);
    [before, after].into_iter().flatten().min_by(|a, b| {
        (a - t)
            .abs()
            .partial_cmp(&(b - t).abs())
            .unwrap_or(std::cmp::Ordering::Equal)
    })
}

/// `Some(keyframe)` when `t` sits within `tol` of a keyframe â€” the cut can be
/// stream-copied after a nudge no larger than the tolerance.
fn aligned(t: f64, kfs: &[f64], tol: f64) -> Option<f64> {
    nearest_keyframe(t, kfs).filter(|k| (k - t).abs() <= tol)
}

/// First keyframe strictly after `t` â€” where a mid-GOP start can hand over to a
/// stream copy.
fn next_keyframe_after(t: f64, kfs: &[f64]) -> Option<f64> {
    kfs.iter().copied().find(|k| *k > t + SNAP_EPS)
}

/// Result of planning: pieces plus the diagnostics the panel can surface.
#[derive(Debug, Default, PartialEq)]
pub struct PlanOutcome {
    pub pieces: Vec<Piece>,
    /// Segments copy mode could not represent at all (shorter than a GOP).
    pub dropped_segments: usize,
    /// Largest distance a cut point was moved to reach a keyframe.
    pub max_snap_secs: f64,
}

/// Turn kept ranges into an ordered piece list for one mode.
///
/// Hybrid â€” the interesting one â€” needs at most two pieces per segment:
///
/// ```text
///   source:  â”€â”€â”€â”€[I]â•â•â•â•â•â•â•[I]â•â•â•â•â•â•â•[I]â•â•â•â•â•â•â•[I]â•â•â•â•â•â•â•
///   segment:          â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
///   cut at s (mid-GOP):  â–² encode â–²â”œâ”€â”€â”€â”€ copy â”€â”€â”€â”€â”¤
/// ```
///
/// The segment's head is the partial GOP that starts mid-GOP â€” re-encoded so
/// the first frame really is `s` â€” and everything from the next I-frame to the
/// segment end is a plain stream copy that ends wherever it ends: only a
/// piece's *start* has to be a keyframe.
pub fn plan_pieces(segments: &[Segment], kfs: &[f64], opts: &ExportOptions) -> PlanOutcome {
    let tol = (opts.align_tolerance_ms / 1000.0).max(0.0);
    let mut outcome = PlanOutcome::default();

    for (segment_index, seg) in segments.iter().enumerate() {
        let raw: Vec<(f64, f64, PieceKind)> = match opts.mode.as_str() {
            "encode" => vec![(seg.start, seg.end, PieceKind::Encode)],
            "copy" => {
                // Snap inward-when-far: never pull cut content back in, and
                // never let a keyframe-shifted start leak past `s`.
                let start = aligned(seg.start, kfs, tol)
                    .or_else(|| next_keyframe_after(seg.start, kfs))
                    .unwrap_or(seg.start);
                let end = aligned(seg.end, kfs, tol)
                    .or_else(|| prev_keyframe_before(seg.end, kfs))
                    .unwrap_or(seg.end);
                outcome.max_snap_secs = outcome
                    .max_snap_secs
                    .max((start - seg.start).abs())
                    .max((end - seg.end).abs());
                if end - start <= MIN_PIECE {
                    outcome.dropped_segments += 1;
                    Vec::new()
                } else {
                    vec![(start, end, PieceKind::Copy)]
                }
            }
            _ => {
                if let Some(start) = aligned(seg.start, kfs, tol) {
                    // Aligned start â†’ try to snap the end too for a clean copy piece.
                    let end = aligned(seg.end, kfs, tol).unwrap_or(seg.end);
                    let start = start.min(end);
                    outcome.max_snap_secs = outcome
                        .max_snap_secs
                        .max((start - seg.start).abs())
                        .max((end - seg.end).abs());
                    if end - start > MIN_PIECE {
                        vec![(start, end, PieceKind::Copy)]
                    } else if seg.end - seg.start > SNAP_EPS {
                        // Too short to hand to the copy path, but still kept
                        // material: encode it exactly. Dropping it here used to
                        // delete a word that survived a cut (the "clip is too
                        // small" loss) with no warning, because hybrid mode
                        // never counted it as dropped.
                        vec![(seg.start, seg.end, PieceKind::Encode)]
                    } else {
                        vec![]
                    }
                } else {
                    match next_keyframe_after(seg.start, kfs) {
                        // Mid-GOP start: micro-encode the partial GOP only.
                        Some(k) if k + MIN_PIECE < seg.end => vec![
                            (seg.start, k, PieceKind::Encode),
                            (k, seg.end, PieceKind::Copy),
                        ],
                        // The segment dies inside one GOP (or ends before the
                        // next I-frame): there is no boundary to hand over at.
                        _ => vec![(seg.start, seg.end, PieceKind::Encode)],
                    }
                }
            }
        };

        for (start, end, kind) in raw {
            if end - start <= SNAP_EPS {
                continue;
            }
            let roll = match kind {
                PieceKind::Encode => encode_roll(start, kfs),
                PieceKind::Copy => None,
            };
            outcome.pieces.push(Piece {
                index: outcome.pieces.len(),
                segment_index,
                start,
                end,
                kind,
                duration_secs: end - start,
                roll,
            });
        }
    }
    outcome
}

/// Last keyframe at or before `t`.
fn prev_keyframe_before(t: f64, kfs: &[f64]) -> Option<f64> {
    let idx = kfs.partition_point(|k| *k < t);
    match idx {
        0 => None,
        i => Some(kfs[i - 1]),
    }
}

/// Where an encode piece starts reading: a little before the keyframe at or
/// before `start`, so the decoder has every reference the first frame needs and
/// can produce it immediately.
fn encode_roll(start: f64, kfs: &[f64]) -> Option<f64> {
    prev_keyframe_before(start, kfs).map(|k| (k - ROLL_MARGIN).max(0.0))
}

/// Round every piece to a whole number of frames.
///
/// Video can only be cut *between* frames, but a piece whose length is not a
/// whole number of frames still occupies one more frame of screen time. The
/// concat demuxer stacks the next piece at the previous one's *duration*, so
/// those fractions used to pile up: the picture grew longer than the sound by a
/// partial frame per join, and every join after the first drifted a little more.
///
/// Snapping each piece to `n / fps` makes `sum(n) / fps` equal the audio range
/// exactly, which is what keeps picture and sound locked from the first join to
/// the last. A piece is never rounded away â€” the floor is one frame, so a 10 ms
/// word that survived a cut still reaches the file.
pub fn snap_pieces_to_frames(pieces: &mut [Piece], fps: f64, source_secs: f64) {
    if !fps.is_finite() || fps <= 1.0 {
        return;
    }
    for piece in pieces.iter_mut() {
        let mut frames = (piece.duration_secs * fps).round().max(1.0);
        // Never run past the end of the file: a piece that would extend the
        // timeline is shortened to its last whole frame instead.
        if source_secs > 0.0 && piece.start + frames / fps > source_secs + SNAP_EPS {
            frames = ((source_secs - piece.start) * fps).floor().max(1.0);
            // The one-frame floor can still overshoot the last frame boundary;
            // pull the piece back so that frame fits inside the source.
            if piece.start + frames / fps > source_secs + SNAP_EPS {
                piece.start = (source_secs - frames / fps).max(0.0);
            }
        }
        piece.duration_secs = frames / fps;
        piece.end = piece.start + piece.duration_secs;
    }
}

/// The concat demuxer's own list syntax, with Windows paths flattened to
/// forward slashes â€” backslashes are escape characters inside `ffconcat`
/// quotes, so `C:\Users` would otherwise parse as `C:Users`.
///
/// A relative `file` entry is resolved by the demuxer against the **list's own
/// folder**, never against the process working directory. A bare output name
/// (`my video.mp4`, no folder) makes the work folder `.t9export`, so a list
/// holding `./.t9export/v0000.ts` was read back as
/// `.t9export/.t9export/v0000.ts` — the `video join failed (exit -2)` bug.
/// Every entry is therefore anchored to an absolute path.
fn absolute_flat(p: &Path) -> String {
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(p))
            .unwrap_or_else(|_| p.to_path_buf())
    };
    abs.to_string_lossy().replace('\\', "/")
}

pub fn concat_list_text(paths: &[PathBuf]) -> String {
    let mut out = String::from("ffconcat version 1.0\n");
    for p in paths {
        let flat = absolute_flat(p);
        out.push_str("file '");
        out.push_str(&flat.replace('\'', "'\\''"));
        out.push_str("'\n");
    }
    out
}

/// Rough output size: copied duration costs its share of the source, encoded
/// duration a little less because re-encoding compresses. A rescaled export
/// shrinks further, by the ratio of the two frame areas.
fn estimate_size(info: &MediaInfo, pieces: &[Piece], scale_factor: f64) -> u64 {
    if info.duration_secs <= 0.0 || info.size_bytes == 0 {
        return 0;
    }
    let per_second = info.size_bytes as f64 / info.duration_secs;
    let bytes: f64 = pieces
        .iter()
        .map(|p| {
            let share = per_second * p.duration_secs;
            match p.kind {
                PieceKind::Copy => share,
                PieceKind::Encode => share * 0.7 * scale_factor,
            }
        })
        .sum();
    bytes.round() as u64
}

/// One line of `ffmpeg -progress pipe:1`.
#[derive(Debug, PartialEq)]
pub enum ProgressLine {
    /// Seconds encoded so far.
    OutTime(f64),
    /// e.g. `2.5x`.
    Speed(f64),
    /// `continue` or `end`.
    Status(String),
}

/// Parse the `-progress` stream. `out_time` (a `HH:MM:SS.ffffff` string) is
/// preferred over `out_time_ms`, which FFmpeg reports in *microseconds* â€” a
/// long-standing quirk that would put a progress bar 1000Ã— ahead of reality.
pub fn parse_progress_line(line: &str) -> Option<ProgressLine> {
    let (key, value) = line.trim().split_once('=')?;
    let value = value.trim();
    match key {
        "out_time" => parse_hhmmss(value).map(ProgressLine::OutTime),
        "speed" => value
            .trim_end_matches('x')
            .parse::<f64>()
            .ok()
            .map(ProgressLine::Speed),
        "progress" => Some(ProgressLine::Status(value.to_string())),
        _ => None,
    }
}

/// `01:02:03.500000` â†’ seconds. `N/A` and friends return `None`.
fn parse_hhmmss(value: &str) -> Option<f64> {
    if value.eq_ignore_ascii_case("n/a") {
        return None;
    }
    let (time, frac) = value.split_once('.')?;
    let mut parts = time.split(':');
    let h: f64 = parts.next()?.parse().ok()?;
    let m: f64 = parts.next()?.parse().ok()?;
    let s: f64 = parts.next()?.parse().ok()?;
    // "500000" means 0.500000 s â€” scale by the digit count, not by guessing.
    let frac = if frac.is_empty() || !frac.chars().all(|c| c.is_ascii_digit()) {
        0.0
    } else {
        let digits: f64 = frac.parse().ok()?;
        digits / 10f64.powi(frac.len() as i32)
    };
    Some(h * 3600.0 + m * 60.0 + s + frac)
}

/// Which encoder family a source belongs to â€” pieces must stay in-family or
/// the concat demuxer cannot stitch them.
fn family_of(video_codec: &str) -> Option<&'static str> {
    match video_codec {
        "h264" => Some("h264"),
        "hevc" => Some("hevc"),
        _ => None,
    }
}

/// Pick a working encoder for a family: hardware first (QuickSync on the
/// target i3), CPU as the fallback for a piece the hardware rejects.
///
/// `-encoders` alone only lists what the *build* knows, so each candidate is
/// also asked to encode five synthetic frames â€” a build with h264_qsv on a box
/// with no iGPU must not be allowed to fail ten minutes into a render.
fn pick_encoder(family: &str) -> Result<(Option<String>, Option<String>), String> {
    let (hw, cpu) = match family {
        "hevc" => (vec!["hevc_qsv", "hevc_nvenc", "hevc_amf"], Some("libx265")),
        // AV1 hardware is rare (RTX 40 series / recent ARC). libsvtav1 is the
        // honest CPU fallback; if neither works we fail here, not mid-render.
        "av1" => (vec!["av1_nvenc", "av1_qsv"], Some("libsvtav1")),
        _ => (vec!["h264_qsv", "h264_nvenc", "h264_amf"], Some("libx264")),
    };

    let cpu_ok = cpu.filter(|c| ffmpeg_has_encoder(c) && ffmpeg_encoder_usable(c));
    let hw_ok = hw
        .into_iter()
        .find(|e| ffmpeg_has_encoder(e) && ffmpeg_encoder_usable(e));

    match (hw_ok, cpu_ok) {
        (Some(hw), cpu) => Ok((Some(hw.to_string()), cpu.map(str::to_string))),
        (None, Some(cpu)) => Ok((Some(cpu.to_string()), None)),
        (None, None) => Err(format!(
            "no usable {family} encoder â€” FFmpeg reports none of {} working",
            if family == "hevc" {
                "hevc_qsv/hevc_nvenc/hevc_amf/libx265"
            } else {
                "h264_qsv/h264_nvenc/h264_amf/libx264"
            }
        )),
    }
}

/// Audio handling, decided once for the whole export: a concat must not change
/// codec midway, and MP4 refuses some source audio codecs outright.
fn audio_copied(info: &MediaInfo, output: &Path, container: Option<&str>) -> (bool, Vec<String>) {
    if !info.has_audio {
        return (false, Vec::new());
    }
    let codec = info.audio_codec.as_deref().unwrap_or("");
    let ext = container
        .map(str::to_string)
        .or_else(|| {
            output
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_string)
        })
        .unwrap_or_default();
    let wants_mp4 = ext.eq_ignore_ascii_case("mp4") || ext.eq_ignore_ascii_case("mov");
    // What MP4 can hold natively; anything else (PCM, TrueHD, â€¦) goes to AAC
    // in every piece so the stream stays one codec end to end.
    let mp4_native = ["aac", "mp3", "opus", "ac3", "eac3", "alac"];
    if wants_mp4 && !mp4_native.contains(&codec) {
        (
            false,
            vec![format!(
                "source audio ({codec}) is not MP4-native â€” audio is encoded to AAC in every piece"
            )],
        )
    } else {
        (true, Vec::new())
    }
}

/// Build the full recipe. Pure with respect to the filesystem apart from the
/// encoder probes, which each run at most once per process.
pub fn build_plan(
    req: &ExportRequest,
    info: &MediaInfo,
    kfs: &[f64],
) -> Result<ExportPlan, String> {
    let mode = req.options.mode.as_str();
    if !matches!(mode, "hybrid" | "copy" | "encode") {
        return Err(format!("unknown export mode: {mode}"));
    }
    if req.output.trim().is_empty() {
        return Err("no output path chosen".to_string());
    }

    let duration = info.duration_secs;
    let segments: Vec<Segment> = req
        .segments
        .iter()
        .filter_map(|s| {
            let start = s.start.clamp(0.0, duration);
            let end = s.end.clamp(0.0, duration);
            (end - start > SNAP_EPS).then_some(Segment {
                start,
                end,
                gain: segment_gain(s.gain),
            })
        })
        .collect();
    if segments.is_empty() {
        return Err("nothing to export â€” no kept segments".to_string());
    }
    // A filter cannot ride on a stream copy: one touched clip re-encodes the
    // audio of the whole export (AAC), which is the honest trade for keeping
    // the loudness the preview promised.
    let any_gain = segments.iter().any(|s| (s.gain - 1.0).abs() > 1e-6);

    let mut warnings = Vec::new();
    let (mut tune, tune_warnings) = EncodeTune::from_options(&req.options);
    warnings.extend(tune_warnings);
    let container = req.options.container.as_deref().and_then(|c| {
        let lower = c.to_ascii_lowercase();
        if ["mp4", "mov", "mkv", "webm"].contains(&lower.as_str()) {
            Some(lower)
        } else {
            warnings.push(format!(
                "unknown container '{c}' - using the output extension"
            ));
            None
        }
    });
    // Light files (small and short) re-encode outright â€” no keyframe grid,
    // no family-mixing restriction, exact cut points. Heavy files use the
    // keyframe-cached hybrid path that stream-copies aligned cuts.
    let light = is_light(&info);
    let mut effective_mode = if light {
        "encode".to_string()
    } else {
        mode.to_string()
    };

    // Re-encoded pieces must share the source's codec family, or the concat
    // would have to stitch H.264 into VP9. Sources we cannot stay in-family
    // with are exported in full instead of silently mixing streams.
    // Light files are already forced to encode, so skip this check for them.
    if !light && effective_mode == "hybrid" {
        let video = info.video_codec.as_deref().unwrap_or("");
        if family_of(video).is_none() {
            effective_mode = "encode".to_string();
            warnings.push(format!(
                "source codec {video} cannot be mixed with re-encoded pieces â€” exporting the full timeline in one family"
            ));
        }
    }

    let keyframes = normalise_keyframes(kfs.to_vec(), duration);

    // A different frame size means every piece has to be re-encoded: a
    // stream-copied piece keeps the source's pixels, and the concat would then
    // be stitching two different sizes together. Upscaling is never done â€”
    // it costs a lot of time and buys nothing.
    let mut scale: Option<String> = None;
    let mut scale_factor = 1.0f64;
    // A sequence part is rendered onto a fixed canvas. The parts come from
    // different files, and the concat demuxer only accepts one frame size,
    // one codec and one audio layout - so a sequence never keeps the source
    // shape, even when it is already the right height.
    let canvas = req.options.canvas.map(|[w, h]| (even_dim(w), even_dim(h)));
    if let Some((cw, ch)) = canvas {
        scale = Some(canvas_filter(cw, ch));
        effective_mode = "encode".to_string();
        if let (Some(w), Some(h)) = (info.width, info.height) {
            if w > 0 && h > 0 {
                scale_factor = (cw as f64 * ch as f64) / (w as f64 * h as f64);
            }
        }
        warnings.push(format!(
            "sequence canvas {cw}x{ch}: every clip is letterboxed and re-encoded"
        ));
    } else if let Some(target) = target_resolution(&req.options.resolution) {
        let (w, h) = (info.width.unwrap_or(0), info.height.unwrap_or(0));
        if w > 0 && h > 0 {
            let short = w.min(h);
            if target < short {
                scale = Some(scale_filter(target, w, h));
                let was_copy = effective_mode == "copy";
                effective_mode = "encode".to_string();
                warnings.push(if was_copy {
                    format!(
                        "scaling to {target}p re-encodes every piece â€” a stream copy cannot be resized"
                    )
                } else {
                    format!("scaling to {target}p â€” every piece is re-encoded")
                });
                let (tw, th) = scaled_size(target, w, h);
                scale_factor = (tw as f64 * th as f64) / (w as f64 * h as f64);
            } else if target > short {
                warnings.push(format!(
                    "the source is only {short}p â€” {target}p would only upscale it, so the export keeps the source size"
                ));
            }
        }
    }

    // Both a frame-rate change and a codec change need a filter/encoder; a
    // stream copy can do neither, so they force a full encode with a warning.
    if tune.fps.is_some() && effective_mode != "encode" {
        warnings.push(
            "frame rate conversion re-encodes every piece - a stream copy cannot change fps"
                .to_string(),
        );
        effective_mode = "encode".to_string();
    }

    let mut forced_family: Option<&str> = None;
    match req.options.codec.as_deref().map(|c| c.to_ascii_lowercase()) {
        Some(c) if c == "h264" => forced_family = Some("h264"),
        Some(c) if c == "h265" || c == "hevc" => forced_family = Some("hevc"),
        Some(c) if c == "av1" => forced_family = Some("av1"),
        Some(other) => warnings.push(format!(
            "unknown codec '{other}' - keeping the source family"
        )),
        None => {}
    }
    if let Some(family) = forced_family {
        let source_family = family_of(info.video_codec.as_deref().unwrap_or(""));
        if source_family != Some(family) && effective_mode != "encode" {
            warnings.push(format!(
                "codec {family} cannot be mixed with stream-copied pieces - every piece is re-encoded"
            ));
            effective_mode = "encode".to_string();
        }
    }

    let mut outcome = plan_pieces(
        &segments,
        &keyframes,
        &req.options.options_copy(&effective_mode),
    );

    // Every piece is rounded to whole frames. A sequence is rendered onto a
    // 30 fps canvas, so its own grid is not the source's â€” the single-source
    // pipeline is the only place the source frame rate is the authority.
    if canvas.is_none() {
        snap_pieces_to_frames(
            &mut outcome.pieces,
            tune.fps.unwrap_or(info.fps.unwrap_or(0.0)),
            duration,
        );
    }

    if outcome.pieces.is_empty() {
        return Err(
            "nothing to export â€” every segment is shorter than one GOP in copy mode".to_string(),
        );
    }

    let needs_encode = outcome.pieces.iter().any(|p| p.kind == PieceKind::Encode);
    let mut encoder = None;
    if needs_encode {
        // Stay in the source's codec family when it has one; otherwise the
        // whole timeline is rendered as h264 for compatibility.
        // A sequence is always h264: the parts are joined with a stream copy,
        // and a still clip is h264 no matter what the source was.
        let family = if req.options.canvas.is_some() {
            "h264"
        } else {
            forced_family
                .or_else(|| family_of(info.video_codec.as_deref().unwrap_or("")))
                .unwrap_or("h264")
        };
        let (primary, fallback) = pick_encoder(family)?;
        let primary_is_hardware = primary
            .as_deref()
            .is_some_and(|e| ["qsv", "nvenc", "amf"].iter().any(|tag| e.contains(tag)));
        if !primary_is_hardware {
            warnings.push(
                "no hardware encoder usable on this machine â€” micro-encodes run on the CPU"
                    .to_string(),
            );
        } else if fallback.is_none() {
            warnings.push(format!(
                "no CPU fallback for {} â€” if the hardware rejects a piece the export stops",
                primary.clone().unwrap_or_default()
            ));
        }
        encoder = primary;
    }

    if effective_mode == "copy" {
        if outcome.dropped_segments > 0 {
            warnings.push(format!(
                "{} segment(s) shorter than a GOP were dropped â€” use hybrid mode to keep them",
                outcome.dropped_segments
            ));
        }
        if outcome.max_snap_secs > 0.001 {
            warnings.push(format!(
                "cut points moved up to {:.2}s to land on a keyframe (stream copy, zero quality loss)",
                outcome.max_snap_secs
            ));
        }
    }

    // A sequence canvas forces AAC: a stream copy would mix 44.1 kHz packets
    // from one clip with 48 kHz packets from the next.
    let (mut audio_copy, audio_warnings) = if canvas.is_some() {
        (false, Vec::new())
    } else {
        audio_copied(
            info,
            Path::new(&req.output),
            req.options.container.as_deref(),
        )
    };
    warnings.extend(audio_warnings);
    if any_gain && canvas.is_none() {
        audio_copy = false;
        if info.has_audio {
            warnings.push(
                "clip volume is applied â€” audio is re-encoded to AAC so the loudness matches the preview"
                    .to_string(),
            );
        }
    }

    // The single-source pipeline builds the whole audio track in one pass, so
    // "copied audio" is no longer on the table there â€” and that is the fix, not
    // a loss: one AAC encode per piece leaves ~2112 priming samples of silence
    // (~48 ms) at *every* join, and a concat keeps them in the middle.
    if canvas.is_none() {
        audio_copy = false;
    }

    // Two passes over 30 one-second micro-encodes costs twice the CPU for no
    // quality gain. Honour it only when the whole render is one encode pass.
    let single_encode = outcome.pieces.len() == 1 && outcome.pieces[0].kind == PieceKind::Encode;
    if tune.two_pass && !single_encode {
        warnings.push("two-pass needs one whole encode pass — running single pass".to_string());
        tune.two_pass = false;
    }

    let output_duration_secs = outcome.pieces.iter().map(|p| p.duration_secs).sum();

    Ok(ExportPlan {
        source: req.source.clone(),
        output: req.output.clone(),
        mode: effective_mode,
        duration_secs: duration,
        output_duration_secs,
        segments,
        copy_pieces: outcome
            .pieces
            .iter()
            .filter(|p| p.kind == PieceKind::Copy)
            .count(),
        encode_pieces: outcome
            .pieces
            .iter()
            .filter(|p| p.kind == PieceKind::Encode)
            .count(),
        encoder,
        keyframe_count: keyframes.len(),
        audio_copied: audio_copy,
        estimated_size_bytes: match req.options.video_bitrate_kbps {
            Some(kbps) if kbps > 0 => {
                ((kbps as f64 * 1000.0 / 8.0) * output_duration_secs).round() as u64
            }
            _ => estimate_size(info, &outcome.pieces, scale_factor),
        },
        quality: req.options.quality.clone(),
        resolution: req.options.resolution.clone(),
        scale,
        canvas: canvas.map(|(w, h)| [w, h]),
        tune,
        container,
        include_audio: req.options.include_audio,
        warnings,
        pieces: outcome.pieces,
    })
}

impl ExportOptions {
    /// Same options, re-pointed at the mode the planner actually settled on.
    fn options_copy(&self, mode: &str) -> ExportOptions {
        ExportOptions {
            mode: mode.to_string(),
            align_tolerance_ms: self.align_tolerance_ms,
            quality: self.quality.clone(),
            format: self.format.clone(),
            resolution: self.resolution.clone(),
            canvas: self.canvas,
            bitrate_kbps: self.bitrate_kbps,
            sample_rate: self.sample_rate,
            channels: self.channels,
            normalize: self.normalize,
            apply_cuts: self.apply_cuts,
            title: self.title.clone(),
            preset: self.preset.clone(),
            fps: self.fps,
            codec: self.codec.clone(),
            container: self.container.clone(),
            include_audio: self.include_audio,
            crf: self.crf,
            video_bitrate_kbps: self.video_bitrate_kbps,
            two_pass: self.two_pass,
        }
    }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ FFmpeg commands â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/// The nominal frame size a resolution name asks for.
///
/// `480p` Â· `720p` Â· `1080p` Â· `4k` â†’ the **short** side of the frame, in
/// pixels. `source` â€” and anything unknown â€” asks for no rescale at all.
pub fn target_resolution(resolution: &str) -> Option<u32> {
    match resolution {
        "480p" => Some(480),
        "720p" => Some(720),
        "1080p" => Some(1080),
        "4k" => Some(2160),
        _ => None,
    }
}

/// The scale filter that turns a source frame into the target one.
///
/// A landscape source is scaled by its height (`scale=-2:720`), a portrait one
/// by its width (`scale=720:-2`) â€” "720p" means the *short* side is 720, which
/// is what every phone recording and every phone screen expects.
pub fn scale_filter(target: u32, width: u32, height: u32) -> String {
    if width >= height {
        format!("scale=-2:{target}:flags=lanczos")
    } else {
        format!("scale={target}:-2:flags=lanczos")
    }
}

/// Round a requested canvas dimension to an even number (H.264 chroma needs it).
pub fn even_dim(v: u32) -> u32 {
    (v.max(2) / 2) * 2
}

/// The scale filter a **sequence canvas** uses: letterbox to exactly `w`Ã—`h`,
/// square pixels, 30 fps, 8-bit 4:2:0. This is the same shape `still_clip`
/// produces, so a still and a video part can be joined with a stream copy.
pub fn canvas_filter(w: u32, h: u32) -> String {
    format!(
        "scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p"
    )
}

/// The frame the scale filter produces, for the size estimate.
pub fn scaled_size(target: u32, width: u32, height: u32) -> (u32, u32) {
    let even = |v: f64| -> u32 {
        let r = v.round().max(2.0) as u32;
        if r % 2 == 0 { r } else { r + 1 }
    };
    if width >= height {
        (
            even(width as f64 * target as f64 / height.max(1) as f64),
            target,
        )
    } else {
        (
            target,
            even(height as f64 * target as f64 / width.max(1) as f64),
        )
    }
}

/// `ffmpeg` wants six-decimal timestamps; anything finer is noise, anything
/// coarser risks moving a cut.
pub fn time_arg(t: f64) -> String {
    format!("{t:.6}")
}

/// Arguments for one piece. `seek_start` is where the child begins reading;
/// `-t` limits how much of the source becomes this piece.
fn piece_args(
    source: &Path,
    piece: &Piece,
    out_file: &Path,
    has_audio: bool,
    audio_copied: bool,
    gain: f64,
    pix_fmt: Option<&str>,
    encoder: Option<&str>,
    quality: &str,
    scale: Option<&str>,
    canvas: Option<(u32, u32)>,
    tune: &EncodeTune,
) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-nostdin".into(),
        "-y".into(),
        "-loglevel".into(),
        "error".into(),
    ];

    match piece.kind {
        PieceKind::Copy => {
            // A copy starts at the keyframe the plan chose; the epsilon keeps a
            // downward-rounded timestamp from seeking a whole GOP too early.
            args.push("-ss".into());
            args.push(time_arg(piece.start + COPY_SEEK_EPS));
        }
        PieceKind::Encode => {
            // Accurate input seek: FFmpeg decodes from the previous keyframe
            // (references intact) and discards up to `start`, so the first
            // encoded frame really is `start` â€” an IDR, exactly where the copy
            // piece next door expects to take over.
            args.push("-ss".into());
            args.push(time_arg(piece.start));
        }
    }
    args.push("-i".into());
    args.push(source.to_string_lossy().into_owned());

    // A part rendered for a sequence always carries an audio track: the concat
    // demuxer needs the same streams in every file, so a silent clip gets a
    // silent stereo track instead of no track at all.
    if canvas.is_some() && !has_audio {
        args.push("-f".into());
        args.push("lavfi".into());
        args.push("-i".into());
        args.push("anullsrc=channel_layout=stereo:sample_rate=48000".into());
    }

    args.push("-t".into());
    args.push(time_arg(piece.duration_secs));
    args.push("-map".into());
    args.push("0:v:0".into());
    if has_audio {
        args.push("-map".into());
        args.push("0:a:0".into());
    } else if canvas.is_some() {
        args.push("-map".into());
        args.push("1:a:0".into());
    }

    match piece.kind {
        PieceKind::Copy => {
            args.push("-c:v".into());
            args.push("copy".into());
        }
        PieceKind::Encode => {
            let enc = encoder.unwrap_or("libx264");
            args.push("-c:v".into());
            args.push(enc.to_string());
            args.extend(encoder_args(enc, quality, tune));
            if let Some(fmt) = pix_fmt {
                args.push("-pix_fmt".into());
                args.push(fmt.to_string());
            }
            // A sequence canvas already carries `fps=30` in its own filter.
            let mut filters: Vec<String> = Vec::new();
            if let Some(fps) = tune.fps.filter(|_| canvas.is_none()) {
                filters.push(format!("fps={fps}"));
            }
            if let Some(filter) = scale {
                filters.push(filter.to_string());
            }
            if !filters.is_empty() {
                args.push("-vf".into());
                args.push(filters.join(","));
            }
            // A rescaled export needs every piece at the new size â€” a stream
            // copy cannot be resized, so the planner never mixes the two.
        }
    }

    // Audio treatment is global â€” every piece must carry the same codec or the
    // concat demuxer would have to stitch AAC into PCM.
    if has_audio || canvas.is_some() {
        args.push("-c:a".into());
        if audio_copied {
            args.push("copy".into());
        } else {
            args.push("aac".into());
            args.push("-b:a".into());
            args.push("192k".into());
            if canvas.is_some() {
                // One sample rate and one channel layout for the whole
                // sequence, or a 44.1 kHz clip would play at the wrong pitch
                // after a 48 kHz one.
                args.push("-ar".into());
                args.push("48000".into());
                args.push("-ac".into());
                args.push("2".into());
            }
            // The clip's loudness. `0` is a mute, `1` is untouched and adds no
            // filter at all, so an export nobody touched stays bit-exact.
            if (gain - 1.0).abs() > 1e-6 {
                args.push("-af".into());
                args.push(format!("volume={gain:.6}"));
            }
        }
    }

    // Pieces always start at zero so the concat can stack them head to tail.
    args.push("-avoid_negative_ts".into());
    args.push("make_zero".into());

    args.push(out_file.to_string_lossy().into_owned());
    args
}

/// Per-encoder quality settings, driven by the user's quality preset.
///
/// `original` is near-lossless (visually indistinguishable), `high` is the
/// default, `balanced` trades a little fidelity for a smaller file, and
/// `small` optimises hard for size. Micro-encodes are 1â€“2 s long, so even the
/// generous presets cost little CPU â€” the boundary fidelity is what matters.
fn encoder_args(encoder: &str, quality: &str, tune: &EncodeTune) -> Vec<String> {
    // CRF ladder per preset, indexed by the tables below. Lower = better
    // quality / bigger file. A user-set CRF overrides the ladder.
    let crf = tune.crf.unwrap_or(match quality {
        "original" => 14,
        "balanced" => 23,
        "small" => 28,
        _ => 18, // "high" and anything unknown
    }) as i32;
    let mut v: Vec<String> = Vec::new();
    let add = |v: &mut Vec<String>, k: &str, val: &str| {
        v.push(k.to_string());
        v.push(val.to_string());
    };

    // Bitrate-based rate control wins when both knobs were set. A bounded VBR
    // keeps "-b:v" a *target* instead of an unlimited bitrate.
    if let Some(kbps) = tune.video_bitrate_kbps {
        if kbps > 0 {
            add(&mut v, "-b:v", &format!("{kbps}k"));
            add(&mut v, "-maxrate", &format!("{kbps}k"));
            add(&mut v, "-bufsize", &format!("{}k", kbps.saturating_mul(2)));
        }
        return v;
    }

    match encoder {
        "libx264" => add(&mut v, "-crf", &crf.to_string()),
        "libx265" => add(&mut v, "-crf", &(crf + 3).min(51).to_string()),
        "h264_qsv" | "hevc_qsv" => {
            add(&mut v, "-preset", "medium");
            add(&mut v, "-global_quality", &(crf + 4).min(51).to_string());
        }
        "h264_nvenc" | "hevc_nvenc" => {
            add(&mut v, "-preset", "p4");
            add(&mut v, "-rc", "vbr");
            add(&mut v, "-cq", &(crf + 5).min(51).to_string());
        }
        "h264_amf" | "hevc_amf" => {
            add(&mut v, "-usage", "transcoding");
            add(&mut v, "-quality", "quality");
        }
        // `svt-av1` has no CRF flag; `-crf` is accepted as an alias on some
        // builds but not all. Keep the default and warn in the planner.
        _ => {}
    }
    v
}

/// The concat demuxer invocation: reads the list, copies everything, reports
/// progress on stdout.
fn concat_args(list: &Path, has_audio: bool, output: &Path) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-nostdin".into(),
        "-y".into(),
        "-loglevel".into(),
        "error".into(),
        "-f".into(),
        "concat".into(),
        "-safe".into(),
        "0".into(),
        "-i".into(),
        list.to_string_lossy().into_owned(),
        "-map".into(),
        "0:v:0".into(),
    ];
    if has_audio {
        args.push("-map".into());
        args.push("0:a:0".into());
    }
    args.push("-c".into());
    args.push("copy".into());
    args.push("-avoid_negative_ts".into());
    args.push("make_zero".into());
    args.push("-progress".into());
    args.push("pipe:1".into());
    args.push("-nostats".into());
    args.push(output.to_string_lossy().into_owned());
    args
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ the single-source pipeline (v2) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Pieces used to be cut *with* their audio and stitched by the concat demuxer.
// That shape cannot hold a timeline together:
//
//   Â· every piece carried its own AAC encode, and every AAC encode starts with
//     ~2112 priming samples (~48 ms) of silence that a copy keeps mid-stream;
//   Â· a piece whose length was not whole frames made the container's duration
//     audio-driven, so the demuxer stacked the next piece at the *audio* length
//     and left holes in the video's timestamp grid â€” the 47 gaps, the 50.9 fps
//     average and the freezes all came from there.
//
// So v2 splits the job: video pieces are written on their own, as MPEG-TS (a
// 90 kHz timebase holds 1500 ticks per frame at 60 fps *exactly*, where
// Matroska's 1/1000 does not), the whole audio track is built in a single
// filter-graph pass, and the two are muxed at the very end with a stream copy.

/// The flags every child FFmpeg in this pipeline carries.
fn base_args() -> Vec<String> {
    vec![
        "-hide_banner".into(),
        "-nostdin".into(),
        "-y".into(),
        "-loglevel".into(),
        "error".into(),
    ]
}

/// Arguments for one **video-only** piece, written straight as MPEG-TS.
fn piece_video_args(
    source: &Path,
    piece: &Piece,
    out_file: &Path,
    encoder: Option<&str>,
    quality: &str,
    scale: Option<&str>,
    pix_fmt: Option<&str>,
    tune: &EncodeTune,
) -> Vec<String> {
    let mut args = base_args();
    let length = piece.duration_secs;

    match piece.kind {
        PieceKind::Copy => {
            // Copy starts at the keyframe the plan chose; the epsilon keeps a
            // rounded-down timestamp from seeking a whole GOP too early. A piece
            // that starts at zero is not nudged: `-ss` past frame 0 would drop
            // that frame from the copy.
            let seek = if piece.start > 0.0 {
                piece.start + COPY_SEEK_EPS
            } else {
                0.0
            };
            args.push("-ss".into());
            args.push(time_arg(seek));
            args.push("-i".into());
            args.push(source.to_string_lossy().into_owned());
            args.push("-t".into());
            args.push(time_arg(length));
            args.push("-map".into());
            args.push("0:v:0".into());
            args.push("-c:v".into());
            args.push("copy".into());
            args.push("-avoid_negative_ts".into());
            args.push("make_zero".into());
        }
        PieceKind::Encode => {
            // Decode from the keyframe *before* the cut and trim the extra head
            // away. Input seek lands on a keyframe either way, so seeking to the
            // cut itself would leave the first encoded frame late by up to a
            // GOP â€” the "cut lands ~0.03 s off" bug.
            let roll = piece.roll.unwrap_or(piece.start);
            let seek = roll.min(piece.start);
            let head = (piece.start - seek).max(0.0);
            let mut chain = format!(
                "trim=start={}:end={},setpts=PTS-STARTPTS",
                time_arg(head),
                time_arg(head + length)
            );
            if let Some(filter) = scale {
                chain.push(',');
                chain.push_str(filter);
            }
            if let Some(fps) = tune.fps {
                chain.push_str(&format!(",fps={fps}"));
            }

            args.push("-ss".into());
            args.push(time_arg(seek));
            args.push("-i".into());
            args.push(source.to_string_lossy().into_owned());
            args.push("-filter_complex".into());
            args.push(format!("[0:v]{chain}[v]"));
            args.push("-map".into());
            args.push("[v]".into());

            let enc = encoder.unwrap_or("libx264");
            args.push("-c:v".into());
            args.push(enc.to_string());
            args.extend(encoder_args(enc, quality, tune));
            if let Some(fmt) = pix_fmt {
                args.push("-pix_fmt".into());
                args.push(fmt.to_string());
            }
            args.push("-t".into());
            args.push(time_arg(length));
        }
    }

    // Audio never travels with a piece: it is one pass at the end.
    args.push("-an".into());
    args.push(out_file.to_string_lossy().into_owned());
    args
}

/// Join the video-only pieces. No `-avoid_negative_ts` here: every piece
/// already starts at zero, and forcing it on a concat can shift the head open.
fn concat_video_args(list: &Path, output: &Path) -> Vec<String> {
    let mut args = base_args();
    args.push("-f".into());
    args.push("concat".into());
    args.push("-safe".into());
    args.push("0".into());
    args.push("-i".into());
    args.push(list.to_string_lossy().into_owned());
    args.push("-map".into());
    args.push("0:v:0".into());
    args.push("-c".into());
    args.push("copy".into());
    args.push("-progress".into());
    args.push("pipe:1".into());
    args.push("-nostats".into());
    args.push(output.to_string_lossy().into_owned());
    args
}

/// The whole audio track in one graph: one `asplit` branch per piece, each
/// trimmed to *exactly* the video piece's length, re-zeroed, level-adjusted,
/// then `concat`-ed back together and encoded to AAC once.
///
/// One encode means one set of priming samples, at the head of the track, where
/// a player hides them â€” instead of ~48 ms of silence at every join.
pub fn audio_filter_chain(pieces: &[Piece], gains: &[f64]) -> Option<String> {
    let n = pieces.len();
    if n == 0 {
        return None;
    }
    let mut chain = format!("[0:a]asplit={n}");
    for i in 0..n {
        chain.push_str(&format!("[a{i}]"));
    }
    for (i, piece) in pieces.iter().enumerate() {
        let gain = gains.get(i).copied().unwrap_or(1.0);
        chain.push_str(&format!(
            ";[a{i}]atrim=start={}:end={},asetpts=PTS-STARTPTS",
            time_arg(piece.start),
            time_arg(piece.start + piece.duration_secs)
        ));
        // A gain of 1 adds no filter at all: an export nobody touched keeps its
        // samples untouched.
        if (gain - 1.0).abs() > 1e-6 {
            chain.push_str(&format!(",volume={gain:.6}"));
        }
        chain.push_str(&format!("[t{i}]"));
    }
    // The concat clause is a filter of its own: without this `;` it is glued to
    // the last trim chain and ffmpeg rejects the whole graph with "Trailing
    // garbage after a filter".
    chain.push(';');
    for i in 0..n {
        chain.push_str(&format!("[t{i}]"));
    }
    chain.push_str(&format!("concat=n={n}:v=0:a=1[a]"));
    Some(chain)
}

/// Encode the single audio track.
fn audio_args(source: &Path, filter: &str, output: &Path) -> Vec<String> {
    let mut args = base_args();
    args.push("-i".into());
    args.push(source.to_string_lossy().into_owned());
    args.push("-filter_complex".into());
    args.push(filter.to_string());
    args.push("-map".into());
    args.push("[a]".into());
    args.push("-c:a".into());
    args.push("aac".into());
    args.push("-b:a".into());
    args.push("192k".into());
    args.push("-progress".into());
    args.push("pipe:1".into());
    args.push("-nostats".into());
    args.push(output.to_string_lossy().into_owned());
    args
}

/// Mux the finished tracks. A stream copy: nothing is re-encoded a second time.
fn mux_args(
    video: &Path,
    audio: Option<&Path>,
    output: &Path,
    container: Option<&str>,
) -> Vec<String> {
    let mut args = base_args();
    args.push("-i".into());
    args.push(video.to_string_lossy().into_owned());
    if let Some(audio) = audio {
        args.push("-i".into());
        args.push(audio.to_string_lossy().into_owned());
    }
    args.push("-map".into());
    args.push("0:v:0".into());
    if audio.is_some() {
        args.push("-map".into());
        args.push("1:a:0".into());
    }
    args.push("-c".into());
    args.push("copy".into());
    let ext = container
        .map(str::to_string)
        .or_else(|| {
            output
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_string)
        })
        .unwrap_or_default();
    let mp4 = ext.eq_ignore_ascii_case("mp4") || ext.eq_ignore_ascii_case("mov");
    if mp4 {
        // The index goes to the head, so playback starts without reading the
        // whole file first.
        args.push("-movflags".into());
        args.push("+faststart".into());
    }
    args.push("-progress".into());
    args.push("pipe:1".into());
    args.push("-nostats".into());
    args.push(output.to_string_lossy().into_owned());
    args
}

/// Progress share of each v2 stage. Cutting dominates because that is where
/// the decode/encode time goes; the concat and the mux are disk-bound copies
/// and the audio pass is a single fast filter run.
const V2_CUT: f64 = 75.0;
const V2_CONCAT: f64 = 10.0;
const V2_AUDIO: f64 = 10.0;
const V2_MUX: f64 = 5.0;

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ the run â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

fn emit(app: &tauri::AppHandle, progress: ExportProgress) {
    let _ = app.emit(EXPORT_EVENT, progress);
}

fn cancelled(cancel: &AtomicBool) -> bool {
    cancel.load(Ordering::Relaxed)
}

/// Open the SQLite side of the export: the transcript DB doubles as the
/// keyframe cache home. Failure degrades to "rescan the source every time",
/// never to a dead export, so the warning travels back to the panel instead.
pub fn open_cache_db(db_path: Option<&str>) -> (Option<rusqlite::Connection>, Option<String>) {
    let Some(path) = db_path else {
        return (None, None);
    };
    match transcript::open_db(Path::new(path)) {
        Ok(conn) => match keyframes::init_cache_schema(&conn) {
            Ok(()) => (Some(conn), None),
            Err(e) => (None, Some(format!("keyframe cache disabled: {e}"))),
        },
        Err(e) => (None, Some(format!("keyframe cache disabled: {e}"))),
    }
}

/// Everything `plan_export` needs: probe â†’ keyframe map (cached) â†’ recipe.
/// Also the first half of a real run, so the preview cannot drift from what
/// the render will do.
pub fn prepare(
    req: &ExportRequest,
    cancel: Option<Arc<AtomicBool>>,
    on_scan: Option<&dyn Fn(&str)>,
) -> Result<(MediaInfo, ExportPlan, Vec<String>), String> {
    let source = PathBuf::from(&req.source);
    if !source.exists() {
        return Err(format!("source not found: {}", req.source));
    }
    // Probe first: a broken file must fail in milliseconds, not after a
    // full-length keyframe scan. Probe result is SQLite-cached on import.
    let info = MediaInfo::probe(&source)?;
    let (db, db_warning) = open_cache_db(req.db_path.as_deref());

    // Light files (small and short) are fast enough to re-encode outright â€”
    // skip the full-file keyframe scan entirely. Heavy files pay the scan once
    // (SQLite-cached) and stream-copy aligned cuts.
    let light = is_light(&info);
    let kfs = if light {
        Vec::new()
    } else {
        keyframes::keyframes_for(&source, db.as_ref(), cancel)?
    };
    if let Some(msg) = on_scan {
        let scan_msg = if light {
            "light file â€” skipping keyframe scan".to_string()
        } else {
            format!("{} keyframes", kfs.len())
        };
        msg(&scan_msg);
    }

    let plan = build_plan(req, &info, &kfs)?;
    let mut warnings: Vec<String> = Vec::new();
    if let Some(w) = db_warning {
        warnings.push(w);
    }
    warnings.extend(plan.warnings.iter().cloned());
    Ok((info, plan, warnings))
}

/// Plan, cut, concat, verify, clean up. Runs on a blocking thread (see the
/// `start_export` command) so the WebView stays responsive.
pub fn run_export(
    app: tauri::AppHandle,
    cancel: Arc<AtomicBool>,
    req: ExportRequest,
) -> Result<ExportResult, String> {
    let source = PathBuf::from(&req.source);
    if !source.exists() {
        return Err(format!("source not found: {}", req.source));
    }
    // A bare file name (`my video.mp4`, no folder) would otherwise land in
    // whatever folder the app happened to start in - the install directory -
    // and every intermediate path would be relative. Anchor it to Downloads so
    // the user finds the file where every other export went.
    let mut output = PathBuf::from(&req.output);
    if output.parent().is_none_or(|p| p.as_os_str().is_empty()) {
        if let Ok(dir) = app.path().download_dir() {
            output = dir.join(output);
        }
    }
    if output.as_path() == source.as_path() {
        return Err("output path must differ from the source".to_string());
    }
    if output.extension().is_none() {
        return Err("output path needs a file extension (.mp4 or .mkv)".to_string());
    }
    if let Some(parent) = output.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("could not create output folder {}: {e}", parent.display()))?;
    }
    if req.segments.is_empty() {
        return Err("nothing to export â€” no kept segments".to_string());
    }

    // 1 â”€â”€ probe â†’ keyframe map (SQLite-cached across runs) â†’ recipe.
    emit(
        &app,
        ExportProgress {
            stage: "scan".into(),
            piece_index: 0,
            piece_count: 0,
            percent: 0.0,
            message: "scanning keyframesâ€¦".into(),
        },
    );
    let scan_app = app.clone();
    let on_scan = move |msg: &str| {
        emit(
            &scan_app,
            ExportProgress {
                stage: "scan".into(),
                piece_index: 0,
                piece_count: 0,
                percent: 0.0,
                message: msg.to_string(),
            },
        );
    };
    let (info, plan, mut warnings) = prepare(&req, Some(Arc::clone(&cancel)), Some(&on_scan))?;
    if cancelled(&cancel) {
        return Err("export cancelled".to_string());
    }

    // 2 â”€â”€ cut every piece into a work folder beside the destination, then
    // stitch them with the concat demuxer.
    let work = output
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .join(".t9export");
    if let Err(e) = reset_work_dir(&work) {
        return Err(format!(
            "could not prepare work folder {}: {e}",
            work.display()
        ));
    }

    // Video pieces can only be written as MPEG-TS while every piece is
    // H.264/HEVC: a source the planner re-encodes whole is always H.264 by the
    // time it leaves the encoder, so only a stream copy of another codec keeps
    // the older per-piece pipeline.
    let ts_ok = family_of(info.video_codec.as_deref().unwrap_or("")).is_some()
        || plan.pieces.iter().all(|p| p.kind == PieceKind::Encode);
    let result = if plan.canvas.is_none() && ts_ok {
        cut_and_stitch(
            &app,
            &cancel,
            &source,
            &plan,
            &info,
            &work,
            &output,
            &mut warnings,
        )
    } else {
        cut_and_concat(
            &app,
            &cancel,
            &source,
            &plan,
            &info,
            &work,
            &output,
            &mut warnings,
        )
    };

    if let Err(e) = result {
        // Never leave gigabytes of intermediates behind, whatever happened.
        let _ = std::fs::remove_dir_all(&work);
        if cancelled(&cancel) || e == "export cancelled" {
            return Err("export cancelled".to_string());
        }
        return Err(e);
    }

    if let Err(e) = std::fs::remove_dir_all(&work) {
        warnings.push(format!("could not remove work folder: {e}"));
    }

    // 3 â”€â”€ verify: the output must be probe-able and roughly the duration the
    // planner promised.
    let out_info = MediaInfo::probe(&output)
        .map_err(|e| format!("export finished but the output could not be probed: {e}"))?;
    let expected = plan.output_duration_secs;
    if (out_info.duration_secs - expected).abs() > expected.max(1.0) * 0.05 + 1.0 {
        warnings.push(format!(
            "output duration {:.2}s differs from the planned {:.2}s â€” check the cut points",
            out_info.duration_secs, expected
        ));
    }

    emit(
        &app,
        ExportProgress {
            stage: "done".into(),
            piece_index: plan.pieces.len(),
            piece_count: plan.pieces.len(),
            percent: 100.0,
            message: "done".into(),
        },
    );

    Ok(ExportResult {
        output: output.to_string_lossy().into_owned(),
        duration_secs: out_info.duration_secs,
        size_bytes: out_info.size_bytes,
        piece_count: plan.pieces.len(),
        encoder: plan.encoder.clone(),
        warnings,
    })
}

/// Empty-or-create the per-run folder that holds the intermediate pieces.
fn reset_work_dir(work: &Path) -> std::io::Result<()> {
    if work.exists() {
        std::fs::remove_dir_all(work)?;
    }
    std::fs::create_dir_all(work)
}

/// Phase 2 and 3: cut every piece, then stitch them.
#[allow(clippy::too_many_arguments)]
fn cut_and_concat(
    app: &tauri::AppHandle,
    cancel: &Arc<AtomicBool>,
    source: &Path,
    plan: &ExportPlan,
    info: &MediaInfo,
    work: &Path,
    output: &Path,
    warnings: &mut Vec<String>,
) -> Result<(), String> {
    let total_dur: f64 = plan.pieces.iter().map(|p| p.duration_secs).sum();
    let total_dur = if total_dur > 0.0 { total_dur } else { 1.0 };
    let piece_count = plan.pieces.len();
    let has_audio = info.has_audio && plan.include_audio;
    let mut done_dur = 0.0f64;
    let mut used_encoder = plan.encoder.clone();

    for piece in &plan.pieces {
        if cancelled(cancel) {
            return Err("export cancelled".to_string());
        }
        let file = work.join(format!("piece_{:04}.mkv", piece.index));
        let base = WEIGHT_CUT * done_dur / total_dur;

        emit(
            app,
            ExportProgress {
                stage: "cut".into(),
                piece_index: piece.index + 1,
                piece_count,
                percent: base,
                message: match piece.kind {
                    PieceKind::Copy => format!("copying {}s", round2(piece.duration_secs)),
                    PieceKind::Encode => format!("encoding {}s", round2(piece.duration_secs)),
                },
            },
        );

        let encoder_for_piece = used_encoder.clone();
        let mut out = run_piece(
            app,
            cancel,
            piece,
            &file,
            source,
            info,
            plan,
            encoder_for_piece.as_deref(),
            base,
            total_dur,
        )?;

        // A hardware encoder can still refuse a real GOP even after passing the
        // synthetic probe (driver quirk, 10-bit source on an 8-bit chip). Fall
        // back to the CPU encoder for the rest of the run instead of failing a
        // render that is already minutes in.
        if !out.success() && piece.kind == PieceKind::Encode {
            let fallback = plan_fallback(plan);
            if let Some(fb) = fallback {
                warnings.push(format!(
                    "{} failed on piece {} ({}); falling back to {fb} for the rest of the export",
                    used_encoder.clone().unwrap_or_default(),
                    piece.index + 1,
                    out.stderr_tail
                        .lines()
                        .next()
                        .unwrap_or("unknown error")
                        .trim()
                ));
                used_encoder = Some(fb.clone());
                emit(
                    app,
                    ExportProgress {
                        stage: "cut".into(),
                        piece_index: piece.index + 1,
                        piece_count,
                        percent: base,
                        message: format!("retrying with {fb}â€¦"),
                    },
                );
                out = run_piece(
                    app,
                    cancel,
                    piece,
                    &file,
                    source,
                    info,
                    plan,
                    Some(&fb),
                    base,
                    total_dur,
                )?;
            }
        }

        if out.cancelled || cancelled(cancel) {
            return Err("export cancelled".to_string());
        }
        if !out.success() {
            return Err(format!(
                "piece {}/{} failed (exit {}): {}",
                piece.index + 1,
                piece_count,
                out.status,
                out.stderr_tail.trim()
            ));
        }
        // FFmpeg writes a 0-byte file and still exits 0 when the trim window
        // holds no frames; a concat then dies with a cryptic "Impossible to
        // open". Name the cut that produced nothing instead.
        let bytes = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
        if bytes == 0 {
            return Err(format!(
                "piece {}/{} produced no frames ({:.3}s at {:.3}s) - there is no picture at that cut",
                piece.index + 1,
                piece_count,
                piece.duration_secs,
                piece.start
            ));
        }
        done_dur += piece.duration_secs;
    }

    if cancelled(cancel) {
        return Err("export cancelled".to_string());
    }

    // â”€â”€ concat â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    let paths: Vec<PathBuf> = (0..piece_count)
        .map(|i| work.join(format!("piece_{i:04}.mkv")))
        .collect();
    let list = work.join("list.txt");
    std::fs::write(&list, concat_list_text(&paths))
        .map_err(|e| format!("could not write concat list: {e}"))?;

    emit(
        app,
        ExportProgress {
            stage: "concat".into(),
            piece_index: piece_count,
            piece_count,
            percent: WEIGHT_CUT,
            message: "stitching piecesâ€¦".into(),
        },
    );

    let args = concat_args(&list, has_audio, output);
    let mut last = 0.0f64;
    let out = run_streaming("ffmpeg", &args, Some(Arc::clone(cancel)), |line| {
        if let Some(ProgressLine::OutTime(t)) = parse_progress_line(line) {
            last = t;
        }
        if last > 0.0 {
            let local = ((last / total_dur) * 100.0).clamp(0.0, 100.0);
            emit(
                app,
                ExportProgress {
                    stage: "concat".into(),
                    piece_index: piece_count,
                    piece_count,
                    percent: WEIGHT_CUT + WEIGHT_CONCAT * local / 100.0,
                    message: format!("stitching {} / {}s", round2(last), round2(total_dur)),
                },
            );
        }
    })?;

    if out.cancelled || cancelled(cancel) {
        return Err("export cancelled".to_string());
    }
    if out.status != 0 {
        return Err(format!(
            "concat failed (exit {}): {}",
            out.status,
            out.stderr_tail.trim()
        ));
    }
    Ok(())
}

/// CPU encoder for the current family, when one exists â€” the escape hatch when
/// hardware rejects a piece.
fn plan_fallback(plan: &ExportPlan) -> Option<String> {
    let primary = plan.encoder.as_deref()?;
    let cpu = if primary.contains("265") || primary.contains("hevc") {
        "libx265"
    } else {
        "libx264"
    };
    if cpu == primary {
        return None;
    }
    (ffmpeg_has_encoder(cpu) && ffmpeg_encoder_usable(cpu)).then(|| cpu.to_string())
}

/// Run one piece and stream its progress into the shared bar.
fn run_piece(
    app: &tauri::AppHandle,
    cancel: &Arc<AtomicBool>,
    piece: &Piece,
    file: &Path,
    source: &Path,
    info: &MediaInfo,
    plan: &ExportPlan,
    encoder: Option<&str>,
    base: f64,
    total_dur: f64,
) -> Result<crate::ffmpeg::StreamOutput, String> {
    // A canvas part is 8-bit 4:2:0 no matter what the source was: a 10-bit
    // source would otherwise make one part undecodable next to the others.
    let pix_fmt = if plan.canvas.is_some() {
        Some("yuv420p")
    } else {
        info.pix_fmt.as_deref()
    };
    let mut args = piece_args(
        source,
        piece,
        file,
        info.has_audio && plan.include_audio,
        plan.audio_copied,
        plan.segments
            .get(piece.segment_index)
            .map(|s| s.gain)
            .unwrap_or(1.0),
        pix_fmt,
        encoder,
        &plan.quality,
        plan.scale.as_deref(),
        plan.canvas.map(|[w, h]| (w, h)),
        &plan.tune,
    );

    // Real two-pass ABR, reached only for a single whole encode. Pass 1 is a
    // throwaway analysis into NUL; pass 2 writes the piece using its stats.
    if plan.tune.two_pass && piece.kind == PieceKind::Encode {
        let passlog = file
            .with_extension("passlog")
            .to_string_lossy()
            .into_owned();
        let mut pass1 = args.clone();
        pass1.pop(); // the real output goes to NUL for the analysis pass
        pass1.extend([
            "-an".to_string(),
            "-f".to_string(),
            "null".to_string(),
            "NUL".to_string(),
            "-pass".to_string(),
            "1".to_string(),
            "-passlogfile".to_string(),
            passlog.clone(),
        ]);
        let analysis = run_streaming("ffmpeg", &pass1, Some(Arc::clone(cancel)), |_| {})?;
        if analysis.cancelled || cancelled(cancel) {
            return Err("export cancelled".to_string());
        }
        if analysis.status != 0 {
            return Err(format!(
                "two-pass analysis failed (exit {}): {}",
                analysis.status,
                analysis.stderr_tail.trim()
            ));
        }
        let output = args.pop().unwrap_or_default();
        args.extend([
            "-pass".to_string(),
            "2".to_string(),
            "-passlogfile".to_string(),
            passlog,
            output,
        ]);
    }

    let piece_dur = piece.duration_secs.max(0.001);
    let mut last_out = 0.0f64;
    let piece_index = piece.index + 1;
    let piece_count = plan.pieces.len();

    let out = run_streaming("ffmpeg", &args, Some(Arc::clone(cancel)), |line| {
        if let Some(ProgressLine::OutTime(t)) = parse_progress_line(line) {
            last_out = t;
        }
        let local = ((last_out / piece_dur) * 100.0).clamp(0.0, 100.0);
        let percent = base + (WEIGHT_CUT / total_dur) * piece_dur * local / 100.0;
        let label = match piece.kind {
            PieceKind::Copy => format!("copying {piece_index}/{piece_count}"),
            PieceKind::Encode => format!("encoding {piece_index}/{piece_count}"),
        };
        emit(
            app,
            ExportProgress {
                stage: "cut".into(),
                piece_index,
                piece_count,
                percent,
                message: label,
            },
        );
    })?;
    Ok(out)
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

/// Run one video-only piece and stream its progress into the shared bar.
#[allow(clippy::too_many_arguments)]
fn run_video_piece(
    app: &tauri::AppHandle,
    cancel: &Arc<AtomicBool>,
    piece: &Piece,
    file: &Path,
    source: &Path,
    plan: &ExportPlan,
    encoder: Option<&str>,
    pix_fmt: Option<&str>,
    base: f64,
    total_dur: f64,
) -> Result<crate::ffmpeg::StreamOutput, String> {
    let args = piece_video_args(
        source,
        piece,
        file,
        encoder,
        &plan.quality,
        plan.scale.as_deref(),
        pix_fmt,
        &plan.tune,
    );
    let piece_dur = piece.duration_secs.max(0.001);
    let mut last_out = 0.0f64;
    let piece_index = piece.index + 1;
    let piece_count = plan.pieces.len();

    let out = run_streaming("ffmpeg", &args, Some(Arc::clone(cancel)), |line| {
        if let Some(ProgressLine::OutTime(t)) = parse_progress_line(line) {
            last_out = t;
        }
        let local = ((last_out / piece_dur) * 100.0).clamp(0.0, 100.0);
        emit(
            app,
            ExportProgress {
                stage: "cut".into(),
                piece_index,
                piece_count,
                percent: base + (V2_CUT / total_dur) * piece_dur * local / 100.0,
                message: match piece.kind {
                    PieceKind::Copy => format!("copying {piece_index}/{piece_count}"),
                    PieceKind::Encode => format!("encoding {piece_index}/{piece_count}"),
                },
            },
        );
    })?;
    Ok(out)
}

/// The single-source pipeline: video pieces (TS) â†’ video concat â†’ one audio
/// pass â†’ mux. Used for every export that is not a canvas sequence.
#[allow(clippy::too_many_arguments)]
fn cut_and_stitch(
    app: &tauri::AppHandle,
    cancel: &Arc<AtomicBool>,
    source: &Path,
    plan: &ExportPlan,
    info: &MediaInfo,
    work: &Path,
    output: &Path,
    warnings: &mut Vec<String>,
) -> Result<(), String> {
    let total_dur: f64 = plan.pieces.iter().map(|p| p.duration_secs).sum();
    let total_dur = if total_dur > 0.0 { total_dur } else { 1.0 };
    let piece_count = plan.pieces.len();
    let pix_fmt = info.pix_fmt.as_deref();
    let mut done_dur = 0.0f64;
    let mut used_encoder = plan.encoder.clone();

    let paths: Vec<PathBuf> = (0..piece_count)
        .map(|i| work.join(format!("v{i:04}.ts")))
        .collect();

    for (piece, file) in plan.pieces.iter().zip(&paths) {
        if cancelled(cancel) {
            return Err("export cancelled".to_string());
        }
        let base = V2_CUT * done_dur / total_dur;
        emit(
            app,
            ExportProgress {
                stage: "cut".into(),
                piece_index: piece.index + 1,
                piece_count,
                percent: base,
                message: match piece.kind {
                    PieceKind::Copy => format!("copying {}s", round2(piece.duration_secs)),
                    PieceKind::Encode => format!("encoding {}s", round2(piece.duration_secs)),
                },
            },
        );

        let mut out = run_video_piece(
            app,
            cancel,
            piece,
            file,
            source,
            plan,
            used_encoder.as_deref(),
            pix_fmt,
            base,
            total_dur,
        )?;

        // A hardware encoder can still refuse a real GOP after passing the
        // synthetic probe. Fall back to the CPU for the rest of the run rather
        // than failing a render that is already minutes in.
        if !out.success() && piece.kind == PieceKind::Encode {
            if let Some(fb) = plan_fallback(plan) {
                warnings.push(format!(
                    "{} failed on piece {} ({}); falling back to {fb} for the rest of the export",
                    used_encoder.clone().unwrap_or_default(),
                    piece.index + 1,
                    out.stderr_tail
                        .lines()
                        .next()
                        .unwrap_or("unknown error")
                        .trim()
                ));
                used_encoder = Some(fb.clone());
                emit(
                    app,
                    ExportProgress {
                        stage: "cut".into(),
                        piece_index: piece.index + 1,
                        piece_count,
                        percent: base,
                        message: format!("retrying with {fb}â€¦"),
                    },
                );
                out = run_video_piece(
                    app,
                    cancel,
                    piece,
                    file,
                    source,
                    plan,
                    Some(&fb),
                    pix_fmt,
                    base,
                    total_dur,
                )?;
            }
        }

        if out.cancelled || cancelled(cancel) {
            return Err("export cancelled".to_string());
        }
        if !out.success() {
            return Err(format!(
                "piece {}/{} failed (exit {}): {}",
                piece.index + 1,
                piece_count,
                out.status,
                out.stderr_tail.trim()
            ));
        }
        // FFmpeg writes a 0-byte file and still exits 0 when the trim window
        // holds no frames; a concat then dies with a cryptic "Impossible to
        // open". Name the cut that produced nothing instead.
        let bytes = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
        if bytes == 0 {
            return Err(format!(
                "piece {}/{} produced no frames ({:.3}s at {:.3}s) - there is no picture at that cut",
                piece.index + 1,
                piece_count,
                piece.duration_secs,
                piece.start
            ));
        }
        done_dur += piece.duration_secs;
    }

    if cancelled(cancel) {
        return Err("export cancelled".to_string());
    }

    // â”€â”€ video concat â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    let list = work.join("list.txt");
    std::fs::write(&list, concat_list_text(&paths))
        .map_err(|e| format!("could not write concat list: {e}"))?;
    let video = work.join("video.ts");

    emit(
        app,
        ExportProgress {
            stage: "concat".into(),
            piece_index: piece_count,
            piece_count,
            percent: V2_CUT,
            message: "joining the pictureâ€¦".into(),
        },
    );

    let args = concat_video_args(&list, &video);
    let mut last = 0.0f64;
    let out = run_streaming("ffmpeg", &args, Some(Arc::clone(cancel)), |line| {
        if let Some(ProgressLine::OutTime(t)) = parse_progress_line(line) {
            last = t;
        }
        if last > 0.0 {
            let local = ((last / total_dur) * 100.0).clamp(0.0, 100.0);
            emit(
                app,
                ExportProgress {
                    stage: "concat".into(),
                    piece_index: piece_count,
                    piece_count,
                    percent: V2_CUT + V2_CONCAT * local / 100.0,
                    message: format!("joining {} / {}s", round2(last), round2(total_dur)),
                },
            );
        }
    })?;
    if out.cancelled || cancelled(cancel) {
        return Err("export cancelled".to_string());
    }
    if out.status != 0 {
        return Err(format!(
            "video join failed (exit {}): {}",
            out.status,
            out.stderr_tail.trim()
        ));
    }

    // â”€â”€ audio, one pass â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    let audio_file = work.join("audio.m4a");
    let audio = if info.has_audio && plan.include_audio {
        let gains: Vec<f64> = plan
            .pieces
            .iter()
            .map(|p| {
                plan.segments
                    .get(p.segment_index)
                    .map(|s| s.gain)
                    .unwrap_or(1.0)
            })
            .collect();
        let filter = audio_filter_chain(&plan.pieces, &gains).ok_or_else(|| {
            "could not build the audio graph â€” the export has no pieces".to_string()
        })?;

        emit(
            app,
            ExportProgress {
                stage: "audio".into(),
                piece_index: piece_count,
                piece_count,
                percent: V2_CUT + V2_CONCAT,
                message: "mixing the soundâ€¦".into(),
            },
        );

        let args = audio_args(source, &filter, &audio_file);
        let mut last = 0.0f64;
        let out = run_streaming("ffmpeg", &args, Some(Arc::clone(cancel)), |line| {
            if let Some(ProgressLine::OutTime(t)) = parse_progress_line(line) {
                last = t;
            }
            let local = ((last / total_dur) * 100.0).clamp(0.0, 100.0);
            emit(
                app,
                ExportProgress {
                    stage: "audio".into(),
                    piece_index: piece_count,
                    piece_count,
                    percent: V2_CUT + V2_CONCAT + V2_AUDIO * local / 100.0,
                    message: format!("sound {} / {}s", round2(last), round2(total_dur)),
                },
            );
        })?;
        if out.cancelled || cancelled(cancel) {
            return Err("export cancelled".to_string());
        }
        if out.status != 0 {
            return Err(format!(
                "audio track failed (exit {}): {}",
                out.status,
                out.stderr_tail.trim()
            ));
        }
        Some(audio_file)
    } else {
        None
    };

    // â”€â”€ mux â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    let base = V2_CUT + V2_CONCAT + if audio.is_some() { V2_AUDIO } else { 0.0 };
    emit(
        app,
        ExportProgress {
            stage: "mux".into(),
            piece_index: piece_count,
            piece_count,
            percent: base,
            message: "writing the fileâ€¦".into(),
        },
    );

    let args = mux_args(&video, audio.as_deref(), output, plan.container.as_deref());
    let mut last = 0.0f64;
    let out = run_streaming("ffmpeg", &args, Some(Arc::clone(cancel)), |line| {
        if let Some(ProgressLine::OutTime(t)) = parse_progress_line(line) {
            last = t;
        }
        if last > 0.0 {
            let local = ((last / total_dur) * 100.0).clamp(0.0, 100.0);
            emit(
                app,
                ExportProgress {
                    stage: "mux".into(),
                    piece_index: piece_count,
                    piece_count,
                    percent: base + V2_MUX * local / 100.0,
                    message: format!("writing {} / {}s", round2(last), round2(total_dur)),
                },
            );
        }
    })?;
    if out.cancelled || cancelled(cancel) {
        return Err("export cancelled".to_string());
    }
    if out.status != 0 {
        return Err(format!(
            "write failed (exit {}): {}",
            out.status,
            out.stderr_tail.trim()
        ));
    }
    Ok(())
}

/// Stitch independently rendered parts into the final file.
///
/// A multi-clip project runs the normal engine once per clip (the main cut,
/// then every extra clip), because that keeps the whole tested single-source
/// pipeline intact. What is left is a plain concat-demuxer join - the same
/// step the engine already ends with.
#[tauri::command]
pub async fn concat_parts(
    parts: Vec<String>,
    output: String,
    cleanup: Option<bool>,
) -> Result<ExportResult, String> {
    tauri::async_runtime::spawn_blocking(move || concat_parts_blocking(parts, output, cleanup))
        .await
        .map_err(|e| e.to_string())?
}

fn concat_parts_blocking(
    parts: Vec<String>,
    output: String,
    cleanup: Option<bool>,
) -> Result<ExportResult, String> {
    if parts.len() < 2 {
        return Err("concat needs at least two parts".into());
    }
    let paths: Vec<PathBuf> = parts.iter().map(PathBuf::from).collect();
    for p in &paths {
        if !p.exists() {
            return Err(format!("part missing: {}", p.display()));
        }
    }

    let out = PathBuf::from(&output);
    if let Some(parent) = out.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("could not create output folder {}: {e}", parent.display()))?;
        }
    }
    let work = out
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .join(".t9concat");
    std::fs::create_dir_all(&work)
        .map_err(|e| format!("could not prepare work folder {}: {e}", work.display()))?;
    let list = work.join("list.txt");
    std::fs::write(&list, concat_list_text(&paths))
        .map_err(|e| format!("could not write concat list: {e}"))?;

    // The parts were rendered by the same engine with the same options, so the
    // first one tells us whether the join carries audio.
    let has_audio = MediaInfo::probe(&paths[0])
        .map(|i| i.has_audio)
        .unwrap_or(true);
    let args = concat_args(&list, has_audio, &out);
    let cancel = Arc::new(AtomicBool::new(false));
    let result = run_streaming("ffmpeg", &args, Some(cancel), |_| {})?;
    if result.cancelled {
        return Err("export cancelled".to_string());
    }
    if result.status != 0 {
        return Err(format!(
            "concat failed (exit {}): {}",
            result.status,
            result.stderr_tail.trim()
        ));
    }

    if cleanup.unwrap_or(true) {
        for p in &paths {
            let _ = std::fs::remove_file(p);
        }
        let _ = std::fs::remove_dir_all(&work);
    }

    let size_bytes = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
    let duration_secs = MediaInfo::probe(&out)
        .map(|i| i.duration_secs)
        .unwrap_or(0.0);
    Ok(ExportResult {
        output: out.to_string_lossy().into_owned(),
        duration_secs,
        size_bytes,
        piece_count: paths.len(),
        encoder: None,
        warnings: Vec::new(),
    })
}

/// Render a still image into a short clip with silent audio.
///
/// An image has no duration and no audio stream, so it cannot go through the
/// cut engine. This turns it into the same H.264/AAC shape as the rest of the
/// sequence, so the final concat stays a plain stream copy.
#[tauri::command]
pub async fn still_clip(
    image: String,
    seconds: f64,
    output: String,
    width: u32,
    height: u32,
) -> Result<ExportResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        still_clip_blocking(image, seconds, output, width, height)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn still_clip_blocking(
    image: String,
    seconds: f64,
    output: String,
    width: u32,
    height: u32,
) -> Result<ExportResult, String> {
    let img = PathBuf::from(&image);
    if !img.exists() {
        return Err(format!("image not found: {image}"));
    }
    let out = PathBuf::from(&output);
    if let Some(parent) = out.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("could not create output folder {}: {e}", parent.display()))?;
        }
    }
    let secs = seconds.clamp(0.1, 600.0);
    let w = (width.max(2) / 2) * 2;
    let h = (height.max(2) / 2) * 2;
    let scale = format!(
        "scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p"
    );
    let args: Vec<String> = vec![
        "-hide_banner".into(),
        "-nostdin".into(),
        "-y".into(),
        "-loglevel".into(),
        "error".into(),
        "-loop".into(),
        "1".into(),
        "-t".into(),
        format!("{secs:.3}"),
        "-i".into(),
        img.to_string_lossy().into_owned(),
        "-f".into(),
        "lavfi".into(),
        "-t".into(),
        format!("{secs:.3}"),
        "-i".into(),
        "anullsrc=channel_layout=stereo:sample_rate=48000".into(),
        "-vf".into(),
        scale,
        "-c:v".into(),
        "libx264".into(),
        "-preset".into(),
        "veryfast".into(),
        "-crf".into(),
        "20".into(),
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        "128k".into(),
        "-shortest".into(),
        "-movflags".into(),
        "+faststart".into(),
        out.to_string_lossy().into_owned(),
    ];
    let cancel = Arc::new(AtomicBool::new(false));
    let result = run_streaming("ffmpeg", &args, Some(cancel), |_| {})?;
    if result.cancelled {
        return Err("export cancelled".to_string());
    }
    if result.status != 0 {
        return Err(format!(
            "still clip failed (exit {}): {}",
            result.status,
            result.stderr_tail.trim()
        ));
    }
    let size_bytes = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
    Ok(ExportResult {
        output: out.to_string_lossy().into_owned(),
        duration_secs: secs,
        size_bytes,
        piece_count: 1,
        encoder: Some("libx264".into()),
        warnings: Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kfs() -> Vec<f64> {
        vec![0.0, 2.0, 4.0, 6.0, 8.0, 10.0, 12.0]
    }

    fn opts(mode: &str) -> ExportOptions {
        ExportOptions {
            mode: mode.to_string(),
            align_tolerance_ms: 40.0,
            quality: "high".to_string(),
            format: "video".to_string(),
            resolution: "source".to_string(),
            canvas: None,
            bitrate_kbps: 192,
            sample_rate: 48000,
            channels: 2,
            normalize: false,
            apply_cuts: true,
            title: None,
            preset: None,
            fps: None,
            codec: None,
            container: None,
            include_audio: true,
            crf: None,
            video_bitrate_kbps: None,
            two_pass: false,
        }
    }

    #[test]
    fn aligned_cut_is_a_single_copy_piece() {
        let seg = [Segment {
            start: 2.0,
            end: 8.0,
            gain: 1.0,
        }];
        let out = plan_pieces(&seg, &kfs(), &opts("hybrid"));
        assert_eq!(out.pieces.len(), 1);
        assert_eq!(out.pieces[0].kind, PieceKind::Copy);
        assert_eq!(out.pieces[0].start, 2.0);
        assert_eq!(out.pieces[0].end, 8.0, "a copy piece may end mid-GOP");
    }

    #[test]
    fn mid_gop_start_encodes_only_the_partial_gop() {
        let seg = [Segment {
            start: 3.0,
            end: 9.5,
            gain: 1.0,
        }];
        let out = plan_pieces(&seg, &kfs(), &opts("hybrid"));
        assert_eq!(out.pieces.len(), 2);
        assert_eq!(out.pieces[0].kind, PieceKind::Encode);
        assert_eq!(out.pieces[0].start, 3.0);
        assert_eq!(out.pieces[0].end, 4.0, "partial GOP only â€” 1 s, not 6.5");
        assert_eq!(out.pieces[1].kind, PieceKind::Copy);
        assert_eq!(out.pieces[1].start, 4.0);
        assert_eq!(out.pieces[1].end, 9.5);
    }

    #[test]
    fn segment_inside_one_gop_encodes_whole() {
        let seg = [Segment {
            start: 4.5,
            end: 5.5,
            gain: 1.0,
        }];
        let out = plan_pieces(&seg, &kfs(), &opts("hybrid"));
        assert_eq!(out.pieces.len(), 1);
        assert_eq!(out.pieces[0].kind, PieceKind::Encode);
        assert_eq!(out.pieces[0].start, 4.5);
        assert_eq!(out.pieces[0].end, 5.5);
    }

    #[test]
    fn micro_tolerance_snaps_instead_of_encoding() {
        // 10 ms off a keyframe: well inside the 40 ms tolerance.
        let seg = [Segment {
            start: 4.01,
            end: 7.99,
            gain: 1.0,
        }];
        let out = plan_pieces(&seg, &kfs(), &opts("hybrid"));
        assert_eq!(out.pieces.len(), 1, "expected a plain copy, got {out:#?}");
        assert_eq!(out.pieces[0].kind, PieceKind::Copy);
        assert_eq!(out.pieces[0].start, 4.0);
        assert_eq!(out.pieces[0].end, 8.0);
        assert!(out.max_snap_secs <= 0.011, "snap {}", out.max_snap_secs);
    }

    #[test]
    fn copy_mode_never_leaks_cut_content() {
        // Segment starts mid-GOP: copy mode must begin *after* it, at the next
        // keyframe, rather than pulling the previous GOP's frames back in.
        let seg = [Segment {
            start: 3.0,
            end: 9.5,
            gain: 1.0,
        }];
        let out = plan_pieces(&seg, &kfs(), &opts("copy"));
        assert_eq!(out.pieces.len(), 1);
        assert_eq!(out.pieces[0].kind, PieceKind::Copy);
        assert_eq!(out.pieces[0].start, 4.0, "must not start before s");
        assert_eq!(out.pieces[0].end, 8.0, "must not reach past e");
        assert!(out.max_snap_secs > 0.9, "snap should be reported");
    }

    #[test]
    fn copy_mode_drops_segments_shorter_than_a_gop() {
        let seg = [Segment {
            start: 4.5,
            end: 5.5,
            gain: 1.0,
        }];
        let out = plan_pieces(&seg, &kfs(), &opts("copy"));
        assert!(out.pieces.is_empty());
        assert_eq!(out.dropped_segments, 1);
    }

    #[test]
    fn hybrid_encodes_a_kept_sliver_instead_of_losing_it() {
        // A 30 ms kept piece that starts on a keyframe. The copy path cannot
        // represent a piece shorter than MIN_PIECE, and hybrid used to emit
        // nothing here — a word the user kept vanished from the export with no
        // warning. It must become a tiny exact encode instead.
        let seg = [Segment {
            start: 4.0,
            end: 4.03,
            gain: 1.0,
        }];
        let out = plan_pieces(&seg, &kfs(), &opts("hybrid"));
        assert_eq!(
            out.pieces.len(),
            1,
            "kept material must not disappear: {out:#?}"
        );
        assert_eq!(out.pieces[0].kind, PieceKind::Encode);
        assert_eq!(out.pieces[0].start, 4.0);
        assert_eq!(out.pieces[0].end, 4.03);
        assert_eq!(out.dropped_segments, 0);
    }

    #[test]
    fn encode_mode_keeps_exact_boundaries() {
        let seg = [
            Segment {
                start: 1.234,
                end: 5.678,
                gain: 1.0,
            },
            Segment {
                start: 9.0,
                end: 10.0,
                gain: 1.0,
            },
        ];
        let out = plan_pieces(&seg, &kfs(), &opts("encode"));
        assert_eq!(out.pieces.len(), 2);
        assert!(out.pieces.iter().all(|p| p.kind == PieceKind::Encode));
        assert_eq!(out.pieces[0].start, 1.234);
        assert_eq!(out.pieces[0].end, 5.678);
        assert_eq!(out.pieces[1].segment_index, 1);
    }

    #[test]
    fn multiple_segments_produce_contiguous_piece_indices() {
        let seg = [
            Segment {
                start: 0.5,
                end: 3.5,
                gain: 1.0,
            },
            Segment {
                start: 6.0,
                end: 11.25,
                gain: 1.0,
            },
        ];
        let out = plan_pieces(&seg, &kfs(), &opts("hybrid"));
        assert_eq!(
            out.pieces.iter().map(|p| p.index).collect::<Vec<_>>(),
            vec![0, 1, 2]
        );
        // Piece 1 is the copy half of segment 0; piece 2 starts segment 1.
        assert_eq!(out.pieces[1].segment_index, 0);
        assert_eq!(out.pieces[2].segment_index, 1);
        assert_eq!(out.pieces[2].start, 6.0);
    }

    #[test]
    fn normalise_adds_file_start_and_end_and_sorts() {
        let norm = normalise_keyframes(vec![6.0, 2.0], 12.5);
        assert_eq!(norm, vec![0.0, 2.0, 6.0, 12.5]);
    }

    #[test]
    fn normalise_survives_empty_input() {
        let norm = normalise_keyframes(vec![], 10.0);
        assert_eq!(norm, vec![0.0, 10.0]);
        assert_eq!(normalise_keyframes(vec![], 0.0), vec![0.0]);
    }

    #[test]
    fn concat_list_escapes_windows_paths() {
        let paths = vec![
            PathBuf::from(r"C:\Users\Dev\My Video\piece_0000.mkv"),
            PathBuf::from(r"C:\temp\it's here\piece_0001.mkv"),
        ];
        let text = concat_list_text(&paths);
        assert!(text.starts_with("ffconcat version 1.0\n"));
        assert!(
            text.contains("file 'C:/Users/Dev/My Video/piece_0000.mkv'"),
            "backslashes must be flattened: {text}"
        );
        assert!(
            text.contains(r"file 'C:/temp/it'\''s here/piece_0001.mkv'"),
            "quote must be escaped: {text}"
        );
    }

    #[test]
    fn concat_list_anchors_relative_paths_to_the_absolute_path() {
        let text = concat_list_text(&[PathBuf::from(r".t9export/v0000.ts")]);
        let cwd = std::env::current_dir().expect("cwd");
        let expected = cwd
            .join(".t9export")
            .join("v0000.ts")
            .to_string_lossy()
            .replace('\\', "/");
        assert!(
            text.contains(&format!("file '{expected}'")),
            "a relative entry must be absolute: {text}"
        );
        assert!(
            !text.contains("file './"),
            "ffmpeg resolves an entry against the list folder, so a relative one is read twice: {text}"
        );
    }

    #[test]
    fn progress_lines_parse_out_time_not_the_ms_quirk() {
        assert_eq!(
            parse_progress_line("out_time=00:01:30.500000"),
            Some(ProgressLine::OutTime(90.5))
        );
        assert_eq!(
            parse_progress_line("out_time=00:00:00.000000"),
            Some(ProgressLine::OutTime(0.0))
        );
        // out_time_ms is in microseconds â€” deliberately not parsed.
        assert_eq!(parse_progress_line("out_time_ms=90500000"), None);
        assert_eq!(parse_progress_line("out_time_us=90500000"), None);
        assert_eq!(
            parse_progress_line("speed=2.5x"),
            Some(ProgressLine::Speed(2.5))
        );
        assert_eq!(
            parse_progress_line("progress=continue"),
            Some(ProgressLine::Status("continue".into()))
        );
        assert_eq!(parse_progress_line("frame=123"), None);
        assert_eq!(parse_progress_line("out_time=N/A"), None);
        assert_eq!(parse_progress_line("garbage"), None);
    }

    #[test]
    fn piece_args_start_with_seek_and_limit_duration() {
        let piece = Piece {
            index: 0,
            segment_index: 0,
            start: 3.0,
            end: 4.0,
            kind: PieceKind::Encode,
            duration_secs: 1.0,
            roll: None,
        };
        let args = piece_args(
            Path::new("C:\\src\\v.mp4"),
            &piece,
            Path::new("C:\\out\\piece_0000.mkv"),
            true,
            true,
            1.0,
            Some("yuv420p"),
            Some("h264_qsv"),
            "high",
            None,
            None,
            &EncodeTune::default(),
        );
        let joined = args.join(" ");
        assert!(joined.contains("-ss 3.000000"), "{joined}");
        assert!(joined.contains("-t 1.000000"), "{joined}");
        assert!(joined.contains("-map 0:v:0"), "{joined}");
        assert!(joined.contains("-map 0:a:0"), "{joined}");
        assert!(joined.contains("-c:v h264_qsv"), "{joined}");
        assert!(joined.contains("-global_quality 22"), "{joined}");
        assert!(joined.contains("-pix_fmt yuv420p"), "{joined}");
        assert!(joined.ends_with("C:\\out\\piece_0000.mkv"), "{joined}");
    }

    #[test]
    fn clip_gain_becomes_a_volume_filter_and_never_a_stream_copy() {
        let piece = Piece {
            index: 0,
            segment_index: 0,
            start: 3.0,
            end: 4.0,
            kind: PieceKind::Copy,
            duration_secs: 1.0,
            roll: None,
        };
        let args = piece_args(
            Path::new("v.mp4"),
            &piece,
            Path::new("piece.mkv"),
            true,
            false,
            0.5,
            None,
            None,
            "high",
            None,
            None,
            &EncodeTune::default(),
        );
        let joined = args.join(" ");
        assert!(joined.contains("-af volume=0.500000"), "{joined}");
        assert!(joined.contains("-c:a aac"), "{joined}");
        assert!(!joined.contains("-c:a copy"), "{joined}");

        // An untouched clip adds no audio filter at all.
        let plain = piece_args(
            Path::new("v.mp4"),
            &piece,
            Path::new("piece.mkv"),
            true,
            true,
            1.0,
            None,
            None,
            "high",
            None,
            None,
            &EncodeTune::default(),
        )
        .join(" ");
        assert!(!plain.contains("-af"), "{plain}");
        assert!(plain.contains("-c:a copy"), "{plain}");
    }

    #[test]
    fn a_canvas_piece_is_one_shape_with_audio_even_when_the_source_is_silent() {
        let piece = Piece {
            index: 0,
            segment_index: 0,
            start: 0.0,
            end: 5.0,
            kind: PieceKind::Encode,
            duration_secs: 5.0,
            roll: None,
        };
        let args = piece_args(
            Path::new("v.mp4"),
            &piece,
            Path::new("part1.mp4"),
            false,
            false,
            1.0,
            Some("yuv420p"),
            Some("libx264"),
            "high",
            Some(
                "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p",
            ),
            Some((1920, 1080)),
            &EncodeTune::default(),
        );
        let joined = args.join(" ");
        assert!(
            joined.contains("-f lavfi -i anullsrc=channel_layout=stereo:sample_rate=48000"),
            "a silent part still needs a track: {joined}"
        );
        assert!(joined.contains("-map 1:a:0"), "{joined}");
        assert!(joined.contains("-c:a aac"), "{joined}");
        assert!(joined.contains("-ar 48000 -ac 2"), "{joined}");
    }

    #[test]
    fn the_canvas_filter_letterboxes_and_pins_the_frame_rate() {
        let f = canvas_filter(1920, 1080);
        assert!(
            f.contains("scale=1920:1080:force_original_aspect_ratio=decrease"),
            "{f}"
        );
        assert!(f.contains("pad=1920:1080"), "{f}");
        assert!(f.contains("setsar=1"), "{f}");
        assert!(f.contains("fps=30"), "{f}");
        assert!(f.contains("format=yuv420p"), "{f}");
        assert_eq!(even_dim(1081), 1080);
        assert_eq!(even_dim(1), 2);
    }

    #[test]
    fn copy_piece_seeks_a_microsecond_past_the_keyframe() {
        let piece = Piece {
            index: 1,
            segment_index: 0,
            start: 4.0,
            end: 9.5,
            kind: PieceKind::Copy,
            duration_secs: 5.5,
            roll: None,
        };
        let args = piece_args(
            Path::new("v.mp4"),
            &piece,
            Path::new("piece_0001.mkv"),
            false,
            true,
            1.0,
            None,
            None,
            "high",
            None,
            None,
            &EncodeTune::default(),
        );
        let joined = args.join(" ");
        assert!(joined.contains("-ss 4.000001"), "{joined}");
        assert!(joined.contains("-c:v copy"), "{joined}");
        assert!(
            !joined.contains("-c:v h264"),
            "a copy piece must not encode: {joined}"
        );
        assert!(!joined.contains("-map 0:a:0"), "no audio mapped: {joined}");
    }

    #[test]
    fn concat_args_copy_everything_and_report_progress() {
        let args = concat_args(Path::new("list.txt"), true, Path::new("out.mp4"));
        let joined = args.join(" ");
        assert!(joined.contains("-f concat"), "{joined}");
        assert!(joined.contains("-safe 0"), "{joined}");
        assert!(joined.contains("-c copy"), "{joined}");
        assert!(joined.contains("-progress pipe:1"), "{joined}");
        assert!(joined.contains("-nostats"), "{joined}");
        assert!(joined.ends_with("out.mp4"), "{joined}");
    }

    #[test]
    fn estimate_counts_copy_at_full_share_and_encode_lower() {
        let info = MediaInfo {
            path: "v.mp4".into(),
            duration_secs: 10.0,
            size_bytes: 1_000,
            fps: Some(30.0),
            width: Some(1920),
            height: Some(1080),
            video_codec: Some("h264".into()),
            audio_codec: Some("aac".into()),
            pix_fmt: Some("yuv420p".into()),
            has_audio: true,
            streams: vec![],
        };
        let pieces = vec![
            Piece {
                index: 0,
                segment_index: 0,
                start: 0.0,
                end: 5.0,
                kind: PieceKind::Copy,
                duration_secs: 5.0,
                roll: None,
            },
            Piece {
                index: 1,
                segment_index: 0,
                start: 5.0,
                end: 6.0,
                kind: PieceKind::Encode,
                duration_secs: 1.0,
                roll: None,
            },
        ];
        // 5 s copy = 500 B, 1 s encode = 100 B Ã— 0.7 = 70 B.
        // `scale_factor` 1.0 = no scaling, so the encode keeps full weight.
        assert_eq!(estimate_size(&info, &pieces, 1.0), 570);
    }

    #[test]
    fn options_defaults_to_hybrid_with_40ms_tolerance() {
        let d = ExportOptions::default();
        assert_eq!(d.mode, "hybrid");
        assert_eq!(d.align_tolerance_ms, 40.0);
    }

    // â”€â”€ v2: frame snapping, video-only pieces, one audio pass, mux â”€â”€

    fn piece(start: f64, dur: f64, kind: PieceKind) -> Piece {
        Piece {
            index: 0,
            segment_index: 0,
            start,
            end: start + dur,
            kind,
            duration_secs: dur,
            roll: None,
        }
    }

    #[test]
    fn snap_rounds_every_piece_to_whole_frames() {
        // The numbers from the real SHORT6 export: 2.000040 s of source is
        // 120.0024 frames at 60 fps, and the 0.0024 used to become an extra
        // frame of video that the sound never had.
        let mut pieces = vec![
            piece(2.000040, 1.499960, PieceKind::Copy),
            piece(10.250199, 0.750021, PieceKind::Encode),
            piece(11.000220, 2.000040, PieceKind::Copy),
            piece(20.500000, 0.500420, PieceKind::Encode),
            piece(21.000420, 1.000020, PieceKind::Copy),
        ];
        snap_pieces_to_frames(&mut pieces, 60.0, 300.0);
        let frames: Vec<f64> = pieces.iter().map(|p| p.duration_secs * 60.0).collect();
        assert_eq!(frames, vec![90.0, 45.0, 120.0, 30.0, 60.0]);
        // Sum of the pieces is the audio range exactly: 345 frames = 5.75 s.
        let total: f64 = pieces.iter().map(|p| p.duration_secs).sum();
        assert!((total - 5.75).abs() < 1e-9, "total {total}");
        // `end` follows the snapped duration, never the raw one.
        for p in &pieces {
            assert!((p.end - (p.start + p.duration_secs)).abs() < 1e-12);
        }
    }

    #[test]
    fn snap_keeps_a_sub_frame_piece_as_one_frame() {
        // A 10 ms word that survived a cut must still reach the file: video
        // cannot show less than one frame, and dropping it was the bug.
        let mut pieces = vec![piece(4.0, 0.010, PieceKind::Encode)];
        snap_pieces_to_frames(&mut pieces, 60.0, 300.0);
        assert_eq!(pieces.len(), 1);
        assert!((pieces[0].duration_secs - 1.0 / 60.0).abs() < 1e-12);
    }

    #[test]
    fn snap_never_runs_past_the_end_of_the_source() {
        let mut pieces = vec![piece(9.99, 0.02, PieceKind::Encode)];
        snap_pieces_to_frames(&mut pieces, 60.0, 10.0);
        assert!(pieces[0].start + pieces[0].duration_secs <= 10.0 + 1e-9);
        assert!(pieces[0].duration_secs >= 1.0 / 60.0 - 1e-12);
    }

    #[test]
    fn encode_pieces_carry_the_keyframe_before_the_cut() {
        let seg = [Segment {
            start: 10.25,
            end: 13.0,
            gain: 1.0,
        }];
        let out = plan_pieces(&seg, &kfs(), &opts("hybrid"));
        let head = &out.pieces[0];
        assert_eq!(head.kind, PieceKind::Encode);
        // kfs() has 10.0: read from just before it, so the decoder has its
        // references and the first encoded frame is produced on time.
        assert_eq!(head.roll, Some(10.0 - ROLL_MARGIN));
        assert_eq!(out.pieces[1].roll, None, "a copy starts on a keyframe");
    }

    #[test]
    fn video_copy_piece_is_ts_and_carries_no_audio() {
        let p = piece(2.000040, 1.5, PieceKind::Copy);
        let args = piece_video_args(
            Path::new("C:\\src\\v.mp4"),
            &p,
            Path::new("C:\\w\\v0000.ts"),
            None,
            "high",
            None,
            None,
            &EncodeTune::default(),
        );
        let joined = args.join(" ");
        assert!(joined.contains("-ss 2.000041"), "{joined}");
        assert!(joined.contains("-t 1.500000"), "{joined}");
        assert!(joined.contains("-map 0:v:0"), "{joined}");
        assert!(joined.contains("-c:v copy"), "{joined}");
        assert!(joined.contains("-avoid_negative_ts make_zero"), "{joined}");
        assert!(joined.contains("-an"), "{joined}");
        assert!(joined.ends_with("v0000.ts"), "{joined}");
        assert!(!joined.contains("-c:a"), "{joined}");
    }

    #[test]
    fn video_encode_piece_rolls_back_and_trims_the_head_away() {
        let mut p = piece(10.250199, 0.750021, PieceKind::Encode);
        p.roll = Some(9.999220);
        snap_pieces_to_frames(std::slice::from_mut(&mut p), 60.0, 300.0);
        let args = piece_video_args(
            Path::new("C:\\src\\v.mp4"),
            &p,
            Path::new("C:\\w\\v0001.ts"),
            Some("libx264"),
            "high",
            None,
            Some("yuv420p"),
            &EncodeTune::default(),
        );
        let joined = args.join(" ");
        assert!(joined.contains("-ss 9.999220"), "{joined}");
        // head = 10.250199 - 9.999220; end = head + the snapped 0.75 s
        assert!(
            joined.contains("trim=start=0.250979:end=1.000979"),
            "{joined}"
        );
        assert!(joined.contains("setpts=PTS-STARTPTS"), "{joined}");
        assert!(joined.contains("-map [v]"), "{joined}");
        assert!(joined.contains("-c:v libx264"), "{joined}");
        assert!(joined.contains("-t 0.750000"), "{joined}");
        assert!(joined.contains("-an"), "{joined}");
    }

    #[test]
    fn audio_chain_trims_each_piece_to_its_video_length() {
        let pieces = vec![
            piece(0.0, 5.0, PieceKind::Copy),
            piece(5.0, 1.0, PieceKind::Encode),
        ];
        let chain = audio_filter_chain(&pieces, &[1.0, 0.5]).unwrap();
        assert_eq!(
            chain,
            "[0:a]asplit=2[a0][a1];\
             [a0]atrim=start=0.000000:end=5.000000,asetpts=PTS-STARTPTS[t0];\
             [a1]atrim=start=5.000000:end=6.000000,asetpts=PTS-STARTPTS,volume=0.500000[t1];\
             [t0][t1]concat=n=2:v=0:a=1[a]"
        );
        assert!(audio_filter_chain(&[], &[]).is_none());
    }

    #[test]
    fn audio_chain_puts_the_concat_clause_behind_a_semicolon() {
        let pieces: Vec<Piece> = (0..50)
            .map(|i| Piece {
                index: i,
                segment_index: i,
                start: i as f64,
                end: i as f64 + 1.0,
                kind: PieceKind::Copy,
                duration_secs: 1.0,
                roll: None,
            })
            .collect();
        let gains = vec![1.0; pieces.len()];
        let chain = audio_filter_chain(&pieces, &gains).unwrap();
        assert!(
            chain.contains("[t49];[t0]"),
            "without the `;` ffmpeg reads the concat clause as trailing garbage: {chain}"
        );
        assert!(chain.ends_with("concat=n=50:v=0:a=1[a]"), "{chain}");
        assert_eq!(chain.matches("asplit=50").count(), 1);
    }

    #[test]
    fn mux_copies_both_tracks_and_faststarts_an_mp4() {
        let args = mux_args(
            Path::new("video.ts"),
            Some(Path::new("audio.m4a")),
            Path::new("out.mp4"),
            None,
        );
        let joined = args.join(" ");
        assert!(joined.contains("-map 0:v:0"), "{joined}");
        assert!(joined.contains("-map 1:a:0"), "{joined}");
        assert!(joined.contains("-c copy"), "{joined}");
        assert!(joined.contains("-movflags +faststart"), "{joined}");

        let mkv = mux_args(Path::new("video.ts"), None, Path::new("out.mkv"), None).join(" ");
        assert!(!mkv.contains("+faststart"), "{mkv}");
        assert!(!mkv.contains("-map 1:a:0"), "{mkv}");
    }
}
