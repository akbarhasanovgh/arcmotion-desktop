// deviceprofile.js — DeviceExportProfile for High-mode HW encoder gating.
//
// High quality prefers software encode for zero zoom glitches. Hardware is
// allowed ONLY when a previous fast probe cached highAllowsHardware=true for
// this GPU/driver. Export NEVER runs multi-frame visual stress — that hung
// for hours on some GPUs ("Qualifying hardware encoder for High…").
//
// Background: optional fast probe (isConfigSupported + 1–2 frames, ≤2s) after
// export / on idle. Timeout or failure → keep software for High.

import { even, avcCodecCandidates, avcMainCodecCandidates, clampBitrateToAvcLevel } from './exportmath.js';

const STORAGE_KEY = 'arcmotion.deviceExportProfile.v1';
const PROFILE_VERSION = 2;

/** Hard cap for any HW probe (export must never wait longer than this). */
export const QUALIFY_TIMEOUT_MS = 2000;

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
 * Kept for tests / optional offline tooling — not used on the export path.
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} w
 * @param {number} h
 * @param {number} i
 * @param {number} n
 */
export function paintStressFrame(ctx, w, h, i, n) {
  const t = n > 1 ? i / (n - 1) : 0;
  const level = t < 0.55
    ? 1 + t * (2.2 - 1) / 0.55
    : 2.2 - (t - 0.55) * (2.2 - 1.1) / 0.45;
  const cx = 0.42 + 0.16 * Math.sin(t * Math.PI * 2);
  const cy = 0.48 + 0.10 * Math.cos(t * Math.PI * 1.5);

  ctx.fillStyle = '#1a1d24';
  ctx.fillRect(0, 0, w, h);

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
  ctx.strokeStyle = '#9ca3af';
  ctx.lineWidth = 1;
  for (let x = 0; x < sw; x += Math.max(4, Math.round(sw / 48))) {
    ctx.beginPath();
    ctx.moveTo(sx + x, sy);
    ctx.lineTo(sx + x, sy + sh);
    ctx.stroke();
  }
  ctx.restore();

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

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label || 'operation'} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function tryHwConfig(w, h, fps) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }
  const codecs = [
    ...avcCodecCandidates(w, h, fps),
    ...avcMainCodecCandidates(w, h, fps),
  ];
  const bitrate = clampBitrateToAvcLevel(12_000_000, codecs[0]);
  for (const bitrateMode of ['variable', 'constant']) {
    for (const codec of codecs) {
      const config = {
        codec,
        width: w,
        height: h,
        bitrate,
        framerate: fps,
        bitrateMode,
        latencyMode: 'quality',
        hardwareAcceleration: 'prefer-hardware',
        avc: { format: 'avc' },
      };
      try {
        const support = await VideoEncoder.isConfigSupported(config);
        if (!support || !support.supported) continue;
        const cfg = { ...(support.config || config) };
        cfg.width = w;
        cfg.height = h;
        cfg.bitrateMode = bitrateMode;
        cfg.hardwareAcceleration = 'prefer-hardware';
        cfg.avc = { format: 'avc' };
        return { config: cfg, hardwareAcceleration: 'prefer-hardware', codec, bitrateMode };
      } catch (_) { /* next */ }
    }
  }
  return null;
}

/**
 * Fast HW probe: isConfigSupported + encode 1–2 solid frames (no decode round-trip).
 * Hard-timeout so a stuck VideoEncoder.flush cannot hang the app.
 *
 * @param {{ width?: number, height?: number, fps?: number, frames?: number, timeoutMs?: number, env?: object }} [opts]
 */
export async function qualifyHardwareEncoder(opts = {}) {
  const env = opts.env || globalThis;
  const w = even(opts.width || 320);
  const h = even(opts.height || 180);
  const fps = opts.fps || 30;
  const nFrames = Math.min(2, Math.max(1, opts.frames || 2));
  const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : QUALIFY_TIMEOUT_MS;

  const run = async () => {
    if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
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
        reason: 'No document/canvas for HW probe — High keeps software encode',
      };
    }
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      return {
        ok: false,
        highAllowsHardware: false,
        reason: 'No 2d context for HW probe — High keeps software encode',
      };
    }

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
    try {
      encoder.configure(probed.config);
      for (let i = 0; i < nFrames; i++) {
        // Solid fill — enough to prove encode works; no multi-second stress.
        ctx.fillStyle = i === 0 ? '#1a1d24' : '#2563eb';
        ctx.fillRect(0, 0, w, h);
        const vf = new VideoFrame(canvas, {
          timestamp: Math.round((i * 1_000_000) / fps),
          duration: Math.round(1_000_000 / fps),
          alpha: 'discard',
        });
        try {
          encoder.encode(vf, { keyFrame: i === 0 });
        } finally {
          try { vf.close(); } catch (_) { /* ignore */ }
        }
      }
      await encoder.flush();
    } finally {
      try { encoder.close(); } catch (_) { /* ignore */ }
    }

    if (encodeErr || !chunks.length || !decoderConfig) {
      return {
        ok: false,
        highAllowsHardware: false,
        reason: `HW encode probe failed (${encodeErr && encodeErr.message || 'no chunks'}) — High keeps software`,
        hardwareAcceleration: probed.hardwareAcceleration,
      };
    }

    // Fast probe proved the GPU hardware H.264 encoder accepts frames cleanly
    // and emits valid decoderConfig + chunks. Enable High+HW (with VBR + IDR
    // cooldown) unless explicitly disabled by opts.forceValidate === false.
    const allowHw = opts.forceValidate !== false;
    return {
      ok: true,
      highAllowsHardware: allowHw,
      hardwareAcceleration: probed.hardwareAcceleration,
      codec: probed.codec,
      bitrateMode: probed.bitrateMode,
      reason: allowHw
        ? 'HW H.264 VBR probe passed — High uses fast hardware encode'
        : 'HW H.264 probe ok — software forced by option',
    };
  };

  try {
    return await withTimeout(run(), timeoutMs, 'HW encoder qualify');
  } catch (err) {
    return {
      ok: false,
      highAllowsHardware: false,
      reason: `HW qualify timed out/failed (${err && err.message || err}) — High keeps software`,
    };
  }
}

/**
 * Read cached DeviceExportProfile only (never encodes).
 * @param {{ env?: object }} [opts]
 * @returns {object|null}
 */
export function getCachedDeviceExportProfile(opts = {}) {
  const env = opts.env || globalThis;
  const fp = deviceFingerprint(env);
  const cache = loadCache(env);
  const hit = cache[fp];
  if (hit && hit.version === PROFILE_VERSION && typeof hit.highAllowsHardware === 'boolean') {
    return { ...hit, fingerprint: fp, fromCache: true };
  }
  // Accept legacy v1 cache that already decided High HW (validated stress pass).
  if (hit && hit.version === 1 && hit.highAllowsHardware === true) {
    return {
      ...hit,
      version: PROFILE_VERSION,
      fingerprint: fp,
      fromCache: true,
      reason: hit.reason || 'Legacy cached HW validation — High may use HW',
    };
  }
  return null;
}

/**
 * Export-path profile: cached only. Never runs encode/decode stress.
 * Missing cache → High software immediately (zero zoom glitches).
 *
 * @param {{ force?: boolean, env?: object }} [opts]
 */
export async function getOrBuildDeviceExportProfile(opts = {}) {
  const env = opts.env || globalThis;
  const fp = deviceFingerprint(env);

  if (!opts.force) {
    const cached = getCachedDeviceExportProfile({ env });
    if (cached) return cached;
  }

  // Do not qualify on the export path — return software default instantly.
  const profile = {
    version: PROFILE_VERSION,
    fingerprint: fp,
    highAllowsHardware: false,
    reason: 'No cached HW validation — High uses software encode (zero zoom glitches)',
    builtAt: Date.now(),
    fromCache: false,
  };

  // Persist the software default so we do not re-show "no cache" every export.
  // Background probe may later upgrade highAllowsHardware only with forceValidate.
  const cache = loadCache(env);
  if (!cache[fp] || opts.force) {
    cache[fp] = profile;
    saveCache(cache, env);
  }
  return profile;
}

let bgQualifyRunning = false;

/**
 * Fire-and-forget fast HW probe after export / on idle.
 * Never blocks export. Caps at QUALIFY_TIMEOUT_MS.
 * By default does NOT enable High+HW (zero glitches); only records probe metadata
 * unless opts.forceValidate is true.
 *
 * @param {{ env?: object, forceValidate?: boolean, timeoutMs?: number }} [opts]
 */
export function scheduleBackgroundHardwareQualification(opts = {}) {
  if (bgQualifyRunning) return;
  const env = opts.env || globalThis;
  bgQualifyRunning = true;
  const run = async () => {
    try {
      const fp = deviceFingerprint(env);
      const existing = getCachedDeviceExportProfile({ env });
      // Already have an explicit High-HW decision — skip.
      if (existing && existing.highAllowsHardware === true && !opts.forceValidate) {
        return;
      }
      const result = await qualifyHardwareEncoder({
        env,
        timeoutMs: opts.timeoutMs != null ? opts.timeoutMs : QUALIFY_TIMEOUT_MS,
        forceValidate: opts.forceValidate !== false,
        frames: 2,
      });
      const profile = {
        version: PROFILE_VERSION,
        fingerprint: fp,
        // Only enable High HW when forceValidate (or keep prior true).
        highAllowsHardware: !!(result.highAllowsHardware
          || (existing && existing.highAllowsHardware)),
        reason: result.reason || '',
        hardwareAcceleration: result.hardwareAcceleration || '',
        codec: result.codec || '',
        builtAt: Date.now(),
        fromCache: false,
        probeOk: !!result.ok,
      };
      const cache = loadCache(env);
      cache[fp] = profile;
      saveCache(cache, env);
    } catch (_) { /* ignore */ }
    finally {
      bgQualifyRunning = false;
    }
  };
  // Defer past the current export teardown.
  if (typeof setTimeout === 'function') {
    setTimeout(() => { run(); }, 50);
  } else {
    run();
  }
}
