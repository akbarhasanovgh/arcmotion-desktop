// springs.js — critically-damped spring helpers used for zoom pan/zoom interpolation.
// Cursor trajectory smoothing lives in CursorTrajectoryProcessor.js.

import { processCursorTrajectory } from './CursorTrajectoryProcessor.js';

/**
 * Critically damped smooth-damp (Unity-style). Moves `current` toward `target`
 * over roughly `smoothTime` seconds and returns [newValue, newVelocity].
 *
 * @param {number} current    current value
 * @param {number} target     target value
 * @param {number} velocity   current velocity
 * @param {number} smoothTime approximate time to reach target (seconds)
 * @param {number} dt         time step (seconds)
 * @returns {[number, number]} [value, velocity]
 */
export function smoothDamp(current, target, velocity, smoothTime, dt) {
  smoothTime = Math.max(0.0001, smoothTime);
  const omega = 2 / smoothTime;
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = current - target;
  const temp = (velocity + omega * change) * dt;
  let newVel = (velocity - omega * temp) * exp;
  let newVal = target + (change + temp) * exp;
  if ((target - current > 0) === (newVal > target)) {
    newVal = target;
    newVel = 0;
  }
  return [newVal, newVel];
}

/** Cubic ease-in-out for simple keyframe ramps. */
export function easeInOut(t) {
  t = Math.min(1, Math.max(0, t));
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * Linear interpolation of a {t,x,y} sample array at time `t` (ms).
 * Samples must be sorted by t. Returns {x, y} or null when empty.
 */
export function sampleAt(samples, t) {
  if (!samples || samples.length === 0) return null;
  if (t <= samples[0].t) return { x: samples[0].x, y: samples[0].y };
  const last = samples[samples.length - 1];
  if (t >= last.t) return { x: last.x, y: last.y };
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const f = (t - a.t) / Math.max(1, b.t - a.t);
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
}

/**
 * @deprecated prefer processCursorTrajectory — kept for backward compatibility.
 */
export function smoothCursorPath(raw, smoothness, durationMs, stepMs = 1000 / 120) {
  return processCursorTrajectory(raw, { smoothness, durationMs, stepMs });
}
