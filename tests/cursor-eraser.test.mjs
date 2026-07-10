// Unit tests for CursorEraser — exclusion branching + inpaint math.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveCursorExcluded,
  shouldEraseNativeCursor,
  coerceCursorExcluded,
  eraseRadiusFor,
  eraseBounds,
  insideEraseMask,
  eraseWeight,
  inpaintCursorPatch,
  DEFAULT_ERASE_RADIUS_1080,
} from '../src/js/engine/CursorEraser.js';

test('resolveCursorExcluded trusts cursor:never off Windows', () => {
  assert.equal(resolveCursorExcluded({ cursor: 'never' }, 'darwin'), true);
  assert.equal(resolveCursorExcluded({ cursor: 'never' }, 'linux'), true);
  assert.equal(resolveCursorExcluded({ cursor: 'always' }, 'darwin'), false);
  assert.equal(resolveCursorExcluded({}, 'darwin'), false);
});

test('resolveCursorExcluded forces false on win32 (baked-in cursor)', () => {
  // Chromium reports never while still compositing the cursor on Windows.
  assert.equal(resolveCursorExcluded({ cursor: 'never' }, 'win32'), false);
  assert.equal(resolveCursorExcluded({ cursor: 'always' }, 'win32'), false);
  assert.equal(resolveCursorExcluded(null, 'win32'), false);
});

test('shouldEraseNativeCursor only skips when exclusion verified', () => {
  assert.equal(shouldEraseNativeCursor({ cursorExcluded: true }), false);
  assert.equal(shouldEraseNativeCursor({ cursorExcluded: false }), true);
  assert.equal(shouldEraseNativeCursor({}), true);
  assert.equal(shouldEraseNativeCursor(null), false);
});

test('coerceCursorExcluded maps legacy undefined by platform', () => {
  assert.equal(coerceCursorExcluded(true), true);
  assert.equal(coerceCursorExcluded(false), false);
  assert.equal(coerceCursorExcluded(undefined, 'darwin'), true);
  assert.equal(coerceCursorExcluded(undefined, 'win32'), false);
});

test('eraseRadiusFor scales with card width', () => {
  const r1080 = eraseRadiusFor(1280, 1);
  assert.ok(r1080 >= DEFAULT_ERASE_RADIUS_1080 * 0.9);
  const rSmall = eraseRadiusFor(640, 0.5);
  assert.ok(rSmall < r1080);
  assert.ok(rSmall >= 14);
});

test('eraseBounds is biased down-right from hotspot and clamped', () => {
  const b = eraseBounds(100, 100, 20, 200, 200);
  assert.ok(b.w > 0 && b.h > 0);
  assert.ok(b.x <= 100);
  assert.ok(b.y <= 100);
  assert.ok(b.x + b.w > 100);
  assert.ok(b.y + b.h > 100);
  const edge = eraseBounds(0, 0, 20, 50, 50);
  assert.equal(edge.x, 0);
  assert.equal(edge.y, 0);
});

test('insideEraseMask covers arrow body, not far opposite corner', () => {
  const r = 20;
  assert.equal(insideEraseMask(8, 10, r), true);
  assert.equal(insideEraseMask(-30, -30, r), false);
});

test('eraseWeight is 1 near tip body and 0 outside', () => {
  const r = 20;
  assert.ok(eraseWeight(6, 8, r) > 0.9);
  assert.equal(eraseWeight(80, 80, r), 0);
});

test('inpaintCursorPatch replaces bright cursor pixels with border color', () => {
  const w = 40;
  const h = 40;
  const data = new Uint8ClampedArray(w * h * 4);
  // Green background.
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 40;
    data[i + 1] = 180;
    data[i + 2] = 40;
    data[i + 3] = 255;
  }
  // White "cursor" blob near hotspot (8, 8).
  for (let y = 6; y < 22; y++) {
    for (let x = 6; x < 18; x++) {
      const idx = (y * w + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
    }
  }
  const img = { width: w, height: h, data };
  inpaintCursorPatch(img, 8, 8, 16);

  // Center of former white blob should now be close to green, not white.
  const mid = (12 * w + 10) * 4;
  assert.ok(data[mid] < 120, `r=${data[mid]} expected greenish`);
  assert.ok(data[mid + 1] > 100, `g=${data[mid + 1]}`);
  // Far corner untouched.
  const corner = (38 * w + 38) * 4;
  assert.equal(data[corner], 40);
  assert.equal(data[corner + 1], 180);
});

test('exclusion branch: erase XOR synthetic-only (no double-cursor path)', () => {
  // Documented compositor contract:
  //   cursorExcluded true  → no erase, draw synthetic
  //   cursorExcluded false → erase, then draw synthetic (unless hideCursor)
  const excluded = { cursorExcluded: true };
  const baked = { cursorExcluded: false };
  assert.equal(shouldEraseNativeCursor(excluded), false);
  assert.equal(shouldEraseNativeCursor(baked), true);
  // hideCursor does not disable erase when native is baked — otherwise
  // "Hide cursor" would still show the OS cursor in the video.
  assert.equal(shouldEraseNativeCursor(baked, { hideCursor: true }), true);
});
