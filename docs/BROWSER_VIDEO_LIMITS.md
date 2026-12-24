# Browser video limits — what this machine can actually play (issue #4)

**Date:** 2026-12-24 · **Measured on:** the target machine itself, during a
live YouTube playback in the embedded browser — plus a same-day side-by-side
CDP session against Edge 159 (see "8K, measured in T9 and Edge side by side"
below).

## The machine

| Component        | Value                                                  |
| ---------------- | ------------------------------------------------------ |
| CPU              | Intel Core i3-N305, 8 E-cores                          |
| GPU              | Intel UHD Graphics (driver 32.0.101.7076)              |
| RAM              | 8 GB (~80% used by OS + apps before the browser opens) |
| WebView2 runtime | 159.0.4402.78                                          |

## Measured during playback (2026-12-24, YouTube watch page playing)

| Metric                         | Value                                                                                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `msedgewebview2.exe` processes | 27                                                                                                                                 |
| Total webview working set      | **997 MB – 1429 MB** (varies with decode buffers)                                                                                  |
| Largest single webview process | 436 – 580 MB                                                                                                                       |
| WebView2 CPU while playing     | **≈ 0.31 cores (≈4% of CPU)** at non-8K quality — the hardware decode path is active; during 8K see the side-by-side section below |
| T9 app process itself          | 25 MB                                                                                                                              |

Reproduce the numbers:

```powershell
Get-Process msedgewebview2 | Measure-Object WorkingSet64 -Sum |
  ForEach-Object { [math]::Round($_.Sum/1MB) }        # total MB
$a = (Get-Process msedgewebview2 | Measure-Object CPU -Sum).Sum
Start-Sleep 10
$b = (Get-Process msedgewebview2 | Measure-Object CPU -Sum).Sum
[math]::Round(($b - $a) / 10, 2)                      # cores in use
```

## What is supportable on 8 GB

| Quality               | Verdict on this machine                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| 720p / 1080p60        | Smooth. Hardware decode, low CPU — this is the comfortable range.                                              |
| 1440p (2K)            | Recommended ceiling for everyday watching.                                                                     |
| 4K30 / 4K60           | Usually fine **when nothing else is heavy**; watch total RAM first.                                            |
| 8K (SDR)              | **Plays — proven live** (7680×4320@60 AV1, hardware decode, ~1% dropped frames; webviews sit at 1.2–1.7 GB)    |
| 8K HDR / Dolby Vision | **Hidden by the player — in Edge too.** No AV1-10-bit-HDR or HEVC decoder exists on this machine; not a T9 cap |

## 8K, measured in T9 and Edge side by side (2026-12-24)

Issue #4's real complaint: the same machine plays 8K in Edge but the embedded
browser showed a 4K cap. Both were measured over CDP in one session —
WebView2 159.0.4402.78 (T9's tab webview) vs Edge 159.0.4402.78 (fresh
profile) — same GPU (Intel UHD, D3D11), same network, same videos.

### Codec capability (agrees everywhere except one heuristic)

| Probe (CDP `Runtime.evaluate`)               | T9 tab (WebView2)                         | Edge 159                         |
| -------------------------------------------- | ----------------------------------------- | -------------------------------- |
| VP9 8K `vp09.02.10.10` `decodingInfo`        | supported ✓ · smooth ✓ · power ✓          | supported ✓ · smooth ✓ · power ✓ |
| AV1 8K 8-bit `av01.0.17M.08` `canPlayType`   | `probably`                                | `probably`                       |
| AV1 8K 8-bit `decodingInfo`                  | supported ✓ · power ✓ · smooth ✗          | supported ✓ · power ✓ · smooth ✓ |
| AV1 8K 10-bit `av01.0.17M.10` `decodingInfo` | supported ✓ · power ✓ · smooth ✗          | supported ✓ · power ✓ · smooth ✓ |
| HEVC / Dolby Vision                          | not decodable (no Windows HEVC extension) | same                             |

`supported` and `power` (hardware path) agree everywhere. The only difference
is the `smooth` **prediction** for AV1 8K — WebView2 says `false`, Edge says
`true` — and the outcome disproves it: T9's tab then played AV1 8K at
7680×4320 real-time with ~1% dropped frames.

### What YouTube's quality menu shows (same two videos, both browsers)

| Video — how its 8K rendition is encoded                                                        | T9 tab           | Edge             |
| ---------------------------------------------------------------------------------------------- | ---------------- | ---------------- |
| "HUNTER ANIMALS - 8K (60FPS)" — 8K is SDR AV1 (`av01.0.17M.08`)                                | `highres` (8K) ✓ | `highres` (8K) ✓ |
| "Unlock a New World of Detail" — 8K is HDR/Dolby Vision AV1 (`av01.0.17M.10` + color metadata) | capped at 4K     | capped at 4K     |

So the "4K cap" is **video-dependent, not browser-dependent**: when a video's
only 8K rendition is AV1 10-bit HDR/DV, the player hides 4320p on this
machine in _both_ browsers. When the 8K rendition is SDR (or VP9), T9 offers
it exactly like Edge — and plays it.

### Live 8K playback proof (T9's embedded tab)

Quality forced to `highres` through YouTube's own settings menu over CDP:

| Metric                           | Value                                  |
| -------------------------------- | -------------------------------------- |
| `video.videoWidth × videoHeight` | **7680 × 4320**                        |
| `currentTime`                    | +5.0 s in 5.0 s wall-clock (real-time) |
| Frames decoded / dropped         | 813 decoded · 11 dropped (~1.3%)       |
| `decodingInfo.powerEfficient`    | `true` — hardware decode path          |
| Total webview working set        | 1.2–1.7 GB (26–27 processes)           |
| Webview CPU during 8K            | ≈ 2 cores (non-8K playback: ≈ 0.3)     |

Reproduce: start the app with
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=0`, read the
tab's port from `browser-profile\EBWebView\DevToolsActivePort`, and drive the
page over CDP. This env var is a **debug-only** probe; production launches do
not carry it.

### The honest guidance on 8 GB

No resolution cap is enforced or needed — Chromium exposes no such switch,
and the player's menu already reflects real capability (the flags table below
contains no decode cap because none exists). What 8 GB limits is _how much
else_ can run: webviews at 1.2–1.7 GB during 8K leave less for the editor.
1440p stays the everyday recommendation; 8K is available and stable when you
want it. The Zero-RAM rule holds throughout: T9 never buffers the stream —
decode happens in WebView2's own GPU/renderer processes, outside our budget
by design.

## Flags we run today (`TAB_BROWSER_ARGS`, browser.rs)

| Switch                                                                             | Why                                                                                 |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `--disable-features=…MediaSessionService,HardwareMediaKeyHandling`                 | one media session owner (our SMTC), earbud keys routed correctly                    |
| `--disable-features=…CalculateNativeWinOcclusion`                                  | Chromium mis-classifies the child webview as occluded → permanent skeleton pages    |
| `--disable-features=…msWebOOUI,msPdfOOUI,msSmartScreenProtection`                  | wry's protective defaults, repeated because `additional_browser_args` replaces them |
| `--origin-trial-disabled-features=DocumentPolicyIncludeJSCallStacksInCrashReports` | WebView2Feedback#5239: the trial swallowed `postMessage` — see issue #3             |
| `--autoplay-policy=no-user-gesture-required`                                       | wry default kept: a page's video plays without a click                              |

## Renderer failures are handled

`ProcessFailed` (browser.rs) logs `process failed <id> -> renderer-exited`
(and `gpu-exited`, `browser-exited`, …) to `browser-diag.log`, auto-reloads a
dead renderer up to twice, and emits `browser:process-failed` to the UI. An
8K-class stream that kills a renderer is therefore _visible and recovered_,
not a blank tab — that is the "does not destabilize the app" half of issue #4.

## The next lever, if RAM becomes the binding constraint

`docs/TODO.md` row 4 (browser architecture: one WebView2 per tab vs a single
webview) is the real memory knob — a YouTube tab alone is ~325 MB. That
decision is deliberately _not_ taken here: this document fixes the honest
quality ceiling first, so the architecture change is chosen with numbers
instead of guesses.
