// Unit tests for auto-zoom region generation and evaluation.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateZooms,
  detectDwells,
  mergeRegions,
  zoomAt,
} from '../src/js/engine/autozoom.js';

function stillPath(x, y, fromMs, toMs, stepMs = 50) {
  const out = [];
  for (let t = fromMs; t <= toMs; t += stepMs) out.push({ t, x, y });
  return out;
}

function movingPath(fromMs, toMs, stepMs = 50) {
  const out = [];
  for (let t = fromMs; t <= toMs; t += stepMs) {
    const f = (t - fromMs) / (toMs - fromMs);
    out.push({ t, x: f, y: f }); // fast diagonal sweep
  }
  return out;
}

test('generateZooms: clicks become zoom regions', () => {
  const clicks = [{ t: 2000, x: 0.3, y: 0.6 }];
  const zooms = generateZooms(clicks, [], 10_000, 2.0);
  assert.equal(zooms.length, 1);
  const z = zooms[0];
  assert.ok(z.tStart < 2000 && z.tEnd > 2000, 'region straddles the click');
  assert.ok(z.tStart >= 0 && z.tEnd <= 10_000, 'clamped into the recording');
  assert.equal(z.cx, 0.3);
  assert.equal(z.cy, 0.6);
  assert.equal(z.level, 2.0);
});

test('generateZooms: out-of-range clicks are dropped, coords clamped to 0..1', () => {
  const clicks = [
    { t: -500, x: 0.5, y: 0.5 },
    { t: 99_999, x: 0.5, y: 0.5 },
    { t: 1000, x: -2, y: 3 },
  ];
  const zooms = generateZooms(clicks, [], 5000, 1.8);
  assert.equal(zooms.length, 1);
  assert.equal(zooms[0].cx, 0);
  assert.equal(zooms[0].cy, 1);
});

test('generateZooms: dwell fallback fires when there are no clicks', () => {
  // move 0..1s, dwell at (0.7,0.4) 1..3s, move again 3..4s
  const path = [
    ...movingPath(0, 1000),
    ...stillPath(0.7, 0.4, 1050, 3000),
    ...movingPath(3050, 4000),
  ];
  const zooms = generateZooms([], path, 4000, 1.8);
  assert.ok(zooms.length >= 1, 'dwell must produce at least one zoom');
  const z = zooms[0];
  assert.ok(Math.abs(z.cx - 0.7) < 0.05, `cx ~0.7, got ${z.cx}`);
  assert.ok(Math.abs(z.cy - 0.4) < 0.05, `cy ~0.4, got ${z.cy}`);
});

test('a single long pause yields exactly ONE merged zoom region', () => {
  // A pause longer than the hold window re-triggers dwell events, but they
  // must collapse into one region after the merge pass (one pause = one zoom).
  const path = [...movingPath(0, 500), ...stillPath(0.5, 0.5, 550, 5000)];
  const events = detectDwells(path);
  assert.ok(events.length >= 1, 'dwell detected');
  const zooms = generateZooms([], path, 5000, 1.8);
  assert.equal(zooms.length, 1, `expected one merged zoom, got ${zooms.length}`);
});

test('detectDwells: constant motion yields no events; tiny paths are safe', () => {
  assert.deepEqual(detectDwells(movingPath(0, 3000)), []);
  assert.deepEqual(detectDwells([]), []);
  assert.deepEqual(detectDwells(null), []);
  assert.deepEqual(detectDwells(stillPath(0.5, 0.5, 0, 100)), []);
});

test('mergeRegions merges overlapping/nearby regions and keeps distant ones', () => {
  const merged = mergeRegions([
    { tStart: 0, tEnd: 2000, cx: 0.2, cy: 0.2, level: 1.8 },
    { tStart: 2100, tEnd: 4000, cx: 0.4, cy: 0.4, level: 2.4 }, // within gap
    { tStart: 9000, tEnd: 11_000, cx: 0.9, cy: 0.9, level: 1.8 }, // far away
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].tEnd, 4000);
  assert.equal(merged[0].level, 2.4, 'keeps the strongest level');
  assert.ok(Math.abs(merged[0].cx - 0.3) < 1e-9, 'averages the target');
  assert.equal(merged[1].tStart, 9000);
});

test('mergeRegions sorts unordered input and handles empty', () => {
  assert.deepEqual(mergeRegions([]), []);
  const merged = mergeRegions([
    { tStart: 5000, tEnd: 6000, cx: 0.5, cy: 0.5, level: 1.8 },
    { tStart: 0, tEnd: 1000, cx: 0.1, cy: 0.1, level: 1.8 },
  ]);
  assert.equal(merged[0].tStart, 0);
});

test('zoomAt: level stays within [1, max] across the whole region', () => {
  const zooms = [{ tStart: 1000, tEnd: 4000, cx: 0.5, cy: 0.5, level: 2.5 }];
  for (let t = 0; t <= 5000; t += 25) {
    const z = zoomAt(zooms, t);
    assert.ok(z.level >= 1 - 1e-9, `level ${z.level} < 1 at ${t}`);
    assert.ok(z.level <= 2.5 + 1e-9, `level ${z.level} > max at ${t}`);
  }
});

test('zoomAt eases in and out (ramp shape)', () => {
  const zooms = [{ tStart: 1000, tEnd: 4000, cx: 0.3, cy: 0.7, level: 2 }];
  assert.equal(zoomAt(zooms, 0).level, 1);
  assert.equal(zoomAt(zooms, 1000).level, 1, 'ramp starts at 1');
  assert.equal(zoomAt(zooms, 2500).level, 2, 'plateau reaches full level');
  assert.equal(zoomAt(zooms, 4000).level, 1, 'ramp ends at 1');
  const rampMid = zoomAt(zooms, 1300).level;
  assert.ok(rampMid > 1 && rampMid < 2, `mid-ramp ${rampMid} strictly between`);
  assert.equal(zoomAt(zooms, 5000).level, 1);
  assert.deepEqual(zoomAt([], 123), { level: 1, cx: 0.5, cy: 0.5 });
});

test('zoomAt: levelOverride affects auto regions but not manual ones', () => {
  const auto = [{ tStart: 0, tEnd: 4000, cx: 0.5, cy: 0.5, level: 1.8, mode: 'auto' }];
  const manual = [{ tStart: 0, tEnd: 4000, cx: 0.5, cy: 0.5, level: 3, mode: 'manual' }];
  assert.equal(zoomAt(auto, 2000, 2.6).level, 2.6);
  assert.equal(zoomAt(manual, 2000, 2.6).level, 3);
});

test('zoomAt: short regions never divide by zero (ramp <= dur/2)', () => {
  const zooms = [{ tStart: 1000, tEnd: 1200, cx: 0.5, cy: 0.5, level: 2 }];
  const z = zoomAt(zooms, 1100);
  assert.ok(Number.isFinite(z.level) && z.level >= 1 && z.level <= 2);
});
