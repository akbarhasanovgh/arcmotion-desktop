// recorder.js — desktop capture + MediaRecorder.
//
// Prefers getDisplayMedia with cursor:'never' (armed via capture:arm) so the
// OS cursor can be excluded when the platform honors it. Exclusion is
// best-effort: if it isn't available or can't be verified, capture still
// proceeds (legacy chromeMediaSource path as last resort). Telemetry is
// timestamped on a shared recording clock in the main process.

import {
  loadRecordingQuality,
  resolvePresetSettings,
  fallbackPreset,
  scaledDimensions,
  recordingBitrate,
  PRESET_LABELS,
} from './engine/recordingquality.js';
import { normalizeToCaptureSpace } from './engine/CoordinateTransform.js';
import { resolveCursorExcluded } from './engine/CursorEraser.js';
import {
  registerCaptureSession,
  unregisterCaptureSession,
  beginCaptureMetrics,
  endCaptureMetrics,
  makeBoundedChunkQueue,
  watchTrackHealth,
  stopStreamTracks,
  attachCaptureDrain,
} from './engine/capturehealth.js';

export { attachCaptureDrain, waitCaptureSettle, CAPTURE_RESTART_SETTLE_MS } from './engine/capturehealth.js';

const MIME_ALL = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp8',
  'video/webm',
];

/**
 * Pick a MediaRecorder mime for the requested codec, with VP9→VP8 fallback.
 *
 * When `hasAudio` is true the candidate list is restricted to mimes that carry
 * an audio codec — the `,opus` variants or bare `video/webm` (an audio-capable
 * container). This is critical: a video-only mime string like
 * `video/webm;codecs=vp9` tells MediaRecorder to write ONLY video, silently
 * DROPPING the microphone track from the output. Preferring `...,opus` keeps
 * the mic audio in the recording.
 *
 * @param {'vp9'|'vp8'} codec
 * @param {boolean} [preferVp9]
 * @param {boolean} [hasAudio] whether a mic track will be recorded
 * @returns {{ mime: string, codecUsed: string, codecFellBack: boolean }}
 */
export function pickRecordingMime(codec, preferVp9 = false, hasAudio = false) {
  const wantsVp9 = codec === 'vp9' || preferVp9;
  let candidates = wantsVp9
    ? MIME_ALL
    : MIME_ALL.filter((m) => m.includes('vp8') || m === 'video/webm');
  if (hasAudio) {
    candidates = candidates.filter((m) => m.includes('opus') || m === 'video/webm');
  }
  for (const m of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) {
      const codecUsed = m.includes('vp9') ? 'vp9' : 'vp8';
      return {
        mime: m,
        codecUsed,
        codecFellBack: wantsVp9 && codecUsed !== 'vp9',
      };
    }
  }
  return { mime: '', codecUsed: 'vp8', codecFellBack: wantsVp9 };
}

/** @deprecated use pickRecordingMime */
export function pickMimeType() {
  return pickRecordingMime('vp9', true).mime;
}

/**
 * Bitrate budget — delegates to recordingquality.recordingBitrate.
 * @deprecated prefer recordingBitrate from recordingquality.js
 */
export function bitrateFor(pxWidth, pxHeight, fps = 60, bitsPerPixel = 0.2) {
  return recordingBitrate(pxWidth, pxHeight, fps, { bpp: bitsPerPixel });
}

function resolveQualityInput(quality) {
  const config = quality || loadRecordingQuality();
  return { config, resolved: resolvePresetSettings(config) };
}

/**
 * Acquire the desktop video stream, preferring OS-cursor exclusion when the
 * platform supports it. Never blocks recording solely because exclusion can't
 * be verified — report cursorExcluded honestly so the compositor can either
 * draw the synthetic cursor alone (excluded) or erase-then-draw (baked in).
 *
 * Electron: ^33 (see package.json). On Windows, Chromium often still bakes the
 * cursor into frames even when track settings report cursor:'never' — we treat
 * win32 as not excluded and rely on CursorEraser in the compositor.
 *
 * @param {{id:string,name:string,isScreen:boolean}} source
 * @param {object} [quality] persisted recording-quality config or resolved slice
 * @returns {Promise<{stream:MediaStream, cursorExcluded:boolean, px:object, quality:object}>}
 */
export async function acquireScreenStream(source, quality) {
  const { resolved } = resolveQualityInput(quality);
  const displayId = source.isScreen ? source.id.split(':')[1] : undefined;
  let px = { pxWidth: 1920, pxHeight: 1080 };
  try {
    px = await window.motion.getDisplayBounds({ displayId });
  } catch (err) {
    console.warn('Could not read display bounds, using defaults:', err);
  }

  const dims = scaledDimensions(px.pxWidth, px.pxHeight, resolved.scale);
  const fps = resolved.fps;
  const platform =
    (typeof window !== 'undefined' && window.motion && window.motion.platform) ||
    '';

  // --- preferred: getDisplayMedia with cursor:'never' (best-effort) ---
  try {
    await window.motion.armCapture(source.id);
    const videoConstraints = {
      cursor: 'never',
      width: { ideal: dims.width, max: dims.width },
      height: { ideal: dims.height, max: dims.height },
      frameRate: { ideal: fps, max: fps },
    };
    const stream = await navigator.mediaDevices.getDisplayMedia({
      audio: false,
      video: videoConstraints,
    });
    const track = stream.getVideoTracks()[0];
    try {
      await track.applyConstraints(videoConstraints);
    } catch (_) { /* best-effort — never abort capture */ }
    const s = (track.getSettings && track.getSettings()) || {};
    const cursorExcluded = resolveCursorExcluded(s, platform);
    return { stream, cursorExcluded, px, quality: resolved };
  } catch (err) {
    console.warn('getDisplayMedia (cursor:never) failed, falling back to desktopCapturer path:', err);
  }

  // --- fallback: legacy chromeMediaSourceId path (OS cursor baked in) ---
  const mandatory = {
    chromeMediaSource: 'desktop',
    chromeMediaSourceId: source.id,
    maxWidth: dims.width,
    maxHeight: dims.height,
    maxFrameRate: fps,
  };
  if (source.isScreen) {
    mandatory.minWidth = dims.width;
    mandatory.minHeight = dims.height;
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { mandatory },
  });
  return { stream, cursorExcluded: false, px, quality: resolved };
}

/**
 * Try acquiring a screen stream, stepping down preset tiers on failure.
 * @returns {Promise<{screen: object, toasts: string[]}>}
 */
export async function acquireScreenStreamWithFallback(source, quality, onToast) {
  let config = quality || loadRecordingQuality();
  const toasts = [];
  let lastErr = null;

  for (let guard = 0; guard < 5; guard++) {
    const resolved = resolvePresetSettings(config);
    try {
      const screen = await acquireScreenStream(source, config);
      return { screen, toasts, config };
    } catch (err) {
      lastErr = err;
      const next = fallbackPreset(resolved.preset);
      if (!next) break;
      const msg =
        `Capture failed at ${PRESET_LABELS[resolved.preset] || resolved.preset} — ` +
        `trying ${PRESET_LABELS[next]}.`;
      toasts.push(msg);
      if (onToast) onToast(msg);
      config = { ...config, preset: next };
    }
  }
  throw lastErr || new Error('Could not acquire screen stream');
}

/**
 * Start capturing a desktop source.
 *
 * @param {{id:string,name:string,isScreen:boolean}} source
 * @param {boolean|{deviceId:string}} withMic
 * @param {{screen?:object, quality?:object, onToast?:(msg:string)=>void}} [opts]
 * @returns {Promise<Recorder>}
 */
export async function startCapture(source, withMic, opts = {}) {
  const displayId = source.isScreen ? source.id.split(':')[1] : undefined;
  const onToast = opts.onToast || null;
  let config = opts.quality || loadRecordingQuality();
  let resolved = resolvePresetSettings(config);
  let screen = opts.screen || null;
  const captureToasts = [];

  if (!screen) {
    const acquired = await acquireScreenStreamWithFallback(source, config, onToast);
    screen = acquired.screen;
    config = acquired.config;
    resolved = screen.quality || resolvePresetSettings(config);
    captureToasts.push(...acquired.toasts);
  } else if (screen.quality) {
    resolved = screen.quality;
  }

  const videoStream = screen.stream;
  const px = screen.px;
  const cursorExcluded = !!screen.cursorExcluded;

  let micStream = null;
  if (withMic) {
    const audio = { echoCancellation: true, noiseSuppression: true };
    if (withMic && typeof withMic === 'object' && withMic.deviceId) {
      audio.deviceId = { exact: withMic.deviceId };
    }
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    } catch (err) {
      console.warn('Microphone unavailable, recording without audio:', err);
    }
  }

  const tracks = [...videoStream.getVideoTracks()];
  if (micStream) tracks.push(...micStream.getAudioTracks());
  const combined = new MediaStream(tracks);

  const screenSessionId = registerCaptureSession('screen', videoStream, `screen:${source.id}`);
  const micSessionId = micStream
    ? registerCaptureSession(
        'mic',
        micStream,
        typeof withMic === 'object' && withMic.deviceId
          ? `mic:${withMic.deviceId}`
          : 'mic:default'
      )
    : null;

  const trackSettings = videoStream.getVideoTracks()[0]?.getSettings?.() || {};
  const capW = trackSettings.width || scaledDimensions(px.pxWidth, px.pxHeight, resolved.scale).width;
  const capH = trackSettings.height || scaledDimensions(px.pxWidth, px.pxHeight, resolved.scale).height;
  const fps = resolved.fps;

  // Pass whether a mic track is present so the mime keeps an audio (opus)
  // codec — otherwise MediaRecorder would drop the microphone from the output.
  let mimePick = pickRecordingMime(resolved.codec, resolved.preferVp9, !!micStream);
  if (mimePick.codecFellBack) {
    const msg = 'VP9 is not supported — recording with VP8 for smoother capture.';
    captureToasts.push(msg);
    if (onToast) onToast(msg);
  }

  const videoBitsPerSecond = recordingBitrate(capW, capH, fps, {
    bpp: resolved.bpp,
    bitrateMbps: resolved.bitrateMbps,
  });

  const detachWatchers = [];
  for (const t of combined.getTracks()) detachWatchers.push(watchTrackHealth(t));

  let recorder;
  try {
    recorder = new MediaRecorder(combined, {
      mimeType: mimePick.mime || undefined,
      videoBitsPerSecond,
    });
  } catch (err) {
    for (const d of detachWatchers) d();
    unregisterCaptureSession(screenSessionId);
    if (micSessionId) unregisterCaptureSession(micSessionId);
    const next = fallbackPreset(resolved.preset);
    if (next && !opts._retried) {
      const msg =
        `Recorder failed at ${PRESET_LABELS[resolved.preset]} — ` +
        `falling back to ${PRESET_LABELS[next]}.`;
      if (onToast) onToast(msg);
      stopStreamTracks(combined);
      stopStreamTracks(micStream);
      stopStreamTracks(videoStream);
      return startCapture(source, withMic, {
        ...opts,
        screen: null,
        quality: { ...config, preset: next },
        _retried: true,
      });
    }
    throw err;
  }

  const chunks = [];
  const chunkQueue = makeBoundedChunkQueue(chunks, {
    onDrop: (n) => {
      console.warn(`[ARCMOTION CAPTURE] screen chunk queue overflow, dropped ${n} oldest chunks`);
    },
  });
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunkQueue.push(e.data);
  };

  beginCaptureMetrics(`screen@${capW}x${capH}@${fps}`, fps);
  if (window.motion && window.motion.setCaptureActive) {
    window.motion.setCaptureActive(true).catch(() => {});
  }

  let recordingStartTime = 0;
  try {
    await new Promise((resolve, reject) => {
      recorder.onstart = () => {
        recordingStartTime = Date.now();
        resolve();
      };
      recorder.onerror = (e) => reject(e.error || new Error('MediaRecorder failed to start'));
      try {
        recorder.start(250);
      } catch (err) {
        reject(err);
      }
    });
  } catch (err) {
    for (const d of detachWatchers) d();
    unregisterCaptureSession(screenSessionId);
    if (micSessionId) unregisterCaptureSession(micSessionId);
    endCaptureMetrics();
    if (window.motion && window.motion.setCaptureActive) {
      window.motion.setCaptureActive(false).catch(() => {});
    }
    stopStreamTracks(combined);
    stopStreamTracks(micStream);
    stopStreamTracks(videoStream);
    throw err;
  }

  let bounds;
  try {
    bounds = await window.motion.startRecording({
      displayId,
      recordingStartTime,
    });
    if (!bounds || !bounds.width || !bounds.height) {
      throw new Error(
        'Cursor tracking could not start (missing display bounds). ' +
          'Auto-zoom needs cursor samples — please try again.'
      );
    }
  } catch (err) {
    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch (_) { /* ignore */ }
    for (const d of detachWatchers) d();
    unregisterCaptureSession(screenSessionId);
    if (micSessionId) unregisterCaptureSession(micSessionId);
    endCaptureMetrics();
    if (window.motion && window.motion.setCaptureActive) {
      window.motion.setCaptureActive(false).catch(() => {});
    }
    stopStreamTracks(combined);
    stopStreamTracks(micStream);
    stopStreamTracks(videoStream);
    throw err;
  }

  const mimeType = mimePick.mime;

  // Surface any capture-quality toasts once recording is live (non-blocking).
  for (const msg of captureToasts) {
    if (onToast) onToast(msg);
  }

  return {
    source,
    micUsed: !!micStream,
    cursorExcluded,
    qualityPreset: resolved.preset,

    async stop() {
      let meta = { cursor: [], clicks: [], mouseups: [], wheels: [], keys: [], duration: 0 };
      try {
        meta = await window.motion.stopRecording();
      } catch (err) {
        console.warn('stopRecording IPC failed', err);
      }

      const blob = await new Promise((resolve) => {
        recorder.onstop = () =>
          resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
        try {
          if (recorder.state !== 'inactive') recorder.stop();
          else resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
        } catch (_) {
          resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
        }
      });

      for (const d of detachWatchers) d();
      stopStreamTracks(combined);
      stopStreamTracks(micStream);
      stopStreamTracks(videoStream);
      unregisterCaptureSession(screenSessionId);
      if (micSessionId) unregisterCaptureSession(micSessionId);
      endCaptureMetrics();
      if (window.motion && window.motion.setCaptureActive) {
        window.motion.setCaptureActive(false).catch(() => {});
      }

      return {
        videoBlob: blob,
        mimeType: mimeType || 'video/webm',
        micUsed: !!micStream,
        cursorData: meta.cursor || [],
        clicks: meta.clicks || [],
        // Auto-director signals (empty when the global hook is unavailable).
        mouseups: meta.mouseups || [],
        wheels: meta.wheels || [],
        keys: meta.keys || [],
        bounds: meta.bounds || bounds,
        duration: meta.duration,
        cursorExcluded,
        recordingQuality: resolved.preset,
      };
    },
  };
}

/**
 * Normalize raw global-screen-coordinate samples into 0..1 video space.
 * @deprecated prefer normalizeToCaptureSpace from CoordinateTransform.js
 */
export function normalizeSamples(samples, bounds) {
  return normalizeToCaptureSpace(samples, bounds);
}
