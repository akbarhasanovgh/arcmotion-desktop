// exporter.js — hybrid offline export architecture.
//
// Path ladder (never silent RGBA):
//   1) FAST_WEBCODECS — sequential VideoDecoder + VideoEncoder (no HTMLVideo seek)
//   2) FAST_SEEK_WEBCODECS — hard-seek HTMLVideoElement + VideoEncoder (no 16× play)
//   3) FALLBACK_RGBA_FFMPEG — getImageData + raw RGBA IPC (LOUD diagnostics only)
//
// Export modes (UI):
//   • High quality (default) — prefer software H.264 + higher bitrate / quality latency
//   • Fast — prefer hardware encode when available (warning: rare zoom artifacts)
// Both keep the in-process AVCC muxer (never ffmpeg elementary remux / -f h264).
//
// Phases 3–7: idle prep scaffold + independent audio prep.
// Encoded segment-cache assembly is intentionally off (see runHybridExport).
// H.264 is muxed in-process from AVCC samples (not ffmpeg annex-B remux) —
// raw `-f h264` mis-split AUs at ~1s HW IDR boundaries and caused stutter.

import { renderFrame, cameraFor } from './engine/compositor.js';
import { BG_VIDEO_ID, bgVideoLoopMs, DEFAULT_BACKGROUND_ID } from './engine/backgrounds.js';
import {
  ensureSegments,
  totalKeptMs,
  editToSourceMs,
} from './engine/segments.js';
import {
  baseDims,
  resolveDims,
  exportBitrate,
  effectivePreviewScale,
  resolutionLabel,
  frameCountFor,
  frameTimestampUs as ptsUs,
  frameDurationUs as durUs,
  even,
  avcCodecCandidates,
  clampBitrateToAvcLevel,
  exportGopFrames,
  detectDeviceCapability,
  exportPipelineLimits,
} from './engine/exportmath.js';
import {
  SequentialSourceDecoder,
  packetsFromIvf,
  videoFrameAsSource,
  closeVideoFrame,
} from './engine/exportdecode.js';
import {
  emptyDiagnostics,
  finalizeDiagnostics,
  logExportDiagnostics,
  formatTimingSummary,
} from './engine/exportdiag.js';
import { notifyEditorBusy, scheduleIdlePrep } from './engine/exportidle.js';

export { baseDims, resolveDims, exportBitrate };

let exporting = false;

// Defaults: Auto resolution, 60 fps, High bitrate tier, High-quality encode path.
const exportPrefs = { resolution: 'auto', fps: 60, quality: 'high', mode: 'quality' };

function isDevBuild() {
  try {
    return !!(window.motion && window.motion.isDev);
  } catch (_) {
    return false;
  }
}

function exportFileName(project, ext) {
  const name = (project.name || 'ArcMotion-export')
    .replace(/[\\/:*?"<>|]+/g, '')
    .trim() || 'ArcMotion-export';
  return `${name}.${ext}`;
}

function normalizeOpts(opts) {
  const mode = (opts && opts.mode) === 'fast' ? 'fast' : 'quality';
  return {
    resolution: (opts && opts.resolution) || exportPrefs.resolution,
    fps: Number(opts && opts.fps) || exportPrefs.fps,
    quality: (opts && opts.quality) || exportPrefs.quality,
    mode,
  };
}

/** @deprecated WebM export removed from UI — kept as a no-op for old callers. */
export async function exportWebm(_project, toast) {
  if (toast) toast('WebM export is no longer available — use Export MP4.', 'info');
}

export async function exportMp4(project, toast, opts) {
  const o = normalizeOpts(opts);
  const ff = await checkFfmpeg();
  if (!ff.ok) {
    toast(`MP4 export unavailable: ${ff.reason}`, 'error');
    return;
  }

  // Save As FIRST — export only starts after the user confirms a path.
  let destPath = null;
  try {
    const picked = await window.motion.exportPickSavePath({
      defaultName: exportFileName(project, 'mp4'),
      filters: [{ name: 'MP4 Video', extensions: ['mp4'] }],
    });
    if (!picked || picked.canceled || !picked.filePath) {
      toast('Export cancelled.', 'info');
      return;
    }
    destPath = picked.filePath;
  } catch (err) {
    toast(`Could not open Save dialog: ${err.message || err}`, 'error');
    return;
  }

  notifyEditorBusy(60_000);
  await runHybridExport(project, toast, o, destPath);
}

async function checkFfmpeg() {
  try {
    const res = await window.motion.ffmpegCheck();
    return res || { ok: false, reason: 'no response from main process' };
  } catch (err) {
    return { ok: false, reason: err.message || String(err) };
  }
}

// ------------------------ Shared export scaffolding --------------------------

async function loadExportVideos(project) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = project.videoUrl;

  let camVideo = null;
  if (project.webcam && project.webcam.url) {
    camVideo = document.createElement('video');
    camVideo.muted = true;
    camVideo.playsInline = true;
    camVideo.preload = 'auto';
    camVideo.src = project.webcam.url;
  }

  await new Promise((resolve, reject) => {
    video.onloadedmetadata = resolve;
    video.onerror = () => reject(new Error('Could not load recording for export'));
  });
  if (camVideo) {
    await new Promise((resolve) => {
      camVideo.onloadedmetadata = resolve;
      camVideo.onerror = () => { camVideo = null; resolve(); };
      setTimeout(resolve, 3000);
    });
  }
  return { video, camVideo };
}

async function loadExportBgVideo(settings) {
  const src = settings.bgVideo && settings.bgVideo.url;
  if (settings.backgroundId !== BG_VIDEO_ID || !src) return null;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = src;
  const ok = await new Promise((resolve) => {
    video.onloadedmetadata = () => resolve(true);
    video.onerror = () => resolve(false);
    setTimeout(() => resolve(false), 5000);
  });
  if (!ok) return null;
  const durationMs =
    isFinite(video.duration) && video.duration > 0
      ? video.duration * 1000
      : (settings.bgVideo.durationMs || 0);
  if (!(durationMs > 0)) return null;
  return { video, durationMs };
}

/** Hard seek only — no playbackRate tricks, no rAF play-forward. */
function hardSeekVideo(video, targetS, timeoutMs, opts) {
  return new Promise((resolve) => {
    let settled = false;
    let rvfcId = null;
    const skipRvfc = !!(opts && opts.skipRvfc);
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      if (rvfcId != null && video.cancelVideoFrameCallback) {
        try { video.cancelVideoFrameCallback(rvfcId); } catch (_) { /* ignore */ }
      }
      resolve();
    };
    const onFrame = () => done();
    const onSeeked = () => {
      // Secondary sources: seeked is enough for drawImage — waiting on rvfc
      // often hit the full timeout on paused elements (~0.8–2s/frame).
      if (!skipRvfc && typeof video.requestVideoFrameCallback === 'function') {
        rvfcId = video.requestVideoFrameCallback(onFrame);
      } else {
        done();
      }
    };
    const timer = setTimeout(done, timeoutMs);
    video.addEventListener('seeked', onSeeked);
    try {
      video.currentTime = targetS;
    } catch (_) {
      done();
    }
  });
}

function seekVideoHard(video, ms, timeoutMs = 2000, opts) {
  const targetS = ms / 1000;
  const eps = (opts && opts.epsilonS != null) ? opts.epsilonS : 0.0005;
  if (Math.abs(video.currentTime - targetS) < eps && video.readyState >= 2) {
    return Promise.resolve();
  }
  return hardSeekVideo(video, targetS, timeoutMs, opts);
}

/** Secondary <video> seeks: loose epsilon, no rvfc wait, short timeout. */
const SECONDARY_SEEK_OPTS = { epsilonS: 0.02, skipRvfc: true };

function seekSecondarySources(cam, bg, srcMs, bgMs) {
  const tasks = [];
  if (cam) tasks.push(seekVideoHard(cam, srcMs, 120, SECONDARY_SEEK_OPTS));
  if (bg) tasks.push(seekVideoHard(bg, bgMs, 120, SECONDARY_SEEK_OPTS));
  return Promise.all(tasks);
}

/** Wait until VideoEncoder.encodeQueueSize ≤ limit (dequeue + poll; never give up early). */
function waitForEncodeQueue(encoder, limit) {
  if (!encoder || encoder.encodeQueueSize <= limit) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try { encoder.removeEventListener('dequeue', onDequeue); } catch (_) { /* ignore */ }
      clearInterval(pollTimer);
      resolve();
    };
    const onDequeue = () => {
      if (encoder.encodeQueueSize <= limit) finish();
    };
    try {
      encoder.addEventListener('dequeue', onDequeue);
    } catch (_) { /* ignore */ }
    // Backup poll — SW OpenH264 can be slow; do not resolve while still backed up.
    const pollTimer = setInterval(() => {
      if (encoder.encodeQueueSize <= limit) finish();
    }, 4);
  });
}

function makeFrameBufferPool(frameBytes, capacity) {
  const free = [];
  for (let i = 0; i < capacity; i++) free.push(new ArrayBuffer(frameBytes));
  return {
    acquire() {
      return free.pop() || new ArrayBuffer(frameBytes);
    },
    release(buf) {
      if (buf && buf.byteLength === frameBytes && free.length < capacity) free.push(buf);
    },
    releaseAll(bufs) {
      for (const b of bufs) this.release(b);
    },
  };
}

// --------------------- WebCodecs encoder (H.264 → VP9) -----------------------

const VP9_CODEC_CANDIDATES = [
  'vp09.00.10.08',
  'vp09.00.40.08',
  'vp09.00.50.08',
  'vp09.00.51.08',
];

/**
 * Probe VideoEncoder until a supported config is found.
 * Ladder (never skip to RGBA while any of these work):
 *   Fast mode: H.264 hardware → software → VP9
 *   High mode: H.264 software → hardware → VP9  (SW default — no silent HW)
 * Both keep AVCC when possible for the in-process MP4 muxer.
 *
 * @param {number} width
 * @param {number} height
 * @param {number} fps
 * @param {string} quality
 * @param {{ camera?: boolean, zoom?: boolean, mode?: string }} bitrateOpts
 */
async function probeWebCodecsEncoder(width, height, fps, quality, bitrateOpts) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return { ok: false, reason: 'VideoEncoder/VideoFrame API missing' };
  }
  if (!window.motion.exportBeginEncoded || !window.motion.exportWriteEncoded) {
    return { ok: false, reason: 'encoded-export IPC unavailable' };
  }

  const w = even(width);
  const h = even(height);
  if (w !== width || h !== height) {
    console.warn(`Export dims adjusted to even: ${width}×${height} → ${w}×${h}`);
  }

  const mode = (bitrateOpts && bitrateOpts.mode) === 'fast' ? 'fast' : 'quality';
  const isFast = mode === 'fast';
  const targetBr = exportBitrate(w, h, fps, quality, { ...bitrateOpts, mode });
  // Try full budget first across encoders; only then fall back. Never accept a
  // half-rate HW config while a full-rate SW config would have worked.
  const bitrates = [
    targetBr,
    Math.round(targetBr * 0.85),
    Math.round(targetBr * 0.7),
  ];
  // Never prefer realtime first — it may drop frames under load (glitches).
  // realtime is last-resort only if quality latency is unsupported.
  const latencyModes = ['quality', 'realtime'];
  // Fast: HW first for throughput. High: SW first (macroblock-safe under zoom).
  const hwModes = isFast
    ? ['prefer-hardware', 'no-preference', 'prefer-software']
    : ['prefer-software', 'prefer-hardware', 'no-preference'];

  const tried = [];

  const accept = async (family, codec, hardwareAcceleration, latencyMode, rawBr, extra = {}) => {
    const bitrate = family === 'avc' ? clampBitrateToAvcLevel(rawBr, codec) : rawBr;
    const avcFormat = extra.avcFormat || 'avc';
    const bitrateMode = extra.bitrateMode || 'constant';
    const config = {
      codec,
      width: w,
      height: h,
      bitrate,
      framerate: fps,
      bitrateMode,
      latencyMode,
      hardwareAcceleration,
    };
    if (family === 'avc') {
      config.avc = { format: avcFormat };
    }
    try {
      const support = await VideoEncoder.isConfigSupported(config);
      if (!support || !support.supported) {
        tried.push(`${codec}/${hardwareAcceleration}/${latencyMode}/${avcFormat}:unsupported`);
        return null;
      }
      const cfg = { ...(support.config || config) };
      // Never silently accept a downscaled config from the UA.
      if ((cfg.width && cfg.width !== w) || (cfg.height && cfg.height !== h)) {
        tried.push(`${codec}/${hardwareAcceleration}:dim-mismatch ${cfg.width}×${cfg.height}`);
        return null;
      }
      cfg.width = w;
      cfg.height = h;
      cfg.bitrate = bitrate;
      cfg.framerate = fps;
      cfg.bitrateMode = bitrateMode;
      cfg.latencyMode = latencyMode;
      cfg.hardwareAcceleration = hardwareAcceleration;
      if (family === 'avc') {
        // Prefer AVCC (length-prefixed) for the in-process MP4 muxer. Fall back
        // to annex-B only if the UA rejects avc — muxer converts either form.
        cfg.avc = { format: avcFormat };
      }
      // Validate configure() — isConfigSupported can lie on some GPUs.
      if (!(await validateEncoderConfigure(cfg))) {
        tried.push(`${codec}/${hardwareAcceleration}/${latencyMode}/${avcFormat}:configure-failed`);
        return null;
      }
      const result = {
        ok: true,
        config: cfg,
        codecFamily: family,
        hardwareAcceleration,
        latencyMode,
        width: w,
        height: h,
        bitrate,
        mode,
        avcFormat: family === 'avc' ? avcFormat : undefined,
      };
      console.log(
        `WebCodecs encoder [${mode}]: ${family.toUpperCase()} ${w}×${h}@${fps} `
        + `${hardwareAcceleration} ${latencyMode}/${bitrateMode} `
        + `bitrate=${bitrate} codec=${codec}`
        + (family === 'avc' ? ` format=${avcFormat}` : '')
      );
      return result;
    } catch (err) {
      tried.push(`${codec}/${hardwareAcceleration}/${latencyMode}:${err && err.message || 'throw'}`);
      return null;
    }
  };

  // 1–2) H.264 High profile — try AVCC first (clean MP4 mux), then annex-B.
  // Prefer constant bitrate (steadier quality under zoom motion); fall back to VBR.
  // Outer bitrate ladder: never accept a reduced rate while a full-rate mode works.
  for (const avcFormat of ['avc', 'annexb']) {
    for (const hardwareAcceleration of hwModes) {
      for (const codec of avcCodecCandidates(w, h, fps)) {
        for (const latencyMode of latencyModes) {
          for (const rawBr of bitrates) {
            for (const bitrateMode of ['constant', 'variable']) {
              const hit = await accept('avc', codec, hardwareAcceleration, latencyMode, rawBr, {
                avcFormat,
                bitrateMode,
              });
              if (hit) return hit;
            }
          }
        }
      }
    }
  }

  // 3) VP9 software — OpenH264 cannot do 8K; libvpx WebCodecs can.
  const vp9Hw = isFast
    ? ['prefer-hardware', 'no-preference', 'prefer-software']
    : ['prefer-software', 'no-preference', 'prefer-hardware'];
  for (const codec of VP9_CODEC_CANDIDATES) {
    for (const hardwareAcceleration of vp9Hw) {
      for (const latencyMode of latencyModes) {
        for (const rawBr of bitrates) {
          const hit = await accept('vp9', codec, hardwareAcceleration, latencyMode, rawBr);
          if (hit) return hit;
        }
      }
    }
  }

  const reason = `VideoEncoder.isConfigSupported rejected all H.264+VP9 configs for ${w}×${h}@${fps} `
    + `(last=${tried[tried.length - 1] || 'none'}; tried=${tried.length})`;
  console.error(`WebCodecs encoder probe failed: ${reason}`);
  return { ok: false, reason, width: w, height: h };
}

/** Confirm configure() succeeds — closes the encoder immediately. */
async function validateEncoderConfigure(config) {
  let enc;
  try {
    enc = new VideoEncoder({ output() {}, error() {} });
    enc.configure(config);
    await Promise.resolve();
    return enc.state === 'configured';
  } catch (_) {
    return false;
  } finally {
    try { if (enc) enc.close(); } catch (_) { /* ignore */ }
  }
}

function chunkToArrayBuffer(chunk) {
  const buf = new ArrayBuffer(chunk.byteLength);
  chunk.copyTo(buf);
  return buf;
}

/** Copy WebCodecs decoderConfig.description into a transferable Uint8Array. */
function copyDescriptionBytes(desc) {
  if (!desc) return null;
  if (desc instanceof ArrayBuffer) return new Uint8Array(desc.slice(0));
  if (ArrayBuffer.isView(desc)) {
    return new Uint8Array(desc.buffer.slice(desc.byteOffset, desc.byteOffset + desc.byteLength));
  }
  return null;
}

/**
 * Turn raw ffmpeg / Error dumps into a short toast-safe message.
 * Long stderr (probesize / dimensions not set / …) used to overflow the toast
 * and look like a garbled prefix such as "me!".
 */
function friendlyExportError(err) {
  const raw = String((err && err.message) || err || 'unknown error').trim();
  if (!raw) return 'unknown error';
  if (/dimensions not set|unspecified size|probesize|analyzeduration|not enough frames to estimate rate/i.test(raw)) {
    return 'MP4 packaging failed (encoder stream had no size). Restart the app and try again.';
  }
  if (/missing avcC|no keyframe SPS\/PPS/i.test(raw)) {
    return 'MP4 packaging failed (missing H.264 SPS/PPS). Restart the app and try again.';
  }
  // Prefer the last meaningful line; cap length for the toast.
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let msg = lines[lines.length - 1] || raw;
  if (/^Error opening output file/i.test(msg) && lines.length > 1) {
    msg = lines[lines.length - 2];
  }
  msg = msg.replace(/^Error:\s*/i, '');
  if (msg.length > 180) msg = `${msg.slice(0, 177)}…`;
  return msg;
}

// --------------------- Demux source via main (WebM → IVF) --------------------

async function demuxProjectSource(project) {
  if (!window.motion.exportDemuxSource || !project.videoBlob) {
    return { ok: false, reason: 'demux IPC or videoBlob unavailable' };
  }
  const buf = await project.videoBlob.arrayBuffer();
  const res = await window.motion.exportDemuxSource(buf);
  if (!res || !res.ok || !res.ivf) {
    return { ok: false, reason: (res && res.reason) || 'demux failed' };
  }
  const ivfBytes = new Uint8Array(res.ivf);
  const { packets, meta } = packetsFromIvf(ivfBytes);
  if (!packets.length) return { ok: false, reason: 'demux produced zero packets' };
  return { ok: true, packets, meta };
}

async function demuxBlobSource(blob) {
  if (!window.motion.exportDemuxSource || !blob) return null;
  const buf = await blob.arrayBuffer();
  const res = await window.motion.exportDemuxSource(buf);
  if (!res || !res.ok || !res.ivf) return null;
  const { packets, meta } = packetsFromIvf(new Uint8Array(res.ivf));
  if (!packets.length) return null;
  return { packets, meta };
}

// --------------------- Hybrid export ----------------------------------------

async function runHybridExport(project, toast, o, destPath) {
  if (exporting) {
    toast('An export is already running.', 'error');
    return;
  }
  exporting = true;
  showOverlay(true, 'Exporting MP4…');
  setStatus('Preparing…', 0);

  const wall0 = performance.now();
  const diag = emptyDiagnostics();
  let { w: outW, h: outH } = resolveDims(project, o.resolution);
  outW = even(outW);
  outH = even(outH);
  const s = { ...project.settings, outputW: outW, outputH: outH };

  let cancelled = false;
  const cancelBtn = document.getElementById('export-cancel');
  const onCancel = () => { cancelled = true; };
  cancelBtn.addEventListener('click', onCancel);

  let jobId = null;
  let video = null;
  let camVideo = null;
  let bgVid = null;
  let mainDecoder = null;
  let camDecoder = null;
  let videoEncoder = null;

  try {
    const exportMode = o.mode === 'fast' ? 'fast' : 'quality';
    const isFastMode = exportMode === 'fast';
    diag.exportMode = exportMode;
    const bitrateOpts = {
      camera: !!(project.webcam && !s.camHide),
      zoom: !!s.zoomEnabled,
      mode: exportMode,
    };
    const deviceTier = detectDeviceCapability();
    const pipeLimits = exportPipelineLimits(exportMode, deviceTier);
    diag.deviceTier = deviceTier;

    const tProbe0 = performance.now();
    const encoderProbe = await probeWebCodecsEncoder(outW, outH, o.fps, o.quality, bitrateOpts);
    diag.probeMs += performance.now() - tProbe0;
    const useWebCodecsEncode = !!(encoderProbe && encoderProbe.ok);
    if (useWebCodecsEncode) {
      outW = encoderProbe.width || outW;
      outH = encoderProbe.height || outH;
      s.outputW = outW;
      s.outputH = outH;
    }

    // Prefer HW decode in Fast mode for throughput; High keeps SW-first (safer).
    const decodeOpts = { preferHardware: isFastMode };

    // Try sequential demux+VideoDecoder first.
    setStatus('Demuxing source for sequential decode…', 0.02);
    const tDemux0 = performance.now();
    let demux = await demuxProjectSource(project);
    diag.demuxMs += performance.now() - tDemux0;
    if (demux.ok && useWebCodecsEncode) {
      mainDecoder = await SequentialSourceDecoder.create(demux.packets, demux.meta, decodeOpts);
    }

    if (mainDecoder && useWebCodecsEncode) {
      diag.engine = 'FAST_WEBCODECS';
      diag.webCodecsActive = true;
      diag.hardwareDecoder = String(mainDecoder.hardwareAcceleration).includes('hardware');
      diag.hardwareEncoder = String(encoderProbe.hardwareAcceleration).includes('hardware');
      diag.codecFamily = encoderProbe.codecFamily || 'avc';
      diag.getImageDataPerFrame = false;
      diag.rawRgbaIpc = false;
      diag.perFrameSeek = false;
      diag.tiedTo16xPlayback = false;
    } else if (useWebCodecsEncode) {
      diag.engine = 'FAST_SEEK_WEBCODECS';
      diag.webCodecsActive = true;
      diag.hardwareDecoder = false;
      diag.hardwareEncoder = String(encoderProbe.hardwareAcceleration).includes('hardware');
      diag.codecFamily = encoderProbe.codecFamily || 'avc';
      diag.getImageDataPerFrame = false;
      diag.rawRgbaIpc = false;
      diag.perFrameSeek = true;
      diag.tiedTo16xPlayback = false;
      diag.fallbackReason = demux.ok
        ? 'VideoDecoder init failed — using hard-seek + WebCodecs encode'
        : `sequential demux unavailable (${demux.reason}) — using hard-seek + WebCodecs encode`;
      console.warn(`SEEK PATH: ${diag.fallbackReason}`);
    } else {
      diag.engine = 'FALLBACK_RGBA_FFMPEG';
      diag.webCodecsActive = false;
      diag.hardwareDecoder = false;
      diag.hardwareEncoder = false;
      diag.codecFamily = '';
      diag.getImageDataPerFrame = true;
      diag.rawRgbaIpc = true;
      diag.perFrameSeek = true;
      diag.tiedTo16xPlayback = false;
      diag.fallbackReason = (encoderProbe && encoderProbe.reason)
        || 'WebCodecs VideoEncoder unavailable — raw RGBA → ffmpeg (SLOW)';
      console.error(`FALLBACK PATH: ${diag.fallbackReason}`);
      if (isDevBuild()) {
        toast('FALLBACK PATH: RGBA/ffmpeg (WebCodecs encoder unavailable)', 'error');
      }
    }

    const modeLabel = isFastMode ? 'Fast' : 'High quality';
    if (isDevBuild()) {
      const engLabel = diag.engine.startsWith('FAST')
        ? `${modeLabel} · ${diag.engine} (${diag.codecFamily || 'avc'}/${diag.hardwareEncoder ? 'HW' : 'SW'})`
        : `FALLBACK PATH: ${diag.fallbackReason}`;
      setStatus(engLabel, 0.03);
      console.log(`Export engine: ${engLabel}`);
    } else {
      setStatus(`Exporting (${modeLabel})…`, 0.03);
    }

    // Secondary sources (webcam / bg) — prefer demux, else hard-seek video elements.
    ({ video, camVideo } = await loadExportVideos(project));
    bgVid = await loadExportBgVideo(s);
    if (bgVid) {
      s.bgVideo = { ...s.bgVideo, video: bgVid.video };
    } else if (s.backgroundId === BG_VIDEO_ID) {
      toast('Background video could not be loaded — exporting with the default background.', 'error');
      s.backgroundId = DEFAULT_BACKGROUND_ID;
    }

    if (project.webcam && project.webcam.blob && mainDecoder) {
      const tCamDemux0 = performance.now();
      const camDemux = await demuxBlobSource(project.webcam.blob);
      diag.demuxMs += performance.now() - tCamDemux0;
      if (camDemux) {
        camDecoder = await SequentialSourceDecoder.create(camDemux.packets, camDemux.meta, decodeOpts);
      }
    }

    const segments = ensureSegments(project);
    const keptMs = Math.max(100, totalKeptMs(segments));
    const totalFrames = frameCountFor(keptMs, o.fps);
    const frameDur = 1000 / o.fps;
    const frameBytes = outW * outH * 4;
    // Per-frame duration for VideoFrame.duration; PTS uses exact n/fps below.
    const frameDurationUs = durUs(o.fps);
    /** Monotonic encode timestamp (µs) for frame index n — exact CFR, no drift. */
    const frameTimestampUs = (n) => ptsUs(n, o.fps);
    const gopFrames = exportGopFrames(o.fps, exportMode);
    // Device-aware queues: keep decode/composite overlapping encode (no tiny stalls).
    const encodeQueueLimit = pipeLimits.encodeQueueLimit;
    const ENCODED_BATCH = pipeLimits.encodedBatch;
    const MAX_PENDING_WRITES = pipeLimits.maxPendingWrites;
    console.log(
      `Export pipeline limits [${exportMode}/${deviceTier}]: `
      + `queue=${encodeQueueLimit} batch=${ENCODED_BATCH} pendingWrites=${MAX_PENDING_WRITES}`
    );

    // Segment-cache assembly DISABLED for final export (flush+concat was one
    // stutter source). Remaining ~1s hitch was ffmpeg annex-B remux at HW IDRs
    // — fixed by in-process AVCC MP4 mux (see electron/avcMp4.js).
    let audioPrep = null;
    if (project.hasAudio && segments.length === 1) {
      audioPrep = (async () => {
        try {
          const seg = segments[0];
          const srcBuf = await project.videoBlob.arrayBuffer();
          return { srcBuf, inMs: seg.inMs, outMs: seg.outMs };
        } catch (_) {
          return null;
        }
      })();
    } else if (project.hasAudio && segments.length !== 1) {
      audioPrep = Promise.resolve({ multiSegment: true });
    }

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    let ctx = canvas.getContext('2d', {
      willReadFrequently: !useWebCodecsEncode,
      alpha: false,
      desynchronized: true,
    });
    if (!ctx) {
      ctx = canvas.getContext('2d', {
        willReadFrequently: !useWebCodecsEncode,
        alpha: false,
      });
    }

    if (useWebCodecsEncode) {
      const fam = encoderProbe.codecFamily || 'avc';
      const accel = String(encoderProbe.hardwareAcceleration || '').includes('hardware')
        ? 'hardware' : 'software';
      setStatus(`Starting ${accel} ${fam.toUpperCase()} encoder (${modeLabel})…`, 0.04);
      const begin = await window.motion.exportBeginEncoded({
        width: outW, height: outH, fps: o.fps, quality: o.quality, destPath,
        segmented: false,
        codec: fam,
      });
      if (!begin || !begin.ok) {
        throw new Error((begin && begin.reason) || 'could not start the encoder');
      }
      // Stale Electron main (pre-avcMp4) still remuxes raw .h264 via ffmpeg and
      // fails with "dimensions not set". Refuse to continue on that path.
      if (fam === 'avc' && begin.mux !== 'avc-mp4') {
        throw new Error(
          'MP4 muxer outdated — quit all ArcMotion/Electron windows and run npm run dev again'
        );
      }
      jobId = begin.id;
    } else {
      setStatus('Starting ffmpeg encoder (FALLBACK)…', 0.04);
      const begin = await window.motion.exportBeginFrames({
        width: outW, height: outH, fps: o.fps, format: 'mp4', quality: o.quality, destPath,
      });
      if (!begin || !begin.ok) {
        throw new Error((begin && begin.reason) || 'could not start the encoder');
      }
      jobId = begin.id;
    }

    if (audioPrep && window.motion.exportPrepareAudio) {
      audioPrep = audioPrep.then(async (prep) => {
        if (!prep || prep.multiSegment || !prep.srcBuf) return prep;
        try {
          const res = await window.motion.exportPrepareAudio(jobId, prep.srcBuf, {
            inMs: prep.inMs, outMs: prep.outMs, format: 'mp4',
          });
          return { ...prep, prepared: res && res.ok };
        } catch (_) {
          return prep;
        }
      });
    }

    let encodeError = null;
    const encodedBatch = [];
    let encodedWriteChain = Promise.resolve();
    let pendingWriteCount = 0;
    let pendingDescription = null;
    let encodedChunkCount = 0;
    const flushEncoded = () => {
      if (encodedBatch.length === 0 && !pendingDescription) return encodedWriteChain;
      const chunks = encodedBatch.splice(0, encodedBatch.length);
      const description = pendingDescription;
      pendingDescription = null;
      pendingWriteCount += 1;
      encodedWriteChain = encodedWriteChain.then(async () => {
        const tIpc0 = performance.now();
        try {
          const res = await window.motion.exportWriteEncoded(jobId, chunks, description);
          if (!res || !res.ok) {
            jobId = null;
            throw new Error((res && res.reason) || 'encoder rejected a chunk');
          }
        } finally {
          diag.ipcWriteMs += performance.now() - tIpc0;
          pendingWriteCount = Math.max(0, pendingWriteCount - 1);
        }
      }).catch((err) => {
        encodeError = err;
        throw err;
      });
      return encodedWriteChain;
    };

    const FRAME_BATCH = Math.max(4, Math.min(16, Math.floor((48 * 1024 * 1024) / frameBytes)));
    const pool = useWebCodecsEncode ? null : makeFrameBufferPool(frameBytes, FRAME_BATCH * 2);
    const rgbaBatch = [];
    let pendingWrite = null;
    const flushRgba = async () => {
      if (rgbaBatch.length === 0) return;
      const frames = rgbaBatch.splice(0, rgbaBatch.length);
      const writeFn = window.motion.exportWriteFrames
        ? (id, f) => window.motion.exportWriteFrames(id, f)
        : async (id, f) => {
            for (const frame of f) {
              const r = await window.motion.exportWriteFrame(id, frame);
              if (!r || !r.ok) return r;
            }
            return { ok: true };
          };
      try {
        const res = await writeFn(jobId, frames);
        if (!res || !res.ok) {
          jobId = null;
          throw new Error((res && res.reason) || 'encoder rejected a frame');
        }
      } finally {
        pool.releaseAll(frames);
      }
    };

    const onEncodedChunk = (chunk, meta) => {
      const ab = chunkToArrayBuffer(chunk);
      let chunkDesc = null;
      if (meta && meta.decoderConfig && meta.decoderConfig.description) {
        chunkDesc = copyDescriptionBytes(meta.decoderConfig.description);
        if (chunkDesc) pendingDescription = chunkDesc;
      }
      // Always send structured chunks so the AVC muxer gets keyframe flags
      // and the VP9 IVF writer gets timestamps. Attach description on the
      // chunk too — survives IPC even if the batch-level field is dropped.
      const entry = {
        data: ab,
        timestamp: chunk.timestamp || 0,
        duration: chunk.duration || frameDurationUs,
        keyframe: chunk.type === 'key',
      };
      if (chunkDesc) entry.description = chunkDesc;
      encodedBatch.push(entry);
      encodedChunkCount += 1;
      if (encodedBatch.length >= ENCODED_BATCH) flushEncoded();
    };

    if (useWebCodecsEncode) {
      videoEncoder = new VideoEncoder({
        output: onEncodedChunk,
        error: (err) => { encodeError = err; },
      });
      videoEncoder.configure(encoderProbe.config);
    }

    // Hoisted VideoFrame init — avoid reallocating colorSpace every frame.
    const vfColorSpace = {
      primaries: 'bt709',
      transfer: 'iec61966-2-1',
      matrix: 'rgb',
      fullRange: true,
    };
    let vfSupportsColorSpace = true;

    const bgEl = bgVid ? bgVid.video : null;
    let lastProgressN = -1;
    // Track camera transform so large zoom/pan jumps can force an IDR —
    // limits P-frame drift after discontinuous motion (zoom-out settle, etc.).
    let prevCam = null;

    async function renderOneFrame(n, forceKey) {
      if (cancelled) return false;
      if (encodeError) throw encodeError;

      const editT = Math.min(keptMs - 0.5, (n + 0.5) * frameDur);
      const srcT = editToSourceMs(segments, editT);
      const bgT = bgVid ? bgVideoLoopMs(bgVid.durationMs, srcT) : 0;

      const tDecode0 = performance.now();
      let exportProject;
      // Owned VideoFrames from SequentialSourceDecoder.frameAt — close after
      // composite (and never share across further async work without cloning).
      let mainFrame = null;
      let camFrame = null;

      try {
        if (mainDecoder) {
          // Parallelize screen + cam (+ bg seek) — was sequential and doubled
          // decode wall time on dual-source projects.
          const mainP = mainDecoder.frameAt(srcT);
          let camP = Promise.resolve(null);
          if (project.webcam) {
            if (camDecoder) {
              camP = camDecoder.frameAt(srcT);
            } else if (camVideo) {
              camP = seekVideoHard(camVideo, srcT, 120, SECONDARY_SEEK_OPTS).then(() => null);
            }
          }
          const bgP = bgEl
            ? seekVideoHard(bgEl, bgT, 120, SECONDARY_SEEK_OPTS)
            : Promise.resolve();
          const [mainF, camF] = await Promise.all([mainP, camP]);
          await bgP;
          mainFrame = mainF;
          camFrame = camF;

          const mainSrc = videoFrameAsSource(mainFrame, mainDecoder.meta);
          let webcam = null;
          if (project.webcam) {
            if (camDecoder && camFrame) {
              webcam = {
                ...project.webcam,
                video: videoFrameAsSource(camFrame, camDecoder.meta),
                __exportVideoFrame: camFrame,
              };
            } else if (camVideo) {
              webcam = { ...project.webcam, video: camVideo };
            }
          }
          diag.decodeMs += performance.now() - tDecode0;
          exportProject = { ...project, video: mainSrc, webcam };
        } else {
          await seekVideoHard(video, srcT, 2000);
          await seekSecondarySources(camVideo, bgEl, srcT, bgT);
          diag.decodeMs += performance.now() - tDecode0;
          diag.perFrameSeek = true;
          exportProject = {
            ...project,
            video,
            webcam: project.webcam && camVideo ? { ...project.webcam, video: camVideo } : null,
          };
        }

        if (bgVid) s.bgVideo = { ...s.bgVideo, video: bgVid.video };

        const tComp0 = performance.now();
        // Fresh composite every frame while source VideoFrames are still open.
        // clearRect is inside renderFrame — never reuse a stale canvas bitmap.
        renderFrame(ctx, exportProject, srcT, s);
        diag.compositionMs += performance.now() - tComp0;
      } finally {
        closeVideoFrame(mainFrame);
        closeVideoFrame(camFrame);
        mainFrame = null;
        camFrame = null;
      }

      const camNow = cameraFor(exportProject, srcT, s);
      let motionKey = false;
      if (prevCam) {
        const dLevel = Math.abs(camNow.level - prevCam.level);
        const dPos = Math.hypot(camNow.cx - prevCam.cx, camNow.cy - prevCam.cy)
          * Math.max(camNow.level, prevCam.level);
        // Fast: tighter thresholds + continuous zoom → more IDRs (limits HW
        // P-frame drift on zoom-out / website UI scroll). High: large jumps only.
        const levelThresh = isFastMode ? 0.03 : 0.06;
        const posThresh = isFastMode ? 0.025 : 0.05;
        if (dLevel > levelThresh || dPos > posThresh) motionKey = true;
        // While zoomed in and still moving, refresh IDR every ~0.5s in Fast.
        if (
          isFastMode
          && camNow.level > 1.02
          && (dLevel > 0.008 || dPos > 0.008)
          && n % Math.max(1, Math.round(o.fps * 0.5)) === 0
        ) {
          motionKey = true;
        }
      }
      prevCam = camNow;

      const tEnc0 = performance.now();
      if (useWebCodecsEncode) {
        // Canvas is opaque sRGB. Explicit colorSpace avoids chroma matrix
        // mismatches that show up as purple/green bleed on some HW paths.
        const vfInit = {
          timestamp: frameTimestampUs(n),
          duration: frameDurationUs,
          alpha: 'discard',
        };
        if (vfSupportsColorSpace) vfInit.colorSpace = vfColorSpace;
        let vf;
        const tVf0 = performance.now();
        try {
          vf = new VideoFrame(canvas, vfInit);
        } catch (_) {
          // Older Chromium may reject colorSpace on canvas-sourced frames.
          vfSupportsColorSpace = false;
          delete vfInit.colorSpace;
          vf = new VideoFrame(canvas, vfInit);
        }
        diag.videoFrameMs += performance.now() - tVf0;
        try {
          // Backpressure without per-frame flush or setTimeout spin.
          if (videoEncoder.encodeQueueSize > encodeQueueLimit) {
            const tWait0 = performance.now();
            await waitForEncodeQueue(videoEncoder, encodeQueueLimit);
            diag.encodeWaitMs += performance.now() - tWait0;
            if (encodeError) throw encodeError;
          }
          // Force IDR on GOP boundary + large camera discontinuities.
          // HW encoders may still emit extra IDRs — fine with AVCC one-chunk samples.
          const keyFrame = !!forceKey || motionKey || n % gopFrames === 0;
          // encode() copies synchronously before return; close only after.
          const tCall0 = performance.now();
          videoEncoder.encode(vf, { keyFrame });
          diag.encodeCallMs += performance.now() - tCall0;
        } finally {
          closeVideoFrame(vf);
        }
        // Pipeline IPC writes — only stall render if the write chain is deep.
        if (encodedBatch.length >= ENCODED_BATCH) flushEncoded();
        if (pendingWriteCount >= MAX_PENDING_WRITES) {
          const tIpcWait0 = performance.now();
          await encodedWriteChain;
          diag.ipcWriteMs += performance.now() - tIpcWait0;
          if (encodeError) throw encodeError;
        }
      } else {
        const img = ctx.getImageData(0, 0, outW, outH);
        const buf = pool.acquire();
        new Uint8Array(buf).set(
          img.data.byteOffset === 0 && img.data.byteLength === img.data.buffer.byteLength
            ? img.data
            : new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength)
        );
        rgbaBatch.push(buf);
        if (rgbaBatch.length >= FRAME_BATCH || n === totalFrames - 1) {
          if (pendingWrite) await pendingWrite;
          pendingWrite = flushRgba();
        }
      }
      diag.encodeMs += performance.now() - tEnc0;

      if (n === totalFrames - 1 || n - lastProgressN >= Math.max(1, Math.floor(totalFrames / 33))) {
        lastProgressN = n;
        const progress = (n + 1) / totalFrames;
        const elapsed = performance.now() - wall0;
        const effFps = elapsed > 0 ? ((n + 1) / elapsed) * 1000 : 0;
        const rt = o.fps > 0 ? effFps / o.fps : 0;
        const banner = isDevBuild() ? `${diag.engine} · ` : '';
        setStatus(
          `${banner}${modeLabel}: frame ${n + 1}/${totalFrames} `
          + `(${Math.round(progress * 100)}%) · ${effFps.toFixed(0)} fps `
          + `(${rt.toFixed(1)}× realtime)`,
          progress * 0.96
        );
      }
      return true;
    }

    // One continuous encode: exactly one canvas frame per index at t = n/fps.
    for (let n = 0; n < totalFrames; n++) {
      const ok = await renderOneFrame(n, n === 0);
      if (!ok) break;
    }

    if (cancelled) {
      try { await encodedWriteChain; } catch (_) { /* ignore */ }
      if (pendingWrite) { try { await pendingWrite; } catch (_) { /* ignore */ } }
      if (videoEncoder) {
        try { videoEncoder.close(); } catch (_) { /* ignore */ }
        videoEncoder = null;
      }
      await window.motion.exportAbort(jobId);
      jobId = null;
      toast('Export cancelled.', 'info');
      return;
    }

    const tMux0 = performance.now();
    if (useWebCodecsEncode) {
      setStatus('Flushing encoder…', 0.965);
      await videoEncoder.flush();
      videoEncoder.close();
      videoEncoder = null;
      await flushEncoded();
      await encodedWriteChain;
      if (encodeError) throw encodeError;

      setStatus('Packaging MP4…', 0.97);
      if (encodedChunkCount !== totalFrames) {
        console.warn(
          `Encode chunk count ${encodedChunkCount} ≠ rendered frames ${totalFrames}`
        );
      }
      const end = await window.motion.exportEndEncoded(jobId, totalFrames);
      if (!end || !end.ok) {
        jobId = null;
        throw new Error((end && end.reason) || 'encoding failed');
      }
      if (end.frameCount != null && end.frameCount !== totalFrames) {
        console.warn(
          `Muxed samples ${end.frameCount} ≠ rendered frames ${totalFrames}`
        );
      }
    } else {
      if (pendingWrite) await pendingWrite;
      setStatus('Finalizing encode…', 0.97);
      const end = await window.motion.exportEndFrames(jobId);
      if (!end || !end.ok) {
        jobId = null;
        throw new Error((end && end.reason) || 'encoding failed');
      }
    }
    diag.muxMs += performance.now() - tMux0;

    if (project.hasAudio && window.motion.exportMuxAudio) {
      const tAudio0 = performance.now();
      const prep = audioPrep ? await audioPrep : null;
      if (prep && prep.multiSegment) {
        toast('Exported without audio — audio is only muxed for un-split clips in this build.', 'info');
      } else if (segments.length === 1) {
        try {
          setStatus('Adding audio…', 0.98);
          const seg = segments[0];
          const srcBuf = (prep && prep.srcBuf) || await project.videoBlob.arrayBuffer();
          const mux = await window.motion.exportMuxAudio(jobId, srcBuf, {
            inMs: seg.inMs, outMs: seg.outMs, format: 'mp4',
          });
          if (!mux || !mux.ok) {
            toast(`Exported without audio (${(mux && mux.reason) || 'mux failed'}).`, 'info');
          }
        } catch (err) {
          console.warn('Audio mux failed', err);
          toast('Exported without audio (mux error).', 'info');
        }
      } else {
        toast('Exported without audio — audio is only muxed for un-split clips in this build.', 'info');
      }
      diag.audioMs += performance.now() - tAudio0;
    }

    setStatus('Saving…', 0.99);
    const saved = await window.motion.exportSaveResult(jobId, exportFileName(project, 'mp4'));
    jobId = null;
    if (saved && saved.ok) {
      project.hasExported = true;
      setStatus('Done', 1);
      toast(`Saved MP4 to ${saved.filePath}`, 'success');
    } else if (saved && saved.canceled) {
      toast('Export cancelled at the save dialog.', 'info');
    } else {
      throw new Error((saved && saved.reason) || 'could not save the file');
    }

    diag.cacheHits = 0;
    diag.cacheMisses = 0;
    diag.targetFps = o.fps;
    const finalDiag = finalizeDiagnostics(diag, totalFrames, performance.now() - wall0, o.fps);
    logExportDiagnostics(finalDiag, { isDev: isDevBuild() });
    showExportTimingSummary(finalDiag);
    if (isDevBuild()) {
      toast(finalDiag.pathBanner, finalDiag.engine.startsWith('FAST') ? 'success' : 'info');
    }
    toast(formatTimingSummary(finalDiag), 'info');
  } catch (err) {
    console.error('MP4 export failed', err);
    toast(`MP4 export failed: ${friendlyExportError(err)}`, 'error');
    const finalDiag = finalizeDiagnostics(diag, diag.frames || 0, performance.now() - wall0, o.fps);
    logExportDiagnostics(finalDiag, { isDev: isDevBuild() });
    if (videoEncoder) {
      try { videoEncoder.close(); } catch (_) {}
    }
    if (jobId != null) {
      try { await window.motion.exportAbort(jobId); } catch (_) {}
    }
  } finally {
    cancelBtn.removeEventListener('click', onCancel);
    if (mainDecoder) mainDecoder.close();
    if (camDecoder) camDecoder.close();
    if (video) video.src = '';
    if (camVideo) camVideo.src = '';
    if (bgVid) bgVid.video.src = '';
    showOverlay(false);
    exporting = false;
    notifyEditorBusy(500);
  }
}

// --------------------------- Export settings dialog -------------------------

let dialogEl = null;

export function openExportDialog(project, toast) {
  ensureDialog();
  dialogEl.hidden = false;

  const sel = (id) => dialogEl.querySelector(id);
  sel('#exp-resolution').value = exportPrefs.resolution;
  sel('#exp-fps').value = String(exportPrefs.fps);
  sel('#exp-quality').value = exportPrefs.quality;
  const mode = exportPrefs.mode === 'fast' ? 'fast' : 'quality';
  const modeRadio = sel(`input[name="exp-mode"][value="${mode}"]`);
  if (modeRadio) modeRadio.checked = true;

  const updateModeHint = () => {
    const m = sel('input[name="exp-mode"]:checked');
    const fast = m && m.value === 'fast';
    const hint = sel('#exp-mode-hint');
    if (hint) {
      hint.textContent = fast
        ? 'Faster. Hardware encode + higher bitrate; extra keyframes on zoom. Rare artifacts still possible on extreme motion.'
        : 'Best quality, fewer artifacts. Software encode preferred. Slower.';
      hint.style.color = fast ? '#d4a017' : '#6e6e73';
    }
  };

  const updateNote = () => {
    const div = effectivePreviewScale(
      project.settings.previewScale, project.videoW, project.videoH
    );
    const res = sel('#exp-resolution').value;
    const dims = resolveDims(project, res);
    const q = sel('#exp-quality').value;
    const m = (sel('input[name="exp-mode"]:checked') || {}).value === 'fast' ? 'fast' : 'quality';
    const br = exportBitrate(dims.w, dims.h, Number(sel('#exp-fps').value) || 60, q, {
      camera: !!(project.webcam && !(project.settings && project.settings.camHide)),
      zoom: !!(project.settings && project.settings.zoomEnabled),
      mode: m,
    });
    sel('#exp-scale-note').textContent =
      `Preview: 1/${div} · Export: ${resolutionLabel(res, project)} `
      + `${dims.w}×${dims.h} · ${q} (~${Math.round(br / 1e6)} Mbps)`;
  };
  updateModeHint();
  updateNote();
  sel('#exp-resolution').onchange = updateNote;
  sel('#exp-fps').onchange = updateNote;
  sel('#exp-quality').onchange = updateNote;
  for (const r of dialogEl.querySelectorAll('input[name="exp-mode"]')) {
    r.onchange = () => { updateModeHint(); updateNote(); };
  }

  const readOpts = () => {
    exportPrefs.resolution = sel('#exp-resolution').value;
    exportPrefs.fps = Number(sel('#exp-fps').value);
    exportPrefs.quality = sel('#exp-quality').value;
    const m = sel('input[name="exp-mode"]:checked');
    exportPrefs.mode = m && m.value === 'fast' ? 'fast' : 'quality';
    return { ...exportPrefs };
  };

  sel('#exp-start-mp4').onclick = () => {
    const o = readOpts();
    dialogEl.hidden = true;
    exportMp4(project, toast, o);
  };
  sel('#exp-close').onclick = () => { dialogEl.hidden = true; };

  // Warm idle prep plan when the dialog opens.
  try {
    scheduleIdlePrep(() => project, exportPrefs);
  } catch (_) { /* ignore */ }
}

function ensureDialog() {
  if (dialogEl && dialogEl.querySelector('#exp-mode-quality')) return;
  if (dialogEl) {
    try { dialogEl.remove(); } catch (_) { /* ignore */ }
    dialogEl = null;
  }
  dialogEl = document.createElement('div');
  dialogEl.className = 'export-overlay';
  dialogEl.id = 'export-config-overlay';
  dialogEl.hidden = true;

  const selectStyle =
    'flex:1;min-width:140px;background:#1c1c1e;color:#f2f2f5;' +
    'border:1px solid rgba(255,255,255,.09);border-radius:6px;' +
    'padding:6px 10px;font:inherit;outline:none;';
  const rowStyle =
    'display:flex;align-items:center;gap:12px;margin:8px 0;text-align:left;width:100%;';
  const labelStyle = 'width:84px;color:#a1a1a6;font-size:12px;';
  const modeBox =
    'flex:1;display:flex;flex-direction:column;gap:8px;text-align:left;';
  const modeOpt =
    'display:flex;align-items:flex-start;gap:8px;padding:8px 10px;' +
    'border:1px solid rgba(255,255,255,.09);border-radius:8px;' +
    'background:#1c1c1e;cursor:pointer;';

  dialogEl.innerHTML = `
    <div class="export-card" style="width:min(440px,92vw);max-width:92vw;">
      <h3>Export settings</h3>
      <div style="${rowStyle}">
        <label for="exp-resolution" style="${labelStyle}">Resolution</label>
        <select id="exp-resolution" style="${selectStyle}">
          <option value="auto">Auto (source)</option>
          <option value="720">720p (1280×720)</option>
          <option value="1080">1080p (1920×1080)</option>
          <option value="1440">1440p (2560×1440)</option>
          <option value="2160">4K (3840×2160)</option>
          <option value="4320">8K (7680×4320)</option>
        </select>
      </div>
      <div style="${rowStyle}">
        <label for="exp-fps" style="${labelStyle}">Frame rate</label>
        <select id="exp-fps" style="${selectStyle}">
          <option value="24">24 fps</option>
          <option value="30">30 fps</option>
          <option value="60">60 fps</option>
        </select>
      </div>
      <div style="${rowStyle}">
        <label for="exp-quality" style="${labelStyle}">Bitrate</label>
        <select id="exp-quality" style="${selectStyle}">
          <option value="standard">Standard</option>
          <option value="high">High</option>
          <option value="ultra">Ultra</option>
          <option value="max">Maximum</option>
        </select>
      </div>
      <div style="${rowStyle};align-items:flex-start;">
        <span style="${labelStyle};padding-top:10px;">Export</span>
        <div style="${modeBox}" role="radiogroup" aria-label="Export mode">
          <label style="${modeOpt}">
            <input type="radio" name="exp-mode" id="exp-mode-quality" value="quality" checked style="margin-top:3px;">
            <span>
              <strong style="color:#f2f2f5;font-size:13px;">High quality</strong>
              <span style="display:block;color:#6e6e73;font-size:11.5px;margin-top:2px;line-height:1.35;">
                Best quality, fewer artifacts. Software encode preferred. Slower.
              </span>
            </span>
          </label>
          <label style="${modeOpt}">
            <input type="radio" name="exp-mode" id="exp-mode-fast" value="fast" style="margin-top:3px;">
            <span>
              <strong style="color:#f2f2f5;font-size:13px;">Fast</strong>
              <span style="display:block;color:#d4a017;font-size:11.5px;margin-top:2px;line-height:1.35;">
                Faster. Hardware encode + higher bitrate; extra keyframes on zoom. Rare artifacts still possible on extreme motion.
              </span>
            </span>
          </label>
          <p id="exp-mode-hint" style="margin:0;font-size:11.5px;line-height:1.35;color:#6e6e73;"></p>
        </div>
      </div>
      <p id="exp-scale-note" style="margin:4px 0 0;color:#6e6e73;font-size:11.5px;text-align:left;width:100%;"></p>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap;">
        <button class="btn btn-ghost" id="exp-close">Cancel</button>
        <button class="btn btn-primary" id="exp-start-mp4">Export MP4</button>
      </div>
    </div>`;

  document.body.appendChild(dialogEl);
}

// ------------------------------ Overlay UI ---------------------------------
function showOverlay(visible, title) {
  const overlay = document.getElementById('export-overlay');
  overlay.hidden = !visible;
  if (title) document.getElementById('export-title').textContent = title;
  if (visible) {
    const diagEl = document.getElementById('export-diag');
    if (diagEl) diagEl.textContent = '';
  }
}

function setStatus(text, progress) {
  document.getElementById('export-status').textContent = text;
  if (progress != null) {
    document.getElementById('export-progress').style.width =
      `${Math.round(progress * 100)}%`;
  }
}

/** Show per-stage timing on the export overlay (and leave it readable in console). */
function showExportTimingSummary(diag) {
  const el = document.getElementById('export-diag');
  if (!el) return;
  const summary = diag.timingSummary || formatTimingSummary(diag);
  el.textContent = summary;
  setStatus(`${diag.pathBanner || 'Export complete'}`, 1);
}
