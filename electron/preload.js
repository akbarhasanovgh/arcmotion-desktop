const { contextBridge, ipcRenderer } = require('electron');

// Window-specific arguments passed by main via webPreferences.additionalArguments
// (e.g. the initial rect for the area overlay, countdown seconds).
function argValue(prefix) {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
}

contextBridge.exposeInMainWorld('motion', {
  // Host OS platform (e.g. 'win32', 'darwin', 'linux'). Used by the capture
  // path: on Windows, Chromium often still bakes the OS cursor into frames
  // even when getDisplayMedia reports cursor:'never', so we run CursorEraser.
  platform: process.platform,

  // ---- shared / classic (editor + toolbar) ----
  listSources: (opts) => ipcRenderer.invoke('sources:list', opts),
  getDisplayBounds: (opts) => ipcRenderer.invoke('display:bounds', opts),
  startRecording: (opts) => ipcRenderer.invoke('recording:start', opts),
  stopRecording: () => ipcRenderer.invoke('recording:stop'),
  saveFile: (payload) => ipcRenderer.invoke('file:save', payload),
  // payload: { data, options?: { quality, fps } } — options optional for back-compat.
  exportMp4: (payload) => ipcRenderer.invoke('export:mp4', payload),

  // ---- Phase 5: cursor-less capture + frame-by-frame export ----
  // Arm the desktop source that the next getDisplayMedia() call should get.
  armCapture: (sourceId) => ipcRenderer.invoke('capture:arm', { sourceId }),
  // Capture-session active flag (pauses nonessential editor idle work).
  setCaptureActive: (active) => ipcRenderer.invoke('capture:set-active', { active: !!active }),
  getCaptureHealth: () => ipcRenderer.invoke('capture:get-health'),
  onMfReserveFailure: (cb) => {
    const listener = (_evt, payload) => cb(payload || {});
    ipcRenderer.on('capture:mf-reserve-failure', listener);
    return () => ipcRenderer.removeListener('capture:mf-reserve-failure', listener);
  },
  // ffmpeg availability probe: { ok, path, reason }.
  ffmpegCheck: () => ipcRenderer.invoke('ffmpeg:check'),
  isDev: process.argv.includes('--dev'),
  // Save As before export starts — returns { ok, filePath } or { canceled }.
  exportPickSavePath: (opts) => ipcRenderer.invoke('export:pick-save-path', opts),
  // Frame pipe: begin → write-frame / write-frames (raw RGBA) × N → end → save.
  // opts may include destPath (chosen via exportPickSavePath) to skip a second dialog.
  exportBeginFrames: (opts) => ipcRenderer.invoke('export:begin-frames', opts),
  exportWriteFrame: (id, data) => ipcRenderer.invoke('export:write-frame', { id, data }),
  // Batched variant — one round-trip for several frames (same encode path).
  exportWriteFrames: (id, frames) => ipcRenderer.invoke('export:write-frames', { id, frames }),
  exportEndFrames: (id) => ipcRenderer.invoke('export:end-frames', { id }),
  // WebCodecs path: AVCC H.264 samples (in-process MP4 mux) or VP9 IVF frames.
  exportBeginEncoded: (opts) => ipcRenderer.invoke('export:begin-encoded', opts),
  exportWriteEncoded: (id, chunks, description) =>
    ipcRenderer.invoke('export:write-encoded', { id, chunks, description }),
  exportEndEncoded: (id, expectedFrames) =>
    ipcRenderer.invoke('export:end-encoded', { id, expectedFrames }),
  exportSaveResult: (id, defaultName) =>
    ipcRenderer.invoke('export:save-result', { id, defaultName }),
  exportAbort: (id) => ipcRenderer.invoke('export:abort', { id }),
  // Mux the original captured audio (source webm ArrayBuffer) into the encoded
  // frame-pipe output for the no-split case. opts: { inMs, outMs, format }.
  exportMuxAudio: (id, data, opts) =>
    ipcRenderer.invoke('export:mux-audio', { id, data, ...(opts || {}) }),
  // Extract/encode audio while frames render (same codecs as mux); mux then copies.
  exportPrepareAudio: (id, data, opts) =>
    ipcRenderer.invoke('export:prepare-audio', { id, data, ...(opts || {}) }),
  // Sequential decode: remux source → IVF (stream-copy), return IVF bytes.
  exportDemuxSource: (data) => ipcRenderer.invoke('export:demux-source', { data }),
  // Encoded segment cache (dirty-range reuse).
  exportCacheList: () => ipcRenderer.invoke('export:cache-list'),
  exportCacheGet: (hash) => ipcRenderer.invoke('export:cache-get', { hash }),
  exportCachePut: (hash, data, meta) =>
    ipcRenderer.invoke('export:cache-put', { hash, data, meta }),
  exportCacheInvalidate: (opts) => ipcRenderer.invoke('export:cache-invalidate', opts || {}),

  // ---- Phase 4: two-window architecture ----
  // Boot info: { classic: bool, pending: meta|null }. The editor renderer uses
  // it to decide between the classic home flow and loading a handed-off
  // recording straight into the editor view.
  getBoot: () => ipcRenderer.invoke('app:get-boot'),
  quitApp: () => ipcRenderer.invoke('app:quit'),

  // ---- license activation ----
  getLicenseStatus: () => ipcRenderer.invoke('license:get-status'),
  activateLicense: (key) => ipcRenderer.invoke('license:activate', { key }),
  deactivateLicense: () => ipcRenderer.invoke('license:deactivate'),
  openPurchasePage: () => ipcRenderer.invoke('license:open-purchase'),
  openSupportEmail: () => ipcRenderer.invoke('license:open-support'),

  // Deprecated no-op (the toolbar window height is fixed now); kept so older
  // callers don't hit a missing method.
  toolbarResize: (height) => ipcRenderer.invoke('toolbar:resize', { height }),
  // Fit the toolbar window WIDTH to the measured pill/chip (re-centered,
  // bottom-anchored) so neither end is clipped.
  toolbarFit: (width) => ipcRenderer.invoke('toolbar:fit', { width }),
  // Toggle mouse capture for the (mostly transparent) toolbar window so empty
  // areas click through to the desktop while the pill/popovers stay usable.
  toolbarSetInteractive: (interactive) =>
    ipcRenderer.invoke('toolbar:set-interactive', { interactive }),

  // Hide/show the recorder window during capture. Hiding removes the pill/chip
  // from the screen (and from every capture path) while keeping the renderer's
  // MediaRecorder alive; it also arms/disarms the global recording shortcuts.
  setRecorderVisible: (visible) =>
    ipcRenderer.invoke('toolbar:set-visible', { visible }),
  // Subscribe to global-shortcut recording commands ({ action: 'stop' |
  // 'restart' | 'cancel' }) delivered while the recorder window is hidden.
  onRecorderCommand: (cb) => {
    const listener = (_evt, payload) => cb(payload || {});
    ipcRenderer.on('recorder:command', listener);
    return () => ipcRenderer.removeListener('recorder:command', listener);
  },

  // Recording handoff: toolbar → main (temp file) → editor.
  // payload: { video: ArrayBuffer, webcam?: ArrayBuffer, meta: object }
  handoffRecording: (payload) => ipcRenderer.invoke('recording:handoff', payload),
  // which: 'video' | 'webcam' → Uint8Array (or null)
  loadTemp: (which) => ipcRenderer.invoke('project:load-temp', { which }),

  // Area selection overlay: returns { dip, px, norm, displayId } or null.
  selectArea: (opts) => ipcRenderer.invoke('area:select', opts),
  // 3-2-1 countdown on the target display; resolves when finished.
  runCountdown: (opts) => ipcRenderer.invoke('countdown:run', opts),

  // Minimal project save/open (.motionlite JSON + webm alongside).
  saveProject: (payload) => ipcRenderer.invoke('project:save', payload),
  openProject: () => ipcRenderer.invoke('project:open'),

  // ---- overlay-window internals ----
  areaConfirm: (rect) => ipcRenderer.send('area:confirm', rect),
  areaCancel: () => ipcRenderer.send('area:cancel'),
  countdownDone: () => ipcRenderer.send('countdown:done'),
  // Initial rect for the area overlay (normalized), if re-editing a selection.
  areaInitial: () => {
    const raw = argValue('--motion-area-initial=');
    if (!raw) return null;
    try { return JSON.parse(decodeURIComponent(raw)); } catch (_) { return null; }
  },
  countdownSeconds: () => {
    const raw = argValue('--motion-countdown=');
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 3;
  },
});
