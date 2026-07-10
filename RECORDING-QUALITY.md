# ArcMotion — Recording Quality Settings + Smooth-Capture Fix

Runs AFTER the recorder-UI-hide agent finishes (it edits main.js/preload.js/toolbar.js/recorder.js
and rebuilds dist). No new npm deps. Preserve element IDs/classes JS reads and the deterministic
compositor. Rebuild installers at the end.

## Problem
Recording is laggy/stuttery. Likely cause: the recent "maximum quality" change forces VP9 at the
display's FULL physical resolution @60fps with up to ~150 Mbps. MediaRecorder's software VP9
encoder can't sustain that on most machines → dropped/stuttered frames during capture. There is
currently NO way for the user to trade quality for smoothness.

## Goal
Add user-configurable RECORDING quality (separate from EXPORT quality) with presets + advanced
manual controls, and make the smooth/light presets the safe path so weak machines capture cleanly
while strong machines can go maximum.

## A. Recording-quality model
Add a persisted (localStorage) recording-quality config read by the capture path:
- **Preset** (primary control):
  - "Performance" — VP8, 30 fps, resolution scale 0.75×, ~0.08 bpp (low bitrate). For weak PCs.
  - "Balanced" (DEFAULT) — VP9 if smooth else VP8, 30 fps, scale 1.0×, ~0.12 bpp.
  - "High" — VP9, 60 fps, scale 1.0×, ~0.18 bpp.
  - "Maximum" — VP9, 60 fps, scale 1.0×, ~0.24 bpp (clamped high ceiling). For strong PCs only.
  - "Custom" — exposes the advanced controls below.
- **Advanced (Custom) controls:**
  - Codec: VP9 / VP8 (VP8 is much lighter to encode → smoother on weak CPUs).
  - Frame rate: 24 / 30 / 60.
  - Resolution scale: 1.0 / 0.75 / 0.5 (of the display's physical px; downscaling greatly reduces
    encoder load; keep even dimensions).
  - Bitrate: a slider in Mbps (e.g. 4–200) OR a bits-per-pixel value; show the computed Mbps.
  - (Optional) keyframe interval.

## B. Where the UI lives
The recorder is a floating toolbar (no big window), so add a **Settings popover** to the toolbar
(a gear button in the pill, following the existing popover pattern in toolbar.html/js — same styles,
same open/close logic, remember it must work with the click-through/interactive toggle). Contents:
preset segmented control + collapsible Advanced section with the controls in A. Persist to
localStorage; reflect the active preset on the pill (small label is optional).
Also acceptable/additional: surface the same recording-quality controls in the classic `--editor`
home view if one exists, but the toolbar popover is the primary home.

## C. Apply to capture (recorder.js)
- `acquireScreenStream`/`startCapture` must consume the config: request `frameRate` from config;
  apply resolution scale to the width/height constraints (physical px × scale, rounded to even);
  pick the MediaRecorder mimeType from the chosen codec (VP9/VP8) with graceful fallback; set
  `videoBitsPerSecond` from the config (explicit Mbps, or bpp × pixels × fps) with sane clamps.
- Keep the honest-cursor-exclusion and Windows single-cursor behavior intact.
- Ensure the cursor-sample time alignment still holds.

## D. Smooth-capture safety
- Change the DEFAULT preset to "Balanced" (NOT Maximum) so a fresh install records smoothly.
- If MediaRecorder reports many dropped frames or the chosen mime isn't supported, fall back a tier
  and toast the user (non-blocking).
- Document clearly (in a short in-UI hint) that higher presets need a stronger PC, and that EXPORT
  quality is independent (you can record Balanced and still export high quality — though export
  can't add detail beyond what was captured; be honest about that in the hint).

## E. Keep EXPORT settings separate
Do not conflate with the export dialog (resolution/fps/quality up to 8K). Recording quality governs
the CAPTURED source; export governs the rendered output. Both exist independently.

## F. Verify
- node --check all touched JS; `npm test` GREEN (add/adjust unit tests for any new pure bitrate/scale
  helpers; don't weaken coverage). Run verify-ui-hooks + idcheck.
- Launch `npm start` and `npm start -- --editor` with --enable-logging ~15s; zero renderer console
  errors; kill.
- Rebuild installers: `npm run dist`; confirm exit 0 and fresh dist/ArcMotion-Setup-1.0.0.exe +
  dist/ArcMotion-Portable-1.0.0.exe (report sizes/timestamps).
- List what the user must confirm on real hardware (record on Performance vs Maximum; confirm
  Performance is smooth and Maximum is crisp on a strong PC).
