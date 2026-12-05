// Unit + integration tests for the export fixes and creator innovations:
//   - VFR decoder reset-storm regression test (SequentialSourceDecoder)
//   - Export math: Main profile AVC, IDR cooldown, atempo chains, audio graphs, batch aspects, GIF dims
//   - Per-segment speed ramps (segments.js)
//   - Undo / Redo history stack + coalescing (history.js)
//   - Privacy Redaction / Blur Boxes (redactions.js)
//   - Keystroke & Shortcut HUD (keystrokes.js)
//   - Smart 9:16 vertical framing (compositor.js)
//   - Real ffmpeg-static 2-pass GIF & Animated WebP encodes

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

import {
  avcMainCodecCandidates,
  clampBitrateToAvcLevel,
  minIdrGapFrames,
  atempoChain,
  buildAudioFilterGraph,
  resolveDimsForAspect,
  gifDimensions,
} from '../src/js/engine/exportmath.js';
import {
  segmentSpeed,
  segmentEditDurationMs,
  setSegmentSpeed,
  totalKeptMs,
  sourceToEditMs,
  editToSourceMs,
  segmentAtEditMs,
  splitSegmentsAt,
} from '../src/js/engine/segments.js';
import {
  createHistoryStack,
  snapshotProject,
  applySnapshot,
} from '../src/js/engine/history.js';
import {
  createRedaction,
  clampRedactionRect,
  activeRedactionsAt,
  normalizeRedactions,
} from '../src/js/engine/redactions.js';
import {
  uiohookKeyLabel,
  formatKeyCombo,
  isShortcutEvent,
  activeKeystrokesAt,
  drawKeystrokeHud,
} from '../src/js/engine/keystrokes.js';
import { SequentialSourceDecoder } from '../src/js/engine/exportdecode.js';

// ------------------------- 1. VFR Decoder Regression -------------------------

test('REGRESSION: SequentialSourceDecoder does NOT reset on VFR static pauses or 30→60fps upsampling', async () => {
  const prevVD = globalThis.VideoDecoder;
  const prevEVC = globalThis.EncodedVideoChunk;

  class MockEncodedVideoChunk {
    constructor(init) {
      this.type = init.type;
      this.timestamp = init.timestamp;
      this.data = init.data;
    }
  }

  class MockVideoFrame {
    constructor(ts) {
      this.timestamp = ts;
      this.closed = false;
      this.displayWidth = 64;
      this.displayHeight = 36;
    }
    clone() { return new MockVideoFrame(this.timestamp); }
    close() { this.closed = true; }
  }

  let decodeCalls = 0;
  class MockVideoDecoder {
    constructor({ output }) {
      this._output = output;
      this.decodeQueueSize = 0;
    }
    configure() {}
    decode(chunk) {
      decodeCalls += 1;
      // Emit synchronously on next microtask like Chromium WebCodecs.
      this.decodeQueueSize += 1;
      queueMicrotask(() => {
        this.decodeQueueSize = Math.max(0, this.decodeQueueSize - 1);
        this._output(new MockVideoFrame(chunk.timestamp));
      });
    }
    close() {}
  }

  globalThis.VideoDecoder = MockVideoDecoder;
  globalThis.EncodedVideoChunk = MockEncodedVideoChunk;

  try {
    // VFR recording: frames at 0ms, 33ms, then a 2-second static desktop pause, then 2033ms.
    const packets = [
      { timestampMs: 0, timestampUs: 0, keyframe: true, data: new Uint8Array([0]) },
      { timestampMs: 33, timestampUs: 33_000, keyframe: false, data: new Uint8Array([1]) },
      { timestampMs: 2033, timestampUs: 2_033_000, keyframe: false, data: new Uint8Array([1]) },
      { timestampMs: 2066, timestampUs: 2_066_000, keyframe: false, data: new Uint8Array([1]) },
    ];
    const dec = new SequentialSourceDecoder(
      packets,
      { width: 64, height: 36, fourcc: 'VP90' },
      { config: { codec: 'vp09.00.10.08' }, hardwareAcceleration: 'prefer-hardware' }
    );
    dec._open();

    // Sample 125 frames at 60fps across the 2-second VFR static gap!
    for (let n = 0; n < 125; n++) {
      const tMs = (n / 60) * 1000;
      const frame = await dec.frameAt(tMs);
      assert.ok(frame);
      frame.close();
    }
    assert.equal(dec._resetCount, 0, 'must never reset decoder during forward VFR playback');
    assert.ok(decodeCalls <= packets.length + 1, `expected <= ${packets.length + 1} decodes, got ${decodeCalls}`);
    dec.close();
  } finally {
    globalThis.VideoDecoder = prevVD;
    globalThis.EncodedVideoChunk = prevEVC;
  }
});

// ------------------------- 2. Export Math Upgrades ---------------------------

test('avcMainCodecCandidates + clampBitrateToAvcLevel support Main profile', () => {
  const main = avcMainCodecCandidates(3840, 2160, 60);
  assert.equal(main[0], 'avc1.4D4034');
  assert.equal(clampBitrateToAvcLevel(500_000_000, 'avc1.4D4034'), 300_000_000);
});

test('minIdrGapFrames enforces cooldown between zoom IDRs', () => {
  assert.equal(minIdrGapFrames(60, 'quality'), 30);
  assert.equal(minIdrGapFrames(60, 'fast'), 45);
  assert.ok(minIdrGapFrames(15, 'quality') >= 8);
});

test('atempoChain decomposes arbitrary speeds into valid [0.5, 2.0] ffmpeg stages', () => {
  assert.deepEqual(atempoChain(1), []);
  assert.deepEqual(atempoChain(1.5), ['atempo=1.5']);
  assert.deepEqual(atempoChain(2), ['atempo=2']);
  assert.deepEqual(atempoChain(4), ['atempo=2', 'atempo=2']);
  assert.deepEqual(atempoChain(8), ['atempo=2', 'atempo=2', 'atempo=2']);
  assert.deepEqual(atempoChain(0.5), ['atempo=0.5']);
  assert.deepEqual(atempoChain(0.25), ['atempo=0.5', 'atempo=0.5']);
});

test('buildAudioFilterGraph handles multi-segment cuts, speed ramps, and auto-mute', () => {
  const g = buildAudioFilterGraph(
    [
      { inMs: 0, outMs: 2000 },
      { inMs: 3000, outMs: 7000, speed: 4 },
      { inMs: 8000, outMs: 10000, muteAudio: true },
    ],
    { muteFastSegments: false }
  );
  assert.equal(g.mapLabel, '[aout]');
  assert.ok(Math.abs(g.totalDurationSec - (2 + 1 + 2)) < 1e-6);
  assert.match(g.filterComplex, /atempo=2,atempo=2/);
  assert.match(g.filterComplex, /volume=0/);
  assert.match(g.filterComplex, /concat=n=3:v=0:a=1\[aout\]/);

  const mutedFast = buildAudioFilterGraph([{ inMs: 0, outMs: 4000, speed: 2 }], { muteFastSegments: true });
  assert.equal(mutedFast.mapLabel, '[a0]');
  assert.match(mutedFast.filterComplex, /volume=0/);
});

test('resolveDimsForAspect + gifDimensions produce exact even dimensions', () => {
  const proj = { videoW: 1920, videoH: 1080, settings: { aspect: 'auto' } };
  assert.deepEqual(resolveDimsForAspect(proj, '1080', '16:9'), { w: 1920, h: 1080 });
  assert.deepEqual(resolveDimsForAspect(proj, '1080', '9:16'), { w: 1080, h: 1920 });
  assert.deepEqual(resolveDimsForAspect(proj, '2160', '9:16'), { w: 2160, h: 3840 });

  assert.deepEqual(gifDimensions(1920, 1080, 720), { w: 1280, h: 720 });
  assert.deepEqual(gifDimensions(1080, 1920, 720), { w: 720, h: 1280 });
  assert.deepEqual(gifDimensions(640, 360, 720), { w: 640, h: 360 });
});

// ------------------------- 3. Per-Segment Speed Ramps ------------------------

test('per-segment speed ramps: duration, edit↔source inverse, and split inheritance', () => {
  const segs = [
    { inMs: 0, outMs: 2000 },             // 2000ms @ 1× = 2000ms edit
    { inMs: 2000, outMs: 6000, speed: 4 }, // 4000ms @ 4× = 1000ms edit
    { inMs: 8000, outMs: 10000, speed: 0.5 }, // 2000ms @ 0.5× = 4000ms edit
  ];
  assert.equal(totalKeptMs(segs), 7000);
  assert.equal(segmentEditDurationMs(segs[1]), 1000);
  assert.equal(editToSourceMs(segs, 2500), 4000);
  assert.equal(sourceToEditMs(segs, 4000), 2500);
  assert.equal(segmentAtEditMs(segs, 2500).speed, 4);

  for (const src of [500, 2200, 5800, 8500, 9900]) {
    const ed = sourceToEditMs(segs, src);
    assert.ok(Math.abs(editToSourceMs(segs, ed) - src) < 1e-6, `inverse failed at ${src}`);
  }

  // Split inherits speed, and setting speed back to 1 cleans the property
  assert.equal(splitSegmentsAt(segs, 4000), true);
  assert.equal(segmentSpeed(segs[1]), 4);
  assert.equal(segmentSpeed(segs[2]), 4);
  setSegmentSpeed(segs, 1, 1);
  assert.equal('speed' in segs[1], false);
});

// ------------------------- 4. Undo / Redo History ----------------------------

test('createHistoryStack supports undo/redo, slider coalescing, and bounded depth', () => {
  const h = createHistoryStack(3);
  assert.equal(h.canUndo(), false);
  assert.equal(h.canRedo(), false);

  h.push({ padding: 72 }, 'Adjust padding', { coalesceKey: 'pad', now: 1000 });
  // Coalesces within window — keeps original 72 as the undo target!
  h.push({ padding: 80 }, 'Adjust padding', { coalesceKey: 'pad', now: 1200 });
  assert.equal(h.undoCount(), 1);

  h.push({ padding: 90 }, 'Split clip', { now: 2000 });
  assert.equal(h.undoCount(), 2);

  const u1 = h.undo({ padding: 100 });
  assert.equal(u1.snap.padding, 90);
  assert.equal(u1.label, 'Split clip');
  assert.equal(h.canRedo(), true);

  const u2 = h.undo(u1.snap);
  assert.equal(u2.snap.padding, 72);

  const r1 = h.redo(u2.snap);
  assert.equal(r1.snap.padding, 90);

  // New push clears redo stack
  h.push({ padding: 90 }, 'New edit', { now: 3000 });
  assert.equal(h.canRedo(), false);
});

test('snapshotProject + applySnapshot preserves non-serializable media refs', () => {
  const fakeImg = { complete: true, naturalWidth: 100 };
  const proj = {
    segments: [{ inMs: 0, outMs: 5000, speed: 2 }],
    zooms: [{ tStart: 100, tEnd: 500, cx: 0.5, cy: 0.5, level: 2 }],
    redactions: [createRedaction(0, 1000)],
    keys: [{ t: 500, label: 'Ctrl+K', manual: true }],
    settings: { padding: 72, bgImage: fakeImg, bgVideo: null },
  };
  const snap = snapshotProject(proj, { selectedBlurIdx: 0 });
  proj.settings.padding = 10;
  proj.redactions = [];
  applySnapshot(proj, snap);
  assert.equal(proj.settings.padding, 72);
  assert.equal(proj.settings.bgImage, fakeImg);
  assert.equal(proj.redactions.length, 1);
  assert.equal(proj.segments[0].speed, 2);
});

// ------------------------- 5. Privacy Redactions -----------------------------

test('redactions clamp bounds and filter deterministically by timestamp', () => {
  const r = createRedaction(1000, 3000, { x: 0.95, y: -0.2, w: 0.3, h: 0.1, style: 'pixelate', strength: 80 });
  assert.ok(r.x + r.w <= 1.0001);
  assert.ok(r.y >= 0);
  assert.equal(r.style, 'pixelate');
  assert.equal(activeRedactionsAt([r], 999).length, 0);
  assert.equal(activeRedactionsAt([r], 1500).length, 1);
  assert.equal(activeRedactionsAt([r], 3001).length, 0);

  const clamped = clampRedactionRect({ x: -1, y: 2, w: 0.001, h: 2 });
  assert.ok(clamped.w >= 0.03 && clamped.h <= 1 && clamped.x >= 0 && clamped.y >= 0);

  const norm = normalizeRedactions([{ tStart: 0, tEnd: 99999 }], 5000);
  assert.equal(norm[0].tEnd, 5000);
});

// ------------------------- 6. Keystroke & Shortcut HUD -----------------------

test('keystrokes: keycode mapping, privacy shortcut filter, fade timing, and draw', () => {
  assert.equal(uiohookKeyLabel(37), 'K');
  assert.equal(uiohookKeyLabel(29), ''); // bare modifier ignored

  assert.deepEqual(
    formatKeyCombo({ ctrlKey: true, shiftKey: true, keycode: 25 }, 'win32'),
    ['Ctrl', 'Shift', 'P']
  );
  assert.deepEqual(
    formatKeyCombo({ metaKey: true, keycode: 37 }, 'darwin'),
    ['⌘', 'K']
  );
  assert.deepEqual(formatKeyCombo({ label: 'Ctrl + K' }), ['Ctrl', 'K']);

  // Privacy: plain letter typing is hidden in shortcuts mode, shown in all mode
  const keys = [
    { t: 1000, keycode: 30 }, // bare 'A'
    { t: 1100, ctrlKey: true, keycode: 37 }, // Ctrl+K
    { t: 1150, ctrlKey: true, keycode: 37 }, // held repeat within 180ms → deduped
  ];
  assert.equal(isShortcutEvent(keys[0]), false);
  assert.equal(isShortcutEvent(keys[1]), true);

  const shortcutsOnly = activeKeystrokesAt(keys, 1500, { mode: 'shortcuts' });
  assert.equal(shortcutsOnly.length, 1);
  assert.deepEqual(shortcutsOnly[0].caps, ['Ctrl', 'K']);
  assert.equal(shortcutsOnly[0].alpha, 1);

  const allKeys = activeKeystrokesAt(keys, 1500, { mode: 'all' });
  assert.equal(allKeys.length, 2);

  // Verify drawKeystrokeHud executes cleanly on a mock Canvas 2D context
  const texts = [];
  const mockCtx = {
    font: '', textBaseline: '', textAlign: '', fillStyle: '', strokeStyle: '',
    lineWidth: 0, globalAlpha: 1, shadowColor: '', shadowBlur: 0, shadowOffsetY: 0,
    save() {}, restore() {}, beginPath() {}, moveTo() {}, arcTo() {}, closePath() {},
    fill() {}, stroke() {},
    measureText: (s) => ({ width: s.length * 10 }),
    fillText: (s) => texts.push(s),
  };
  drawKeystrokeHud(
    mockCtx,
    { keys },
    1500,
    { keystrokeEnabled: true, keystrokeMode: 'shortcuts', keystrokePos: 'bc', keystrokeScale: 1, outputW: 1920, outputH: 1080 }
  );
  assert.deepEqual(texts, ['Ctrl', 'K']);
});

// ------------------------- 7. Smart 9:16 Vertical Framing --------------------

test('compositor verticalFocusCrop + layoutRect smart 9:16 portrait tracking', async () => {
  if (typeof globalThis.Path2D === 'undefined') {
    globalThis.Path2D = class Path2D {
      moveTo() {} lineTo() {} bezierCurveTo() {} quadraticCurveTo() {}
      arc() {} closePath() {} rect() {}
    };
  }
  const { verticalFocusCrop, layoutRect } = await import('../src/js/engine/compositor.js');
  const full = { sx: 0, sy: 0, sw: 1920, sh: 1080 };
  const leftCrop = verticalFocusCrop(full, 900, 1200, 0.05);
  const rightCrop = verticalFocusCrop(full, 900, 1200, 0.95);
  assert.equal(leftCrop.sx, 0);
  assert.equal(rightCrop.sx + rightCrop.sw, 1920);
  assert.ok(leftCrop.sw < 1920);

  const proj = { videoW: 1920, videoH: 1080 };
  const tracked = layoutRect(proj, { outputW: 1080, outputH: 1920, padding: 60, verticalTrack: true });
  const letterboxed = layoutRect(proj, { outputW: 1080, outputH: 1920, padding: 60, verticalTrack: false });
  assert.equal(tracked.verticalCrop, true);
  assert.equal(letterboxed.verticalCrop, false);
  assert.ok(tracked.h > letterboxed.h * 1.8, 'vertical tracking card should be much taller than letterboxed strip');
});

// ------------------------- 8. Real ffmpeg GIF & WebP Encode ------------------

const require = createRequire(import.meta.url);
const ffmpegPath = require('ffmpeg-static');

function encodeRawFrames(args, frames) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => resolve({ code, stderr }));
    for (const buf of frames) proc.stdin.write(buf);
    proc.stdin.end();
  });
}

function makeSyntheticFrames(w, h, count) {
  const frames = [];
  for (let i = 0; i < count; i++) {
    const buf = Buffer.alloc(w * h * 4);
    for (let p = 0; p < w * h; p++) {
      buf[p * 4] = (i * 40 + (p % w)) & 255;
      buf[p * 4 + 1] = 100;
      buf[p * 4 + 2] = 220;
      buf[p * 4 + 3] = 255;
    }
    frames.push(buf);
  }
  return frames;
}

test('ffmpeg-static 2-pass palettegen GIF encode produces valid GIF89a', async () => {
  const outPath = path.join(os.tmpdir(), `arcmotion-test-${Date.now()}.gif`);
  const frames = makeSyntheticFrames(64, 48, 6);
  try {
    const res = await encodeRawFrames([
      '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', '64x48', '-r', '15', '-i', '-',
      '-an',
      '-filter_complex',
      'split[s0][s1];[s0]palettegen=stats_mode=diff:max_colors=256[p];[s1][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle',
      '-loop', '0',
      outPath,
    ], frames);
    assert.equal(res.code, 0, res.stderr.slice(-500));
    const bytes = fs.readFileSync(outPath);
    assert.ok(bytes.length > 100);
    assert.equal(bytes.slice(0, 6).toString('ascii'), 'GIF89a');
  } finally {
    try { fs.unlinkSync(outPath); } catch (_) {}
  }
});

test('ffmpeg-static Animated WebP encode produces valid RIFF/WEBP', async () => {
  const outPath = path.join(os.tmpdir(), `arcmotion-test-${Date.now()}.webp`);
  const frames = makeSyntheticFrames(64, 48, 6);
  try {
    const res = await encodeRawFrames([
      '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', '64x48', '-r', '15', '-i', '-',
      '-an',
      '-c:v', 'libwebp', '-lossless', '0', '-compression_level', '4', '-q:v', '82', '-loop', '0',
      outPath,
    ], frames);
    assert.equal(res.code, 0, res.stderr.slice(-500));
    const bytes = fs.readFileSync(outPath);
    assert.ok(bytes.length > 100);
    assert.equal(bytes.slice(0, 4).toString('ascii'), 'RIFF');
    assert.equal(bytes.slice(8, 12).toString('ascii'), 'WEBP');
  } finally {
    try { fs.unlinkSync(outPath); } catch (_) {}
  }
});
