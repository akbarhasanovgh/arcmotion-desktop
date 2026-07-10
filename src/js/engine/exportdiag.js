// exportdiag.js — required export diagnostics (logged every export).

/**
 * @typedef {object} ExportDiagnostics
 * @property {number} totalExportMs
 * @property {string} engine  e.g. FAST_WEBCODECS | FAST_SEEK_WEBCODECS | FALLBACK_RGBA_FFMPEG
 * @property {boolean} webCodecsActive
 * @property {boolean} hardwareDecoder
 * @property {boolean} hardwareEncoder
 * @property {number} effectiveFps
 * @property {number} probeMs
 * @property {number} demuxMs
 * @property {number} mainDecodeMs
 * @property {number} cameraDecodeMs
 * @property {number} backgroundSeekMs
 * @property {number} decodeMs  legacy sum of decode stages
 * @property {number} compositionMs
 * @property {number} videoFrameCreateMs
 * @property {number} encodeQueueWaitMs
 * @property {number} encodeSubmitMs
 * @property {number} encodedChunkFlushMs
 * @property {number} ipcBackpressureMs
 * @property {number} encoderFlushMs
 * @property {number} encodeMs  combined encode boundary (legacy)
 * @property {number} audioPrepareMs
 * @property {number} audioMuxMs
 * @property {number} audioMs
 * @property {number} mp4FinalizeMs
 * @property {number} finalFileWriteMs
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
 * @property {string} [timingSummary]
 * @property {string} [hwProfileReason]
 */

/** Ordered stage keys for the report table (label, key). */
const STAGE_KEYS = [
  ['probeMs', 'probeMs'],
  ['demuxMs', 'demuxMs'],
  ['mainDecodeMs', 'mainDecodeMs'],
  ['cameraDecodeMs', 'cameraDecodeMs'],
  ['backgroundSeekMs', 'backgroundSeekMs'],
  ['compositionMs', 'compositionMs'],
  ['videoFrameCreateMs', 'videoFrameCreateMs'],
  ['encodeQueueWaitMs', 'encodeQueueWaitMs'],
  ['encodeSubmitMs', 'encodeSubmitMs'],
  ['encodedChunkFlushMs', 'encodedChunkFlushMs'],
  ['ipcBackpressureMs', 'ipcBackpressureMs'],
  ['encoderFlushMs', 'encoderFlushMs'],
  ['audioPrepareMs', 'audioPrepareMs'],
  ['audioMuxMs', 'audioMuxMs'],
  ['mp4FinalizeMs', 'mp4FinalizeMs'],
  ['finalFileWriteMs', 'finalFileWriteMs'],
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
    probeMs: 0,
    demuxMs: 0,
    mainDecodeMs: 0,
    cameraDecodeMs: 0,
    backgroundSeekMs: 0,
    decodeMs: 0,
    compositionMs: 0,
    videoFrameCreateMs: 0,
    encodeQueueWaitMs: 0,
    encodeSubmitMs: 0,
    encodedChunkFlushMs: 0,
    ipcBackpressureMs: 0,
    encoderFlushMs: 0,
    // Legacy aliases kept in sync by finalizeDiagnostics
    videoFrameMs: 0,
    encodeWaitMs: 0,
    encodeCallMs: 0,
    ipcWriteMs: 0,
    encodeMs: 0,
    audioPrepareMs: 0,
    audioMuxMs: 0,
    audioMs: 0,
    mp4FinalizeMs: 0,
    finalFileWriteMs: 0,
    muxMs: 0,
    getImageDataPerFrame: false,
    rawRgbaIpc: false,
    perFrameSeek: false,
    tiedTo16xPlayback: false,
    fallbackReason: '',
    hwProfileReason: '',
    frames: 0,
    cacheHits: 0,
    cacheMisses: 0,
    pathBanner: '',
    timingSummary: '',
    bottleneckRanking: [],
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

/** Rank stages by cost (descending), excluding zeros. */
export function bottleneckRanking(d) {
  return stageBreakdown(d)
    .filter((s) => s.ms > 0)
    .sort((a, b) => b.ms - a.ms)
    .map((s, i) => ({
      rank: i + 1,
      key: s.key,
      label: s.label,
      ms: s.ms,
      pct: s.pct,
    }));
}

/** One-line UI summary: top stages by time. */
export function formatTimingSummary(d) {
  const stages = bottleneckRanking(d).slice(0, 4);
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

  // Keep decodeMs as the sum of per-source decode/seek stages.
  d.decodeMs = Math.round(
    (d.mainDecodeMs || 0) + (d.cameraDecodeMs || 0) + (d.backgroundSeekMs || 0)
  );
  // Legacy aliases for older readers / tests.
  d.videoFrameMs = d.videoFrameCreateMs;
  d.encodeWaitMs = d.encodeQueueWaitMs;
  d.encodeCallMs = d.encodeSubmitMs;
  d.ipcWriteMs = Math.round((d.encodedChunkFlushMs || 0) + (d.ipcBackpressureMs || 0));
  d.audioMs = Math.round((d.audioPrepareMs || 0) + (d.audioMuxMs || 0));
  d.muxMs = Math.round(
    Math.max(Number(d.muxMs) || 0, (d.mp4FinalizeMs || 0) + (d.encoderFlushMs || 0))
  );

  const encodeParts =
    (d.videoFrameCreateMs || 0)
    + (d.encodeQueueWaitMs || 0)
    + (d.encodeSubmitMs || 0)
    + (d.encodedChunkFlushMs || 0)
    + (d.ipcBackpressureMs || 0)
    + (d.encoderFlushMs || 0);
  d.encodeMs = Math.round(Math.max(Number(d.encodeMs) || 0, encodeParts));

  d.targetFps = Math.max(0, Number(targetFps) || Number(d.targetFps) || 0);
  d.effectiveFps =
    wallMs > 0 ? Math.round((totalFrames / wallMs) * 1000 * 10) / 10 : 0;
  d.realtimeFactor =
    d.targetFps > 0
      ? Math.round((d.effectiveFps / d.targetFps) * 100) / 100
      : 0;

  d.bottleneckRanking = bottleneckRanking(d);

  const modeTag = d.exportMode === 'fast' ? 'Fast' : 'High';
  const isFast = String(d.engine || '').startsWith('FAST');
  d.pathBanner = isFast
    ? `${modeTag} · FAST PATH (${d.engine}) · ${d.effectiveFps} fps (${d.realtimeFactor}× rt)`
    : `FALLBACK PATH: ${d.fallbackReason || d.engine}`;
  d.timingSummary = formatTimingSummary(d);
  return d;
}

/** Pretty console dump — ARC MOTION EXPORT REPORT with bottleneck ranking. */
export function formatDiagnosticsReport(d) {
  const stages = stageBreakdown(d);
  const stageLines = stages.map(
    (s) => `  ${s.label.padEnd(22)} ${String(s.ms).padStart(7)} ms  ${String(s.pct).padStart(5)}%`
  );
  const accounted = stages.reduce((sum, s) => sum + s.ms, 0);
  const rank = (d.bottleneckRanking && d.bottleneckRanking.length)
    ? d.bottleneckRanking
    : bottleneckRanking(d);
  const rankLines = rank.length
    ? rank.map((r) => `  #${r.rank} ${r.label.padEnd(22)} ${String(r.ms).padStart(7)} ms  (${r.pct}%)`)
    : ['  (no timed stages)'];

  return [
    '======== ARC MOTION EXPORT REPORT ========',
    `Total export time: ${d.totalExportMs} ms`,
    `Export mode: ${d.exportMode || 'quality'}`,
    `Actual export engine: ${d.engine}`,
    `WebCodecs active: ${d.webCodecsActive}`,
    `Hardware decoder: ${d.hardwareDecoder}`,
    `Hardware encoder: ${d.hardwareEncoder}`,
    d.hwProfileReason ? `HW profile: ${d.hwProfileReason}` : '',
    `Effective FPS: ${d.effectiveFps} (target ${d.targetFps || '?'})`,
    `Realtime factor: ${d.realtimeFactor}×`,
    `Frames: ${d.frames || 0}`,
    'Stage breakdown (ms / % of wall — stages may overlap):',
    ...stageLines,
    `  ${'Accounted'.padEnd(22)} ${String(accounted).padStart(7)} ms  ${String(pct(accounted, d.totalExportMs)).padStart(5)}%`,
    `  ${'Encode (combined)'.padEnd(22)} ${String(d.encodeMs || 0).padStart(7)} ms`,
    'Bottleneck ranking (highest cost first):',
    ...rankLines,
    `Any getImageData per frame: ${d.getImageDataPerFrame}`,
    `Any raw RGBA IPC: ${d.rawRgbaIpc}`,
    `Any per-frame seek: ${d.perFrameSeek}`,
    `Still tied to 16× playback: ${d.tiedTo16xPlayback}`,
    `Cache hits/misses: ${d.cacheHits}/${d.cacheMisses}`,
    d.fallbackReason ? `Fallback reason: ${d.fallbackReason}` : '',
    d.pathBanner,
    d.timingSummary ? `Timing: ${d.timingSummary}` : '',
    '==========================================',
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
