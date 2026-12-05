// Phase 2 comprehensive test suite:
//   1. Zoom Motion Blur (deterministic shutter samples, zero-cost static fast-path)
//   2. Subtle 2.5D Perspective Tilt (off/hero/dynamic, zoom damping, true foreshortening)
//   3. Crisp Vector Cursor (5 procedural styles, click-press spring, glide banking tilt)
//   4. Webcam Studio Polish (Full-Screen Intro/Outro, aspect shapes, auto-framing, warmth)
//   5. Smart Freeze-Frames ("Pause to Explain") — segments, seam-healing, edit<->source
//      mapping, history transient-key filtering, and REAL ffmpeg-static audio integration
//      (freeze silence insertion + continuous looped background music!)
//   6. Full compositor renderFrame integration with all Phase 2 visuals active.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';

import {
  TILT_MODES,
  DEFAULT_SHUTTER_MS,
  MOTION_BLUR_MIN_VEL,
  defaultMotionAndVisualSettings,
  computeMotionBlurSamples,
  computeCardTilt,
  projectPoint25D,
  projectCardQuad,
  drawTiltedCardCanvas,
  drawTiltedCardShadow,
} from '../src/js/engine/motionfx.js';
import {
  CAM_ASPECTS,
  CAM_BORDER_STYLES,
  CAM_TRANSITION_MS,
  camAspectRatioFor,
  detectFirstInteractionMs,
  webcamFullBlendAt,
  computeWebcamRect,
  computeWebcamSourceCrop,
  webcamWarmthFilter,
  paintWebcamContent,
} from '../src/js/engine/webcamstudio.js';
import {
  CURSOR_STYLE_IDS,
  clickPressScaleAt,
  cursorVelocityTilt,
  cursorTiltAt,
  drawCursor,
} from '../src/js/engine/CursorRenderer.js';
import {
  MIN_FREEZE_MS,
  MAX_FREEZE_MS,
  DEFAULT_FREEZE_MS,
  isFreezeSegment,
  insertFreezeFrameAt,
  updateFreezeSegment,
  removeFreezeSegment,
  segmentEditDurationMs,
  totalKeptMs,
  sourceToEditMs,
  editToSourceMs,
  segmentAtEditMs,
  segmentIndexAt,
  trimSegmentEdge,
} from '../src/js/engine/segments.js';
import { buildStudioAudioGraph } from '../src/js/engine/audiomaster.js';
import { buildAudioFilterGraph } from '../src/js/engine/exportmath.js';
import { snapshotProject } from '../src/js/engine/history.js';
import { renderFrame, webcamRectAt } from '../src/js/engine/compositor.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const ffmpegPath = require('ffmpeg-static');

function makeMockCtx(width = 1920, height = 1080) {
  const ops = [];
  const grad = { addColorStop() {} };
  return {
    ops,
    canvas: { width, height },
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: 'miter',
    lineCap: 'butt',
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    filter: 'none',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    save() { ops.push('save'); },
    restore() { ops.push('restore'); },
    translate(x, y) { ops.push(['translate', x, y]); },
    rotate(r) { ops.push(['rotate', r]); },
    scale(x, y) { ops.push(['scale', x, y]); },
    transform(...a) { ops.push(['transform', ...a]); },
    beginPath() { ops.push('beginPath'); },
    closePath() { ops.push('closePath'); },
    moveTo(x, y) { ops.push(['moveTo', x, y]); },
    lineTo(x, y) { ops.push(['lineTo', x, y]); },
    quadraticCurveTo() {},
    bezierCurveTo() {},
    arc(...a) { ops.push(['arc', ...a]); },
    arcTo() {},
    rect() {},
    roundRect() {},
    clip() { ops.push('clip'); },
    fill(p) { ops.push(['fill', !!p]); },
    stroke(p) { ops.push(['stroke', !!p]); },
    fillRect(x, y, w, h) { ops.push(['fillRect', x, y, w, h]); },
    clearRect() {},
    drawImage(...a) { ops.push(['drawImage', a.length]); },
    fillText(t, x, y) { ops.push(['fillText', t, x, y]); },
    measureText(t) { return { width: String(t || '').length * 10 }; },
    createLinearGradient() { return grad; },
    createRadialGradient() { return grad; },
    getImageData(x, y, w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
    putImageData() {},
  };
}

// =============================================================================
// 1. Zoom Motion Blur
// =============================================================================
test('motionfx: computeMotionBlurSamples returns static fast-path when disabled or stationary', () => {
  const staticCam = () => ({ level: 1.5, cx: 0.4, cy: 0.5 });

  const off = computeMotionBlurSamples(staticCam, 1000, { enabled: false, strength: 1 });
  assert.equal(off.active, false);
  assert.equal(off.samples.length, 1);
  assert.equal(off.samples[0].weight, 1);

  const still = computeMotionBlurSamples(staticCam, 1000, { enabled: true, strength: 0.8 });
  assert.equal(still.active, false);
  assert.equal(still.velocity, 0);
  assert.equal(still.samples.length, 1);
});

test('motionfx: computeMotionBlurSamples produces normalized weighted shutter samples during zoom-in', () => {
  const zoomingCam = (t) => ({
    level: 1 + Math.max(0, Math.min(1, t / 400)) * 1.2,
    cx: 0.5 + (t / 400) * 0.12,
    cy: 0.5,
  });

  const res = computeMotionBlurSamples(zoomingCam, 200, {
    enabled: true,
    strength: 0.85,
    shutterMs: DEFAULT_SHUTTER_MS,
    maxSamples: 5,
  });
  assert.equal(res.active, true);
  assert.ok(res.velocity > MOTION_BLUR_MIN_VEL, `expected strong velocity, got ${res.velocity}`);
  assert.ok(res.samples.length >= 3 && res.samples.length <= 5);

  const sumW = res.samples.reduce((a, s) => a + s.weight, 0);
  assert.ok(Math.abs(sumW - 1) < 1e-9, `weights should sum to 1, got ${sumW}`);
  for (let i = 1; i < res.samples.length; i++) {
    assert.ok(res.samples[i].timeMs >= res.samples[i - 1].timeMs);
  }
  assert.equal(res.samples[res.samples.length - 1].timeMs, 200);
  assert.ok(res.samples[res.samples.length - 1].weight > res.samples[0].weight);
});

// =============================================================================
// 2. Subtle 2.5D Perspective Tilt
// =============================================================================
test('motionfx: computeCardTilt supports off, hero, dynamic modes and zoom damping', () => {
  assert.deepEqual(TILT_MODES, ['off', 'hero', 'dynamic']);
  const base = defaultMotionAndVisualSettings();
  assert.equal(computeCardTilt({ ...base, tiltMode: 'off' }, { level: 1, cx: 0.5, cy: 0.5 }).active, false);

  const hero1x = computeCardTilt({ ...base, tiltMode: 'hero', tiltIntensity: 0.8 }, { level: 1, cx: 0.5, cy: 0.5 });
  assert.equal(hero1x.active, true);
  assert.ok(hero1x.yawDeg < -4);
  assert.ok(hero1x.pitchDeg > 2);

  // At deep zoom (3.0x), tilt dampens to keep UI text crisp.
  const hero3x = computeCardTilt({ ...base, tiltMode: 'hero', tiltIntensity: 0.8 }, { level: 3.0, cx: 0.5, cy: 0.5 });
  assert.ok(Math.abs(hero3x.yawDeg) < Math.abs(hero1x.yawDeg));

  const dynRight = computeCardTilt(
    { ...base, tiltMode: 'dynamic', tiltIntensity: 0.75 },
    { level: 1.4, cx: 0.85, cy: 0.3 },
    { level: 1.4, cx: 0.72, cy: 0.3 }
  );
  const dynLeft = computeCardTilt(
    { ...base, tiltMode: 'dynamic', tiltIntensity: 0.75 },
    { level: 1.4, cx: 0.15, cy: 0.7 },
    { level: 1.4, cx: 0.28, cy: 0.7 }
  );
  assert.equal(dynRight.active, true);
  assert.ok(dynRight.yawDeg > 0 && dynLeft.yawDeg < 0);
});

test('motionfx: projectCardQuad creates genuine perspective foreshortening and renders cleanly', () => {
  const flat = projectCardQuad(100, 60, 1600, 900, 0, 0);
  assert.ok(Math.abs(flat.leftHeight - 900) < 0.01);
  assert.ok(Math.abs(flat.rightHeight - 900) < 0.01);

  const tilted = projectCardQuad(100, 60, 1600, 900, -9, 4);
  assert.ok(Math.abs(tilted.leftHeight - tilted.rightHeight) > 25, 'expected real perspective foreshortening');
  assert.ok(Math.abs(tilted.topWidth - tilted.bottomWidth) > 8, 'expected pitch foreshortening');

  const center = projectPoint25D(0.5, 0.5, 100, 60, 1600, 900, -9, 4);
  assert.ok(Math.abs(center.x - 900) < 0.01);
  assert.ok(Math.abs(center.y - 510) < 0.01);

  const ctx = makeMockCtx();
  drawTiltedCardShadow(ctx, 100, 60, 1600, 900, -9, 4, 60, 1);
  drawTiltedCardCanvas(ctx, { width: 1600, height: 900 }, 100, 60, 1600, 900, -9, 4, 1);
  const drawCalls = ctx.ops.filter((op) => Array.isArray(op) && op[0] === 'drawImage');
  assert.equal(drawCalls.length, 30, 'expected 30 perspective subdivision strips');
});

// =============================================================================
// 3. Crisp Vector Cursor + Smooth Glide + Click Press Animation
// =============================================================================
test('CursorRenderer: all 5 procedural vector styles render cleanly with click press & glide tilt', () => {
  assert.deepEqual(CURSOR_STYLE_IDS, ['mac', 'tahoe', 'minimal', 'circle', 'highlight']);

  const clicks = [{ t: 2000 }];
  assert.equal(clickPressScaleAt(clicks, 1900), 1);
  const atClick = clickPressScaleAt(clicks, 2005);
  assert.ok(atClick < 0.86, `expected press compression on click, got ${atClick}`);
  assert.equal(clickPressScaleAt(clicks, 2700), 1);

  const rightTilt = cursorVelocityTilt({ x: 0.2, y: 0.5 }, { x: 0.45, y: 0.5 }, 48, 0.8);
  const leftTilt = cursorVelocityTilt({ x: 0.45, y: 0.5 }, { x: 0.2, y: 0.5 }, 48, 0.8);
  assert.ok(rightTilt > 0.05 && Math.abs(rightTilt + leftTilt) < 1e-9);
  assert.equal(cursorVelocityTilt({ x: 0.2, y: 0.5 }, { x: 0.45, y: 0.5 }, 48, 0), 0);

  const maxRad = (18 * Math.PI) / 180;
  const extreme = cursorVelocityTilt({ x: 0, y: 0.5 }, { x: 1, y: 0.5 }, 4, 1.0);
  assert.ok(Math.abs(extreme) <= maxRad + 1e-6, 'tilt clamped strictly within ±18 deg');

  const samples = [
    { t: 0, x: 0.1, y: 0.5 },
    { t: 100, x: 0.5, y: 0.5 },
    { t: 200, x: 0.9, y: 0.5 },
  ];
  assert.ok(cursorTiltAt(samples, 100, 0.7) > 0.1);

  for (const style of CURSOR_STYLE_IDS) {
    const ctx = makeMockCtx();
    drawCursor(ctx, 400, 300, 1.5, 0.12, style, 0.88, 1);
    const paints = ctx.ops.filter((op) => Array.isArray(op) && (op[0] === 'fill' || op[0] === 'stroke'));
    assert.ok(paints.length >= 2, `style ${style} should draw visible vector geometry`);
  }
});

// =============================================================================
// 4. Webcam Studio Polish (Full-Screen Intro/Outro, Shapes, Warmth, Auto-Framing)
// =============================================================================
test('webcamstudio: Full-Screen Intro shrinks on first interaction and Outro expands cleanly', () => {
  const project = {
    durationMs: 12000,
    trim: { inMs: 0, outMs: 12000 },
    clicks: [{ t: 2400, x: 0.5, y: 0.5 }],
    keys: [],
    cursorRaw: [{ t: 0, x: 0.1, y: 0.1 }, { t: 2400, x: 0.5, y: 0.5 }],
  };
  const settings = {
    ...defaultMotionAndVisualSettings(),
    outputW: 1920,
    outputH: 1080,
    padding: 72,
    radius: 16,
    camSize: 0.25,
    camRound: 50,
    camFullIntro: true,
    camIntroMs: 4000,
    camFullOutro: true,
    camOutroMs: 2000,
  };

  assert.equal(detectFirstInteractionMs(project, settings), 2400);
  assert.equal(webcamFullBlendAt(project, 1000, settings), 1);
  const midIntro = webcamFullBlendAt(project, 2400 + CAM_TRANSITION_MS * 0.5, settings);
  assert.ok(midIntro > 0.35 && midIntro < 0.65, `expected smooth mid-intro blend, got ${midIntro}`);
  assert.equal(webcamFullBlendAt(project, 6000, settings), 0);
  const midOutro = webcamFullBlendAt(project, 10000 - CAM_TRANSITION_MS * 0.5, settings);
  assert.ok(midOutro > 0.35 && midOutro < 0.65, `expected smooth mid-outro blend, got ${midOutro}`);
  assert.equal(webcamFullBlendAt(project, 11000, settings), 1);

  const basePip = { size: 270, margin: 36, ax: 1, ay: 1 };
  const pipRect = computeWebcamRect(project, 6000, { ...settings, camAspect: '16:9' }, basePip);
  const fullRect = computeWebcamRect(project, 500, { ...settings, camAspect: '16:9' }, basePip);
  assert.ok(Math.abs(pipRect.w / pipRect.h - 16 / 9) < 0.05);
  assert.ok(fullRect.w > pipRect.w * 2.5);
  assert.ok(Math.abs((fullRect.x + fullRect.w / 2) - 960) <= 2, 'full intro must be centered');
});

test('webcamstudio: aspect ratios, border styles, auto-framing zoom crop, and warmth filter', () => {
  assert.deepEqual(CAM_ASPECTS, ['circle', 'square', '4:3', '16:9']);
  assert.deepEqual(CAM_BORDER_STYLES, ['subtle', 'accent', 'none']);
  assert.equal(camAspectRatioFor('circle'), 1);
  assert.equal(camAspectRatioFor('square'), 1);
  assert.ok(Math.abs(camAspectRatioFor('4:3') - 4 / 3) < 1e-6);
  assert.ok(Math.abs(camAspectRatioFor('16:9') - 16 / 9) < 1e-6);

  const crop1x = computeWebcamSourceCrop(1280, 720, 300, 300, 1.0);
  assert.equal(crop1x.sw, 720);
  assert.equal(crop1x.sh, 720);
  const crop15x = computeWebcamSourceCrop(1280, 720, 300, 300, 1.5);
  assert.equal(crop15x.sw, 480);
  assert.equal(crop15x.sh, 480);
  assert.ok(crop15x.sy < (720 - 480) * 0.5, 'auto-framing biases slightly upward for head/eyes');

  assert.equal(webcamWarmthFilter(0), 'none');
  assert.match(webcamWarmthFilter(30), /sepia\(0\.0\d+\)/);
  assert.match(webcamWarmthFilter(-30), /hue-rotate\(-/);

  const ctx = makeMockCtx(400, 225);
  paintWebcamContent(ctx, { videoWidth: 1280, videoHeight: 720 }, crop1x, 300, 300, {
    camBgBlur: 0,
    camWarmth: 25,
  }, 1);
  assert.ok(ctx.ops.some((op) => Array.isArray(op) && op[0] === 'drawImage'));
});

// =============================================================================
// 5. Smart Freeze-Frames ("Pause to Explain") + Real FFmpeg Integration
// =============================================================================
test('segments: Smart Freeze-Frame insert, update, edit<->source mapping, and seam-healing remove', () => {
  const segs = [{ inMs: 0, outMs: 10000 }];
  const idx = insertFreezeFrameAt(segs, 4000, { durationMs: 3000, label: 'Notice the API key field' });
  assert.equal(idx, 1);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs[0], { inMs: 0, outMs: 4000 });
  assert.equal(isFreezeSegment(segs[1]), true);
  assert.equal(segs[1].inMs, 4000);
  assert.equal(segs[1].durationMs, 3000);
  assert.equal(segs[1].label, 'Notice the API key field');
  assert.deepEqual(segs[2], { inMs: 4000, outMs: 10000 });

  assert.equal(totalKeptMs(segs), 13000);
  assert.equal(sourceToEditMs(segs, 2500), 2500);
  assert.equal(editToSourceMs(segs, 2500), 2500);

  const hit = segmentAtEditMs(segs, 5500);
  assert.equal(hit.isFreeze, true);
  assert.equal(hit.sourceMs, 4000);
  assert.equal(hit.editOffsetMs, 1500);
  assert.equal(hit.freezeDurationMs, 3000);
  assert.equal(hit.freezeLabel, 'Notice the API key field');
  assert.ok(Math.abs(hit.freezeProgress - 0.5) < 1e-6);
  assert.equal(editToSourceMs(segs, 5500), 4000);
  assert.equal(editToSourceMs(segs, 8500), 5500);
  assert.equal(sourceToEditMs(segs, 6000), 9000);

  // Refuses direct trim-edge drag on a freeze segment.
  assert.equal(trimSegmentEdge(segs, 1, 'left', 3500, 10000), null);

  updateFreezeSegment(segs, 1, { durationMs: 25000, label: '  Updated callout  ' });
  assert.equal(segmentEditDurationMs(segs[1]), MAX_FREEZE_MS);
  assert.equal(segs[1].label, 'Updated callout');
  updateFreezeSegment(segs, 1, { durationMs: 100, label: '' });
  assert.equal(segmentEditDurationMs(segs[1]), MIN_FREEZE_MS);
  assert.equal('label' in segs[1], false);

  // Removing heals the split seam cleanly back to one contiguous segment.
  assert.equal(removeFreezeSegment(segs, 1), true);
  assert.equal(segs.length, 1);
  assert.deepEqual(segs[0], { inMs: 0, outMs: 10000 });
  assert.equal(totalKeptMs(segs), 10000);
  assert.equal(segmentIndexAt(segs, 5000), 0);
  assert.equal(DEFAULT_FREEZE_MS, 3000);

  // Seam is preserved as two segments if adjacent speeds diverged.
  const idx2 = insertFreezeFrameAt(segs, 4000, { durationMs: 2000 });
  segs[2].speed = 2;
  assert.equal(removeFreezeSegment(segs, idx2), true);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].speed || 1, 1);
  assert.equal(segs[1].speed, 2);
});

test('history: snapshotProject strips transient __activeFreeze keys', () => {
  const snap = snapshotProject({
    segments: [{ inMs: 0, outMs: 5000 }],
    zooms: [],
    redactions: [],
    keys: [],
    settings: { padding: 72, __activeFreeze: { label: 'Temp', elapsedMs: 500, durationMs: 3000 } },
  });
  assert.equal(snap.settings.padding, 72);
  assert.equal('__activeFreeze' in snap.settings, false);
});

test('REAL FFmpeg integration: Smart Freeze-Frame inserts exact voice silence while Background Music plays continuously', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcmotion-phase2-'));
  try {
    const voiceWav = path.join(tmpDir, 'voice.wav');
    const musicWav = path.join(tmpDir, 'music.wav');
    const outVoiceOnly = path.join(tmpDir, 'voice-only.wav');
    const outMixed = path.join(tmpDir, 'mixed.wav');

    await execFileAsync(ffmpegPath, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
      '-ac', '2', '-c:a', 'pcm_s16le', voiceWav,
    ], { windowsHide: true });
    await execFileAsync(ffmpegPath, [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=2',
      '-ac', '2', '-c:a', 'pcm_s16le', musicWav,
    ], { windowsHide: true });

    // 2.0s freeze-frame at t = 2.0s => total output MUST be 6.0s!
    const segs = [{ inMs: 0, outMs: 4000 }];
    insertFreezeFrameAt(segs, 2000, { durationMs: 2000, label: 'Explain this button' });

    const legacy = buildAudioFilterGraph(segs);
    assert.ok(legacy.filterComplex.includes('anullsrc'));
    assert.ok(Math.abs(legacy.totalDurationSec - 6.0) < 0.01);

    const parseWavRms = (filePath) => {
      const raw = fs.readFileSync(filePath);
      const dataIdx = raw.indexOf(Buffer.from('data'));
      assert.ok(dataIdx > 0, 'output WAV must have data chunk');
      const dataBytes = raw.readUInt32LE(dataIdx + 4);
      const totalFrames = dataBytes / 4;
      return {
        durSec: totalFrames / 48000,
        rmsWindow(startSec, endSec) {
          const s0 = Math.floor(startSec * 48000);
          const s1 = Math.min(totalFrames, Math.floor(endSec * 48000));
          let sumSq = 0;
          let n = 0;
          for (let i = s0; i < s1; i++) {
            const l = raw.readInt16LE(dataIdx + 8 + i * 4) / 32768;
            sumSq += l * l;
            n++;
          }
          return Math.sqrt(sumSq / Math.max(1, n));
        },
      };
    };

    // Case A: Voice only — freeze window [2.3s..3.7s] MUST be pure silence!
    const voiceOnlyGraph = buildStudioAudioGraph({
      segments: segs,
      hasMic: true,
      settings: { voiceEnhance: false, micVolume: 1.0, micMute: false },
    });
    assert.ok(voiceOnlyGraph);
    await execFileAsync(ffmpegPath, [
      '-y', '-i', voiceWav,
      '-filter_complex', voiceOnlyGraph.filterComplex,
      '-map', voiceOnlyGraph.mapLabel,
      '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
      outVoiceOnly,
    ], { windowsHide: true });

    const vo = parseWavRms(outVoiceOnly);
    assert.ok(Math.abs(vo.durSec - 6.0) < 0.08, `expected ~6.0s voice-only, got ${vo.durSec.toFixed(3)}s`);
    const voBefore = vo.rmsWindow(0.4, 1.6);
    const voFreeze = vo.rmsWindow(2.3, 3.7);
    const voAfter = vo.rmsWindow(4.4, 5.6);
    assert.ok(voBefore > 0.05, `voice active before freeze (rms=${voBefore.toFixed(4)})`);
    assert.ok(voFreeze < 0.0005, `pure silence during freeze hold (rms=${voFreeze.toFixed(6)})`);
    assert.ok(voAfter > 0.05, `voice resumes after freeze (rms=${voAfter.toFixed(4)})`);

    // Case B: Voice + looped Background Music — music stays continuous across the freeze!
    const mixedGraph = buildStudioAudioGraph({
      segments: segs,
      hasMic: true,
      hasMusic: true,
      settings: {
        voiceEnhance: false,
        micVolume: 1.0,
        micMute: false,
        musicVolume: 0.4,
        musicMute: false,
        musicFadeInSec: 0,
        musicFadeOutSec: 0,
        musicDuck: false,
        autoDuck: false,
      },
    });
    assert.ok(mixedGraph);
    assert.ok(Math.abs(mixedGraph.totalDurationSec - 6.0) < 0.01);

    await execFileAsync(ffmpegPath, [
      '-y', '-i', voiceWav, '-stream_loop', '-1', '-i', musicWav,
      '-filter_complex', mixedGraph.filterComplex,
      '-map', mixedGraph.mapLabel,
      '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
      outMixed,
    ], { windowsHide: true });

    const mx = parseWavRms(outMixed);
    assert.ok(Math.abs(mx.durSec - 6.0) < 0.08, `expected ~6.0s mixed, got ${mx.durSec.toFixed(3)}s`);
    const bodyRms = mx.rmsWindow(0.5, 1.5);
    const freezeRms = mx.rmsWindow(2.4, 3.6);
    const afterRms = mx.rmsWindow(4.5, 5.5);
    assert.ok(freezeRms > 0.02, `background music must keep playing during freeze (rms=${freezeRms.toFixed(4)})`);
    assert.ok(bodyRms > freezeRms * 1.4, `voice + music in body (${bodyRms.toFixed(4)}) louder than music-only freeze (${freezeRms.toFixed(4)})`);
    assert.ok(afterRms > freezeRms * 1.4, `voice resumes cleanly after freeze (${afterRms.toFixed(4)} vs ${freezeRms.toFixed(4)})`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =============================================================================
// 6. Full Compositor Pipeline Integration
// =============================================================================
test('compositor renderFrame runs deterministically with Motion Blur + 2.5D Tilt + Vector Cursor + Webcam Studio + Freeze Callout', () => {
  const ctx = makeMockCtx(1920, 1080);
  const prevOffscreen = globalThis.OffscreenCanvas;
  globalThis.OffscreenCanvas = class MockOffscreenCanvas {
    constructor(w, h) {
      this.width = w;
      this.height = h;
      this._ctx = makeMockCtx(w, h);
    }
    getContext() { return this._ctx; }
  };

  try {
    const project = {
      videoW: 1920,
      videoH: 1080,
      durationMs: 10000,
      trim: { inMs: 0, outMs: 10000 },
      video: { readyState: 4, videoWidth: 1920, videoHeight: 1080 },
      webcam: { video: { readyState: 4, videoWidth: 1280, videoHeight: 720 } },
      cursorExcluded: true,
      cursorRaw: [
        { t: 0, x: 0.2, y: 0.3 },
        { t: 900, x: 0.45, y: 0.5 },
        { t: 1000, x: 0.52, y: 0.52 },
        { t: 1100, x: 0.6, y: 0.55 },
      ],
      cursorSmooth: [
        { t: 0, x: 0.2, y: 0.3 },
        { t: 900, x: 0.45, y: 0.5 },
        { t: 1000, x: 0.52, y: 0.52 },
        { t: 1100, x: 0.6, y: 0.55 },
      ],
      clicks: [{ t: 980, x: 0.5, y: 0.5 }],
      zooms: [{ startMs: 850, endMs: 2500, level: 2.0, cx: 0.55, cy: 0.5 }],
      cameraPath: [
        { t: 850, level: 1.0, cx: 0.5, cy: 0.5 },
        { t: 950, level: 1.45, cx: 0.53, cy: 0.5 },
        { t: 1000, level: 1.85, cx: 0.55, cy: 0.5 },
        { t: 1100, level: 2.0, cx: 0.55, cy: 0.5 },
      ],
      redactions: [],
      keys: [],
    };

    const settings = {
      ...defaultMotionAndVisualSettings(),
      outputW: 1920,
      outputH: 1080,
      padding: 72,
      radius: 16,
      shadow: 60,
      backgroundId: 'solid-obsidian',
      zoomEnabled: true,
      motionBlurEnabled: true,
      motionBlurStrength: 0.85,
      tiltMode: 'hero',
      tiltIntensity: 0.65,
      vectorCursor: true,
      cursorStyle: 'highlight',
      cursorScale: 1.35,
      cursorRotate: 0.6,
      cursorHideStatic: false,
      clickRipple: true,
      camHide: false,
      camAspect: '16:9',
      camFullIntro: true,
      camBgBlur: 40,
      camWarmth: 20,
      camBorderStyle: 'accent',
      camZoom: 1.2,
      camPos: 'br',
      camSize: 0.22,
      camRound: 50,
      __activeFreeze: {
        label: 'Key takeaway here',
        elapsedMs: 1200,
        durationMs: 3000,
      },
    };

    renderFrame(ctx, project, 1000, settings);

    const textOps = ctx.ops.filter((o) => Array.isArray(o) && o[0] === 'fillText');
    assert.ok(
      textOps.some((o) => o[1] === 'Key takeaway here'),
      'Smart Freeze-Frame callout pill rendered label text'
    );

    const transformOps = ctx.ops.filter((o) => Array.isArray(o) && o[0] === 'transform');
    assert.ok(transformOps.length >= 30, '2.5D perspective strip projection executed');

    const camRect = webcamRectAt(project, 1000, settings, 1.85);
    assert.equal(camRect.fullBlend, 1);
    assert.ok(camRect.w > 1200);
  } finally {
    if (prevOffscreen === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = prevOffscreen;
  }
});
