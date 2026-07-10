// exportdiag.js — required export diagnostics (logged every export).

/**
 * @typedef {object} ExportDiagnostics
 * @property {number} totalExportMs
 * @property {string} engine  e.g. FAST_WEBCODECS | FAST_SEEK_WEBCODECS | FALLBACK_RGBA_FFMPEG
 * @property {boolean} webCodecsActive
 * @property {boolean} hardwareDecoder
 * @property {boolean} hardwareEncoder
 * @property {number} effectiveFps
 * @property {number} decodeMs
 * @property {number} compositionMs
 * @property {number} encodeMs
 * @property {number} muxMs
 * @property {boolean} getImageDataPerFrame
 * @property {boolean} rawRgbaIpc
 * @property {boolean} perFrameSeek
 * @property {boolean} tiedTo16xPlayback
 * @property {string} [fallbackReason]
 * @property {number} [frames]
 * @property {number} [cacheHits]
 * @property {number} [cacheMisses]
 * @property {string} [pathBanner]
 */

export function emptyDiagnostics(partial = {}) {
  return {
    totalExportMs: 0,
    engine: 'UNKNOWN',
    exportMode: 'quality',
    webCodecsActive: false,
    hardwareDecoder: false,
    hardwareEncoder: false,
    effectiveFps: 0,
    realtimeFactor: 0,
    targetFps: 0,
    decodeMs: 0,
    compositionMs: 0,
    encodeMs: 0,
    muxMs: 0,
    getImageDataPerFrame: false,
    rawRgbaIpc: false,
    perFrameSeek: false,
    tiedTo16xPlayback: false,
    fallbackReason: '',
    frames: 0,
    cacheHits: 0,
    cacheMisses: 0,
    pathBanner: '',
    ...partial,
  };
}

export function finalizeDiagnostics(diag, totalFrames, wallMs, targetFps) {
  const d = { ...diag };
  d.totalExportMs = Math.round(wallMs);
  d.frames = totalFrames;
  d.decodeMs = Math.round(d.decodeMs || 0);
  d.compositionMs = Math.round(d.compositionMs || 0);
  d.encodeMs = Math.round(d.encodeMs || 0);
  d.muxMs = Math.round(d.muxMs || 0);
  d.targetFps = Math.max(0, Number(targetFps) || Number(d.targetFps) || 0);
  d.effectiveFps =
    wallMs > 0 ? Math.round((totalFrames / wallMs) * 1000 * 10) / 10 : 0;
  d.realtimeFactor =
    d.targetFps > 0
      ? Math.round((d.effectiveFps / d.targetFps) * 100) / 100
      : 0;
  const modeTag = d.exportMode === 'fast' ? 'Fast' : 'High';
  const isFast = String(d.engine || '').startsWith('FAST');
  d.pathBanner = isFast
    ? `${modeTag} · FAST PATH (${d.engine}) · ${d.effectiveFps} fps (${d.realtimeFactor}× rt)`
    : `FALLBACK PATH: ${d.fallbackReason || d.engine}`;
  return d;
}

/** Pretty console dump matching the user's Required Diagnostics section. */
export function formatDiagnosticsReport(d) {
  return [
    '——— ArcMotion Export Diagnostics ———',
    `Total export time: ${d.totalExportMs} ms`,
    `Export mode: ${d.exportMode || 'quality'}`,
    `Actual export engine: ${d.engine}`,
    `WebCodecs active: ${d.webCodecsActive}`,
    `Hardware decoder: ${d.hardwareDecoder}`,
    `Hardware encoder: ${d.hardwareEncoder}`,
    `Effective FPS: ${d.effectiveFps} (target ${d.targetFps || '?'})`,
    `Realtime factor: ${d.realtimeFactor}×`,
    `Decode/Composition/Encode/Mux times: ${d.decodeMs}/${d.compositionMs}/${d.encodeMs}/${d.muxMs} ms`,
    `Any getImageData per frame: ${d.getImageDataPerFrame}`,
    `Any raw RGBA IPC: ${d.rawRgbaIpc}`,
    `Any per-frame seek: ${d.perFrameSeek}`,
    `Still tied to 16× playback: ${d.tiedTo16xPlayback}`,
    `Cache hits/misses: ${d.cacheHits}/${d.cacheMisses}`,
    d.pathBanner,
    '————————————————————————————————————',
  ].join('\n');
}

export function logExportDiagnostics(d, { isDev = false } = {}) {
  const report = formatDiagnosticsReport(d);
  console.log(report);
  if (isDev) {
    console.log(`%c${d.pathBanner}`, isFastEngine(d.engine)
      ? 'color:#34d399;font-weight:bold'
      : 'color:#fbbf24;font-weight:bold');
  }
  return report;
}

export function isFastEngine(engine) {
  return String(engine || '').startsWith('FAST');
}
