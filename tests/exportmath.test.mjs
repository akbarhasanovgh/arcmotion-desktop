// Unit tests for the pure export/preview math (node --test tests/).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  baseDims,
  resolveDims,
  exportBitrate,
  exportGopFrames,
  autoPreviewScale,
  effectivePreviewScale,
  detectDeviceCapability,
  frameCountFor,
  even,
  MIN_BITRATE,
  MAX_BITRATE,
  EXPORT_GOP_SECONDS,
  avcFrameSize,
  avcLevelFor,
  avcCodecString,
  avcCodecCandidates,
  clampBitrateToAvcLevel,
} from '../src/js/engine/exportmath.js';

test('even() rounds to the nearest even ≥ 2', () => {
  assert.equal(even(1), 2);
  assert.equal(even(1079), 1080);
  assert.equal(even(1081), 1082);
  assert.equal(even(0), 2);
});

test('baseDims: 16:9 source → 1920×1080 base', () => {
  const p = { videoW: 2560, videoH: 1440 };
  assert.deepEqual(baseDims(p, 'auto'), { w: 1920, h: 1080 });
  assert.deepEqual(baseDims(p, '16:9'), { w: 1920, h: 1080 });
  assert.deepEqual(baseDims(p, '9:16'), { w: 1080, h: 1920 });
  assert.deepEqual(baseDims(p, '1:1'), { w: 1080, h: 1080 });
});

test('baseDims honors the crop aspect for area recordings', () => {
  const p = { videoW: 3840, videoH: 2160, crop: { x: 0, y: 0, w: 0.5, h: 1 } };
  const d = baseDims(p, null);
  // cropped region is 1920×2160 → portrait
  assert.equal(d.w, 1080);
  assert.equal(d.h, even(1080 * (2160 / 1920)));
});

test('resolveDims: named resolutions scale the base', () => {
  const p = { videoW: 1920, videoH: 1080, settings: { aspect: 'auto' } };
  assert.deepEqual(resolveDims(p, '720'), { w: 1280, h: 720 });
  assert.deepEqual(resolveDims(p, '1080'), { w: 1920, h: 1080 });
  assert.deepEqual(resolveDims(p, '1440'), { w: 2560, h: 1440 });
  assert.deepEqual(resolveDims(p, '2160'), { w: 3840, h: 2160 });
  assert.deepEqual(resolveDims(p, '4320'), { w: 7680, h: 4320 });
});

test('resolveDims: 4K/8K outputs are even (encoder requirement)', () => {
  const p = { videoW: 2560, videoH: 1080, settings: { aspect: 'auto' } }; // 21:9
  for (const r of ['720', '1080', '1440', '2160', '4320', 'auto']) {
    const { w, h } = resolveDims(p, r);
    assert.equal(w % 2, 0, `${r} width ${w}`);
    assert.equal(h % 2, 0, `${r} height ${h}`);
  }
});

test('resolveDims auto matches the source pixel density', () => {
  const p = { videoW: 3840, videoH: 2160, settings: { aspect: 'auto' } };
  assert.deepEqual(resolveDims(p, 'auto'), { w: 3840, h: 2160 });
  const small = { videoW: 1280, videoH: 720, settings: { aspect: 'auto' } };
  // never below 1× the 1080p base
  assert.deepEqual(resolveDims(small, 'auto'), { w: 1920, h: 1080 });
});

test('exportBitrate clamps into [MIN, MAX]', () => {
  assert.equal(exportBitrate(320, 180, 24, 'standard'), MIN_BITRATE);
  // 8K@60 max is under the ceiling; force a clamp with absurd bpp via huge fps.
  assert.equal(exportBitrate(7680, 4320, 120, 'max'), MAX_BITRATE);
  const mid = exportBitrate(1920, 1080, 60, 'high');
  assert.equal(mid, Math.round(1920 * 1080 * 60 * 0.26));
  assert.ok(mid > MIN_BITRATE && mid < MAX_BITRATE);
});

test('exportGopFrames is ~1s of frames (1.5s in fast mode)', () => {
  assert.equal(EXPORT_GOP_SECONDS, 1);
  assert.equal(exportGopFrames(60), 60);
  assert.equal(exportGopFrames(30), 30);
  assert.equal(exportGopFrames(NaN), 30);
  assert.equal(exportGopFrames(undefined), 30);
  assert.equal(exportGopFrames(60, 'quality'), 60);
  assert.equal(exportGopFrames(60, 'fast'), 90);
});

test('exportBitrate: fast mode is slightly below high but above starvation', () => {
  const hi = exportBitrate(1920, 1080, 60, 'high');
  const fast = exportBitrate(1920, 1080, 60, 'high', { mode: 'fast' });
  assert.ok(fast < hi);
  assert.ok(fast >= MIN_BITRATE);
  assert.ok(fast / hi > 0.9);
});

test('exportPipelineLimits scales with device tier', async () => {
  const { exportPipelineLimits } = await import('../src/js/engine/exportmath.js');
  const fastHi = exportPipelineLimits('fast', 'high');
  const qualityLo = exportPipelineLimits('quality', 'low');
  assert.ok(fastHi.encodeQueueLimit >= 72);
  assert.ok(fastHi.maxPendingWrites >= 8);
  assert.ok(qualityLo.encodeQueueLimit >= 32);
  assert.ok(qualityLo.encodeQueueLimit < fastHi.encodeQueueLimit);
});

test('exportBitrate: higher quality → higher bitrate (incl. 8K)', () => {
  for (const [w, h] of [[1920, 1080], [2560, 1440], [3840, 2160], [7680, 4320]]) {
    const s = exportBitrate(w, h, 60, 'standard');
    const hi = exportBitrate(w, h, 60, 'high');
    const u = exportBitrate(w, h, 60, 'ultra');
    const m = exportBitrate(w, h, 60, 'max');
    assert.ok(s <= hi, `${w}x${h} standard≤high`);
    assert.ok(hi <= u, `${w}x${h} high≤ultra`);
    assert.ok(u <= m, `${w}x${h} ultra≤max`);
  }
  // 8K tiers must not all collapse to the same ceiling.
  assert.ok(exportBitrate(7680, 4320, 60, 'high') < exportBitrate(7680, 4320, 60, 'max'));
});

test('exportBitrate: camera/zoom content boosts budget', () => {
  const base = exportBitrate(1920, 1080, 60, 'high');
  const cam = exportBitrate(1920, 1080, 60, 'high', { camera: true });
  const zoom = exportBitrate(1920, 1080, 60, 'high', { zoom: true });
  const both = exportBitrate(1920, 1080, 60, 'high', { camera: true, zoom: true });
  assert.ok(cam > base);
  assert.ok(zoom > base);
  assert.ok(both > cam && both > zoom);
  assert.equal(cam, Math.round(base * 1.15));
  assert.equal(zoom, Math.round(base * 1.10));
});

test('detectDeviceCapability tiers from cores/RAM/screen', () => {
  assert.equal(
    detectDeviceCapability({
      navigator: { hardwareConcurrency: 16, deviceMemory: 32 },
      screen: { width: 3840, height: 2160 },
      devicePixelRatio: 1,
    }),
    'high'
  );
  assert.equal(
    detectDeviceCapability({
      navigator: { hardwareConcurrency: 8, deviceMemory: 8 },
      screen: { width: 1920, height: 1080 },
      devicePixelRatio: 1,
    }),
    'medium'
  );
  assert.equal(
    detectDeviceCapability({
      navigator: { hardwareConcurrency: 2, deviceMemory: 2 },
      screen: { width: 1366, height: 768 },
      devicePixelRatio: 1,
    }),
    'low'
  );
});

test('autoPreviewScale favors full quality on strong devices', () => {
  assert.equal(autoPreviewScale(1920, 1080, 'high'), 1);
  assert.equal(autoPreviewScale(2560, 1440, 'high'), 1);
  assert.equal(autoPreviewScale(3840, 2160, 'high'), 1);
  assert.equal(autoPreviewScale(7680, 4320, 'high'), 2);

  assert.equal(autoPreviewScale(1920, 1080, 'medium'), 1);
  assert.equal(autoPreviewScale(3840, 2160, 'medium'), 2);
  assert.equal(autoPreviewScale(7680, 4320, 'medium'), 4);

  assert.equal(autoPreviewScale(1920, 1080, 'low'), 1);
  assert.equal(autoPreviewScale(2560, 1440, 'low'), 2);
  assert.equal(autoPreviewScale(3840, 2160, 'low'), 2);
  assert.equal(autoPreviewScale(7680, 4320, 'low'), 4);
});

test('effectivePreviewScale validates explicit divisors', () => {
  assert.equal(effectivePreviewScale(1, 3840, 2160), 1);
  assert.equal(effectivePreviewScale(32, 1920, 1080), 32);
  assert.equal(effectivePreviewScale(7, 1920, 1080), 1); // invalid → full
  // 'auto' uses live device detection — pin tier via autoPreviewScale directly
  assert.equal(autoPreviewScale(3840, 2160, 'high'), 1);
});

test('frameCountFor', () => {
  assert.equal(frameCountFor(1000, 60), 60);
  assert.equal(frameCountFor(500, 30), 15);
  assert.equal(frameCountFor(1, 24), 1); // never 0
});

test('avcLevelFor: 1440p60 needs Level 5.1 (not 5.0)', () => {
  // 2560×1440 = 14400 MBs; ×60 = 864000 > Level 5.0 MaxMBPS 589824
  assert.equal(avcFrameSize(2560, 1440), 14400);
  assert.equal(avcLevelFor(2560, 1440, 60).id, 'avc1.640033');
  assert.equal(avcCodecString(2560, 1440, 60), 'avc1.640033');
  // 30 fps still fits Level 5.0
  assert.equal(avcLevelFor(2560, 1440, 30).id, 'avc1.640032');
});

test('avcLevelFor: 1080p60 stays on Level 4.2; 4K60 on 5.2', () => {
  assert.equal(avcLevelFor(1920, 1080, 60).id, 'avc1.64002A');
  assert.equal(avcLevelFor(1280, 720, 60).id, 'avc1.640028');
  assert.equal(avcLevelFor(3840, 2160, 60).id, 'avc1.640034');
  assert.equal(avcLevelFor(3840, 2160, 30).id, 'avc1.640033');
  assert.equal(avcLevelFor(7680, 4320, 60).id, 'avc1.64003C');
});

test('avcCodecCandidates includes required level and higher', () => {
  const c = avcCodecCandidates(2560, 1440, 60);
  assert.equal(c[0], 'avc1.640033');
  assert.ok(c.includes('avc1.640034'));
  assert.ok(c.includes('avc1.64003C'));
  assert.ok(!c.includes('avc1.640032')); // too low for 1440p60
});

test('clampBitrateToAvcLevel respects High MaxBR', () => {
  assert.equal(clampBitrateToAvcLevel(100_000_000, 'avc1.64002A'), 62_500_000);
  assert.ok(clampBitrateToAvcLevel(50_000_000, 'avc1.640033') === 50_000_000);
});
