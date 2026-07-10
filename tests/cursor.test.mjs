// Unit tests for the cursor overhaul: interpolation, anchors, transforms.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getCursorPositionAt, cursorDebugInfo } from '../src/js/engine/CursorEvaluator.js';
import {
  processCursorTrajectory,
  collectAnchorTimes,
  rawPositionAt,
} from '../src/js/engine/CursorTrajectoryProcessor.js';
import {
  normalizeToCaptureSpace,
  remapCropSpace,
  applyCameraTransform,
} from '../src/js/engine/CoordinateTransform.js';
import { sampleAt } from '../src/js/engine/springs.js';

test('getCursorPositionAt linearly interpolates with zero lag at sample times', () => {
  const raw = [
    { t: 0, x: 0, y: 0 },
    { t: 100, x: 1, y: 0 },
    { t: 200, x: 1, y: 1 },
  ];
  const path = processCursorTrajectory(raw, { smoothness: 0, durationMs: 200, stepMs: 50 });
  assert.deepEqual(getCursorPositionAt(path, 0), { x: 0, y: 0 });
  assert.deepEqual(getCursorPositionAt(path, 100), { x: 1, y: 0 });
  assert.deepEqual(getCursorPositionAt(path, 200), { x: 1, y: 1 });
  const mid = getCursorPositionAt(path, 50);
  assert.ok(Math.abs(mid.x - 0.5) < 1e-9);
});

test('anchor times include clicks and mouseups', () => {
  const anchors = collectAnchorTimes(
    [{ t: 120 }, { t: 450 }],
    [{ t: 300 }],
    1000
  );
  assert.deepEqual(anchors, [0, 120, 300, 450, 1000]);
});

test('cursor is exact at click anchor times (no lag at clicks)', () => {
  const raw = [
    { t: 0, x: 0.1, y: 0.1 },
    { t: 500, x: 0.9, y: 0.9 },
  ];
  const clicks = [{ t: 200, x: 0.4, y: 0.4 }];
  const path = processCursorTrajectory(raw, {
    clicks,
    smoothness: 0.8,
    durationMs: 500,
    stepMs: 10,
  });
  const atClick = getCursorPositionAt(path, 200);
  const expected = rawPositionAt(raw, 200);
  assert.ok(Math.abs(atClick.x - expected.x) < 1e-9);
  assert.ok(Math.abs(atClick.y - expected.y) < 1e-9);
});

test('smoothness 0 path tracks raw interpolation (no chase lag)', () => {
  const raw = [
    { t: 0, x: 0, y: 0 },
    { t: 100, x: 1, y: 1 },
  ];
  const path = processCursorTrajectory(raw, { smoothness: 0, durationMs: 100, stepMs: 25 });
  const at30 = getCursorPositionAt(path, 30);
  const expected = sampleAt(raw, 30);
  assert.ok(Math.abs(at30.x - expected.x) < 1e-9);
  assert.ok(Math.abs(at30.y - expected.y) < 1e-9);
});

test('normalizeToCaptureSpace maps bounds to 0..1', () => {
  const bounds = { x: 100, y: 50, width: 800, height: 600 };
  const out = normalizeToCaptureSpace([{ t: 0, x: 500, y: 350 }], bounds);
  assert.deepEqual(out[0], { t: 0, x: 0.5, y: 0.5 });
});

test('remapCropSpace maps full-frame coords into crop sub-rect', () => {
  const crop = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
  const out = remapCropSpace([{ t: 0, x: 0.5, y: 0.5 }], crop);
  assert.deepEqual(out[0], { t: 0, x: 0.5, y: 0.5 });
  const corner = remapCropSpace([{ t: 0, x: 0.25, y: 0.25 }], crop);
  assert.deepEqual(corner[0], { t: 0, x: 0, y: 0 });
});

test('applyCameraTransform scales about camera center', () => {
  const pt = { x: 0.6, y: 0.5 };
  const out = applyCameraTransform(pt, { level: 2, cx: 0.5, cy: 0.5 });
  assert.ok(Math.abs(out.x - 0.7) < 1e-9);
  assert.ok(Math.abs(out.y - 0.5) < 1e-9);
});

test('cursorDebugInfo reports raw vs processed delta', () => {
  const project = {
    cursorRaw: [{ t: 0, x: 0, y: 0 }, { t: 100, x: 1, y: 1 }],
    cursorSmooth: [{ t: 0, x: 0, y: 0 }, { t: 100, x: 1, y: 1 }],
  };
  const info = cursorDebugInfo(project, 50);
  assert.equal(info.videoTimeMs, 50);
  assert.ok(info.raw);
  assert.ok(info.processed);
});
