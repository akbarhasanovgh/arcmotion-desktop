// clicksfx.js — deterministic tactile UI click sound synthesizer & PCM WAV writer.
// Pure DSP (no DOM dependencies) so it works identically in:
//   - browser Web Audio preview (AudioBuffer from synthesizeClickImpulse)
//   - Electron main process streaming export WAV (writeClickTrackWavFile)
//   - Node unit tests (encodeClickTrackWav)

import { segmentIndexAt, sourceToEditMs } from './segments.js';

export const CLICK_SFX_STYLES = ['soft', 'crisp', 'mechanical'];
export const DEFAULT_CLICK_SAMPLE_RATE = 48000;
export const CLICK_DEDUP_MS = 35;

/** Deterministic Mulberry32 PRNG so transient noise bursts are bit-reproducible. */
function makePrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthesize a single subtle, studio-grade tactile mouse click impulse.
 * Always DC-free, smoothly windowed to 0 at both ends (zero pops), stereo 48kHz.
 *
 * @param {'soft'|'crisp'|'mechanical'} [style='crisp']
 * @param {number} [sampleRate=48000]
 * @returns {{ left: Float32Array, right: Float32Array, sampleRate: number, length: number }}
 */
export function synthesizeClickImpulse(style = 'crisp', sampleRate = DEFAULT_CLICK_SAMPLE_RATE) {
  const sr = Math.max(8000, Math.round(Number(sampleRate) || DEFAULT_CLICK_SAMPLE_RATE));
  const kind = CLICK_SFX_STYLES.includes(style) ? style : 'crisp';

  const durSec = kind === 'soft' ? 0.020 : kind === 'mechanical' ? 0.026 : 0.016;
  const length = Math.max(64, Math.round(durSec * sr));
  const left = new Float32Array(length);
  const right = new Float32Array(length);

  const rand = makePrng(kind === 'soft' ? 0x11a3 : kind === 'mechanical' ? 0x5c91 : 0x2f77);
  // 1-pole lowpass state for clean non-harsh noise transients.
  let lpNoise = 0;

  for (let i = 0; i < length; i++) {
    const t = i / sr;
    const u = i / (length - 1);
    // Ultra-fast 0.35ms attack ramp + smooth cosine tail prevents DC step clicks.
    const attack = Math.min(1, t / 0.00035);
    const tail = u > 0.7 ? 0.5 * (1 + Math.cos(Math.PI * ((u - 0.7) / 0.3))) : 1;
    const rawNoise = rand() * 2 - 1;
    lpNoise = lpNoise * 0.55 + rawNoise * 0.45;

    let l = 0;
    let r = 0;

    if (kind === 'soft') {
      // Gentle macOS trackpad tap: warm damped wood/glass thump, low fatigue.
      const envBody = Math.exp(-t * 280);
      const envTap = Math.exp(-t * 950);
      const body = Math.sin(2 * Math.PI * 820 * t) * 0.55 + Math.sin(2 * Math.PI * 1780 * t) * 0.25;
      const tap = lpNoise * 0.22 * envTap;
      const s = (body * envBody + tap) * 0.72;
      l = s;
      r = s * 0.96;
    } else if (kind === 'mechanical') {
      // Tactile micro-switch: primary actuation snap + subtle 4.5ms bottom-out click.
      const env1 = Math.exp(-t * 620);
      const snap1 =
        (Math.sin(2 * Math.PI * 2950 * t) * 0.45 +
          Math.sin(2 * Math.PI * 5100 * t) * 0.25 +
          rawNoise * 0.35) * env1;

      const t2 = t - 0.0045;
      let snap2 = 0;
      if (t2 > 0) {
        const env2 = Math.exp(-t2 * 320);
        snap2 =
          (Math.sin(2 * Math.PI * 1420 * t2) * 0.42 +
            Math.sin(2 * Math.PI * 3650 * t2) * 0.22 +
            lpNoise * 0.28) * env2;
      }
      l = (snap1 * 0.85 + snap2 * 0.65) * 0.78;
      r = (snap1 * 0.78 + snap2 * 0.70) * 0.78;
    } else {
      // 'crisp' (default): clean Screen Studio / Magic Mouse tactile click.
      const envSnap = Math.exp(-t * 880);
      const envBody = Math.exp(-t * 360);
      const snap =
        (Math.sin(2 * Math.PI * 3400 * t) * 0.34 +
          Math.sin(2 * Math.PI * 1680 * t) * 0.44 +
          lpNoise * 0.34) * envSnap;
      const body = Math.sin(2 * Math.PI * 980 * t) * 0.26 * envBody;
      const s = (snap + body) * 0.76;
      l = s;
      r = s * 0.97 + body * 0.03;
    }

    const w = attack * tail;
    left[i] = Math.max(-0.98, Math.min(0.98, l * w));
    right[i] = Math.max(-0.98, Math.min(0.98, r * w));
  }

  // Remove any residual DC offset across the impulse.
  let sumL = 0;
  let sumR = 0;
  for (let i = 0; i < length; i++) {
    sumL += left[i];
    sumR += right[i];
  }
  const dcL = sumL / length;
  const dcR = sumR / length;
  for (let i = 0; i < length; i++) {
    if (i === 0 || i === length - 1) {
      left[i] = 0;
      right[i] = 0;
    } else {
      left[i] = left[i] - dcL;
      right[i] = right[i] - dcR;
    }
  }

  return { left, right, sampleRate: sr, length };
}

/**
 * Map raw recorded clicks into edit-timeline timestamps (ms), honoring segment
 * cuts and per-segment speed ramps, sorted ascending and deduplicated.
 *
 * @param {Array<{t: number}>} clicks
 * @param {Array<{inMs: number, outMs: number, speed?: number}>} segments
 * @param {{ dedupMs?: number }} [opts]
 * @returns {number[]} edit-timeline click timestamps in milliseconds
 */
export function mapClicksToEditTimeline(clicks, segments, opts = {}) {
  if (!Array.isArray(clicks) || clicks.length === 0) return [];
  const segs = Array.isArray(segments) && segments.length > 0 ? segments : null;
  const dedupMs = Number.isFinite(opts.dedupMs) ? Math.max(0, opts.dedupMs) : CLICK_DEDUP_MS;

  const mapped = [];
  for (const c of clicks) {
    if (!c || !Number.isFinite(c.t) || c.t < 0) continue;
    if (segs) {
      if (segmentIndexAt(segs, c.t) < 0) continue;
      mapped.push(sourceToEditMs(segs, c.t));
    } else {
      mapped.push(c.t);
    }
  }
  mapped.sort((a, b) => a - b);

  const out = [];
  let last = -Infinity;
  for (const t of mapped) {
    if (t - last >= dedupMs) {
      out.push(t);
      last = t;
    }
  }
  return out;
}

/** Build a standard 44-byte RIFF/WAVE header for 16-bit PCM stereo. */
export function buildWavHeader(totalFrames, sampleRate = DEFAULT_CLICK_SAMPLE_RATE, channels = 2) {
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const dataBytes = Math.min(0xfffffff0 - 36, Math.max(0, Math.floor(totalFrames) * blockAlign));
  const buf = new Uint8Array(44);
  const dv = new DataView(buf.buffer);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) buf[off + i] = str.charCodeAt(i);
  };
  writeStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  dv.setUint32(16, 16, true); // PCM chunk size
  dv.setUint16(20, 1, true); // PCM linear
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * blockAlign, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, 16, true); // 16-bit
  writeStr(36, 'data');
  dv.setUint32(40, dataBytes, true);
  return buf;
}

/**
 * Render an in-memory 16-bit stereo PCM WAV containing tactile clicks at every
 * edit-timeline timestamp. Ideal for tests and short clips.
 *
 * @param {number[]} editTimestampsMs
 * @param {number} totalDurationMs
 * @param {'soft'|'crisp'|'mechanical'} [style='crisp']
 * @param {number} [sampleRate=48000]
 * @returns {Uint8Array}
 */
export function encodeClickTrackWav(
  editTimestampsMs,
  totalDurationMs,
  style = 'crisp',
  sampleRate = DEFAULT_CLICK_SAMPLE_RATE
) {
  const sr = Math.max(8000, Math.round(Number(sampleRate) || DEFAULT_CLICK_SAMPLE_RATE));
  const durMs = Math.max(50, Number(totalDurationMs) || 50);
  const totalFrames = Math.ceil((durMs / 1000) * sr);
  const header = buildWavHeader(totalFrames, sr, 2);
  const out = new Uint8Array(44 + totalFrames * 4);
  out.set(header, 0);

  const impulse = synthesizeClickImpulse(style, sr);
  const mixL = new Float32Array(totalFrames);
  const mixR = new Float32Array(totalFrames);

  for (const ms of editTimestampsMs || []) {
    if (!Number.isFinite(ms) || ms < 0 || ms > durMs) continue;
    const start = Math.round((ms / 1000) * sr);
    const end = Math.min(totalFrames, start + impulse.length);
    for (let i = start; i < end; i++) {
      const k = i - start;
      mixL[i] += impulse.left[k];
      mixR[i] += impulse.right[k];
    }
  }

  const dv = new DataView(out.buffer);
  let off = 44;
  for (let i = 0; i < totalFrames; i++) {
    const sl = Math.max(-1, Math.min(1, mixL[i]));
    const srVal = Math.max(-1, Math.min(1, mixR[i]));
    dv.setInt16(off, Math.round(sl * 32767), true);
    dv.setInt16(off + 2, Math.round(srVal * 32767), true);
    off += 4;
  }
  return out;
}

/**
 * Streaming disk writer for arbitrarily long recordings (even 3+ hours) using
 * flat ~512 KB RAM — writes 1-second stereo PCM blocks straight to `fd`.
 *
 * @param {object} fsMod Node `fs` module
 * @param {string} filePath destination `.wav` path
 * @param {number[]} editTimestampsMs sorted edit-timeline click times (ms)
 * @param {number} totalDurationMs total edit duration (ms)
 * @param {'soft'|'crisp'|'mechanical'} [style='crisp']
 * @param {number} [sampleRate=48000]
 */
export function writeClickTrackWavFile(
  fsMod,
  filePath,
  editTimestampsMs,
  totalDurationMs,
  style = 'crisp',
  sampleRate = DEFAULT_CLICK_SAMPLE_RATE
) {
  const sr = Math.max(8000, Math.round(Number(sampleRate) || DEFAULT_CLICK_SAMPLE_RATE));
  const durMs = Math.max(50, Number(totalDurationMs) || 50);
  const totalFrames = Math.ceil((durMs / 1000) * sr);
  const impulse = synthesizeClickImpulse(style, sr);

  const clickSamples = (editTimestampsMs || [])
    .filter((ms) => Number.isFinite(ms) && ms >= 0 && ms <= durMs)
    .map((ms) => Math.round((ms / 1000) * sr))
    .sort((a, b) => a - b);

  const fd = fsMod.openSync(filePath, 'w');
  try {
    fsMod.writeSync(fd, buildWavHeader(totalFrames, sr, 2));

    const chunkFrames = sr; // 1 second = 192 KB stereo 16-bit
    const pcmBytes = Buffer.alloc(chunkFrames * 4);
    const mixL = new Float32Array(chunkFrames);
    const mixR = new Float32Array(chunkFrames);

    let clickCursor = 0;
    for (let frameStart = 0; frameStart < totalFrames; frameStart += chunkFrames) {
      const count = Math.min(chunkFrames, totalFrames - frameStart);
      const frameEnd = frameStart + count;

      // Advance cursor past clicks that finished before this chunk.
      while (
        clickCursor < clickSamples.length &&
        clickSamples[clickCursor] + impulse.length <= frameStart
      ) {
        clickCursor++;
      }

      // Fast path: if no click overlaps this 1s chunk, write zeroed PCM directly.
      const hasOverlap =
        clickCursor < clickSamples.length && clickSamples[clickCursor] < frameEnd;
      if (!hasOverlap) {
        pcmBytes.fill(0, 0, count * 4);
        fsMod.writeSync(fd, pcmBytes, 0, count * 4);
        continue;
      }

      mixL.fill(0, 0, count);
      mixR.fill(0, 0, count);
      for (let c = clickCursor; c < clickSamples.length; c++) {
        const s0 = clickSamples[c];
        if (s0 >= frameEnd) break;
        const s1 = s0 + impulse.length;
        const lo = Math.max(frameStart, s0);
        const hi = Math.min(frameEnd, s1);
        for (let f = lo; f < hi; f++) {
          const k = f - s0;
          const idx = f - frameStart;
          mixL[idx] += impulse.left[k];
          mixR[idx] += impulse.right[k];
        }
      }

      for (let i = 0; i < count; i++) {
        const sl = Math.max(-1, Math.min(1, mixL[i]));
        const srVal = Math.max(-1, Math.min(1, mixR[i]));
        pcmBytes.writeInt16LE(Math.round(sl * 32767), i * 4);
        pcmBytes.writeInt16LE(Math.round(srVal * 32767), i * 4 + 2);
      }
      fsMod.writeSync(fd, pcmBytes, 0, count * 4);
    }
  } finally {
    fsMod.closeSync(fd);
  }
  return { totalFrames, sampleRate: sr, clickCount: clickSamples.length };
}
