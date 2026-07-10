// Unit tests for IVF parsing, export cache hashing, and diagnostics helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseIvfHeader,
  indexIvf,
  ivfTimestampMs,
  fourccToCodec,
  isCodedKeyframe,
  codecCandidates,
  buildIvfHeader,
  buildIvfFrame,
} from '../src/js/engine/ivf.js';
import {
  CACHE_SEGMENT_MS,
  dirtyRangesFromIndices,
  dirtySegmentIndices,
  fnv1aHex,
  planCacheSegments,
  segmentContentHash,
  stableStringify,
} from '../src/js/engine/exportcache.js';
import {
  emptyDiagnostics,
  finalizeDiagnostics,
  formatDiagnosticsReport,
  isFastEngine,
} from '../src/js/engine/exportdiag.js';
import {
  keyframeIndexAtOrBefore,
  packetIndexAtOrBefore,
  packetsFromIvf,
  closeVideoFrame,
  drawImageAndCloseFrame,
  videoFrameAsSource,
} from '../src/js/engine/exportdecode.js';

function buildTinyIvf({ fourcc = 'VP80', frames = 3, w = 16, h = 16 } = {}) {
  const header = Buffer.alloc(32);
  header.write('DKIF', 0);
  header.writeUInt16LE(0, 4);
  header.writeUInt16LE(32, 6);
  header.write(fourcc, 8, 4, 'ascii');
  header.writeUInt16LE(w, 12);
  header.writeUInt16LE(h, 14);
  header.writeUInt32LE(1000, 16); // den
  header.writeUInt32LE(1, 20); // num → 1ms ticks
  header.writeUInt32LE(frames, 24);

  const parts = [header];
  for (let i = 0; i < frames; i++) {
    // VP8 keyframe bit0=0; delta bit0=1
    const payload = Buffer.from([i === 0 ? 0x00 : 0x01, 0x00, 0x00, 0x00]);
    const fh = Buffer.alloc(12);
    fh.writeUInt32LE(payload.length, 0);
    fh.writeUInt32LE(i * 100, 4); // timestamp ms-ish
    fh.writeUInt32LE(0, 8);
    parts.push(fh, payload);
  }
  return new Uint8Array(Buffer.concat(parts));
}

test('parseIvfHeader reads FourCC and dimensions', () => {
  const bytes = buildTinyIvf({ fourcc: 'VP90', w: 1920, h: 1080 });
  const h = parseIvfHeader(bytes);
  assert.equal(h.fourcc, 'VP90');
  assert.equal(h.width, 1920);
  assert.equal(h.height, 1080);
  assert.equal(fourccToCodec('VP90'), 'vp09.00.10.08');
  assert.ok(codecCandidates('VP90').includes('vp09.00.10.08'));
});

test('indexIvf marks VP8 keyframes and timestamps', () => {
  const bytes = buildTinyIvf({ frames: 4 });
  const { header, frames } = indexIvf(bytes);
  assert.equal(frames.length, 4);
  assert.equal(frames[0].keyframe, true);
  assert.equal(frames[1].keyframe, false);
  assert.equal(ivfTimestampMs(header, frames[2].timestamp), 200);
  assert.equal(isCodedKeyframe('VP80', new Uint8Array([0x00])), true);
  assert.equal(isCodedKeyframe('VP80', new Uint8Array([0x01])), false);
});

test('packetsFromIvf + packet index helpers', () => {
  const { packets } = packetsFromIvf(buildTinyIvf({ frames: 5 }));
  assert.equal(packets.length, 5);
  assert.equal(packetIndexAtOrBefore(packets, 250), 2);
  assert.equal(keyframeIndexAtOrBefore(packets, 350), 0);
});

test('videoFrameAsSource wraps frame for compositor borrow', () => {
  const fake = { displayWidth: 64, codedWidth: 64, displayHeight: 48, codedHeight: 48 };
  const src = videoFrameAsSource(fake, { width: 16, height: 9 });
  assert.equal(src.__exportVideoFrame, fake);
  assert.equal(src.readyState, 4);
  assert.equal(src.videoWidth, 64);
  assert.equal(src.videoHeight, 48);
});

test('closeVideoFrame and drawImageAndCloseFrame are safe helpers', () => {
  let closed = 0;
  const frame = {
    close() { closed += 1; throw new Error('already closed'); },
  };
  closeVideoFrame(frame);
  closeVideoFrame(null);
  closeVideoFrame(undefined);
  assert.equal(closed, 1);

  // Without a real VideoFrame, drawImageAndCloseFrame must still draw and
  // must not treat a plain object as a closable VideoFrame.
  let drew = false;
  const ctx = {
    drawImage(src, ..._args) {
      drew = true;
      assert.equal(src, frame);
    },
  };
  drawImageAndCloseFrame(ctx, frame, 0, 0);
  assert.equal(drew, true);
  assert.equal(closed, 1);
});

test('stableStringify sorts keys', () => {
  assert.equal(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }));
  assert.notEqual(fnv1aHex('a'), fnv1aHex('b'));
});

test('planCacheSegments tiles kept duration', () => {
  const tiles = planCacheSegments(5000, 2000);
  assert.equal(tiles.length, 3);
  assert.equal(tiles[0].editInMs, 0);
  assert.equal(tiles[0].editOutMs, 2000);
  assert.equal(tiles[2].editOutMs, 5000);
  assert.equal(CACHE_SEGMENT_MS, 2000);
});

test('dirtySegmentIndices only marks changed tiles', () => {
  const planned = [
    { index: 0, hash: 'aaa' },
    { index: 1, hash: 'bbb' },
    { index: 2, hash: 'ccc' },
  ];
  const dirty = dirtySegmentIndices({ 0: 'aaa', 1: 'old', 2: 'ccc' }, planned);
  assert.deepEqual(dirty, [1]);
  const ranges = dirtyRangesFromIndices(
    [
      { index: 0, editInMs: 0, editOutMs: 2000 },
      { index: 1, editInMs: 2000, editOutMs: 4000 },
      { index: 2, editInMs: 4000, editOutMs: 6000 },
    ],
    [1, 2]
  );
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0].editInMs, 2000);
  assert.equal(ranges[0].editOutMs, 6000);
});

test('segmentContentHash changes when zoom in range changes', () => {
  const project = {
    segments: [{ inMs: 0, outMs: 5000 }],
    zooms: [{ tStart: 1000, tEnd: 2000, cx: 0.5, cy: 0.5, level: 1.5 }],
    clicks: [],
    durationMs: 5000,
    videoW: 1920,
    videoH: 1080,
    videoBlob: { size: 1234 },
  };
  const settings = {
    outputW: 1920,
    outputH: 1080,
    backgroundId: 'sequoia',
    padding: 40,
    radius: 20,
    shadow: 30,
    zoomEnabled: true,
  };
  const opts = { resolution: '1080', fps: 60, quality: 'high' };
  const a = segmentContentHash(project, settings, opts, 0, 2000);
  const b = segmentContentHash(
    {
      ...project,
      zooms: [{ tStart: 1000, tEnd: 2000, cx: 0.4, cy: 0.5, level: 2 }],
    },
    settings,
    opts,
    0,
    2000
  );
  const c = segmentContentHash(project, settings, opts, 3000, 5000);
  assert.notEqual(a, b);
  // Later tile unaffected by early zoom → different fingerprint window, may differ;
  // same project+settings for untouched late tile stays stable across calls:
  assert.equal(
    segmentContentHash(project, settings, opts, 3000, 5000),
    c
  );
});

test('buildIvfHeader + buildIvfFrame round-trip', () => {
  const header = buildIvfHeader({
    fourcc: 'VP90', width: 64, height: 48, timebaseNum: 1, timebaseDen: 1000, frameCount: 2,
  });
  const f0 = buildIvfFrame(new Uint8Array([0x00, 0x01]), 0);
  const f1 = buildIvfFrame(new Uint8Array([0x01, 0x02, 0x03]), 33);
  const bytes = new Uint8Array(header.length + f0.length + f1.length);
  bytes.set(header, 0);
  bytes.set(f0, header.length);
  bytes.set(f1, header.length + f0.length);
  const h = parseIvfHeader(bytes);
  assert.equal(h.fourcc, 'VP90');
  assert.equal(h.width, 64);
  assert.equal(h.height, 48);
  assert.equal(h.frameCount, 2);
  const { frames } = indexIvf(bytes);
  assert.equal(frames.length, 2);
  assert.equal(frames[1].timestamp, 33);
});

test('diagnostics report includes required fields', () => {
  const d = finalizeDiagnostics(
    emptyDiagnostics({
      engine: 'FAST_WEBCODECS',
      exportMode: 'quality',
      webCodecsActive: true,
      hardwareDecoder: true,
      hardwareEncoder: true,
      demuxMs: 40,
      probeMs: 15,
      mainDecodeMs: 100,
      cameraDecodeMs: 20,
      backgroundSeekMs: 10,
      compositionMs: 80,
      videoFrameCreateMs: 20,
      encodeQueueWaitMs: 30,
      encodeSubmitMs: 50,
      encodedChunkFlushMs: 15,
      ipcBackpressureMs: 10,
      encoderFlushMs: 5,
      mp4FinalizeMs: 12,
      audioPrepareMs: 3,
      audioMuxMs: 5,
      finalFileWriteMs: 8,
    }),
    600,
    1000,
    60
  );
  assert.equal(d.effectiveFps, 600);
  assert.equal(d.targetFps, 60);
  assert.equal(d.realtimeFactor, 10);
  assert.equal(d.decodeMs, 130);
  assert.ok(isFastEngine(d.engine));
  assert.ok(d.timingSummary.includes('ms'));
  assert.ok(d.bottleneckRanking.length > 0);
  assert.equal(d.bottleneckRanking[0].key, 'mainDecodeMs');
  const report = formatDiagnosticsReport(d);
  assert.match(report, /ARC MOTION EXPORT REPORT/);
  assert.match(report, /Total export time:/);
  assert.match(report, /Export mode: quality/);
  assert.match(report, /Actual export engine: FAST_WEBCODECS/);
  assert.match(report, /Realtime factor:/);
  assert.match(report, /Stage breakdown/);
  assert.match(report, /mainDecodeMs/);
  assert.match(report, /videoFrameCreateMs/);
  assert.match(report, /encodeQueueWaitMs/);
  assert.match(report, /Bottleneck ranking/);
  assert.match(report, /Still tied to 16× playback: false/);
  assert.match(report, /FAST PATH/);
});

test('formatTimingSummary lists top stages', async () => {
  const { formatTimingSummary, stageBreakdown } = await import('../src/js/engine/exportdiag.js');
  const d = finalizeDiagnostics(
    emptyDiagnostics({
      engine: 'FAST_WEBCODECS',
      mainDecodeMs: 400,
      compositionMs: 200,
      encodeSubmitMs: 100,
      mp4FinalizeMs: 50,
    }),
    100,
    1000,
    60
  );
  const stages = stageBreakdown(d);
  assert.ok(stages.some((s) => s.key === 'mainDecodeMs' && s.pct === 40));
  assert.match(formatTimingSummary(d), /mainDecodeMs 400ms/);
});

test('deviceFingerprint is stable string', async () => {
  const { deviceFingerprint, paintStressFrame } = await import('../src/js/engine/deviceprofile.js');
  const fp = deviceFingerprint({
    navigator: { platform: 'Win32', userAgent: 'test', hardwareConcurrency: 8 },
  });
  assert.ok(fp.includes('Win32'));
  // paintStressFrame should not throw on a mock ctx
  const calls = [];
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    font: '',
    fillRect: (...a) => calls.push(['fillRect', a]),
    fillText: (...a) => calls.push(['fillText', a]),
    beginPath: () => {},
    arc: () => {},
    fill: () => {},
    stroke: () => {},
    save: () => {},
    restore: () => {},
    translate: () => {},
    scale: () => {},
    moveTo: () => {},
    lineTo: () => {},
  };
  paintStressFrame(ctx, 320, 180, 3, 12);
  assert.ok(calls.some((c) => c[0] === 'fillText'));
});

test('getOrBuildDeviceExportProfile never blocks — software default without cache', async () => {
  const store = {};
  const env = {
    navigator: { platform: 'Win32', userAgent: 'test-agent', hardwareConcurrency: 4 },
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
  };
  const {
    getOrBuildDeviceExportProfile,
    getCachedDeviceExportProfile,
    QUALIFY_TIMEOUT_MS,
  } = await import('../src/js/engine/deviceprofile.js');
  assert.equal(QUALIFY_TIMEOUT_MS, 2000);
  const t0 = Date.now();
  const profile = await getOrBuildDeviceExportProfile({ env });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 500, `export profile must be instant, took ${elapsed}ms`);
  assert.equal(profile.highAllowsHardware, false);
  assert.match(profile.reason || '', /software/i);
  // Second call hits cache
  const cached = getCachedDeviceExportProfile({ env });
  assert.ok(cached);
  assert.equal(cached.highAllowsHardware, false);
  assert.equal(cached.fromCache, true);
});

test('legacy v1 highAllowsHardware=true cache is honored', async () => {
  const store = {};
  const env = {
    navigator: { platform: 'Win32', userAgent: 'legacy-ua', hardwareConcurrency: 8 },
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
  };
  const { deviceFingerprint, getCachedDeviceExportProfile } =
    await import('../src/js/engine/deviceprofile.js');
  const fp = deviceFingerprint(env);
  store['arcmotion.deviceExportProfile.v1'] = JSON.stringify({
    [fp]: {
      version: 1,
      highAllowsHardware: true,
      reason: 'legacy stress pass',
    },
  });
  const hit = getCachedDeviceExportProfile({ env });
  assert.ok(hit);
  assert.equal(hit.highAllowsHardware, true);
  assert.equal(hit.fromCache, true);
});

test('qualifyHardwareEncoder times out instead of hanging', async () => {
  const { qualifyHardwareEncoder, QUALIFY_TIMEOUT_MS } =
    await import('../src/js/engine/deviceprofile.js');
  // No VideoEncoder in node — should fail fast with software fallback, not hang.
  const t0 = Date.now();
  const result = await qualifyHardwareEncoder({
    timeoutMs: 100,
    env: { document: null, navigator: {} },
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < QUALIFY_TIMEOUT_MS + 500, `took ${elapsed}ms`);
  assert.equal(result.highAllowsHardware, false);
  assert.ok(result.reason);
});

test('export timing: 60fps×5s yields 300 monotonic PTS', async () => {
  const { frameCountFor, frameTimestampUs, assertTimestampsMonotonic } =
    await import('../src/js/engine/exportmath.js');
  const n = frameCountFor(5000, 60);
  assert.equal(n, 300);
  const ts = Array.from({ length: n }, (_, i) => frameTimestampUs(i, 60));
  assert.equal(assertTimestampsMonotonic(ts).ok, true);
  assert.equal(ts[60], 1_000_000);
});
