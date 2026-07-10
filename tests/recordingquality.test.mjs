// Unit tests for recording-quality pure helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evenDimension,
  scaledDimensions,
  recordingBitrate,
  mbpsFor,
  bppForMbps,
  normalizeConfig,
  resolvePresetSettings,
  fallbackPreset,
  DEFAULT_PRESET,
  PRESET_DEFAULTS,
  RECORDING_MIN_BITRATE,
  RECORDING_MAX_BITRATE,
} from '../src/js/engine/recordingquality.js';

test('evenDimension rounds to even positive integers', () => {
  assert.equal(evenDimension(1921), 1922);
  assert.equal(evenDimension(1920), 1920);
  assert.equal(evenDimension(1), 2);
  assert.equal(evenDimension(0), 2);
});

test('scaledDimensions applies scale and keeps even dims', () => {
  const d = scaledDimensions(1920, 1080, 0.75);
  assert.equal(d.width % 2, 0);
  assert.equal(d.height % 2, 0);
  assert.equal(d.width, 1440);
  assert.equal(d.height, 810);
});

test('scaledDimensions at 0.5× halves physical pixels', () => {
  const d = scaledDimensions(2560, 1440, 0.5);
  assert.equal(d.width, 1280);
  assert.equal(d.height, 720);
});

test('recordingBitrate clamps into [4, 200] Mbps', () => {
  assert.equal(recordingBitrate(640, 360, 30, { bpp: 0.08 }), RECORDING_MIN_BITRATE);
  assert.equal(recordingBitrate(7680, 4320, 60, { bpp: 0.24 }), RECORDING_MAX_BITRATE);
  const mid = recordingBitrate(2560, 1440, 60, { bpp: 0.12 });
  assert.equal(mid, Math.round(2560 * 1440 * 60 * 0.12));
  assert.ok(mid > RECORDING_MIN_BITRATE && mid < RECORDING_MAX_BITRATE);
});

test('recordingBitrate honors explicit Mbps', () => {
  assert.equal(recordingBitrate(1920, 1080, 30, { bitrateMbps: 25 }), 25_000_000);
  assert.equal(recordingBitrate(1920, 1080, 30, { bitrateMbps: 2 }), RECORDING_MIN_BITRATE);
  assert.equal(recordingBitrate(1920, 1080, 30, { bitrateMbps: 500 }), RECORDING_MAX_BITRATE);
});

test('mbpsFor and bppForMbps are inverses at a fixed size', () => {
  const bpp = 0.12;
  const mbps = mbpsFor(1920, 1080, 30, bpp);
  const back = bppForMbps(1920, 1080, 30, mbps);
  assert.ok(Math.abs(back - bpp) < 0.001);
});

test('default preset is Balanced (not Maximum)', () => {
  assert.equal(DEFAULT_PRESET, 'balanced');
  const cfg = normalizeConfig(null);
  assert.equal(cfg.preset, 'balanced');
});

test('resolvePresetSettings maps presets to capture params', () => {
  const perf = resolvePresetSettings({ preset: 'performance' });
  assert.equal(perf.codec, 'vp8');
  assert.equal(perf.fps, 30);
  assert.equal(perf.scale, 0.75);
  assert.equal(perf.bpp, PRESET_DEFAULTS.performance.bpp);

  const max = resolvePresetSettings({ preset: 'maximum' });
  assert.equal(max.codec, 'vp9');
  assert.equal(max.fps, 60);
  assert.equal(max.bpp, 0.24);
});

test('resolvePresetSettings custom uses Mbps slider', () => {
  const c = resolvePresetSettings({
    preset: 'custom',
    codec: 'vp8',
    fps: 24,
    scale: 0.5,
    bitrateMbps: 18,
  });
  assert.equal(c.codec, 'vp8');
  assert.equal(c.fps, 24);
  assert.equal(c.scale, 0.5);
  assert.equal(c.bitrateMbps, 18);
});

test('fallbackPreset steps down tiers', () => {
  assert.equal(fallbackPreset('maximum'), 'high');
  assert.equal(fallbackPreset('high'), 'balanced');
  assert.equal(fallbackPreset('balanced'), 'performance');
  assert.equal(fallbackPreset('performance'), null);
  assert.equal(fallbackPreset('custom'), null);
});
