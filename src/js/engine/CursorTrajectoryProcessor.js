// CursorTrajectoryProcessor.js — offline anchor-pinned cursor path (no chase/spring).

import { sampleAt } from './springs.js';

const MAX_MS = 2 * 60 * 60 * 1000;
const DEFAULT_STEP_MS = 1000 / 120;

/**
 * Collect anchor times from interaction events. Cursor MUST be exact at these times.
 * @param {Array<{t:number}>} clicks
 * @param {Array<{t:number}>} mouseups
 * @param {number} durationMs
 */
export function collectAnchorTimes(clicks, mouseups, durationMs) {
  const times = new Set([0]);
  if (durationMs > 0) times.add(durationMs);
  for (const c of clicks || []) {
    if (Number.isFinite(c.t)) times.add(c.t);
  }
  for (const m of mouseups || []) {
    if (Number.isFinite(m.t)) times.add(m.t);
  }
  return [...times].sort((a, b) => a - b);
}

/**
 * Position from raw samples at time t (linear interpolation, zero playback lag).
 * @param {Array<{t:number,x:number,y:number}>} raw
 * @param {number} t
 */
export function rawPositionAt(raw, t) {
  return sampleAt(raw, t);
}

/**
 * Smooth a segment between two anchor times. Endpoints are pinned exactly;
 * only the interior is eased toward the chord between anchors.
 */
function smoothSegment(raw, t0, p0, t1, p1, smoothness, stepMs, out) {
  if (t1 <= t0) {
    out.push({ t: t0, x: p0.x, y: p0.y });
    return;
  }

  const span = t1 - t0;
  for (let t = t0; t <= t1 + 0.001; t += stepMs) {
    const clampedT = Math.min(t1, t);
    const u = span > 0 ? (clampedT - t0) / span : 0;
    const rawPos = sampleAt(raw, clampedT) || p0;
    const linear = {
      x: p0.x + (p1.x - p0.x) * u,
      y: p0.y + (p1.y - p0.y) * u,
    };
    // Sine envelope: 0 at anchors, peaks mid-segment — never delays anchors.
    const envelope = Math.sin(Math.PI * u);
    const blend = smoothness * envelope;
    out.push({
      t: clampedT,
      x: rawPos.x + (linear.x - rawPos.x) * blend,
      y: rawPos.y + (linear.y - rawPos.y) * blend,
    });
  }

  // Pin endpoints to exact anchor positions.
  if (out.length > 0) {
    const first = out.find((s) => Math.abs(s.t - t0) < stepMs * 0.5) || out[0];
    first.t = t0;
    first.x = p0.x;
    first.y = p0.y;
    const last = out[out.length - 1];
    last.t = t1;
    last.x = p1.x;
    last.y = p1.y;
  }
}

/**
 * Build a precomputed cursor path for preview/export.
 * smoothness=0 → pass-through resample of raw (interpolation only, no lag).
 *
 * @param {Array<{t:number,x:number,y:number}>} rawSamples normalized 0..1
 * @param {object} opts
 * @param {Array<{t:number}>} [opts.clicks]
 * @param {Array<{t:number}>} [opts.mouseups]
 * @param {number} [opts.smoothness] 0..1
 * @param {number} opts.durationMs
 * @param {number} [opts.stepMs]
 * @returns {Array<{t:number,x:number,y:number}>}
 */
export function processCursorTrajectory(rawSamples, opts = {}) {
  const raw = [...(rawSamples || [])].sort((a, b) => a.t - b.t);
  if (raw.length === 0) return [];

  const stepMs = Number.isFinite(opts.stepMs) && opts.stepMs > 0 ? opts.stepMs : DEFAULT_STEP_MS;
  if (opts.stepMs != null && (!Number.isFinite(opts.stepMs) || opts.stepMs <= 0)) {
    return [];
  }
  let durationMs = opts.durationMs;
  if (Number.isNaN(durationMs) || durationMs <= 0 || !isFinite(stepMs)) {
    return [];
  }
  durationMs = Math.min(durationMs, MAX_MS);
  const smoothness = Math.min(1, Math.max(0, opts.smoothness || 0));

  if (smoothness < 0.005) {
    return resampleRaw(raw, durationMs, stepMs);
  }

  const anchors = collectAnchorTimes(opts.clicks, opts.mouseups, durationMs);
  const out = [];

  for (let i = 0; i < anchors.length - 1; i++) {
    const t0 = anchors[i];
    const t1 = anchors[i + 1];
    const p0 = rawPositionAt(raw, t0) || raw[0];
    const p1 = rawPositionAt(raw, t1) || raw[raw.length - 1];
    smoothSegment(raw, t0, p0, t1, p1, smoothness, stepMs, out);
  }

  return dedupeByTime(out);
}

/** @deprecated use processCursorTrajectory — kept for call-site migration */
export function buildCursorTrajectory(rawSamples, anchorTimes, smoothness, durationMs, stepMs) {
  const clicks = (anchorTimes || []).map((t) => ({ t }));
  return processCursorTrajectory(rawSamples, {
    clicks,
    smoothness,
    durationMs,
    stepMs,
  });
}

function resampleRaw(raw, durationMs, stepMs) {
  const out = [];
  for (let t = 0; t <= durationMs; t += stepMs) {
    const pos = sampleAt(raw, t);
    if (pos) out.push({ t, x: pos.x, y: pos.y });
  }
  if (out.length === 0 && raw.length > 0) {
    out.push({ ...raw[0] });
  }
  return out;
}

function dedupeByTime(samples) {
  const out = [];
  let lastT = -Infinity;
  for (const s of samples) {
    if (s.t <= lastT) continue;
    out.push(s);
    lastT = s.t;
  }
  return out;
}
