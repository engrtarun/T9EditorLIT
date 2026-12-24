# Browser video limits — what this machine can actually play (issue #4)

**Date:** 2026-12-24 · **Measured on:** the target machine itself, during a
live YouTube playback in the embedded browser.

## The machine

| Component        | Value                                                  |
| ---------------- | ------------------------------------------------------ |
| CPU              | Intel Core i3-N305, 8 E-cores                          |
| GPU              | Intel UHD Graphics (driver 32.0.101.7076)              |
| RAM              | 8 GB (~80% used by OS + apps before the browser opens) |
| WebView2 runtime | 159.0.4402.78                                          |

## Measured during playback (2026-12-24, YouTube watch page playing)

| Metric                         | Value                                                              |
| ------------------------------ | ------------------------------------------------------------------ |
| `msedgewebview2.exe` processes | 27                                                                 |
| Total webview working set      | **997 MB – 1429 MB** (varies with decode buffers)                  |
| Largest single webview process | 436 – 580 MB                                                       |
| WebView2 CPU while playing     | **≈ 0.31 cores (≈4% of CPU)** — the hardware decode path is active |
| T9 app process itself          | 25 MB                                                              |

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

| Quality        | Verdict on this machine                                             |
| -------------- | ------------------------------------------------------------------- |
| 720p / 1080p60 | Smooth. Hardware decode, low CPU — this is the comfortable range.   |
| 1440p (2K)     | Recommended ceiling for everyday watching.                          |
| 4K30 / 4K60    | Usually fine **when nothing else is heavy**; watch total RAM first. |
| 8K             | **Not a supported experience here.** See below.                     |

Why 8K fails even though the iGPU decodes high resolutions:

1. **RAM is the binding constraint, not the codec.** 8 GB total, ~80% used
   before the browser opens. The browser's webviews already take 1.0–1.4 GB;
   an 8K decode queue adds large frame buffers on top, on the same shared
   memory the OS lives in. When RAM tightens, Windows starts paging and
   _everything_ stutters — the video is only the symptom.
2. **Software-decode fallback has no headroom.** If the stream's
   codec/profile/level is outside what the driver takes (or the GPU process
   resets), Chromium falls back to software decode: 8 E-cores of an i3-N305
   then own a multi-gigabit-per-second stream. Playback drops frames and the
   whole app goes sluggish with it.
3. **The decode lives outside our budget — by design.** WebView2 decodes in
   its own GPU/renderer processes. The Zero-RAM rule (AGENTS.md §1) is not
   violated: T9 never buffers media itself. It does mean we cannot make the
   decoder cheap; we can only be honest about the ceiling.

**The honest cap:** on this machine, set the player's quality to **1440p or
below** for smooth playback; treat 4K as best-effort and 8K as unsupported.
There is no Chromium command-line switch that caps video resolution — quality
is chosen by the player, and `TAB_BROWSER_ARGS` (below) contains no decode
cap because none exists to add.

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
