// Unit tests for the recorder's pure helpers (coordinate normalization and
// legacy bitrate alias). recorder.js touches MediaRecorder at capture time
// only; these exports are DOM-free except pickRecordingMime (guarded).
import test from 'node:test';
import assert from 'node:assert/strict';
import { bitrateFor, normalizeSamples, pickRecordingMime } from '../src/js/recorder.js';
import { recordingBitrate } from '../src/js/engine/recordingquality.js';

test('bitrateFor delegates to recordingBitrate with bpp', () => {
  const bpp = 0.2;
  assert.equal(
    bitrateFor(2560, 1440, 60, bpp),
    recordingBitrate(2560, 1440, 60, { bpp })
  );
});

test('bitrateFor defaults missing dimensions to 1080p', () => {
  assert.equal(bitrateFor(undefined, undefined, 60), bitrateFor(1920, 1080, 60));
  assert.equal(bitrateFor(0, 0, 60), bitrateFor(1920, 1080, 60));
});

test('normalizeSamples maps bounds to 0..1 and clamps outliers', () => {
  const bounds = { x: 100, y: 50, width: 800, height: 600 };
  const out = normalizeSamples(
    [
      { t: 0, x: 100, y: 50 },
      { t: 10, x: 900, y: 650 },
      { t: 20, x: 500, y: 350 },
      { t: 30, x: -999, y: 9999 },
    ],
    bounds
  );
  assert.deepEqual(out[0], { t: 0, x: 0, y: 0 });
  assert.deepEqual(out[1], { t: 10, x: 1, y: 1 });
  assert.deepEqual(out[2], { t: 20, x: 0.5, y: 0.5 });
  assert.deepEqual(out[3], { t: 30, x: 0, y: 1 });
});

test('normalizeSamples guards divide-by-zero and missing bounds', () => {
  const samples = [{ t: 0, x: 10, y: 10 }];
  assert.deepEqual(normalizeSamples(samples, null), []);
  assert.deepEqual(normalizeSamples(samples, {}), []);
  assert.deepEqual(normalizeSamples(samples, { x: 0, y: 0, width: 0, height: 600 }), []);
  assert.deepEqual(normalizeSamples(samples, { x: 0, y: 0, width: 800, height: 0 }), []);
  assert.deepEqual(normalizeSamples(null, { x: 0, y: 0, width: 800, height: 600 }), []);
});

// --- mime-with-audio selection (issue 4a) ---
// pickRecordingMime uses MediaRecorder.isTypeSupported, absent in Node — stub
// it so we can assert the audio-aware selection logic deterministically.
function withMediaRecorder(supportedSet, fn) {
  const orig = globalThis.MediaRecorder;
  globalThis.MediaRecorder = { isTypeSupported: (m) => supportedSet.has(m) };
  try { return fn(); } finally { globalThis.MediaRecorder = orig; }
}

test('pickRecordingMime keeps an opus audio codec when a mic is present', () => {
  const all = new Set([
    'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp9',
    'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8', 'video/webm',
  ]);
  withMediaRecorder(all, () => {
    const vp9 = pickRecordingMime('vp9', true, true);
    assert.match(vp9.mime, /opus/);
    assert.equal(vp9.codecUsed, 'vp9');
    const vp8 = pickRecordingMime('vp8', false, true);
    assert.match(vp8.mime, /opus/);
    assert.equal(vp8.codecUsed, 'vp8');
  });
});

test('pickRecordingMime avoids a video-only mime when audio is present', () => {
  // vp9 (video-only) is "supported", but with audio it must be skipped in
  // favour of the audio-capable bare container so the mic is not dropped.
  const supported = new Set(['video/webm;codecs=vp9', 'video/webm']);
  withMediaRecorder(supported, () => {
    assert.equal(pickRecordingMime('vp9', true, true).mime, 'video/webm');
    // Without audio, the video-only vp9 mime is fine.
    assert.equal(pickRecordingMime('vp9', true, false).mime, 'video/webm;codecs=vp9');
  });
});
