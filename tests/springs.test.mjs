// Unit tests for the spring/smoothing helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  smoothDamp,
  easeInOut,
  sampleAt,
  smoothCursorPath,
} from '../src/js/engine/springs.js';

test('smoothDamp converges to the target and settles', () => {
  let v = 0;
  let vel = 0;
  const dt = 1 / 120;
  for (let i = 0; i < 600; i++) [v, vel] = smoothDamp(v, 1, vel, 0.2, dt);
  assert.ok(Math.abs(v - 1) < 1e-3, `value ${v} should be ~1`);
  assert.ok(Math.abs(vel) < 1e-2, `velocity ${vel} should be ~0`);
});

test('smoothDamp never overshoots the target', () => {
  let v = 0;
  let vel = 0;
  const dt = 1 / 60;
  for (let i = 0; i < 300; i++) {
    [v, vel] = smoothDamp(v, 1, vel, 0.05, dt);
    assert.ok(v <= 1 + 1e-12, `overshoot at step ${i}: ${v}`);
  }
});

test('easeInOut is clamped and symmetric', () => {
  assert.equal(easeInOut(-1), 0);
  assert.equal(easeInOut(0), 0);
  assert.equal(easeInOut(1), 1);
  assert.equal(easeInOut(2), 1);
  assert.ok(Math.abs(easeInOut(0.5) - 0.5) < 1e-9);
  assert.ok(Math.abs(easeInOut(0.25) + easeInOut(0.75) - 1) < 1e-9);
});

test('sampleAt: binary search interpolates correctly', () => {
  const s = [];
  for (let i = 0; i <= 100; i++) s.push({ t: i * 10, x: i, y: 100 - i });
  // exact sample points
  assert.deepEqual(sampleAt(s, 0), { x: 0, y: 100 });
  assert.deepEqual(sampleAt(s, 1000), { x: 100, y: 0 });
  // interior interpolation
  const mid = sampleAt(s, 505);
  assert.ok(Math.abs(mid.x - 50.5) < 1e-9);
  assert.ok(Math.abs(mid.y - 49.5) < 1e-9);
  // out-of-range clamps
  assert.deepEqual(sampleAt(s, -50), { x: 0, y: 100 });
  assert.deepEqual(sampleAt(s, 99999), { x: 100, y: 0 });
});

test('sampleAt handles empty / single-sample arrays', () => {
  assert.equal(sampleAt([], 10), null);
  assert.equal(sampleAt(null, 10), null);
  assert.deepEqual(sampleAt([{ t: 5, x: 0.3, y: 0.7 }], 999), { x: 0.3, y: 0.7 });
});

test('smoothCursorPath resamples onto a fixed grid', () => {
  const raw = [
    { t: 0, x: 0, y: 0 },
    { t: 1000, x: 1, y: 1 },
  ];
  const out = smoothCursorPath(raw, 0, 1000, 100);
  assert.equal(out.length, 11);
  assert.ok(Math.abs(out[5].x - 0.5) < 1e-9);
});

test('smoothCursorPath with smoothing produces a non-empty path', () => {
  const raw = [
    { t: 0, x: 0, y: 0 },
    { t: 500, x: 1, y: 1 },
  ];
  const out = smoothCursorPath(raw, 0.8, 500, 50);
  assert.ok(out.length > 0);
  const last = out[out.length - 1];
  assert.ok(Math.abs(last.x - 1) < 0.01);
});

test('REGRESSION: duration=Infinity clamps to the ceiling instead of hanging/OOM', () => {
  const raw = [
    { t: 0, x: 0.2, y: 0.2 },
    { t: 1000, x: 0.8, y: 0.8 },
  ];
  // Large step keeps the test fast; the point is the loop terminates and the
  // output covers the clamped 2h ceiling, not an unbounded/empty result.
  const out = smoothCursorPath(raw, 0.5, Infinity, 60_000);
  assert.ok(out.length > 0, 'must not return empty for Infinity');
  const MAX_MS = 2 * 60 * 60 * 1000;
  assert.ok(out[out.length - 1].t <= MAX_MS, 'must clamp to the 2h ceiling');
  assert.ok(out.length <= MAX_MS / 60_000 + 2, 'sample count is bounded');
});

test('smoothCursorPath rejects NaN/zero durations and empty input', () => {
  const raw = [{ t: 0, x: 0.5, y: 0.5 }];
  assert.deepEqual(smoothCursorPath(raw, 0.5, NaN), []);
  assert.deepEqual(smoothCursorPath(raw, 0.5, 0), []);
  assert.deepEqual(smoothCursorPath(raw, 0.5, -100), []);
  assert.deepEqual(smoothCursorPath([], 0.5, 1000), []);
  assert.deepEqual(smoothCursorPath(raw, 0.5, 1000, Infinity), []);
});
