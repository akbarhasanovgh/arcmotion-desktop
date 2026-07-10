// Unit tests for segment time mapping (edit-time ↔ source-time).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  totalKeptMs,
  sourceToEditMs,
  editToSourceMs,
  segmentIndexAt,
  splitSegmentsAt,
  trimSegmentEdge,
  segmentsFromTrim,
  nextSegmentAfter,
  MIN_SEGMENT_MS,
} from '../src/js/engine/segments.js';

const segs = [
  { inMs: 1000, outMs: 3000 },
  { inMs: 5000, outMs: 6000 },
];

test('totalKeptMs sums kept ranges', () => {
  assert.equal(totalKeptMs(segs), 3000);
});

test('editToSourceMs maps through gaps', () => {
  assert.equal(editToSourceMs(segs, 0), 1000);
  assert.equal(editToSourceMs(segs, 1000), 2000);
  assert.equal(editToSourceMs(segs, 2000), 3000);
  assert.equal(editToSourceMs(segs, 2500), 5500);
  assert.equal(editToSourceMs(segs, 3000), 6000);
  assert.equal(editToSourceMs(segs, 9999), 6000); // clamps to the last out
});

test('editToSourceMs is the inverse of sourceToEditMs inside segments', () => {
  // interior points only — segment boundaries are legitimately ambiguous
  // (the end of one kept range and the start of the next share an edit time)
  for (const src of [1000, 1500, 2999, 5001, 5999]) {
    const edit = sourceToEditMs(segs, src);
    assert.ok(Math.abs(editToSourceMs(segs, edit) - src) < 1e-9, `src ${src}`);
  }
});

test('segmentIndexAt', () => {
  assert.equal(segmentIndexAt(segs, 1500), 0);
  assert.equal(segmentIndexAt(segs, 4000), -1);
  assert.equal(segmentIndexAt(segs, 5500), 1);
});

test('splitSegmentsAt splits into two adjacent kept ranges', () => {
  const s = [{ inMs: 0, outMs: 4000 }];
  assert.equal(splitSegmentsAt(s, 2500), true);
  assert.deepEqual(s, [
    { inMs: 0, outMs: 2500 },
    { inMs: 2500, outMs: 4000 },
  ]);
  // kept duration is preserved by a split
  assert.equal(totalKeptMs(s), 4000);
});

test('splitSegmentsAt rejects splits too close to an edge or in a gap', () => {
  const s = [{ inMs: 1000, outMs: 3000 }];
  assert.equal(splitSegmentsAt(s, 1000 + MIN_SEGMENT_MS - 1), false);
  assert.equal(splitSegmentsAt(s, 3000 - MIN_SEGMENT_MS + 1), false);
  assert.equal(splitSegmentsAt(s, 5000), false); // outside any segment
  assert.equal(s.length, 1, 'segments unchanged on rejection');
});

test('segmentsFromTrim migrates legacy trim and enforces a minimum length', () => {
  assert.deepEqual(segmentsFromTrim({ inMs: 500, outMs: 2000 }, 10_000), [
    { inMs: 500, outMs: 2000 },
  ]);
  assert.deepEqual(segmentsFromTrim(null, 8000), [{ inMs: 0, outMs: 8000 }]);
  // degenerate trim → padded to MIN_SEGMENT_MS
  const [seg] = segmentsFromTrim({ inMs: 1000, outMs: 1000 }, 8000);
  assert.equal(seg.outMs - seg.inMs, MIN_SEGMENT_MS);
});

test('nextSegmentAfter finds the next kept range across a gap', () => {
  assert.deepEqual(nextSegmentAfter(segs, 3500), { inMs: 5000, outMs: 6000 });
  assert.equal(nextSegmentAfter(segs, 5500), null);
});

test('trimSegmentEdge left raises in-point (cuts start)', () => {
  const s = [{ inMs: 0, outMs: 5000 }];
  assert.equal(trimSegmentEdge(s, 0, 'left', 1200, 10_000), 1200);
  assert.deepEqual(s[0], { inMs: 1200, outMs: 5000 });
  assert.equal(totalKeptMs(s), 3800);
});

test('trimSegmentEdge right lowers out-point (cuts end)', () => {
  const s = [{ inMs: 0, outMs: 5000 }];
  assert.equal(trimSegmentEdge(s, 0, 'right', 3500, 10_000), 3500);
  assert.deepEqual(s[0], { inMs: 0, outMs: 3500 });
});

test('trimSegmentEdge enforces MIN_SEGMENT_MS and neighbor bounds', () => {
  const s = [
    { inMs: 0, outMs: 2000 },
    { inMs: 2000, outMs: 5000 },
  ];
  // Cannot shrink below minimum length
  assert.equal(trimSegmentEdge(s, 0, 'right', 50, 10_000), MIN_SEGMENT_MS);
  assert.equal(s[0].outMs, MIN_SEGMENT_MS);
  // Right clip left edge cannot cross into the left clip
  s[0].outMs = 2000;
  assert.equal(trimSegmentEdge(s, 1, 'left', 500, 10_000), 2000);
  assert.equal(s[1].inMs, 2000);
  // After creating a gap, right clip can trim its start further
  s[0].outMs = 1500;
  assert.equal(trimSegmentEdge(s, 1, 'left', 2800, 10_000), 2800);
  assert.deepEqual(s[1], { inMs: 2800, outMs: 5000 });
});

test('split then trim both halves independently', () => {
  const s = [{ inMs: 0, outMs: 10_000 }];
  assert.equal(splitSegmentsAt(s, 4000), true);
  assert.equal(trimSegmentEdge(s, 0, 'right', 3200, 10_000), 3200);
  assert.equal(trimSegmentEdge(s, 1, 'left', 4500, 10_000), 4500);
  assert.deepEqual(s, [
    { inMs: 0, outMs: 3200 },
    { inMs: 4500, outMs: 10_000 },
  ]);
  assert.equal(totalKeptMs(s), 3200 + 5500);
});
