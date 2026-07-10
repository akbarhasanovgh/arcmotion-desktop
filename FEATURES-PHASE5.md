# ArcMotion — Phase 5 Spec: Export fixes, Preview render-scale, Cursor fixes & Screen Studio cursor features

Bug-fix + feature pass. Read CURRENT files first (post Phase 3/4): electron/main.js,
preload.js, src/js/exporter.js, src/js/engine/compositor.js, src/js/recorder.js,
src/js/editor.js, src/js/app.js, src/js/engine/springs.js, src/js/engine/autozoom.js.
No new npm deps. Preserve deterministic compositor (preview must match export at full scale).

## 1. FIX: MP4 export + 4K/8K export not working (HIGH PRIORITY)

Investigate and fix end-to-end. Likely culprits to check:
- **MP4**: `export:mp4` uses ffmpeg-static. Verify the binary path resolves in a packaged/dev
  run, that the temp webm is written before spawn, args are valid, and errors are surfaced to
  a toast instead of failing silently. Confirm ffmpeg-static is actually installed
  (node_modules). If missing, `npm install ffmpeg-static` is allowed (it's already a dep in
  package.json). Log ffmpeg stderr on failure.
- **4K/8K**: MediaRecorder + `canvas.captureStream(fps)` at 3840×2160 / 7680×4320 frequently
  fails silently because the VP9 bitrate/enc or a canvas that large stalls. Checks:
  - Verify the export canvas is actually sized to the chosen output (not clamped by DPR or CSS).
  - 8K especially: a single canvas frame is huge; ensure the canvas is offscreen and not
    attached/scaled in DOM. Consider OffscreenCanvas for export.
  - MediaRecorder may reject very high bitrates — clamp and verify `isTypeSupported`.
  - Ensure the recorder actually receives frames: pump the source <video> via
    requestVideoFrameCallback or a rAF loop drawing each frame; on very large canvases the
    real-time capture may drop everything → 0-byte blob. If real-time 8K capture is infeasible
    in-browser, implement a **frame-by-frame export**: seek the source video stepwise
    (1/fps), draw each frame through the compositor, capture via MediaRecorder requestData or
    accumulate frames and pipe to ffmpeg (image2 → mp4). Prefer the ffmpeg frame-pipe path for
    reliable 4K/8K: write PNG/raw frames to temp and let ffmpeg encode. This decouples export
    quality from real-time performance (also enables §2).
- Make the export dialog show accurate progress and a clear error toast with the reason on any
  failure. Never leave the user with a silent no-op.

## 2. FEATURE: Preview render-scale (edit fast on weak PCs, export full quality)

- Add a **Preview Quality** control in the editor UI: `Full (1/1)`, `1/2`, `1/4`, `1/8`,
  `1/16`, `1/32`. Default: Auto (pick based on source resolution — e.g. 4K → 1/4).
- ONLY the on-screen preview canvas uses the downscaled render (compositor renders to a
  smaller backing store; CSS upscales). Editing, scrubbing, zoom/cursor animation all run at
  the reduced internal resolution → fast on weak machines, looks slightly soft while editing.
- **Export always renders at the true chosen resolution** (1080p/4K/8K) regardless of preview
  scale. Make this explicit in the export dialog: a note like "Preview: 1/4 · Export: 4K".
- Implement via a `previewScale` factor applied to the preview canvas dims only; the compositor
  already scales all metrics by k = min(W/1920,H/1080), so it stays visually consistent.

## 3. FIX: real OS cursor baked into recording → double cursor in export (HIGH PRIORITY)

Root cause: the desktop capture stream records the REAL system cursor into the video, and the
compositor ALSO draws our custom cursor overlay → two cursors; and if the user hides the custom
cursor, the OS one still shows.
- Fix by capturing WITHOUT the system cursor so only our rendered cursor appears:
  - Preferred (Electron ≥ modern): use `session.setDisplayMediaRequestHandler` +
    `navigator.mediaDevices.getDisplayMedia({ video:{ cursor:'never' } })`, OR pass the
    Electron desktopCapturer path with a constraint that omits the cursor. Investigate what the
    installed Electron version supports.
  - If the chromeMediaSource path can't drop the cursor, try `getDisplayMedia` with
    `{ cursor: 'never' }` and Electron's request handler returning the chosen source.
  - Last-resort fallback if the OS cursor truly can't be excluded: default the custom cursor
    overlay to OFF (so there's a single, real cursor) and document it — but the GOAL is
    cursor:'never' capture + our beautiful rendered cursor on top.
- Ensure "Hide cursor" then means NO cursor at all (neither OS nor custom), which only works if
  capture excludes the OS cursor. Verify the whole matrix: custom-cursor ON (one rendered
  cursor), custom-cursor HIDDEN (no cursor), auto-hide-static (see §4).

## 4. Screen Studio cursor features (from reference images) — add/improve

Check which already exist from Phase 3 and improve; add the rest:
- **Smooth cursor movement** — already implemented (springs). Verify quality; expose a
  smoothness slider if not already.
- **Change cursor size after recording** — cursor scale slider (exists? verify, keep).
- **Automatically hide static cursor** — if the cursor is stationary for > N seconds
  (e.g. 2.5s), fade it out with animation; fade back in on movement. New toggle
  `autoHideStaticCursor`. Deterministic from cursorSmooth positions + time.
- **Loop cursor position** — optional toggle: near the end of the video, ease the cursor back
  toward its initial position (for loopable social clips). `loopCursor` toggle. Deterministic.
- **High-quality system cursors** — we render a crisp vector (Path2D) pointer already, which is
  inherently resolution-independent → this box is effectively checked; ensure it scales cleanly
  when cursor size is increased (no blur), and consider adding a couple of cursor styles
  (macOS arrow, macOS Tahoe) as a `cursorStyle` picker.
- **Motion blur** (from reference image): optional per-frame motion blur on fast cursor/zoom
  movement for a pro look. Implement as an optional toggle `motionBlur`: on the compositor,
  when enabled, blend a few sub-frame samples of the moving video/cursor transform (sample the
  zoom+cursor at t-δ … t and composite with decreasing alpha). Keep it deterministic and OFF by
  default (it's expensive); only apply meaningfully during motion. If too costly at 4K, gate it
  behind preview-scale and full only at export.
- **Webcam overlay zoom-out** (from reference): if webcam overlay exists (Phase 4), make the
  main video slightly scale/offset to avoid the cursor going under the selfie bubble — lower
  priority; implement if webcam overlay is present.

## 5. Verification
- `npm start` clean, zero console errors.
- Actually exercise export paths as far as possible headlessly: unit-test the bitrate/scale
  math; confirm ffmpeg spawns and produces a non-zero mp4 from a tiny synthetic webm.
- Confirm no element IDs referenced by JS are missing.
- Report: root causes found for the export + double-cursor bugs, the fixes, the new controls,
  and what was verified vs. left as a known limitation.
