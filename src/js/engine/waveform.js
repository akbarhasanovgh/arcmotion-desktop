// waveform.js — real audio waveform peak extraction & silence detector ("Cut Silences").
// Pure DSP math (no DOM) so it is fast, deterministic, and unit-testable in Node.

import { MIN_SEGMENT_MS } from './segments.js';

export const DEFAULT_WAVEFORM_BUCKETS = 1200;
export const DEFAULT_RMS_FRAME_MS = 20;
export const DEFAULT_SILENCE_THRESHOLD_DB = -36;
export const DEFAULT_MIN_SILENCE_MS = 650;
export const DEFAULT_SILENCE_PADDING_MS = 120;

/**
 * Downmix a Web Audio AudioBuffer (or array of Float32Array channels) into mono.
 * @param {{ numberOfChannels: number, length: number, getChannelData: (i: number) => Float32Array } | Float32Array[]} input
 * @returns {Float32Array}
 */
export function mixToMono(input) {
  if (input instanceof Float32Array) return input;
  if (Array.isArray(input)) {
    if (input.length === 0) return new Float32Array(0);
    if (input.length === 1) return input[0];
    const len = input[0].length;
    const out = new Float32Array(len);
    const inv = 1 / input.length;
    for (let c = 0; c < input.length; c++) {
      const ch = input[c];
      for (let i = 0; i < len; i++) out[i] += ch[i] * inv;
    }
    return out;
  }
  const n = input && input.numberOfChannels ? input.numberOfChannels : 0;
  if (n <= 0) return new Float32Array(0);
  if (n === 1) return input.getChannelData(0);
  const len = input.length;
  const out = new Float32Array(len);
  const inv = 1 / n;
  for (let c = 0; c < n; c++) {
    const ch = input.getChannelData(c);
    for (let i = 0; i < len; i++) out[i] += ch[i] * inv;
  }
  return out;
}

/**
 * Compute both visual waveform peak buckets (0..1 perceptually curved) AND a
 * compact 20ms RMS amplitude envelope for fast non-destructive silence detection.
 *
 * @param {Float32Array} monoSamples
 * @param {number} sampleRate
 * @param {{ buckets?: number, frameMs?: number }} [opts]
 */
export function computeWaveformEnvelope(monoSamples, sampleRate, opts = {}) {
  const sr = Math.max(1000, Number(sampleRate) || 48000);
  const len = monoSamples ? monoSamples.length : 0;
  const buckets = Math.max(16, Math.round(Number(opts.buckets) || DEFAULT_WAVEFORM_BUCKETS));
  const frameMs = Math.max(5, Math.round(Number(opts.frameMs) || DEFAULT_RMS_FRAME_MS));

  if (len === 0) {
    return {
      peaks: new Float32Array(buckets),
      rmsFrames: new Float32Array(0),
      frameMs,
      durationMs: 0,
      sampleRate: sr,
      maxPeak: 0,
    };
  }

  const durationMs = (len / sr) * 1000;

  // 1) Compact per-frame RMS (for silence detection — ~200 bytes/sec).
  const samplesPerFrame = Math.max(1, Math.round((frameMs / 1000) * sr));
  const frameCount = Math.ceil(len / samplesPerFrame);
  const rmsFrames = new Float32Array(frameCount);
  let maxPeak = 0;

  for (let f = 0; f < frameCount; f++) {
    const start = f * samplesPerFrame;
    const end = Math.min(len, start + samplesPerFrame);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const v = monoSamples[i];
      const av = v < 0 ? -v : v;
      if (av > maxPeak) maxPeak = av;
      sumSq += v * v;
    }
    rmsFrames[f] = Math.sqrt(sumSq / Math.max(1, end - start));
  }

  // 2) Visual peak buckets with gentle perceptual curve so quiet speech reads cleanly.
  const peaks = new Float32Array(buckets);
  const norm = maxPeak > 1e-4 ? 1 / maxPeak : 0;
  for (let b = 0; b < buckets; b++) {
    const i0 = Math.floor((b * len) / buckets);
    const i1 = Math.max(i0 + 1, Math.floor(((b + 1) * len) / buckets));
    let pk = 0;
    let sumSq = 0;
    const stride = i1 - i0 > 2048 ? Math.floor((i1 - i0) / 1024) : 1;
    let count = 0;
    for (let i = i0; i < i1; i += stride) {
      const v = monoSamples[i];
      const av = v < 0 ? -v : v;
      if (av > pk) pk = av;
      sumSq += v * v;
      count++;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, count));
    // Blend 65% peak + 35% RMS for clean DAW-like visual silhouette.
    const blended = Math.min(1, (pk * 0.65 + rms * 0.35) * norm);
    peaks[b] = blended > 0 ? Math.pow(blended, 0.72) : 0;
  }

  return {
    peaks,
    rmsFrames,
    frameMs,
    durationMs,
    sampleRate: sr,
    maxPeak,
  };
}

/**
 * Resample the full waveform `peaks` array to `barCount` bars spanning a segment's
 * source time window `[inMs, outMs]`.
 */
export function sliceWaveformPeaks(peaks, durationMs, inMs, outMs, barCount) {
  const n = Math.max(1, Math.round(Number(barCount) || 1));
  const out = new Float32Array(n);
  if (!peaks || peaks.length === 0 || !(durationMs > 0) || !(outMs > inMs)) {
    return out;
  }
  const total = peaks.length;
  const fStart = Math.max(0, Math.min(1, inMs / durationMs));
  const fEnd = Math.max(fStart, Math.min(1, outMs / durationMs));
  const pStart = fStart * total;
  const pSpan = (fEnd - fStart) * total;

  for (let i = 0; i < n; i++) {
    const a = Math.floor(pStart + (i / n) * pSpan);
    const b = Math.max(a + 1, Math.ceil(pStart + ((i + 1) / n) * pSpan));
    let pk = 0;
    const lo = Math.max(0, Math.min(total - 1, a));
    const hi = Math.max(lo + 1, Math.min(total, b));
    for (let k = lo; k < hi; k++) {
      if (peaks[k] > pk) pk = peaks[k];
    }
    out[i] = pk;
  }
  return out;
}

/**
 * Detect silent intervals from a compact per-frame RMS envelope.
 * Applies short hangover hysteresis (prevents consonant/plosive micro-splits)
 * and keeps `paddingMs` of natural breath around every spoken phrase.
 *
 * @param {Float32Array|number[]} rmsFrames linear RMS per frame (0..1)
 * @param {number} frameMs duration per RMS frame in ms
 * @param {{ thresholdDb?: number, minSilenceMs?: number, paddingMs?: number, durationMs?: number }} [opts]
 */
export function detectSilencesFromRms(rmsFrames, frameMs = DEFAULT_RMS_FRAME_MS, opts = {}) {
  const n = rmsFrames ? rmsFrames.length : 0;
  if (n === 0) return { silences: [], totalSilenceMs: 0 };

  const thresholdDb = Number.isFinite(opts.thresholdDb)
    ? Math.max(-70, Math.min(-6, opts.thresholdDb))
    : DEFAULT_SILENCE_THRESHOLD_DB;
  const minSilenceMs = Number.isFinite(opts.minSilenceMs)
    ? Math.max(150, opts.minSilenceMs)
    : DEFAULT_MIN_SILENCE_MS;
  const paddingMs = Number.isFinite(opts.paddingMs)
    ? Math.max(0, Math.min(minSilenceMs * 0.4, opts.paddingMs))
    : DEFAULT_SILENCE_PADDING_MS;
  const totalDurMs = Number.isFinite(opts.durationMs) && opts.durationMs > 0
    ? opts.durationMs
    : n * frameMs;

  const threshLin = Math.pow(10, thresholdDb / 20);
  // 2-frame (~40ms) speech hangover so brief stops inside words stay speech.
  const hangoverFrames = Math.max(1, Math.round(40 / Math.max(5, frameMs)));

  const isSilent = new Uint8Array(n);
  let quietRun = 0;
  for (let i = 0; i < n; i++) {
    if (rmsFrames[i] < threshLin) {
      quietRun++;
      if (quietRun > hangoverFrames) isSilent[i] = 1;
    } else {
      quietRun = 0;
      isSilent[i] = 0;
    }
  }

  // Group contiguous silent runs, qualify against minSilenceMs, then inset by paddingMs.
  const silences = [];
  let totalSilenceMs = 0;
  let i = 0;
  while (i < n) {
    if (!isSilent[i]) {
      i++;
      continue;
    }
    const startIdx = Math.max(0, i - hangoverFrames);
    while (i < n && isSilent[i]) i++;
    const endIdx = i;
    const rawStartMs = startIdx * frameMs;
    const rawEndMs = Math.min(totalDurMs, endIdx * frameMs);
    const rawDur = rawEndMs - rawStartMs;
    if (rawDur < minSilenceMs) continue;

    // Preserve leading/trailing breath unless silence touches the very start/end.
    const padL = rawStartMs <= frameMs ? 0 : paddingMs;
    const padR = rawEndMs >= totalDurMs - frameMs ? 0 : paddingMs;
    const cutStart = Math.max(0, rawStartMs + padL);
    const cutEnd = Math.min(totalDurMs, rawEndMs - padR);
    if (cutEnd - cutStart >= 180) {
      silences.push({ startMs: Math.round(cutStart), endMs: Math.round(cutEnd) });
      totalSilenceMs += cutEnd - cutStart;
    }
  }

  return { silences, totalSilenceMs: Math.round(totalSilenceMs) };
}

/** Convenience: detect silences directly from mono PCM samples. */
export function detectSilences(monoSamples, sampleRate, opts = {}) {
  const env = computeWaveformEnvelope(monoSamples, sampleRate, {
    buckets: 64,
    frameMs: opts.frameMs || DEFAULT_RMS_FRAME_MS,
  });
  return detectSilencesFromRms(env.rmsFrames, env.frameMs, {
    ...opts,
    durationMs: env.durationMs,
  });
}

/**
 * Non-destructively subtract silent intervals from the current kept `segments`,
 * preserving per-segment speed & mute flags and guarding against micro-fragments
 * or removing the entire clip.
 *
 * @param {Array<{inMs: number, outMs: number, speed?: number, muteAudio?: boolean}>} segments
 * @param {Array<{startMs: number, endMs: number}>} silences
 * @param {{ minSegmentMs?: number }} [opts]
 * @returns {{ segments: Array<object>, removedCount: number, removedMs: number }}
 */
export function applyCutSilences(segments, silences, opts = {}) {
  const list = Array.isArray(segments) ? segments : [];
  if (list.length === 0 || !Array.isArray(silences) || silences.length === 0) {
    return {
      segments: list.map((s) => ({ ...s })),
      removedCount: 0,
      removedMs: 0,
    };
  }
  const minSeg = Number.isFinite(opts.minSegmentMs) ? Math.max(100, opts.minSegmentMs) : MIN_SEGMENT_MS;

  // Sort & merge overlapping silence intervals.
  const sorted = silences
    .filter((s) => s && Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.endMs > s.startMs)
    .map((s) => ({ startMs: s.startMs, endMs: s.endMs }))
    .sort((a, b) => a.startMs - b.startMs);
  const merged = [];
  for (const s of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && s.startMs <= prev.endMs + 40) {
      prev.endMs = Math.max(prev.endMs, s.endMs);
    } else {
      merged.push({ ...s });
    }
  }

  let beforeKept = 0;
  for (const seg of list) beforeKept += Math.max(0, seg.outMs - seg.inMs);

  const next = [];
  let removedCount = 0;

  for (const seg of list) {
    let pieces = [{ ...seg }];
    for (const sil of merged) {
      if (sil.endMs <= seg.inMs || sil.startMs >= seg.outMs) continue;
      const updated = [];
      let cutThis = false;
      for (const p of pieces) {
        if (sil.endMs <= p.inMs || sil.startMs >= p.outMs) {
          updated.push(p);
          continue;
        }
        cutThis = true;
        const leftLen = sil.startMs - p.inMs;
        const rightLen = p.outMs - sil.endMs;
        if (leftLen >= minSeg) {
          updated.push({ ...p, outMs: sil.startMs });
        }
        if (rightLen >= minSeg) {
          updated.push({ ...p, inMs: sil.endMs });
        }
      }
      if (cutThis) removedCount++;
      pieces = updated;
    }
    for (const p of pieces) {
      if (p.outMs - p.inMs >= minSeg) next.push(p);
    }
  }

  // Never wipe out the whole recording (e.g. if the entire clip was quiet).
  if (next.length === 0) {
    return {
      segments: list.map((s) => ({ ...s })),
      removedCount: 0,
      removedMs: 0,
    };
  }

  let afterKept = 0;
  for (const seg of next) afterKept += Math.max(0, seg.outMs - seg.inMs);
  const removedMs = Math.max(0, Math.round(beforeKept - afterKept));

  return { segments: next, removedCount, removedMs };
}

/**
 * Render crisp vertical rounded waveform bars inside a segment canvas.
 * Matches DESIGN-DNA calm monochrome translucent bars over the green clip fill.
 */
export function drawSegmentWaveform(ctx, peaks, width, height, opts = {}) {
  if (!ctx || !(width > 0) || !(height > 0)) return;
  ctx.clearRect(0, 0, width, height);
  if (!peaks || peaks.length === 0) return;

  const color = opts.color || 'rgba(255, 255, 255, 0.34)';
  const muted = !!opts.muted;
  ctx.fillStyle = muted ? 'rgba(255, 255, 255, 0.14)' : color;

  const barStep = Math.max(3, Number(opts.barStep) || 4);
  const barW = Math.max(1.5, barStep - 2);
  const count = peaks.length;
  const maxBarH = Math.max(4, height - 10);
  const midY = height * 0.5;

  for (let i = 0; i < count; i++) {
    const v = Math.max(0.06, Math.min(1, peaks[i] || 0));
    const h = Math.max(2, v * maxBarH);
    const x = (i / count) * width + (width / count - barW) * 0.5;
    const y = midY - h * 0.5;
    const r = Math.min(barW * 0.5, h * 0.5);
    if (ctx.roundRect) {
      ctx.beginPath();
      ctx.roundRect(x, y, barW, h, r);
      ctx.fill();
    } else {
      ctx.fillRect(x, y, barW, h);
    }
  }
}
