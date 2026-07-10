// deviceprofile.js — DeviceExportProfile for High-mode HW encoder qualification.
//
// High quality must not blindly force software encode. If hardware H.264 passes
// a short ArcMotion-like visual stress (zoom motion, text, PIP), High may use
// the validated HW encoder. Results are cached by GPU/driver/platform.

import { even, avcCodecCandidates, clampBitrateToAvcLevel } from './exportmath.js';

const STORAGE_KEY = 'arcmotion.deviceExportProfile.v1';
const PROFILE_VERSION = 1;

/** Mean abs channel error above this → HW fails High visual threshold. */
const MEAN_ERR_FAIL = 18;
/** Fraction of sampled pixels with |Δ| > 40 → fail (blockiness / chroma bleed). */
const HOT_PIXEL_FRAC_FAIL = 0.12;

/**
 * Fingerprint the GPU / platform for cache keys.
 * @param {object} [env]
 */
export function deviceFingerprint(env = globalThis) {
  const nav = env.navigator || {};
  const parts = [
    String(nav.platform || ''),
    String(nav.userAgent || '').slice(0, 180),
    String(nav.hardwareConcurrency || 0),
  ];
  try {
    const doc = env.document;
    if (doc && typeof doc.createElement === 'function') {
      const c = doc.createElement('canvas');
      const gl = c.getContext && (c.getContext('webgl2') || c.getContext('webgl'));
      if (gl) {
        const dbg = gl.getExtension && gl.getExtension('WEBGL_debug_renderer_info');
        if (dbg) {
          parts.push(String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || ''));
          parts.push(String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || ''));
        } else {
          parts.push(String(gl.getParameter(gl.VENDOR) || ''));
          parts.push(String(gl.getParameter(gl.RENDERER) || ''));
        }
      }
    }
  } catch (_) { /* ignore */ }
  return parts.join('|');
}

function loadCache(env = globalThis) {
  try {
    const ls = env.localStorage;
    if (!ls) return {};
    const raw = ls.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveCache(cache, env = globalThis) {
  try {
    const ls = env.localStorage;
    if (!ls) return;
    ls.setItem(STORAGE_KEY, JSON.stringify(cache));
  } catch (_) { /* ignore */ }
}

/**
 * Paint one ArcMotion-like stress frame: zooming UI text + PIP circle.
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} w
 * @param {number} h
 * @param {number} i
 * @param {number} n
 */
export function paintStressFrame(ctx, w, h, i, n) {
  const t = n > 1 ? i / (n - 1) : 0;
  // Simulated camera zoom 1→2.2→1.1 (zoom-out settle — HW macroblock stress).
  const level = t < 0.55
    ? 1 + t * (2.2 - 1) / 0.55
    : 2.2 - (t - 0.55) * (2.2 - 1.1) / 0.45;
  const cx = 0.42 + 0.16 * Math.sin(t * Math.PI * 2);
  const cy = 0.48 + 0.10 * Math.cos(t * Math.PI * 1.5);

  ctx.fillStyle = '#1a1d24';
  ctx.fillRect(0, 0, w, h);

  // "Screen" content with sharp text (chroma / ringing stress under 4:2:0).
  const sw = w * 0.72;
  const sh = h * 0.62;
  const sx = (w - sw) / 2;
  const sy = (h - sh) / 2;
  ctx.save();
  ctx.translate(w / 2, h / 2);
  ctx.scale(level, level);
  ctx.translate(-w * cx, -h * cy);
  ctx.fillStyle = '#f4f4f5';
  ctx.fillRect(sx, sy, sw, sh);
  ctx.fillStyle = '#111827';
  ctx.font = `bold ${Math.max(10, Math.round(h * 0.045))}px sans-serif`;
  ctx.fillText('ArcMotion HW stress — Settings › Display', sx + 12, sy + h * 0.08);
  ctx.font = `${Math.max(9, Math.round(h * 0.032))}px monospace`;
  ctx.fillStyle = '#374151';
  for (let row = 0; row < 6; row++) {
    ctx.fillText(
      `row ${row}  zoom=${level.toFixed(2)}  t=${t.toFixed(3)}  ui-panel-${row}`,
      sx + 12,
      sy + h * 0.14 + row * h * 0.055
    );
  }
  // Fine vertical lines (aliasing / block edge stress).
  ctx.strokeStyle = '#9ca3af';
  ctx.lineWidth = 1;
  for (let x = 0; x < sw; x += Math.max(4, Math.round(sw / 48))) {
    ctx.beginPath();
    ctx.moveTo(sx + x, sy);
    ctx.lineTo(sx + x, sy + sh);
    ctx.stroke();
  }
  ctx.restore();

  // Webcam PIP (second moving region).
  const pip = Math.min(w, h) * 0.22;
  const px = w - pip - 16 + Math.sin(t * 6) * 4;
  const py = h - pip - 16 + Math.cos(t * 5) * 3;
  ctx.beginPath();
  ctx.arc(px + pip / 2, py + pip / 2, pip / 2, 0, Math.PI * 2);
  ctx.fillStyle = '#2563eb';
  ctx.fill();
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = '#fff';
  ctx.font = `bold ${Math.max(8, Math.round(pip * 0.18))}px sans-serif`;
  ctx.fillText('CAM', px + pip * 0.28, py + pip * 0.55);
}

function sampleCanvasError(srcCtx, decCtx, w, h, step) {
  const a = srcCtx.getImageData(0, 0, w, h).data;
  const b = decCtx.getImageData(0, 0, w, h).data;
  let sum = 0;
  let count = 0;
  let hot = 0;
  const s = Math.max(2, step | 0);
  for (let y = 0; y < h; y += s) {
    for (let x = 0; x < w; x += s) {
      const i = (y * w + x) * 4;
      const dr = Math.abs(a[i] - b[i]);
      const dg = Math.abs(a[i + 1] - b[i + 1]);
      const db = Math.abs(a[i + 2] - b[i + 2]);
      const e = (dr + dg + db) / 3;
      sum += e;
      count += 1;
      if (e > 40) hot += 1;
    }
  }
  return {
    meanErr: count ? sum / count : 999,
    hotFrac: count ? hot / count : 1,
  };
}

async function tryHwConfig(w, h, fps) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }
  const codecs = avcCodecCandidates(w, h, fps);
  const bitrate = clampBitrateToAvcLevel(12_000_000, codecs[0]);
  for (const codec of codecs) {
    for (const hardwareAcceleration of ['prefer-hardware']) {
      const config = {
        codec,
        width: w,
        height: h,
        bitrate,
        framerate: fps,
        bitrateMode: 'constant',
        latencyMode: 'quality',
        hardwareAcceleration,
        avc: { format: 'avc' },
      };
      try {
        const support = await VideoEncoder.isConfigSupported(config);
        if (!support || !support.supported) continue;
        const cfg = { ...(support.config || config) };
        cfg.width = w;
        cfg.height = h;
        cfg.hardwareAcceleration = hardwareAcceleration;
        cfg.avc = { format: 'avc' };
        return { config: cfg, hardwareAcceleration, codec };
      } catch (_) { /* next */ }
    }
  }
  return null;
}

/**
 * Run a short encode→decode visual stress. Returns pass/fail + metrics.
 * Uses getImageData only inside this offline qualification (never in export).
 *
 * @param {{ width?: number, height?: number, fps?: number, frames?: number, env?: object }} [opts]
 */
export async function qualifyHardwareEncoder(opts = {}) {
  const env = opts.env || globalThis;
  const w = even(opts.width || 640);
  const h = even(opts.height || 360);
  const fps = opts.fps || 30;
  const nFrames = opts.frames || 24;

  if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
    return {
      ok: false,
      highAllowsHardware: false,
      reason: 'WebCodecs APIs missing — High keeps software encode',
    };
  }

  const probed = await tryHwConfig(w, h, fps);
  if (!probed) {
    return {
      ok: false,
      highAllowsHardware: false,
      reason: 'No hardware H.264 VideoEncoder config — High keeps software encode',
    };
  }

  const canvas = (env.document && env.document.createElement)
    ? env.document.createElement('canvas')
    : null;
  if (!canvas) {
    return {
      ok: false,
      highAllowsHardware: false,
      reason: 'No document/canvas for HW stress — High keeps software encode',
    };
  }
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false });
  const refCanvas = env.document.createElement('canvas');
  refCanvas.width = w;
  refCanvas.height = h;
  const refCtx = refCanvas.getContext('2d', { willReadFrequently: true, alpha: false });
  const decCanvas = env.document.createElement('canvas');
  decCanvas.width = w;
  decCanvas.height = h;
  const decCtx = decCanvas.getContext('2d', { willReadFrequently: true, alpha: false });

  /** @type {EncodedVideoChunk[]} */
  const chunks = [];
  let decoderConfig = null;
  let encodeErr = null;

  const encoder = new VideoEncoder({
    output(chunk, meta) {
      if (meta && meta.decoderConfig) decoderConfig = meta.decoderConfig;
      chunks.push(chunk);
    },
    error(err) { encodeErr = err; },
  });
  encoder.configure(probed.config);

  const refs = [];
  for (let i = 0; i < nFrames; i++) {
    paintStressFrame(ctx, w, h, i, nFrames);
    refCtx.drawImage(canvas, 0, 0);
    refs.push(refCtx.getImageData(0, 0, w, h));
    const vf = new VideoFrame(canvas, {
      timestamp: Math.round((i * 1_000_000) / fps),
      duration: Math.round(1_000_000 / fps),
      alpha: 'discard',
    });
    try {
      encoder.encode(vf, { keyFrame: i === 0 || i % 8 === 0 });
    } finally {
      try { vf.close(); } catch (_) { /* ignore */ }
    }
  }
  await encoder.flush();
  try { encoder.close(); } catch (_) { /* ignore */ }

  if (encodeErr || !chunks.length || !decoderConfig) {
    return {
      ok: false,
      highAllowsHardware: false,
      reason: `HW encode stress failed (${encodeErr && encodeErr.message || 'no chunks'}) — High keeps software`,
      hardwareAcceleration: probed.hardwareAcceleration,
    };
  }

  // Prefer hardware decode for the round-trip when available.
  let decodeCfg = {
    ...decoderConfig,
    hardwareAcceleration: 'prefer-hardware',
  };
  try {
    const support = await VideoDecoder.isConfigSupported(decodeCfg);
    if (!support || !support.supported) {
      decodeCfg = { ...decoderConfig, hardwareAcceleration: 'prefer-software' };
    }
  } catch (_) {
    decodeCfg = { ...decoderConfig };
  }

  /** @type {VideoFrame[]} */
  const decoded = [];
  let decodeErr = null;
  const decoder = new VideoDecoder({
    output(frame) { decoded.push(frame); },
    error(err) { decodeErr = err; },
  });
  decoder.configure(decodeCfg);
  for (const c of chunks) decoder.decode(c);
  await decoder.flush();
  try { decoder.close(); } catch (_) { /* ignore */ }

  if (decodeErr || decoded.length < Math.floor(nFrames * 0.75)) {
    for (const f of decoded) {
      try { f.close(); } catch (_) { /* ignore */ }
    }
    return {
      ok: false,
      highAllowsHardware: false,
      reason: `HW decode round-trip failed (${decodeErr && decodeErr.message || 'few frames'}) — High keeps software`,
      hardwareAcceleration: probed.hardwareAcceleration,
    };
  }

  // Compare a few frames near zoom-out (worst macroblock region).
  const sampleIdx = [
    0,
    Math.floor(nFrames * 0.4),
    Math.floor(nFrames * 0.7),
    nFrames - 1,
  ].filter((i, idx, arr) => i >= 0 && i < refs.length && arr.indexOf(i) === idx);

  let meanSum = 0;
  let hotSum = 0;
  let samples = 0;
  for (const i of sampleIdx) {
    const frame = decoded[Math.min(i, decoded.length - 1)];
    if (!frame) continue;
    decCtx.fillStyle = '#000';
    decCtx.fillRect(0, 0, w, h);
    decCtx.drawImage(frame, 0, 0, w, h);
    // Rebuild ref from stored ImageData
    refCtx.putImageData(refs[i], 0, 0);
    const { meanErr, hotFrac } = sampleCanvasError(refCtx, decCtx, w, h, 4);
    meanSum += meanErr;
    hotSum += hotFrac;
    samples += 1;
  }
  for (const f of decoded) {
    try { f.close(); } catch (_) { /* ignore */ }
  }

  const meanErr = samples ? meanSum / samples : 999;
  const hotFrac = samples ? hotSum / samples : 1;
  const pass = meanErr <= MEAN_ERR_FAIL && hotFrac <= HOT_PIXEL_FRAC_FAIL;

  return {
    ok: true,
    highAllowsHardware: pass,
    meanErr: Math.round(meanErr * 10) / 10,
    hotFrac: Math.round(hotFrac * 1000) / 1000,
    hardwareAcceleration: probed.hardwareAcceleration,
    codec: probed.codec,
    reason: pass
      ? `HW H.264 passed visual stress (meanErr=${meanErr.toFixed(1)}, hot=${(hotFrac * 100).toFixed(1)}%) — High may use HW`
      : `HW H.264 failed visual stress (meanErr=${meanErr.toFixed(1)}, hot=${(hotFrac * 100).toFixed(1)}%) — High keeps software`,
  };
}

/**
 * Load or build a DeviceExportProfile for this GPU/driver/platform.
 * @param {{ force?: boolean, env?: object }} [opts]
 */
export async function getOrBuildDeviceExportProfile(opts = {}) {
  const env = opts.env || globalThis;
  const fp = deviceFingerprint(env);
  const cache = loadCache(env);
  const hit = cache[fp];
  if (!opts.force && hit && hit.version === PROFILE_VERSION && typeof hit.highAllowsHardware === 'boolean') {
    return {
      ...hit,
      fingerprint: fp,
      fromCache: true,
    };
  }

  const result = await qualifyHardwareEncoder({ env });
  const profile = {
    version: PROFILE_VERSION,
    fingerprint: fp,
    highAllowsHardware: !!result.highAllowsHardware,
    reason: result.reason || '',
    meanErr: result.meanErr,
    hotFrac: result.hotFrac,
    hardwareAcceleration: result.hardwareAcceleration || '',
    codec: result.codec || '',
    builtAt: Date.now(),
    fromCache: false,
  };
  cache[fp] = profile;
  saveCache(cache, env);
  return profile;
}
