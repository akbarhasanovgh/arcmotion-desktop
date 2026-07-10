// recordingquality.js — persisted recording-quality presets + pure capture math.
// Separate from export quality (exportmath.js). DOM-free; unit-testable in Node.

export const STORAGE_KEY = 'motionlite.recordingQuality';
export const PRESET_IDS = ['performance', 'balanced', 'high', 'maximum', 'custom'];
export const DEFAULT_PRESET = 'balanced';

export const PRESET_LABELS = {
  performance: 'Performance',
  balanced: 'Balanced',
  high: 'High',
  maximum: 'Maximum',
  custom: 'Custom',
};

/** Preset capture defaults (codec may prefer VP9 with VP8 fallback at record time). */
export const PRESET_DEFAULTS = {
  performance: { codec: 'vp8', fps: 30, scale: 0.75, bpp: 0.08 },
  balanced: { codec: 'vp9', fps: 30, scale: 1.0, bpp: 0.12, preferVp9: true },
  high: { codec: 'vp9', fps: 60, scale: 1.0, bpp: 0.18 },
  maximum: { codec: 'vp9', fps: 60, scale: 1.0, bpp: 0.24 },
};

export const RECORDING_MIN_BITRATE = 4_000_000;
export const RECORDING_MAX_BITRATE = 200_000_000;
export const SCALE_OPTIONS = [1.0, 0.75, 0.5];
export const FPS_OPTIONS = [24, 30, 60];
export const CODEC_OPTIONS = ['vp9', 'vp8'];

/** Ordered tiers for graceful degradation (highest → lowest). */
export const FALLBACK_ORDER = ['maximum', 'high', 'balanced', 'performance'];

/**
 * Round to an even pixel dimension (codec-friendly).
 * @param {number} n
 * @returns {number}
 */
export function evenDimension(n) {
  return Math.max(2, 2 * Math.round((Number(n) || 0) / 2));
}

/**
 * Scale physical display pixels and keep even width/height.
 * @param {number} pxWidth
 * @param {number} pxHeight
 * @param {number} scale 1.0 | 0.75 | 0.5
 */
export function scaledDimensions(pxWidth, pxHeight, scale = 1) {
  const s = Number(scale) || 1;
  return {
    width: evenDimension((pxWidth || 1920) * s),
    height: evenDimension((pxHeight || 1080) * s),
  };
}

/**
 * Recording bitrate in bits per second.
 * Uses explicit Mbps when `bitrateMbps` is set; otherwise bpp × pixels × fps.
 */
export function recordingBitrate(pxWidth, pxHeight, fps, opts = {}) {
  const w = pxWidth || 1920;
  const h = pxHeight || 1080;
  const rate = fps || 30;
  let raw;
  if (opts.bitrateMbps != null && Number.isFinite(Number(opts.bitrateMbps))) {
    raw = Number(opts.bitrateMbps) * 1_000_000;
  } else {
    const bpp = opts.bpp != null ? Number(opts.bpp) : 0.12;
    raw = w * h * rate * bpp;
  }
  return Math.round(
    Math.min(RECORDING_MAX_BITRATE, Math.max(RECORDING_MIN_BITRATE, raw))
  );
}

/** Mbps equivalent for a bpp budget at the given capture size/fps. */
export function mbpsFor(pxWidth, pxHeight, fps, bpp) {
  return recordingBitrate(pxWidth, pxHeight, fps, { bpp }) / 1_000_000;
}

/** Bits-per-pixel implied by an explicit Mbps budget. */
export function bppForMbps(pxWidth, pxHeight, fps, mbps) {
  const denom = (pxWidth || 1920) * (pxHeight || 1080) * (fps || 30);
  if (!denom) return 0.12;
  return (Number(mbps) * 1_000_000) / denom;
}

export function defaultConfig() {
  return {
    preset: DEFAULT_PRESET,
    codec: 'vp9',
    fps: 30,
    scale: 1.0,
    bitrateMbps: 12,
  };
}

export function normalizeConfig(raw) {
  const c = { ...defaultConfig(), ...(raw || {}) };
  if (!PRESET_IDS.includes(c.preset)) c.preset = DEFAULT_PRESET;
  if (!CODEC_OPTIONS.includes(c.codec)) c.codec = 'vp9';
  const fpsN = Number(c.fps);
  c.fps = FPS_OPTIONS.includes(fpsN) ? fpsN : 30;
  const scaleN = Number(c.scale);
  c.scale = SCALE_OPTIONS.includes(scaleN) ? scaleN : 1.0;
  c.bitrateMbps = Math.min(200, Math.max(4, Number(c.bitrateMbps) || 12));
  return c;
}

/**
 * Resolve a persisted config into concrete capture parameters.
 * @returns {{ preset, codec, fps, scale, bpp, bitrateMbps, preferVp9 }}
 */
export function resolvePresetSettings(config) {
  const c = normalizeConfig(config);
  if (c.preset === 'custom') {
    return {
      preset: 'custom',
      codec: c.codec,
      fps: c.fps,
      scale: c.scale,
      bpp: bppForMbps(1920, 1080, c.fps, c.bitrateMbps),
      bitrateMbps: c.bitrateMbps,
      preferVp9: c.codec === 'vp9',
    };
  }
  const p = PRESET_DEFAULTS[c.preset] || PRESET_DEFAULTS.balanced;
  return {
    preset: c.preset,
    codec: p.codec,
    fps: p.fps,
    scale: p.scale,
    bpp: p.bpp,
    bitrateMbps: null,
    preferVp9: !!p.preferVp9,
  };
}

/** Next lower preset tier for fallback, or null at Performance. */
export function fallbackPreset(preset) {
  const i = FALLBACK_ORDER.indexOf(preset);
  if (i < 0 || i >= FALLBACK_ORDER.length - 1) return null;
  return FALLBACK_ORDER[i + 1];
}

export function loadRecordingQuality() {
  try {
    if (typeof localStorage === 'undefined') return defaultConfig();
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultConfig();
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return defaultConfig();
  }
}

export function saveRecordingQuality(config) {
  const c = normalizeConfig(config);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(c));
    }
  } catch {
    /* quota / private mode */
  }
  return c;
}

/** Short hint shown in the settings popover. */
export const QUALITY_HINT =
  'Higher presets need a stronger PC for smooth capture. Export quality is separate — ' +
  'you can export at high resolution later, but export cannot add detail that was not captured.';
