// exportmath.js — pure math shared by the exporter and the editor
// (no DOM access; unit-testable under plain Node).

// Bits-per-pixel-per-frame for offline export. Screen UI + camera zoom/pan is
// high-motion for H.264 (nearly every macroblock changes) — the old 0.08–0.12
// ladder (~10–15 Mbps @1080p60) produced classic macroblocking / chroma bleed
// under zoom-out even when the canvas preview looked clean.
// Slightly higher than the post-macroblock pass: sharp UI text + webcam PIP
// still ring under 4:2:0 at the previous floor during scroll/zoom-out.
export const QUALITY_BPP = { standard: 0.16, high: 0.26, ultra: 0.34, max: 0.42 };
export const MIN_BITRATE = 14_000_000;
// Headroom for 8K quality tiers (Level 6.2 High MaxBR is 1 Gbps).
export const MAX_BITRATE = 800_000_000;
/** Extra bitrate when webcam PIP is composited (second moving region). */
export const CAMERA_BITRATE_MULT = 1.15;
/** Extra bitrate when zoom/camera-path motion is enabled. */
export const ZOOM_BITRATE_MULT = 1.10;
/**
 * Fast export mode bitrate scale vs High-quality path.
 * Near-parity with High — HW encode still needs headroom for zoom/UI motion;
 * the old 0.88 cut invited macroblocks under camera pan.
 */
export const FAST_BITRATE_SCALE = 0.95;

/** Keyframe interval (seconds) for offline export — short enough to limit
 *  P-frame drift during continuous zoom/cursor-follow motion. */
export const EXPORT_GOP_SECONDS = 1;
/**
 * Fast mode GOP: 1.5s — shorter than the old 2s so zoom/UI motion gets more
 * IDRs without the High-mode 1s tax on every clip.
 */
export const FAST_EXPORT_GOP_SECONDS = 1.5;

/**
 * Encode-queue / IPC batch sizing from device tier + export mode.
 * Larger queues keep decode/composite overlapping encode (avoid starvation
 * on tiny limits) without unbounded memory growth.
 * @param {'fast'|'quality'} mode
 * @param {'high'|'medium'|'low'} [tier]
 */
export function exportPipelineLimits(mode, tier) {
  const isFast = mode === 'fast';
  const t = tier === 'high' || tier === 'medium' || tier === 'low' ? tier : 'medium';
  if (isFast) {
    if (t === 'high') return { encodeQueueLimit: 96, encodedBatch: 64, maxPendingWrites: 10 };
    if (t === 'low') return { encodeQueueLimit: 48, encodedBatch: 32, maxPendingWrites: 6 };
    return { encodeQueueLimit: 72, encodedBatch: 48, maxPendingWrites: 8 };
  }
  // High quality (often SW): still need deep queues so OpenH264 doesn't stall
  // the composite loop — starvation → dropped cadence / hitchy motion.
  if (t === 'high') return { encodeQueueLimit: 64, encodedBatch: 48, maxPendingWrites: 8 };
  if (t === 'low') return { encodeQueueLimit: 40, encodedBatch: 24, maxPendingWrites: 5 };
  return { encodeQueueLimit: 48, encodedBatch: 32, maxPendingWrites: 6 };
}

/** @typedef {'fast'|'quality'} ExportMode */

// Fixed aspect choices → width/height ratio.
export const ASPECTS = { '16:9': 16 / 9, '9:16': 9 / 16, '4:3': 4 / 3, '1:1': 1 };

export function even(n) {
  return Math.max(2, 2 * Math.round(n / 2));
}

/**
 * Base output dimensions (1080p-equivalent: shorter side = 1080) for the
 * project's aspect setting. 'auto' follows the source video's aspect
 * (cropped region's aspect for area recordings).
 */
export function baseDims(project, aspect) {
  let ratio;
  if (aspect && ASPECTS[aspect]) {
    ratio = ASPECTS[aspect];
  } else {
    const c = project.crop;
    const vw = (project.videoW || 1920) * (c && c.w > 0.005 ? c.w : 1);
    const vh = (project.videoH || 1080) * (c && c.h > 0.005 ? c.h : 1);
    ratio = vw / vh;
  }
  if (ratio >= 1) return { w: even(1080 * ratio), h: 1080 };
  return { w: 1080, h: even(1080 / ratio) };
}

/**
 * Map a resolution choice ('auto' | '720' | '1080' | '1440' | '2160' | '4320')
 * to output canvas dimensions: the aspect-derived base dims multiplied by the
 * chosen resolution. 'auto' matches the source's pixel density.
 */
export function resolveDims(project, resolution) {
  return resolveDimsForAspect(project, resolution, project.settings && project.settings.aspect);
}

/**
 * Resolve output dimensions for a specific aspect override (used by multi-aspect
 * batch export such as 16:9 + 9:16 without mutating project.settings).
 */
export function resolveDimsForAspect(project, resolution, aspect) {
  const base = baseDims(project, aspect);
  let scale;
  if (resolution === 'auto') {
    const shortSide = Math.min(project.videoW || 1920, project.videoH || 1080);
    scale = Math.max(1, shortSide / 1080);
  } else {
    scale = (parseInt(resolution, 10) || 1080) / 1080;
  }
  return { w: even(base.w * scale), h: even(base.h * scale) };
}

/**
 * Bitrate budget scaled by pixel count and fps (offline WebCodecs + RGBA fallback).
 * @param {number} w
 * @param {number} h
 * @param {number} fps
 * @param {string} quality
 * @param {{ camera?: boolean, zoom?: boolean, mode?: ExportMode }} [opts]
 *        camera/zoom raise the floor for PIP + pan-zoom screen content.
 *        mode:'fast' applies FAST_BITRATE_SCALE (still above MIN_BITRATE).
 */
export function exportBitrate(w, h, fps, quality, opts) {
  const bpp = QUALITY_BPP[quality] || QUALITY_BPP.high;
  let mult = 1;
  if (opts && opts.camera) mult *= CAMERA_BITRATE_MULT;
  if (opts && opts.zoom) mult *= ZOOM_BITRATE_MULT;
  if (opts && opts.mode === 'fast') mult *= FAST_BITRATE_SCALE;
  const raw = w * h * fps * bpp * mult;
  return Math.round(Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, raw)));
}

/**
 * GOP length in seconds for an export mode (Fast ≤2s, High = 1s).
 * @param {ExportMode} [mode]
 */
export function exportGopSeconds(mode) {
  return mode === 'fast' ? FAST_EXPORT_GOP_SECONDS : EXPORT_GOP_SECONDS;
}

/** Frames between forced IDR requests (at least 1). */
export function exportGopFrames(fps, mode) {
  const sec = exportGopSeconds(mode);
  return Math.max(1, Math.round(Math.max(1, Number(fps) || 30) * sec));
}

/**
 * Minimum spacing (frames) between motion-triggered IDR keyframes.
 * Without a cooldown, continuous zoom transitions trigger an IDR every frame,
 * collapsing H.264 rate control (blocky frames + 3–5× slower encode).
 */
export function minIdrGapFrames(fps, mode) {
  const f = Math.max(1, Number(fps) || 30);
  const sec = mode === 'fast' ? 0.75 : 0.5;
  return Math.max(8, Math.round(f * sec));
}

// --------------------- H.264 High-profile level selection --------------------
// Chromium rejects VideoEncoder configs whose level cannot carry MaxFS / MaxMBPS.
// Bug: treating all ≥1440 as Level 5.0 fails 2560×1440@60 (needs 5.1: 864000 > 589824).

/** @typedef {{ id: string, levelIdc: number, maxFs: number, maxMbps: number, maxBr: number }} AvcLevel */

/** High-profile levels we may request (MaxBR already includes the High 1.25× factor). */
export const AVC_HIGH_LEVELS = [
  { id: 'avc1.640028', levelIdc: 40, maxFs: 8192, maxMbps: 245760, maxBr: 25_000_000 },
  { id: 'avc1.640029', levelIdc: 41, maxFs: 8192, maxMbps: 245760, maxBr: 62_500_000 },
  { id: 'avc1.64002A', levelIdc: 42, maxFs: 8704, maxMbps: 522240, maxBr: 62_500_000 },
  { id: 'avc1.640032', levelIdc: 50, maxFs: 22080, maxMbps: 589824, maxBr: 168_750_000 },
  { id: 'avc1.640033', levelIdc: 51, maxFs: 36864, maxMbps: 983040, maxBr: 300_000_000 },
  { id: 'avc1.640034', levelIdc: 52, maxFs: 36864, maxMbps: 2073600, maxBr: 300_000_000 },
  { id: 'avc1.64003C', levelIdc: 60, maxFs: 139264, maxMbps: 16711680, maxBr: 300_000_000 },
  { id: 'avc1.64003D', levelIdc: 61, maxFs: 139264, maxMbps: 33423360, maxBr: 600_000_000 },
  { id: 'avc1.64003E', levelIdc: 62, maxFs: 139264, maxMbps: 16711680, maxBr: 1_000_000_000 },
];

/** Macroblock frame size (ceil to 16×16). */
export function avcFrameSize(width, height) {
  return Math.ceil(width / 16) * Math.ceil(height / 16);
}

/**
 * Lowest High-profile level that can carry width×height@fps (MaxFS + MaxMBPS).
 * @returns {AvcLevel}
 */
export function avcLevelFor(width, height, fps) {
  const fs = avcFrameSize(width, height);
  const mbps = fs * Math.max(1, Math.ceil(Number(fps) || 30));
  for (const level of AVC_HIGH_LEVELS) {
    if (fs <= level.maxFs && mbps <= level.maxMbps) return level;
  }
  return AVC_HIGH_LEVELS[AVC_HIGH_LEVELS.length - 1];
}

/** Primary codec string for the required level. */
export function avcCodecString(width, height, fps) {
  return avcLevelFor(width, height, fps).id;
}

/**
 * Codec strings to probe: required level, then higher levels (HW often advertises
 * only its max level; SW OpenH264 accepts a range).
 */
export function avcCodecCandidates(width, height, fps) {
  const need = avcLevelFor(width, height, fps);
  const out = [];
  for (const level of AVC_HIGH_LEVELS) {
    if (level.levelIdc >= need.levelIdc) out.push(level.id);
  }
  return out;
}

/**
 * Main-profile H.264 candidates (avc1.4D40XX) for GPUs/encoders that reject
 * High profile at a given level — dramatically faster & cleaner than dropping
 * all the way to software VP9 + ffmpeg re-encode.
 */
export function avcMainCodecCandidates(width, height, fps) {
  return avcCodecCandidates(width, height, fps).map((id) => id.replace('avc1.6400', 'avc1.4D40'));
}

/** Clamp a bitrate so it does not exceed the level's High-profile MaxBR. */
export function clampBitrateToAvcLevel(bitrate, codecId) {
  const norm = typeof codecId === 'string'
    ? codecId.replace(/^avc1\.(?:4D40|42E0)/i, 'avc1.6400')
    : codecId;
  const level = AVC_HIGH_LEVELS.find((l) => l.id === norm);
  if (!level) return bitrate;
  return Math.min(bitrate, level.maxBr);
}

/**
 * Decompose an arbitrary positive playback speed into chained ffmpeg `atempo`
 * filters (each stage strictly within [0.5, 2.0] for pitch-preserving audio).
 */
export function atempoChain(speed) {
  let s = Number(speed);
  if (!Number.isFinite(s) || s <= 0) return [];
  s = Math.min(16, Math.max(0.25, s));
  if (Math.abs(s - 1) < 0.001) return [];
  const stages = [];
  while (s > 2.0 + 1e-6) {
    stages.push('atempo=2');
    s /= 2;
  }
  while (s < 0.5 - 1e-6) {
    stages.push('atempo=0.5');
    s *= 2;
  }
  if (Math.abs(s - 1) >= 0.001) {
    stages.push(`atempo=${Number(s.toFixed(4))}`);
  }
  return stages;
}

/**
 * Build an ffmpeg `-filter_complex` audio graph supporting multi-segment cuts,
 * per-segment speed ramps (pitch-preserved via chained `atempo`), and optional
 * auto-mute on sped-up segments. Input audio stream is `[0:a]`.
 *
 * @param {Array<{inMs: number, outMs: number, speed?: number, muteAudio?: boolean}>} segments
 * @param {{ muteFastSegments?: boolean }} [opts]
 */
export function buildAudioFilterGraph(segments, opts = {}) {
  const list = Array.isArray(segments) && segments.length > 0 ? segments : [];
  if (list.length === 0) return null;
  const muteFast = !!opts.muteFastSegments;
  const parts = [];
  const labels = [];
  let totalSec = 0;

  const hasFreeze = list.some((s) => s && s.type === 'freeze' && Number(s.durationMs) > 0);
  for (let i = 0; i < list.length; i++) {
    const seg = list[i];
    const label = `[a${i}]`;
    if (seg && seg.type === 'freeze' && Number(seg.durationMs) > 0) {
      const holdSec = Math.max(0.05, Number(seg.durationMs) / 1000);
      totalSec += holdSec;
      parts.push(`anullsrc=r=48000:cl=stereo,atrim=start=0:end=${holdSec.toFixed(4)},asetpts=PTS-STARTPTS${label}`);
      labels.push(label);
      continue;
    }
    const inSec = Math.max(0, (Number(seg.inMs) || 0) / 1000);
    const outSec = Math.max(inSec + 0.02, (Number(seg.outMs) || 0) / 1000);
    const spd = Math.min(16, Math.max(0.25, Number(seg.speed) || 1));
    const editDur = (outSec - inSec) / spd;
    totalSec += editDur;
    const muted = !!seg.muteAudio || (muteFast && spd > 1.01);
    const filters = [
      `atrim=start=${inSec.toFixed(4)}:end=${outSec.toFixed(4)}`,
      'asetpts=PTS-STARTPTS',
      ...atempoChain(spd),
    ];
    if (muted) filters.push('volume=0');
    if (hasFreeze) filters.push('aformat=sample_rates=48000:channel_layouts=stereo');
    parts.push(`[0:a]${filters.join(',')}${label}`);
    labels.push(label);
  }

  if (labels.length === 1) {
    return {
      filterComplex: parts[0],
      mapLabel: labels[0],
      totalDurationSec: totalSec,
    };
  }
  parts.push(`${labels.join('')}concat=n=${labels.length}:v=0:a=1[aout]`);
  return {
    filterComplex: parts.join(';'),
    mapLabel: '[aout]',
    totalDurationSec: totalSec,
  };
}

/**
 * Clamp output dimensions for animated GIF/WebP while keeping aspect ratio
 * and even dimensions.
 */
export function gifDimensions(w, h, maxShortSide = 720) {
  const cap = Math.max(120, Number(maxShortSide) || 720);
  const shortSide = Math.min(w, h);
  if (shortSide <= cap) return { w: even(w), h: even(h) };
  const scale = cap / shortSide;
  return { w: even(w * scale), h: even(h * scale) };
}

// ------------------------- Preview render-scale ------------------------------
export const PREVIEW_SCALES = [1, 2, 4, 8, 16, 32];

/**
 * Classify the host machine for preview quality.
 * Uses CPU cores, deviceMemory (when available), and screen pixel count.
 * @param {object} [env] injectable global (navigator/screen/devicePixelRatio)
 * @returns {'high'|'medium'|'low'}
 */
export function detectDeviceCapability(env = globalThis) {
  const nav = env.navigator || {};
  const cores = Number(nav.hardwareConcurrency) || 4;
  const mem = Number(nav.deviceMemory) || 0; // GB; 0 = unknown (Chromium-only)
  const scr = env.screen || {};
  const dpr = Number(env.devicePixelRatio) || 1;
  const screenPx =
    (Number(scr.width) || 1920) * (Number(scr.height) || 1080) * dpr;

  let score = 0;
  if (cores >= 12) score += 3;
  else if (cores >= 8) score += 2;
  else if (cores >= 4) score += 1;

  if (mem >= 16) score += 3;
  else if (mem >= 8) score += 2;
  else if (mem > 0) score += 1;
  else score += 1; // unknown RAM → assume mid-ish

  if (screenPx >= 3840 * 2160) score += 2;
  else if (screenPx >= 2560 * 1440) score += 1;

  // Optional WebGL presence as a weak GPU signal (browser only).
  try {
    const doc = env.document;
    if (doc && typeof doc.createElement === 'function') {
      const c = doc.createElement('canvas');
      const gl = c.getContext && (c.getContext('webgl2') || c.getContext('webgl'));
      if (gl) score += 1;
    }
  } catch (_) { /* ignore */ }

  if (score >= 7) return 'high';
  if (score >= 4) return 'medium';
  return 'low';
}

/**
 * Auto preview divisor from device capability + source resolution.
 * Strong devices → full quality (1) even for 4K; weaker → mild downscale
 * (never ultra-blurry 1/8+ for typical sources).
 *
 * @param {number} videoW
 * @param {number} videoH
 * @param {'high'|'medium'|'low'|object} [tierOrEnv] tier string, or env for detect
 */
export function autoPreviewScale(videoW, videoH, tierOrEnv) {
  const tier =
    tierOrEnv === 'high' || tierOrEnv === 'medium' || tierOrEnv === 'low'
      ? tierOrEnv
      : detectDeviceCapability(tierOrEnv && typeof tierOrEnv === 'object' ? tierOrEnv : globalThis);
  const shortSide = Math.min(videoW || 1920, videoH || 1080);

  if (tier === 'high') {
    // Full quality through 4K; only mild downscale for 8K.
    if (shortSide >= 4320) return 2;
    return 1;
  }
  if (tier === 'medium') {
    if (shortSide >= 4320) return 4;
    if (shortSide >= 2160) return 2;
    return 1;
  }
  // low — still avoid ultra-blurry defaults
  if (shortSide >= 4320) return 4;
  if (shortSide >= 2160) return 2;
  if (shortSide >= 1440) return 2;
  return 1;
}

/**
 * Effective preview divisor for a previewScale setting
 * ('auto' | 1 | 2 | 4 | 8 | 16 | 32).
 */
export function effectivePreviewScale(previewScale, videoW, videoH) {
  if (previewScale === 'auto' || previewScale == null) {
    return autoPreviewScale(videoW, videoH);
  }
  const n = Number(previewScale);
  return PREVIEW_SCALES.includes(n) ? n : 1;
}

/** Human label for a resolution choice, e.g. '2160' → '4K'. */
export function resolutionLabel(resolution, project) {
  const names = {
    720: '720p', 1080: '1080p', 1440: '1440p', 2160: '4K', 4320: '8K',
  };
  if (resolution === 'auto') {
    const d = resolveDims(project, 'auto');
    return `Auto (${d.w}×${d.h})`;
  }
  return names[resolution] || `${resolution}p`;
}

/** Total output frame count for a kept duration at fps (at least 1). */
export function frameCountFor(keptMs, fps) {
  return Math.max(1, Math.round((keptMs / 1000) * fps));
}

/**
 * Monotonic encode timestamp (µs) for frame index n at constant fps.
 * Exact CFR: t_n = round(n * 1e6 / fps) — no cumulative drift.
 */
export function frameTimestampUs(n, fps) {
  return Math.round((n * 1_000_000) / Math.max(1, Number(fps) || 30));
}

/** Per-frame duration in µs for VideoFrame / EncodedVideoChunk. */
export function frameDurationUs(fps) {
  return Math.max(1, Math.round(1_000_000 / Math.max(1, Number(fps) || 30)));
}

/**
 * Assert a list of timestamps is strictly increasing (or empty).
 * @param {number[]} timestampsUs
 * @returns {{ ok: boolean, index?: number, reason?: string }}
 */
export function assertTimestampsMonotonic(timestampsUs) {
  if (!timestampsUs || timestampsUs.length === 0) return { ok: true };
  for (let i = 1; i < timestampsUs.length; i++) {
    if (!(timestampsUs[i] > timestampsUs[i - 1])) {
      return {
        ok: false,
        index: i,
        reason: `timestamp[${i}]=${timestampsUs[i]} not > timestamp[${i - 1}]=${timestampsUs[i - 1]}`,
      };
    }
  }
  return { ok: true };
}

