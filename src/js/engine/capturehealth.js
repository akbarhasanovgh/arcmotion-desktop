// capturehealth.js — capture-session instrumentation + MF buffer drain helpers.
//
// Chromium on Windows logs:
//   video_capture_device_mf_win.cc Failed to reserve output capture buffer
// when Media Foundation's output buffer pool is exhausted (no consumer, slow
// consumer, or duplicate device sessions). This module:
//   1) drains frames while a screen track is live but MediaRecorder is not yet
//      started (countdown gap),
//   2) tracks open streams / duplicate device opens,
//   3) measures produce vs consume proxies and chunk-queue depth,
//   4) emits a rate-limited "ARCMOTION CAPTURE HEALTH" summary in --dev.

const isDev =
  typeof window !== 'undefined' &&
  window.motion &&
  window.motion.isDev === true;

/** @type {Map<string, { kind: string, deviceKey: string, openedAt: number, trackIds: string[] }>} */
const liveSessions = new Map();

/** @type {Map<string, number>} */
const deviceOpenCounts = new Map();

let mfReserveFailures = 0;
let mfReserveLastAt = 0;
let summaryTimer = 0;
let sessionSeq = 0;

/** @type {null | {
 *   label: string,
 *   startedAt: number,
 *   expectedFps: number,
 *   produced: number,
 *   consumedChunks: number,
 *   consumedBytes: number,
 *   droppedHint: number,
 *   queueDepth: number,
 *   maxQueueDepth: number,
 *   oldestChunkAgeMs: number,
 *   mutedEvents: number,
 *   endedEvents: number,
 *   liveFrameAgeMs: number,
 *   lastProduceAt: number,
 *   lastConsumeAt: number,
 * }} */
let activeMetrics = null;

/**
 * Record a Chromium MF "Failed to reserve output capture buffer" hit.
 * Called from main via IPC or from a console hook.
 */
export function noteMfReserveFailure(source = 'unknown') {
  mfReserveFailures += 1;
  mfReserveLastAt = Date.now();
  if (activeMetrics) {
    activeMetrics.droppedHint += 1;
  }
  scheduleSummary(`mf-reserve:${source}`);
}

export function getMfReserveFailures() {
  return mfReserveFailures;
}

/**
 * Register an open capture session (screen / webcam / mic).
 * @param {'screen'|'webcam'|'mic'|'other'} kind
 * @param {MediaStream} stream
 * @param {string} [deviceKey]
 * @returns {string} sessionId
 */
export function registerCaptureSession(kind, stream, deviceKey = '') {
  const id = `cap-${++sessionSeq}-${kind}`;
  const key = deviceKey || inferDeviceKey(stream, kind);
  const trackIds = (stream.getTracks ? stream.getTracks() : []).map((t) => t.id);
  liveSessions.set(id, { kind, deviceKey: key, openedAt: Date.now(), trackIds });
  deviceOpenCounts.set(key, (deviceOpenCounts.get(key) || 0) + 1);
  const dup = deviceOpenCounts.get(key) > 1;
  if (dup) {
    console.warn(
      `[ARCMOTION CAPTURE] duplicate ${kind} session for device "${key}" ` +
        `(open count=${deviceOpenCounts.get(key)})`
    );
  }
  scheduleSummary('register');
  return id;
}

/**
 * @param {string} sessionId
 */
export function unregisterCaptureSession(sessionId) {
  const s = liveSessions.get(sessionId);
  if (!s) return;
  liveSessions.delete(sessionId);
  const n = (deviceOpenCounts.get(s.deviceKey) || 1) - 1;
  if (n <= 0) deviceOpenCounts.delete(s.deviceKey);
  else deviceOpenCounts.set(s.deviceKey, n);
  scheduleSummary('unregister');
}

function inferDeviceKey(stream, kind) {
  try {
    const track = stream.getVideoTracks?.()[0] || stream.getAudioTracks?.()[0];
    const settings = (track && track.getSettings && track.getSettings()) || {};
    if (settings.deviceId) return `${kind}:${settings.deviceId}`;
    if (settings.displaySurface) return `${kind}:display:${settings.displaySurface}`;
    if (track && track.label) return `${kind}:${track.label}`;
    if (track && track.id) return `${kind}:track:${track.id}`;
  } catch (_) { /* ignore */ }
  return `${kind}:unknown`;
}

/**
 * Begin metrics for an active recording sink (MediaRecorder).
 * @param {string} label
 * @param {number} expectedFps
 */
export function beginCaptureMetrics(label, expectedFps = 30) {
  activeMetrics = {
    label,
    startedAt: Date.now(),
    expectedFps: expectedFps || 30,
    produced: 0,
    consumedChunks: 0,
    consumedBytes: 0,
    droppedHint: 0,
    queueDepth: 0,
    maxQueueDepth: 0,
    oldestChunkAgeMs: 0,
    mutedEvents: 0,
    endedEvents: 0,
    liveFrameAgeMs: 0,
    lastProduceAt: 0,
    lastConsumeAt: 0,
  };
  scheduleSummary('begin');
}

export function noteProducedFrame() {
  if (!activeMetrics) return;
  activeMetrics.produced += 1;
  activeMetrics.lastProduceAt = Date.now();
  activeMetrics.liveFrameAgeMs = 0;
}

/**
 * @param {number} bytes
 * @param {number} queueDepth
 * @param {number} [oldestAgeMs]
 */
export function noteConsumedChunk(bytes, queueDepth, oldestAgeMs = 0) {
  if (!activeMetrics) return;
  activeMetrics.consumedChunks += 1;
  activeMetrics.consumedBytes += bytes || 0;
  activeMetrics.queueDepth = queueDepth;
  if (queueDepth > activeMetrics.maxQueueDepth) {
    activeMetrics.maxQueueDepth = queueDepth;
  }
  activeMetrics.oldestChunkAgeMs = oldestAgeMs;
  activeMetrics.lastConsumeAt = Date.now();
}

export function noteTrackMuted() {
  if (activeMetrics) activeMetrics.mutedEvents += 1;
}

export function noteTrackEnded() {
  if (activeMetrics) activeMetrics.endedEvents += 1;
}

export function setQueueDepth(depth, oldestAgeMs = 0) {
  if (!activeMetrics) return;
  activeMetrics.queueDepth = depth;
  if (depth > activeMetrics.maxQueueDepth) activeMetrics.maxQueueDepth = depth;
  activeMetrics.oldestChunkAgeMs = oldestAgeMs;
}

/**
 * Snapshot for tests / UI.
 */
export function getCaptureHealthSnapshot() {
  const sessions = [...liveSessions.entries()].map(([id, s]) => ({ id, ...s }));
  const duplicates = [...deviceOpenCounts.entries()]
    .filter(([, n]) => n > 1)
    .map(([k, n]) => ({ deviceKey: k, openCount: n }));
  const m = activeMetrics;
  const elapsedSec = m ? Math.max(0.001, (Date.now() - m.startedAt) / 1000) : 0;
  const produceFps = m ? m.produced / elapsedSec : 0;
  const consumeChunkRate = m ? m.consumedChunks / elapsedSec : 0;
  return {
    mfReserveFailures,
    mfReserveLastAt,
    sessions,
    duplicates,
    metrics: m
      ? {
          ...m,
          elapsedSec,
          produceFps,
          consumeChunkRate,
          backpressure:
            m.expectedFps > 0 && produceFps > 0
              ? produceFps < m.expectedFps * 0.85
              : false,
        }
      : null,
  };
}

export function endCaptureMetrics() {
  if (isDev) flushSummary(true);
  activeMetrics = null;
}

function scheduleSummary(_reason) {
  if (!isDev) return;
  if (summaryTimer) return;
  summaryTimer = setTimeout(() => {
    summaryTimer = 0;
    flushSummary(false);
  }, 2500);
}

function flushSummary(force) {
  if (!isDev && !force) return;
  const snap = getCaptureHealthSnapshot();
  const m = snap.metrics;
  const lines = [
    'ARCMOTION CAPTURE HEALTH',
    `  streams: ${snap.sessions.map((s) => s.kind).join('+') || 'none'} (${snap.sessions.length})`,
    `  duplicates: ${snap.duplicates.length ? snap.duplicates.map((d) => `${d.deviceKey}×${d.openCount}`).join(', ') : 'none'}`,
    `  mf_reserve_failures: ${snap.mfReserveFailures}` +
      (snap.mfReserveLastAt ? ` (last ${Date.now() - snap.mfReserveLastAt}ms ago)` : ''),
  ];
  if (m) {
    lines.push(
      `  label: ${m.label}`,
      `  produce_fps: ${m.produceFps.toFixed(1)} (expected ${m.expectedFps})`,
      `  consume_chunks/s: ${m.consumeChunkRate.toFixed(2)} bytes=${m.consumedBytes}`,
      `  queue_depth: ${m.queueDepth} (max ${m.maxQueueDepth}) oldest_ms=${m.oldestChunkAgeMs}`,
      `  muted=${m.mutedEvents} ended=${m.endedEvents} drop_hints=${m.droppedHint}`,
      `  backpressure: ${m.backpressure ? 'YES' : 'no'}`
    );
  }
  // Single grouped log — avoids flooding when MF errors repeat.
  console.info(lines.join('\n'));
}

/**
 * Stop all tracks on a stream (fail-soft).
 * @param {MediaStream|null|undefined} stream
 */
export function stopStreamTracks(stream) {
  if (!stream || !stream.getTracks) return;
  for (const t of stream.getTracks()) {
    try { t.stop(); } catch (_) { /* ignore */ }
  }
}

/**
 * Attach track muted/ended listeners for health.
 * @param {MediaStreamTrack} track
 * @returns {() => void} detach
 */
export function watchTrackHealth(track) {
  if (!track) return () => {};
  const onMute = () => noteTrackMuted();
  const onEnded = () => noteTrackEnded();
  track.addEventListener('mute', onMute);
  track.addEventListener('unmute', onMute);
  track.addEventListener('ended', onEnded);
  return () => {
    track.removeEventListener('mute', onMute);
    track.removeEventListener('unmute', onMute);
    track.removeEventListener('ended', onEnded);
  };
}

/**
 * Drain capture frames while no MediaRecorder sink is attached.
 *
 * Prefers a muted <video> sink (non-exclusive — safe to stop before
 * MediaRecorder). MediaStreamTrackProcessor is a fallback only: it is an
 * exclusive consumer and must be fully cancelled before MediaRecorder starts.
 *
 * @param {MediaStream} stream
 * @param {string} [label]
 * @returns {{ stop: () => Promise<void>, getProduced: () => number, mode: string }}
 */
export function attachCaptureDrain(stream, label = 'screen') {
  const track = stream.getVideoTracks && stream.getVideoTracks()[0];
  if (!track) {
    return { async stop() {}, getProduced: () => 0, mode: 'none' };
  }

  let produced = 0;
  let stopped = false;

  // Primary: muted video element — non-exclusive sink that releases MF buffers.
  if (typeof document !== 'undefined' && document.createElement) {
    const video = document.createElement('video');
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('aria-hidden', 'true');
    video.style.cssText =
      'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
    video.srcObject = stream;
    document.documentElement.appendChild(video);
    const playP = video.play().catch(() => {});

    let rvfcId = null;
    const useRvfc = typeof video.requestVideoFrameCallback === 'function';
    const onFrame = () => {
      if (stopped) return;
      produced += 1;
      noteProducedFrame();
      if (useRvfc) rvfcId = video.requestVideoFrameCallback(onFrame);
    };
    if (useRvfc) {
      rvfcId = video.requestVideoFrameCallback(onFrame);
    } else {
      const tick = () => {
        if (stopped) return;
        produced += 1;
        noteProducedFrame();
        rvfcId = requestAnimationFrame(tick);
      };
      rvfcId = requestAnimationFrame(tick);
    }

    return {
      mode: 'video',
      getProduced: () => produced,
      async stop() {
        if (stopped) return;
        stopped = true;
        await playP;
        if (useRvfc && rvfcId != null) {
          try { video.cancelVideoFrameCallback(rvfcId); } catch (_) { /* ignore */ }
        } else if (rvfcId != null) {
          cancelAnimationFrame(rvfcId);
        }
        try { video.pause(); } catch (_) { /* ignore */ }
        video.srcObject = null;
        video.remove();
        if (isDev) {
          console.info(
            `[ARCMOTION CAPTURE] drain(${label}) stopped mode=video frames=${produced}`
          );
        }
      },
    };
  }

  // Fallback (no DOM): Insertable Streams — exclusive; caller must stop before MediaRecorder.
  if (typeof MediaStreamTrackProcessor === 'function') {
    let reader = null;
    let pump = null;
    try {
      const processor = new MediaStreamTrackProcessor({ track });
      reader = processor.readable.getReader();
      pump = (async () => {
        while (!stopped) {
          let result;
          try {
            result = await reader.read();
          } catch (_) {
            break;
          }
          if (!result || result.done) break;
          const frame = result.value;
          produced += 1;
          noteProducedFrame();
          try {
            if (frame && typeof frame.close === 'function') frame.close();
          } catch (_) { /* ignore */ }
        }
      })();
      return {
        mode: 'processor',
        getProduced: () => produced,
        async stop() {
          if (stopped) return;
          stopped = true;
          try { await reader.cancel(); } catch (_) { /* ignore */ }
          try { reader.releaseLock(); } catch (_) { /* ignore */ }
          try { await pump; } catch (_) { /* ignore */ }
          if (isDev) {
            console.info(
              `[ARCMOTION CAPTURE] drain(${label}) stopped mode=processor frames=${produced}`
            );
          }
        },
      };
    } catch (err) {
      console.warn(`[ARCMOTION CAPTURE] drain fallback failed (${label}):`, err);
    }
  }

  return { async stop() {}, getProduced: () => 0, mode: 'none' };
}

/**
 * Bound an in-memory chunk list used by MediaRecorder. Drops oldest chunks
 * only when hardMax is exceeded (should never happen in normal takes — this
 * is a safety valve against unbounded RAM, not a quality knob).
 *
 * @param {Blob[]} chunks
 * @param {{ hardMax?: number, onDrop?: (n:number)=>void }} [opts]
 * @returns {{ push: (blob: Blob) => void, depth: () => number, oldestAgeMs: () => number }}
 */
export function makeBoundedChunkQueue(chunks, opts = {}) {
  const hardMax = opts.hardMax ?? 50_000; // ~3.5h at 250ms timeslice
  const times = [];
  return {
    push(blob) {
      chunks.push(blob);
      times.push(Date.now());
      if (chunks.length > hardMax) {
        const n = chunks.length - hardMax;
        chunks.splice(0, n);
        times.splice(0, n);
        if (opts.onDrop) opts.onDrop(n);
        if (activeMetrics) activeMetrics.droppedHint += n;
      }
      setQueueDepth(chunks.length, times.length ? Date.now() - times[0] : 0);
      noteConsumedChunk(blob.size || 0, chunks.length, times.length ? Date.now() - times[0] : 0);
    },
    depth: () => chunks.length,
    oldestAgeMs: () => (times.length ? Date.now() - times[0] : 0),
  };
}

/** Settle delay after track.stop() before re-acquiring MF devices (ms). */
export const CAPTURE_RESTART_SETTLE_MS = 400;

export function waitCaptureSettle(ms = CAPTURE_RESTART_SETTLE_MS) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Test-only reset. */
export function _resetCaptureHealthForTests() {
  liveSessions.clear();
  deviceOpenCounts.clear();
  mfReserveFailures = 0;
  mfReserveLastAt = 0;
  activeMetrics = null;
  if (summaryTimer) {
    clearTimeout(summaryTimer);
    summaryTimer = 0;
  }
  sessionSeq = 0;
}
