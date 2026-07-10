# ArcMotion — Architecture

A modern screen recorder + editor for Windows (Electron). Original work, inspired by the
"beautiful screen recording" product category (Screen Studio / Motion style).

## Layers

1. **Main process** (`electron/main.js`) — DONE
   - Window management, `desktopCapturer` source listing.
   - Global cursor polling at ~120Hz while recording (`recording:start` / `recording:stop`),
     returns `{ bounds, cursor[], clicks[], duration }`. Bounds include `pxWidth/pxHeight`
     (physical pixels) and `scale` for DPI mapping.
   - `file:save` (webm) and `export:mp4` (ffmpeg-static transcode) IPC.
   - Optional `uiohook-napi` click hook; MUST degrade gracefully when absent
     (fall back to dwell-based auto-zoom).

2. **Preload bridge** (`electron/preload.js`) — DONE
   - `window.motion = { listSources, startRecording, stopRecording, saveFile, exportMp4 }`.

3. **Renderer app** (`src/`) — plain HTML/CSS/JS ES modules, NO framework, NO bundler.
   - `src/index.html` — app shell, three views: Home (source picker), Recording (live), Editor.
   - `src/styles.css` — design system (below).
   - `src/js/app.js` — view router + app state machine (home → recording → editor).
   - `src/js/recorder.js` — getUserMedia with `chromeMediaSourceId`, MediaRecorder (webm/vp9,
     fallback vp8), collects mic audio optionally; on stop, produces
     `{ videoBlob, cursorData, clicks, bounds, duration }` = a **Project**.
   - `src/js/engine/compositor.js` — THE CORE. Pure canvas renderer:
     `renderFrame(ctx, project, timeMs, settings)` draws: background → shadow →
     rounded-corner video frame (with padding/scale) → zoom transform → cursor overlay →
     click ripples. Deterministic given (time, settings) so preview and export are identical.
   - `src/js/engine/springs.js` — critically-damped spring / `smoothDamp` helpers used for
     cursor smoothing AND zoom pan-zoom interpolation. Precompute smoothed cursor path from
     raw samples (offline pass), don't simulate live during export.
   - `src/js/engine/autozoom.js` — generates zoom keyframes: from `clicks[]` when available,
     else dwell detection (cursor velocity below threshold for >600ms ⇒ zoom target).
     Output: `[{ tStart, tEnd, cx, cy, level }]` in normalized video coords. Merge overlapping,
     ease in/out via springs. User can delete/add zooms on the timeline.
   - `src/js/engine/backgrounds.js` — background painters: macOS-style wallpaper gradients
     (at least 8 presets: sequoia-like mesh/linear gradients), solid colors, custom image
     upload. Each preset = function(ctx, w, h).
   - `src/js/editor.js` — editor UI wiring: preview canvas (requestAnimationFrame playback of
     the recorded <video> element through the compositor), timeline with playhead, trim
     handles, zoom-region blocks (click to select, drag edges, Delete key removes),
     settings panels (background, padding 0–160px, corner radius, shadow, cursor size/
     smoothness, zoom intensity).
   - `src/js/exporter.js` — offline frame-by-frame export (Phase 5): seek the source video
     one output frame at a time through the compositor at the TRUE chosen resolution and
     stream raw RGBA frames to main, where ffmpeg-static encodes MP4 (libx264) or WebM
     (libvpx-vp9). Reliable at 4K/8K, independent of realtime performance. Falls back to
     `canvas.captureStream` + MediaRecorder (WebM only) when ffmpeg is missing. Shows
     progress; respects segments/trim. Pure math lives in `src/js/engine/exportmath.js`
     (unit-tested via `npm test`).

## Design system (must look premium)

- Dark theme: bg `#0b0d12`, panels `#12151d`, borders `rgba(255,255,255,.07)`,
  accent gradient indigo→violet (`#6366f1` → `#a855f7`), text `#e7eaf2` / muted `#8b91a3`.
- Font: Inter via system stack (`Inter, Segoe UI, system-ui`). Rounded corners 10–14px,
  soft shadows, subtle hover transitions (150ms). Custom slim scrollbars.
- Home view: hero header "ArcMotion", grid of source thumbnails as cards, mic toggle,
  big gradient "Start Recording" button.
- Editor: left = preview canvas (letterboxed, checkered-free, canvas is 16:9 output),
  right = settings sidebar (collapsible sections), bottom = timeline bar.
- Recording view: minimal — pulsing red dot, elapsed timer, big Stop button.

## Data contracts

Project = {
  videoUrl (objectURL), videoW, videoH, durationMs,
  bounds { x,y,width,height,scale,pxWidth,pxHeight },
  cursorRaw [{t,x,y}] (global screen coords → normalize via bounds),
  cursorSmooth [{t,x,y}] (normalized 0..1 in video space, precomputed),
  clicks [{t,x,y}] (normalized),
  trim { inMs, outMs },
  zooms [{tStart,tEnd,cx,cy,level}],
  settings { backgroundId, bgImage?, padding, radius, shadow, cursorScale,
             cursorSmoothness, zoomEnabled, outputW:1920, outputH:1080 }
}

## Quality bar

- No dead buttons: every visible control works.
- Recording→editor flow works even with zero clicks captured (dwell fallback).
- Cursor overlay drawn as a crisp vector macOS-style pointer (Path2D), scales with zoom.
- Export produces a playable webm; mp4 button uses ffmpeg-static if installed, with a
  clear error toast if not.
- App must launch cleanly with `npm start` on Windows.
