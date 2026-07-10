// Unit tests for capture health / backpressure helpers (DOM-free).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  registerCaptureSession,
  unregisterCaptureSession,
  getCaptureHealthSnapshot,
  noteMfReserveFailure,
  getMfReserveFailures,
  beginCaptureMetrics,
  noteProducedFrame,
  noteConsumedChunk,
  endCaptureMetrics,
  makeBoundedChunkQueue,
  stopStreamTracks,
  CAPTURE_RESTART_SETTLE_MS,
  waitCaptureSettle,
  _resetCaptureHealthForTests,
} from '../src/js/engine/capturehealth.js';

function fakeStream(trackId = 't1', kind = 'video') {
  return {
    getTracks: () => [{ id: trackId, kind, getSettings: () => ({ deviceId: 'dev-' + trackId }) }],
    getVideoTracks: () =>
      kind === 'video' ? [{ id: trackId, kind, getSettings: () => ({ deviceId: 'dev-' + trackId }), label: 'cam' }] : [],
    getAudioTracks: () =>
      kind === 'audio' ? [{ id: trackId, kind, getSettings: () => ({ deviceId: 'dev-' + trackId }) }] : [],
  };
}

test('registerCaptureSession detects duplicate device opens', () => {
  _resetCaptureHealthForTests();
  const a = registerCaptureSession('webcam', fakeStream('a'), 'webcam:cam1');
  const b = registerCaptureSession('webcam', fakeStream('b'), 'webcam:cam1');
  const snap = getCaptureHealthSnapshot();
  assert.equal(snap.sessions.length, 2);
  assert.equal(snap.duplicates.length, 1);
  assert.equal(snap.duplicates[0].openCount, 2);
  unregisterCaptureSession(a);
  unregisterCaptureSession(b);
  assert.equal(getCaptureHealthSnapshot().duplicates.length, 0);
});

test('noteMfReserveFailure increments and surfaces in snapshot', () => {
  _resetCaptureHealthForTests();
  assert.equal(getMfReserveFailures(), 0);
  noteMfReserveFailure('test');
  noteMfReserveFailure('test');
  assert.equal(getMfReserveFailures(), 2);
  assert.equal(getCaptureHealthSnapshot().mfReserveFailures, 2);
});

test('metrics track produce/consume and backpressure hint', () => {
  _resetCaptureHealthForTests();
  beginCaptureMetrics('screen@1920x1080@60', 60);
  for (let i = 0; i < 10; i++) noteProducedFrame();
  noteConsumedChunk(1000, 3, 50);
  const snap = getCaptureHealthSnapshot();
  assert.ok(snap.metrics);
  assert.equal(snap.metrics.produced, 10);
  assert.equal(snap.metrics.consumedChunks, 1);
  assert.equal(snap.metrics.queueDepth, 3);
  assert.equal(snap.metrics.maxQueueDepth, 3);
  endCaptureMetrics();
  assert.equal(getCaptureHealthSnapshot().metrics, null);
});

test('makeBoundedChunkQueue enforces hardMax and reports depth', () => {
  _resetCaptureHealthForTests();
  beginCaptureMetrics('q', 30);
  const chunks = [];
  let dropped = 0;
  const q = makeBoundedChunkQueue(chunks, {
    hardMax: 3,
    onDrop: (n) => { dropped += n; },
  });
  q.push({ size: 10 });
  q.push({ size: 20 });
  q.push({ size: 30 });
  q.push({ size: 40 });
  assert.equal(chunks.length, 3);
  assert.equal(dropped, 1);
  assert.equal(q.depth(), 3);
  assert.ok(q.oldestAgeMs() >= 0);
  endCaptureMetrics();
});

test('stopStreamTracks is fail-soft on null / missing getTracks', () => {
  stopStreamTracks(null);
  stopStreamTracks({});
  let stopped = 0;
  stopStreamTracks({
    getTracks: () => [{ stop: () => { stopped += 1; } }],
  });
  assert.equal(stopped, 1);
});

test('waitCaptureSettle respects CAPTURE_RESTART_SETTLE_MS default', async () => {
  assert.ok(CAPTURE_RESTART_SETTLE_MS >= 200);
  const t0 = Date.now();
  await waitCaptureSettle(50);
  assert.ok(Date.now() - t0 >= 45);
});
