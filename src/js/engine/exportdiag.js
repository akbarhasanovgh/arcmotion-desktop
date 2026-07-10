// exportdiag.js — required export diagnostics (logged every export).

/**
 * @typedef {object} ExportDiagnostics
 * @property {number} totalExportMs
 * @property {string} engine  e.g. FAST_WEBCODECS | FAST_SEEK_WEBCODECS | FALLBACK_RGBA_FFMPEG
 * @property {boolean} webCodecsActive
 * @property {boolean} hardwareDecoder
 * @property {boolean} hardwareEncoder
 * @property {number} effectiveFps
 * @property {number} demuxMs
 * @property {number} probeMs
 * @property {number} decodeMs
 * @property {number} compositionMs
 * @property {number} videoFrameMs
 * @property {number} encodeWaitMs
 * @property {number} encodeCallMs
 * @property {number} ipcWriteMs
 * @property {number} encodeMs
 * @property {number} muxMs
 * @property {number} audioMs
 * @property {boolean} getImageDataPerFrame
 * @property {boolean} rawRgbaIpc
 * @property {boolean} perFrameSeek
 * @property {boolean} tiedTo16xPlayback
 * @property {string} [fallbackReason]
 * @property {number} [frames]
 * @property {number} [cacheHits]
 * @property {number} [cacheMisses]
 * @property {string} [pathBanner]
 * @property {string} [timingSummary]
 */

const STAGE_KEYS = [
  ['demuxMs', 'Demux/IVF'],
  ['probeMs', 'Encoder probe'],
  ['decodeMs', 'Decode'],
  ['compositionMs', 'Composite'],
  ['videoFrameMs', 'VideoFrame'],
  ['encodeWaitMs', 'Encode wait'],
  ['encodeCallMs', 'Encode call'],
  ['ipcWriteMs', 'IPC/chunk write'],
  ['muxMs', 'Mux'],
  ['audioMs', 'Audio'],
];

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
    demuxMs: 0,
    probeMs: 0,
    decodeMs: 0,
    compositionMs: 0,
    videoFrameMs: 0,
    encodeWaitMs: 0,
    encodeCallMs: 0,
    ipcWriteMs: 0,
    encodeMs: 0,
    muxMs: 0,
    audioMs: 0,
    getImageDataPerFrame: false,
    rawRgbaIpc: false,
    perFrameSeek: false,
    tiedTo16xPlayback: false,
    fallbackReason: '',
    frames: 0,
    cacheHits: 0,
    cacheMisses: 0,
    pathBanner: '',
    timingSummary: '',
    ...partial,
  };
}

function pct(part, total) {
  if (!(total > 0) || !(part > 0)) return 0;
  return Math.round((part / total) * 1000) / 10;
}

/** Build a stage table with ms + % of wall time (stages may overlap slightly). */
export function stageBreakdown(d) {
  const total = Math.max(1, Number(d.totalExportMs) || 0);
  return STAGE_KEYS.map(([key, label]) => {
    const ms = Math.round(Number(d[key]) || 0);
    return { key, label, ms, pct: pct(ms, total) };
  });
}

/** One-line UI summary: top stages by time. */
export function formatTimingSummary(d) {
  const stages = stageBreakdown(d)
    .filter((s) => s.ms > 0)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 4);
  if (!stages.length) return `${d.totalExportMs || 0} ms total`;
  const parts = stages.map((s) => `${s.label} ${s.ms}ms (${s.pct}%)`);
  return `${d.totalExportMs} ms · ${parts.join(' · ')}`;
}

export function finalizeDiagnostics(diag, totalFrames, wallMs, targetFps) {
  const d = { ...diag };
  d.totalExportMs = Math.round(wallMs);
  d.frames = totalFrames;
  for (const [key] of STAGE_KEYS) {
    d[key] = Math.round(d[key] || 0);
  }
  // encodeMs = sum of VideoFrame + wait + encode call + IPC (for legacy readers)
  const encodeParts =
    (d.videoFrameMs || 0) + (d.encodeWaitMs || 0) + (d.encodeCallMs || 0) + (d.ipcWriteMs || 0);
  d.encodeMs = Math.round(Math.max(Number(d.encodeMs) || 0, encodeParts));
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
  d.timingSummary = formatTimingSummary(d);
  return d;
}

/** Pretty console dump matching the user's Required Diagnostics section. */
export function formatDiagnosticsReport(d) {
  const stages = stageBreakdown(d);
  const stageLines = stages.map(
    (s) => `  ${s.label.padEnd(18)} ${String(s.ms).padStart(7)} ms  ${String(s.pct).padStart(5)}%`
  );
  const accounted = stages.reduce((sum, s) => sum + s.ms, 0);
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
    'Stage breakdown (ms / % of wall — stages may overlap):',
    ...stageLines,
    `  ${'Accounted'.padEnd(18)} ${String(accounted).padStart(7)} ms  ${String(pct(accounted, d.totalExportMs)).padStart(5)}%`,
    `  ${'Encode (combined)'.padEnd(18)} ${String(d.encodeMs || 0).padStart(7)} ms`,
    `Any getImageData per frame: ${d.getImageDataPerFrame}`,
    `Any raw RGBA IPC: ${d.rawRgbaIpc}`,
    `Any per-frame seek: ${d.perFrameSeek}`,
    `Still tied to 16× playback: ${d.tiedTo16xPlayback}`,
    `Cache hits/misses: ${d.cacheHits}/${d.cacheMisses}`,
    d.pathBanner,
    d.timingSummary ? `Timing: ${d.timingSummary}` : '',
    '————————————————————————————————————',
  ].filter(Boolean).join('\n');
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
