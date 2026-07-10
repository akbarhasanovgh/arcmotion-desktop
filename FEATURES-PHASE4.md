# ArcMotion — Phase 4 Spec: Floating Recorder Toolbar + Capture Upgrades

Goal: on app launch, show a compact floating recorder toolbar (like Motion's pill menu)
instead of the full window. The full editor window opens only AFTER a recording is stopped.
No new npm dependencies. Build on the current codebase (post-Phase-3); read the actual
files first — they are the source of truth.

## 1. Two-window architecture (electron/main.js)

- **Toolbar window** (created at app launch):
  frameless (`frame:false`), transparent (`transparent:true`), `alwaysOnTop:'screen-saver'`,
  `resizable:false`, `skipTaskbar:true`, small (~640×72), positioned bottom-center of the
  primary display. Loads `src/toolbar.html`. Draggable via CSS `-webkit-app-region: drag`
  on the pill body (controls marked `no-drag`).
- **Editor window** (the existing BrowserWindow): NOT created at launch. Created (or shown)
  only when a recording finishes, loading the existing src/index.html straight into the
  editor flow with the finished project. Keep a `--editor` CLI escape hatch: `npm start -- --editor`
  opens the classic full app (home view) directly, preserving the old flow for debugging.
- Recording data handoff: main process holds the stop payload (bounds/cursor/clicks/duration);
  the renderer video blob must move from toolbar renderer → main (as ArrayBuffer over IPC) →
  editor renderer (or write to a temp file and pass the path — temp file is more robust for
  multi-GB 4K blobs; prefer temp file: `fs.writeFileSync(tmp)`, pass path, editor loads via
  `fs.readFileSync` through a new IPC `project:load-temp` returning a Buffer, then Blob+objectURL.
  Clean temp files on app quit).
- While recording: hide or shrink the toolbar to a minimal "recording chip" (timer + stop +
  restart + cancel). It must NOT appear in the recording if possible: exclude via
  `win.setContentProtection(true)` on the toolbar window (Windows supports exclusion from capture).

## 2. Toolbar UI (src/toolbar.html + src/js/toolbar.js + reuse styles.css tokens)

A glassy dark pill, one row (matches the Motion screenshot):
- **✕ close** (quits app) on the left.
- **Display** button: opens a small popover listing displays (thumbnails from sources:list),
  click to arm display capture.
- **Area** button: area selection (see §3).
- **Camera ▾** dropdown: `navigator.mediaDevices.enumerateDevices()` videoinput list +
  "No camera". Selecting arms webcam overlay recording (see §5).
- **Microphone ▾** dropdown: audioinput devices + "No microphone".
- **Open Project** button: file picker for a previously exported/saved project — if project
  save/load (.motionlite JSON + webm path) isn't already implemented, implement minimal:
  editor "Save project" writes JSON {settings, zooms, segments, cursor…} + copies webm
  next to it; toolbar "Open Project" restores it into the editor window.
- **⏺ Record** primary button (gradient): starts countdown 3-2-1 overlay then recording.
- Recording state: pill collapses to: red pulsing dot + elapsed timer + Stop + Restart
  (discard current take, immediately start a new one) + Cancel (discard, back to idle toolbar).

## 3. Area selection

- "Area" spawns a fullscreen transparent frameless overlay window on the target display with
  a draggable/resizable selection rectangle (guide lines + 8 resize handles + drag body,
  dimmed outside), matching Motion's area recorder. Confirm with Enter, cancel with Esc.
- Store the selected rect (in DIP + physical px). Recording still captures the full display
  stream, but the editor crops to the selected rect (compositor already supports a source
  crop, or add `project.crop = {x,y,w,h}` in normalized coords and apply before compositing).

## 4. Countdown + capture

- 3-2-1 countdown overlay (on the target display) before capture starts, so the toolbar/UI
  can get out of the way.
- Recording uses the current full-resolution 60fps pipeline from recorder.js. Continue to
  poll cursor/clicks in main. Restart re-arms cleanly (reset cursor/clicks/timer).

## 5. Camera + microphone (feeds the existing v1.12 parity work)

- Camera: if a camera device is armed, capture it as a SECOND MediaRecorder / track and store
  a separate webcam clip; the editor overlays it (position, size, roundness, mirror, hide —
  these editor controls may already exist from Phase 3/parity; if not, add a Camera panel).
- Microphone: if armed, add the mic audio track to the screen MediaRecorder (recorder.js
  already supports an optional mic track — wire the chosen deviceId via
  `audio:{ deviceId:{ exact } }`).
- Audio visualizer: small live level meter in the toolbar when a mic is armed (WebAudio
  AnalyserNode). Nice-to-have; include if straightforward.

## 6. Editor side (mostly already built — integrate, don't rebuild)

The editor (index.html + editor.js) already has: backgrounds + blur + inset, cursor
customization, smart zooms, timeline with trim/cut/segments, spring-based animation controls,
export engine with resolution/fps/quality. Phase 4 must:
- Make the editor window open directly into the editor view with the handed-off project
  (skip the home/source-picker; that's now the toolbar's job).
- Apply `project.crop` (area recording) and webcam overlay if present.
- Keep the `--editor`/home flow working for direct launches.

## 7. Verification / quality bar

- `npm start` launches the FLOATING TOOLBAR (not the full window). Toolbar is draggable,
  frameless, transparent, on top.
- Record → (toolbar collapses, content-protected) → Stop → editor window opens with the video
  and ALL editing features working → export works.
- Restart and Cancel behave correctly. Close quits.
- Zero renderer console errors in BOTH windows. No new npm deps. Preserve deterministic
  compositor (preview === export).
- Two-window IPC: define channels clearly in preload for BOTH renderers (toolbar + editor).
  Guard against the editor window not existing yet, and toolbar being gone after handoff.

## 8. Explicitly OUT of scope (do not build)

- Cloud upload, accounts/auth, shareable links (local-first app).
- GIF export (needs deps).
