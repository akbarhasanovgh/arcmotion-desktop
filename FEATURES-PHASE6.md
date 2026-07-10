# ArcMotion — Phase 6 Spec: Automated tests, QA pass, and Windows distribution (.exe / installer)

RUNS LAST, only after Phases 3→4→5→design refresh are all merged and the app is
feature-complete and stable. Testing/packaging a mid-flight codebase is wasted effort.
No behavior changes during QA except fixing bugs QA surfaces.

## Part A — Automated test suite (set up + run ALL)

The repo currently has NO automated tests. Add a lightweight harness (no heavy frameworks):
- Use Node's built-in `node:test` + `node:assert` (no new deps) for pure-logic units.
- **Unit tests** for deterministic engine logic (the parts that don't need a DOM):
  - `engine/springs.js`: smoothDamp converges, sampleAt binary search correctness, the
    offline resample pass respects the duration ceiling (regression test for the OOM crash —
    feed duration=Infinity and assert it clamps, doesn't hang).
  - `engine/autozoom.js`: clicks→zoom regions, dwell fallback on empty clicks, overlap merge,
    zoomAt easing bounds (level within [1, max]).
  - `engine/backgrounds.js`: every preset id resolves to a painter; count matches registry.
  - exporter bitrate/scale math + preview-scale math (pure functions — extract if needed).
  - recorder `bitrateFor` clamping; `normalizeSamples` maps bounds→0..1 and guards divide-by-0.
  - Project/segments math: kept-duration = sum of segments; segment split correctness.
- **DOM/integration smoke** (optional, only if easy without adding Playwright): a script that
  loads each module via `import()` under `--experimental-vm-modules` to catch load errors.
- Add `npm test` script running `node --test`. ALL tests must pass; fix any failures
  (prefer fixing the code if the test reveals a real bug, not weakening the test).

## Part B — QA pass (functional, systematic)

Produce a QA checklist file `QA-REPORT.md` and work through it, launching the app and doing
static + as-much-as-possible runtime verification. Cover:
- Launch: floating toolbar appears (Phase 4), frameless/transparent/on-top, draggable.
- Device pickers populate (camera/mic) or degrade gracefully when none.
- Area select overlay works; countdown runs; record → chip (stop/restart/cancel).
- Stop → editor window opens with the project; NO crash (regression: the duration-OOM bug).
- Editor: every control in every panel actually changes the preview (background types, blur,
  padding, radius, inset, shadow, cursor size/smoothness/hide/auto-hide/loop/rotate, zoom
  add/edit/delete/level/position, aspect ratio, preview-quality scale).
- Timeline: scrub, play/pause, speed, trim, split/cut, segment delete, zoom blocks.
- Cursor: exactly ONE cursor in preview/export (regression: double-cursor bug); hide = none.
- Export: WebM works; MP4 works; 4K and 8K actually produce valid non-zero files; progress +
  error toasts behave; preview-scale doesn't reduce export resolution.
- Presets save/apply/import/export.
- No renderer console errors in either window across the flow.
- Log every defect found; fix the fixable ones; list any known limitations clearly.

## Part C — Windows distribution (.exe / installer)

Package the Electron app into a shareable Windows build using **electron-builder**
(add as devDependency; `npm install --save-dev electron-builder`).
- Add build config (in package.json `build` block or electron-builder.yml):
  - `appId` e.g. `com.motionlite.app`, `productName: "ArcMotion"`.
  - Targets: **NSIS installer** (`.exe` setup, per-user, allowToChangeInstallationDirectory,
    create desktop + start-menu shortcuts) AND a **portable** `.exe`.
  - `win.icon`: add a real multi-resolution `.ico` (16→256) at `build/icon.ico` — generate a
    simple branded ArcMotion mark if none exists (do NOT ship a placeholder that breaks build).
  - Bundle ffmpeg-static correctly: ensure the ffmpeg binary is unpacked
    (`asarUnpack` the ffmpeg-static path) so `export:mp4` works in the packaged app — VERIFY
    the path resolution logic in main.js handles the packaged (app.asar.unpacked) location.
  - Native optional dep (uiohook-napi) is NOT installed — ensure the app still builds and runs
    without it (it already degrades gracefully).
- Add scripts: `"dist": "electron-builder --win"`, `"pack": "electron-builder --dir"`.
- **Code signing**: real signing needs a paid certificate (the reference product signs under an
  org name). Document how to sign (`CSC_LINK`/`CSC_KEY_PASSWORD` env or `win.certificateFile`),
  but build UNSIGNED by default so it works without a cert. Note the SmartScreen warning users
  will see on an unsigned build and how signing removes it.
- Run `npm run pack` (dir build, fast) to verify the build pipeline succeeds and the unpacked
  app launches. Optionally run full `npm run dist` to produce the installer if time/space allow;
  report the output path(s) under `dist/`.

## Deliverable
Report: tests added + pass/fail, QA defects found & fixed (and any remaining), the packaging
config, whether `pack`/`dist` succeeded, the installer/exe output location, and clear
instructions for the user to build + share the app (and the signing caveat).
