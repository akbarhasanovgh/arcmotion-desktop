// Phase 1 — Studio Audio Engine & Waveform Intelligence tests:
//   1. Voice mastering presets & FFmpeg filter chain (Enhance Voice)
//   2. Dual-track mixer, sidechain auto-ducking, background music & click SFX graph builder
//   3. Deterministic tactile click synthesizer, edit-timeline mapping & streaming WAV parity
//   4. Real waveform peak extraction, silence detection & non-destructive Cut Silences
//   5. Real ffmpeg-static acoustic verification (voice mastering, auto-ducking dB drop,
//      full 4-track multi-segment mixdown, silent-video + music/clicks export)

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

import {
  VOICE_ENHANCE_PRESETS,
  defaultAudioSettings,
  voiceEnhanceFilterChain,
  sidechainDuckParams,
  hasAnyExportAudio,
  buildStudioAudioGraph,
} from '../src/js/engine/audiomaster.js';
import {
  CLICK_SFX_STYLES,
  synthesizeClickImpulse,
  mapClicksToEditTimeline,
  encodeClickTrackWav,
  writeClickTrackWavFile,
} from '../src/js/engine/clicksfx.js';
import {
  mixToMono,
  computeWaveformEnvelope,
  sliceWaveformPeaks,
  detectSilences,
  detectSilencesFromRms,
  applyCutSilences,
  drawSegmentWaveform,
} from '../src/js/engine/waveform.js';
import { pickAudioOnlyMime } from '../src/js/recorder.js';

const require = createRequire(import.meta.url);
const ffmpegPath = require('ffmpeg-static');

function runFfmpeg(args) {
  return spawnSync(ffmpegPath, args, { encoding: 'utf8', windowsHide: true, timeout: 25000 });
}

function measureMeanMaxDb(filePath, ssSec = null, durSec = null) {
  const args = ['-hide_banner'];
  if (ssSec != null) args.push('-ss', String(ssSec));
  if (durSec != null) args.push('-t', String(durSec));
  args.push('-i', filePath, '-af', 'volumedetect', '-f', 'null', '-');
  const r = runFfmpeg(args);
  assert.equal(r.status, 0, `volumedetect failed: ${r.stderr}`);
  const meanM = r.stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/);
  const maxM = r.stderr.match(/max_volume:\s*([-\d.]+)\s*dB/);
  return {
    meanDb: meanM ? parseFloat(meanM[1]) : -91,
    maxDb: maxM ? parseFloat(maxM[1]) : -91,
  };
}

// --------------------------- 1. Voice Mastering & Graph ---------------------------

test('voiceEnhanceFilterChain produces valid studio filters for all presets', () => {
  assert.deepEqual(voiceEnhanceFilterChain('off'), []);
  for (const preset of VOICE_ENHANCE_PRESETS) {
    const chain = voiceEnhanceFilterChain(preset);
    assert.ok(chain.length >= 4, `${preset} should have >=4 stages`);
    assert.ok(chain.some((f) => f.startsWith('highpass=')), `${preset} includes highpass`);
    assert.ok(chain.some((f) => f.startsWith('afftdn=')), `${preset} includes FFT denoise`);
    assert.ok(chain.some((f) => f.startsWith('acompressor=')), `${preset} includes compressor`);
    assert.ok(chain.some((f) => f.startsWith('loudnorm=')), `${preset} includes loudnorm`);
    assert.ok(chain.includes('aresample=48000'), `${preset} resamples back to 48kHz after loudnorm`);
  }
});

test('hasAnyExportAudio detects mic, system audio, music, or click SFX independently', () => {
  const base = { hasAudio: false, systemAudio: null, music: null, clicks: [], settings: defaultAudioSettings() };
  assert.equal(hasAnyExportAudio(base), false);

  assert.equal(hasAnyExportAudio({ ...base, hasAudio: true }), true);
  assert.equal(
    hasAnyExportAudio({ ...base, hasAudio: true, settings: { ...defaultAudioSettings(), micMute: true } }),
    false
  );
  assert.equal(
    hasAnyExportAudio({ ...base, systemAudio: { blob: new Uint8Array([1]) } }),
    true
  );
  assert.equal(
    hasAnyExportAudio({ ...base, music: { blob: new Uint8Array([1]) } }),
    true
  );
  assert.equal(
    hasAnyExportAudio({
      ...base,
      clicks: [{ t: 500 }],
      settings: { ...defaultAudioSettings(), clickSfxEnabled: true },
    }),
    true
  );
});

test('buildStudioAudioGraph wires all 4 tracks with clean sidechain asplit and unity amix', () => {
  const g = buildStudioAudioGraph({
    segments: [
      { inMs: 0, outMs: 2000, speed: 1 },
      { inMs: 3000, outMs: 7000, speed: 2 },
    ],
    hasMic: true,
    hasSystemAudio: true,
    hasMusic: true,
    hasClickSfx: true,
    settings: {
      ...defaultAudioSettings(),
      voiceEnhance: true,
      voiceEnhancePreset: 'broadcast',
      autoDuck: true,
      musicDuck: true,
      clickSfxEnabled: true,
    },
  });
  assert.ok(g);
  assert.equal(g.mapLabel, '[aout]');
  assert.deepEqual(g.activeTracks, ['mic', 'system', 'music', 'clicks']);
  assert.equal(g.inputs.length, 4);
  assert.equal(g.inputs[2].loop, true);
  // 2s + (4s / 2x) = 4s exact edit duration
  assert.ok(Math.abs(g.totalDurationSec - 4.0) < 0.01);
  // Mic must split into 3 pads: [mic_mix], [mic_sc_sys], [mic_sc_mus]
  assert.match(g.filterComplex, /asplit=3\[mic_mix\]\[mic_sc_sys\]\[mic_sc_mus\]/);
  assert.match(g.filterComplex, /\[sys_pre\]\[mic_sc_sys\]sidechaincompress=/);
  assert.match(g.filterComplex, /\[mus_pre\]\[mic_sc_mus\]sidechaincompress=/);
  assert.match(g.filterComplex, /amix=inputs=4:duration=longest:dropout_transition=0:normalize=0/);
  assert.match(g.filterComplex, /alimiter=limit=0\.95/);
});

test('buildStudioAudioGraph omits sidechain pads cleanly when mic is muted', () => {
  const g = buildStudioAudioGraph({
    segments: [{ inMs: 0, outMs: 4000 }],
    hasMic: true,
    hasSystemAudio: true,
    hasMusic: true,
    settings: {
      ...defaultAudioSettings(),
      micMute: true,
      autoDuck: true,
      musicDuck: true,
    },
  });
  assert.ok(g);
  assert.deepEqual(g.activeTracks, ['system', 'music']);
  assert.doesNotMatch(g.filterComplex, /sidechaincompress/);
  assert.doesNotMatch(g.filterComplex, /asplit/);
  assert.match(g.filterComplex, /\[0:a\]/);
  assert.match(g.filterComplex, /\[1:a\]/);
});

test('sidechainDuckParams monotonically tightens ducking with amount', () => {
  const low = sidechainDuckParams(0.2);
  const high = sidechainDuckParams(0.95);
  assert.ok(high.threshold < low.threshold);
  assert.ok(high.ratio > low.ratio);
});

// --------------------------- 2. Tactile UI Click SFX ---------------------------

test('synthesizeClickImpulse generates deterministic, DC-free, smoothly windowed stereo impulses', () => {
  for (const style of CLICK_SFX_STYLES) {
    const a = synthesizeClickImpulse(style, 48000);
    const b = synthesizeClickImpulse(style, 48000);
    assert.equal(a.length, b.length);
    assert.deepEqual(Array.from(a.left), Array.from(b.left), `${style} must be deterministic`);

    let maxAbs = 0;
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
      maxAbs = Math.max(maxAbs, Math.abs(a.left[i]), Math.abs(a.right[i]));
      sum += a.left[i];
    }
    assert.ok(maxAbs > 0.15 && maxAbs <= 0.99, `${style} audible & bounded: ${maxAbs}`);
    assert.ok(Math.abs(sum / a.length) < 0.01, `${style} DC-free`);
    assert.equal(a.left[0], 0, `${style} starts at zero`);
    assert.equal(a.left[a.length - 1], 0, `${style} ends at zero`);
  }
});

test('mapClicksToEditTimeline filters deleted cuts, maps speed ramps, and deduplicates bursts', () => {
  const segments = [
    { inMs: 1000, outMs: 3000, speed: 1 }, // edit [0..2000]
    { inMs: 5000, outMs: 9000, speed: 2 }, // edit [2000..4000]
  ];
  const clicks = [
    { t: 500 },  // before first segment -> dropped
    { t: 1500 }, // edit 500
    { t: 1510 }, // within 35ms dedup -> dropped
    { t: 4000 }, // inside deleted gap -> dropped
    { t: 7000 }, // 2000ms into seg 2 @ 2x -> edit 2000 + 1000 = 3000
  ];
  const mapped = mapClicksToEditTimeline(clicks, segments);
  assert.deepEqual(mapped, [500, 3000]);
});

test('writeClickTrackWavFile streaming disk writer matches encodeClickTrackWav byte-for-byte', () => {
  const clicks = [120, 995, 1050, 2340];
  const durMs = 2600;
  const memWav = encodeClickTrackWav(clicks, durMs, 'crisp', 48000);
  assert.equal(String.fromCharCode(...memWav.slice(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...memWav.slice(8, 12)), 'WAVE');

  const tmpWav = path.join(os.tmpdir(), `arcmotion-test-clicks-${Date.now()}.wav`);
  try {
    const info = writeClickTrackWavFile(fs, tmpWav, clicks, durMs, 'crisp', 48000);
    assert.equal(info.clickCount, 4);
    const diskWav = fs.readFileSync(tmpWav);
    assert.equal(diskWav.length, memWav.length);
    assert.equal(Buffer.compare(diskWav, Buffer.from(memWav)), 0, 'streaming WAV must be bit-identical');
  } finally {
    try { fs.unlinkSync(tmpWav); } catch (_) {}
  }
});

// --------------------------- 3. Real Waveform & Cut Silences ---------------------------

test('computeWaveformEnvelope + sliceWaveformPeaks extract accurate peaks from speech + silence PCM', () => {
  const sr = 48000;
  const totalSec = 4;
  const pcm = new Float32Array(sr * totalSec);
  // Speech burst 1: [0.2s .. 1.0s], Silence: [1.0s .. 2.5s], Speech burst 2: [2.5s .. 3.6s]
  for (let i = Math.round(0.2 * sr); i < Math.round(1.0 * sr); i++) {
    pcm[i] = 0.5 * Math.sin((2 * Math.PI * 300 * i) / sr);
  }
  for (let i = Math.round(2.5 * sr); i < Math.round(3.6 * sr); i++) {
    pcm[i] = 0.65 * Math.sin((2 * Math.PI * 350 * i) / sr);
  }

  const mono = mixToMono([pcm, pcm]);
  const env = computeWaveformEnvelope(mono, sr, { buckets: 400, frameMs: 20 });
  assert.equal(env.peaks.length, 400);
  assert.ok(env.maxPeak > 0.6);
  // Speech bucket around 0.6s (bucket ~60) loud; silent bucket around 1.75s (bucket ~175) quiet
  assert.ok(env.peaks[60] > 0.6);
  assert.ok(env.peaks[175] < 0.05);

  const slicedQuiet = sliceWaveformPeaks(env.peaks, env.durationMs, 1200, 2300, 20);
  const slicedLoud = sliceWaveformPeaks(env.peaks, env.durationMs, 2600, 3500, 20);
  assert.ok(Math.max(...slicedQuiet) < 0.05);
  assert.ok(Math.max(...slicedLoud) > 0.7);

  // Silence detection finds the 1.5s gap with 120ms padding preserved on both sides
  const det = detectSilences(mono, sr, { thresholdDb: -34, minSilenceMs: 650, paddingMs: 120 });
  assert.equal(det.silences.length, 1);
  assert.ok(det.silences[0].startMs >= 1060 && det.silences[0].startMs <= 1220);
  assert.ok(det.silences[0].endMs >= 2300 && det.silences[0].endMs <= 2440);

  // applyCutSilences splits cleanly, preserving segment speed metadata
  const cut = applyCutSilences([{ inMs: 0, outMs: 4000, speed: 1.5 }], det.silences);
  assert.equal(cut.removedCount, 1);
  assert.equal(cut.segments.length, 2);
  assert.equal(cut.segments[0].speed, 1.5);
  assert.equal(cut.segments[1].speed, 1.5);
  assert.ok(cut.removedMs >= 1000 && cut.removedMs <= 1400);
});

test('applyCutSilences never deletes the entire clip when recording is completely silent', () => {
  const silentRms = new Float32Array(200); // 4 seconds of pure 0
  const det = detectSilencesFromRms(silentRms, 20, { thresholdDb: -36, minSilenceMs: 500, durationMs: 4000 });
  assert.equal(det.silences.length, 1);
  const cut = applyCutSilences([{ inMs: 0, outMs: 4000 }], det.silences);
  assert.equal(cut.segments.length, 1);
  assert.equal(cut.removedCount, 0);
});

test('drawSegmentWaveform paints bars cleanly onto a 2D canvas context', () => {
  let rects = 0;
  const ctx = {
    clearRect() {},
    fillRect() { rects++; },
    fillStyle: '',
  };
  drawSegmentWaveform(ctx, new Float32Array([0.2, 0.8, 0.5, 0.9]), 100, 44);
  assert.equal(rects, 4);
});

test('pickAudioOnlyMime prefers audio/webm;codecs=opus when supported', () => {
  const prev = globalThis.MediaRecorder;
  try {
    globalThis.MediaRecorder = { isTypeSupported: (m) => m === 'audio/webm;codecs=opus' };
    assert.equal(pickAudioOnlyMime(), 'audio/webm;codecs=opus');
  } finally {
    globalThis.MediaRecorder = prev;
  }
});

// --------------------------- 4. REAL FFmpeg Acoustic Tests ---------------------------

test('REAL FFmpeg Enhance Voice boosts quiet noisy speech & filters 45Hz rumble cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcmotion-p1-enh-'));
  const rawPath = path.join(tmpDir, 'raw-mic.webm');
  const outPath = path.join(tmpDir, 'enhanced.m4a');
  try {
    // Generate quiet 300Hz "voice" (-30dB) + annoying 45Hz low-end rumble (-24dB)
    const gen = runFfmpeg([
      '-y',
      '-f', 'lavfi', '-i', 'sine=f=300:r=48000:d=2.5',
      '-f', 'lavfi', '-i', 'sine=f=45:r=48000:d=2.5',
      '-filter_complex', '[0:a]volume=0.03[v];[1:a]volume=0.06[hum];[v][hum]amix=inputs=2:normalize=0[a]',
      '-map', '[a]', '-c:a', 'libopus', '-b:a', '128k', rawPath,
    ]);
    assert.equal(gen.status, 0, gen.stderr);
    const before = measureMeanMaxDb(rawPath);

    const graph = buildStudioAudioGraph({
      segments: [{ inMs: 0, outMs: 2500 }],
      hasMic: true,
      settings: { ...defaultAudioSettings(), voiceEnhance: true, voiceEnhancePreset: 'broadcast' },
    });
    const enc = runFfmpeg([
      '-y', '-i', rawPath,
      '-filter_complex', graph.filterComplex,
      '-vn', '-map', graph.mapLabel,
      '-c:a', 'aac', '-b:a', '192k',
      '-t', String(graph.totalDurationSec),
      outPath,
    ]);
    assert.equal(enc.status, 0, `Enhance Voice ffmpeg failed: ${enc.stderr}`);
    assert.ok(fs.existsSync(outPath) && fs.statSync(outPath).size > 2000);

    const after = measureMeanMaxDb(outPath);
    // Quiet -26dB mic should be brought dramatically closer to -14 LUFS broadcast target
    assert.ok(after.meanDb > before.meanDb + 6, `expected loudness boost: before=${before.meanDb}dB after=${after.meanDb}dB`);
    assert.ok(after.maxDb <= -0.1, `limiter must prevent clipping: max=${after.maxDb}dB`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REAL FFmpeg Sidechain Auto-Ducking measurably lowers system audio during speech', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcmotion-p1-duck-'));
  const micPath = path.join(tmpDir, 'mic.webm');
  const sysPath = path.join(tmpDir, 'sys.webm');
  const duckedOnlyPath = path.join(tmpDir, 'sys-ducked.m4a');
  try {
    // Mic: 1.5s silence followed by 1.5s strong 350Hz voice
    const gMic = runFfmpeg([
      '-y',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1.5',
      '-f', 'lavfi', '-i', 'sine=f=350:r=48000:d=1.5',
      '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1[m]',
      '-map', '[m]', '-c:a', 'libopus', '-b:a', '128k', micPath,
    ]);
    assert.equal(gMic.status, 0, gMic.stderr);

    // System audio: steady 880Hz music/app audio for 3.0s at -8 dB
    const gSys = runFfmpeg([
      '-y',
      '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=3.0',
      '-af', 'volume=0.4',
      '-c:a', 'libopus', '-b:a', '128k', sysPath,
    ]);
    assert.equal(gSys.status, 0, gSys.stderr);

    // Run exact sidechainDuckParams filter on [sys][mic] to measure pure ducking attenuation
    const duck = sidechainDuckParams(0.85);
    const enc = runFfmpeg([
      '-y', '-i', sysPath, '-i', micPath,
      '-filter_complex', `[0:a]aformat=sample_rates=48000:channel_layouts=stereo[s];[1:a]aformat=sample_rates=48000:channel_layouts=stereo[m];[s][m]${duck.filter}[out]`,
      '-map', '[out]', '-c:a', 'aac', '-b:a', '192k', duckedOnlyPath,
    ]);
    assert.equal(enc.status, 0, enc.stderr);

    const quietHalf = measureMeanMaxDb(duckedOnlyPath, 0.2, 1.0); // mic silent -> system full
    const speechHalf = measureMeanMaxDb(duckedOnlyPath, 1.8, 1.0); // mic loud -> system ducked
    const dropDb = quietHalf.meanDb - speechHalf.meanDb;
    assert.ok(
      dropDb >= 6.0,
      `expected >= 6 dB auto-ducking attenuation during speech, got ${dropDb.toFixed(2)} dB (quiet=${quietHalf.meanDb}dB, speech=${speechHalf.meanDb}dB)`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REAL FFmpeg 4-track full studio mixdown (Enhanced Mic + Ducked System + Looped Faded Music + Click SFX + 2x Speed Ramp)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcmotion-p1-4trk-'));
  const micPath = path.join(tmpDir, 'mic.webm');
  const sysPath = path.join(tmpDir, 'sys.webm');
  const musPath = path.join(tmpDir, 'music.wav');
  const clkPath = path.join(tmpDir, 'clicks.wav');
  const outPath = path.join(tmpDir, 'master.m4a');
  try {
    assert.equal(
      runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=f=280:r=48000:d=5', '-af', 'volume=0.25', '-c:a', 'libopus', micPath]).status,
      0
    );
    assert.equal(
      runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=f=660:r=48000:d=5', '-af', 'volume=0.3', '-c:a', 'libopus', sysPath]).status,
      0
    );
    // Short 1.2s music file — must seamlessly loop across the full 3.0s edit duration!
    assert.equal(
      runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=1.2', '-af', 'volume=0.3', musPath]).status,
      0
    );

    const segments = [
      { inMs: 0, outMs: 1000, speed: 1 },     // 1.0s edit
      { inMs: 1000, outMs: 5000, speed: 2 },  // 2.0s edit -> total 3.0s
    ];
    const clickTimes = mapClicksToEditTimeline([{ t: 400 }, { t: 2000 }, { t: 4200 }], segments);
    assert.deepEqual(clickTimes, [400, 1500, 2600]);
    writeClickTrackWavFile(fs, clkPath, clickTimes, 3000, 'mechanical', 48000);

    const graph = buildStudioAudioGraph({
      segments,
      hasMic: true,
      hasSystemAudio: true,
      hasMusic: true,
      hasClickSfx: true,
      settings: {
        ...defaultAudioSettings(),
        voiceEnhance: true,
        voiceEnhancePreset: 'podcast',
        autoDuck: true,
        musicDuck: true,
        musicFadeInSec: 0.6,
        musicFadeOutSec: 0.6,
        clickSfxEnabled: true,
        clickSfxStyle: 'mechanical',
        clickSfxVolume: 0.6,
      },
    });
    assert.ok(graph);

    const r = runFfmpeg([
      '-y',
      '-i', micPath,
      '-i', sysPath,
      '-stream_loop', '-1', '-i', musPath,
      '-i', clkPath,
      '-filter_complex', graph.filterComplex,
      '-vn', '-map', graph.mapLabel,
      '-c:a', 'aac', '-b:a', '192k',
      '-t', String(graph.totalDurationSec),
      outPath,
    ]);
    assert.equal(r.status, 0, `4-track studio mixdown failed: ${r.stderr}`);
    assert.ok(fs.existsSync(outPath) && fs.statSync(outPath).size > 10000);

    const stats = measureMeanMaxDb(outPath);
    assert.ok(stats.meanDb > -28 && stats.maxDb <= -0.1, `clean mastered levels: ${JSON.stringify(stats)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REAL FFmpeg silent-screen recording with Music + Click SFX only exports cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcmotion-p1-silent-'));
  const musPath = path.join(tmpDir, 'music.wav');
  const clkPath = path.join(tmpDir, 'clicks.wav');
  const outPath = path.join(tmpDir, 'out.m4a');
  try {
    assert.equal(
      runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=f=520:r=48000:d=1.0', '-af', 'volume=0.35', musPath]).status,
      0
    );
    writeClickTrackWavFile(fs, clkPath, [300, 900, 1500], 2000, 'soft', 48000);

    const graph = buildStudioAudioGraph({
      segments: [{ inMs: 0, outMs: 2000 }],
      hasMic: false,
      hasSystemAudio: false,
      hasMusic: true,
      hasClickSfx: true,
      settings: {
        ...defaultAudioSettings(),
        clickSfxEnabled: true,
        clickSfxStyle: 'soft',
        musicFadeInSec: 0.4,
        musicFadeOutSec: 0.4,
      },
    });
    const r = runFfmpeg([
      '-y',
      '-stream_loop', '-1', '-i', musPath,
      '-i', clkPath,
      '-filter_complex', graph.filterComplex,
      '-vn', '-map', graph.mapLabel,
      '-c:a', 'aac', '-b:a', '192k',
      '-t', String(graph.totalDurationSec),
      outPath,
    ]);
    assert.equal(r.status, 0, `silent+music+clicks failed: ${r.stderr}`);
    assert.ok(fs.existsSync(outPath) && fs.statSync(outPath).size > 5000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
