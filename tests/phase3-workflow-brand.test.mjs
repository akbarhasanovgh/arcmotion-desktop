// Phase 3 comprehensive automated test suite:
//   1. Built-in Studio Style Templates ("One-Click Looks") (templates.js)
//   2. macOS Window Chrome, Corner Watermark, Intro/Outro Title Cards (branding.js)
//   3. Timed Interactive Callout Annotations (arrow, spotlight, banner + step badges) (annotations.js)
//   4. Auto-Chapters, YouTube timestamps, .srt subtitle generation, Platform Export Profiles (chapters.js)
//   5. Undo/Redo history preservation of annotations, chapters, and non-serializable watermarkImage (history.js)
//   6. Full compositor renderFrame integration with ALL Phase 3 visuals + 2.5D tilt active!

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUILTIN_TEMPLATES,
  getTemplateById,
  cloneTemplateSettings,
} from '../src/js/engine/templates.js';

import {
  WINDOW_CHROME_MODES,
  WATERMARK_POSITIONS,
  WATERMARK_STYLES,
  defaultBrandingSettings,
  windowChromeHeight,
  drawWindowChromeBar,
  titleCardEnvelopeAt,
  drawTitleCards,
  drawWatermark,
} from '../src/js/engine/branding.js';

import {
  ANNOTATION_KINDS,
  ANNOTATION_COLORS,
  MIN_ANNOTATION_MS,
  createAnnotation,
  normalizeAnnotations,
  activeAnnotationsAt,
  drawAnnotations,
} from '../src/js/engine/annotations.js';

import {
  formatChapterTime,
  formatSrtTime,
  normalizeChapters,
  collectEditChapters,
  buildYouTubeChaptersText,
  buildSubtitlesSrt,
  PLATFORM_EXPORT_PROFILES,
  getPlatformProfile,
} from '../src/js/engine/chapters.js';

import { insertFreezeFrameAt } from '../src/js/engine/segments.js';
import { snapshotProject, applySnapshot } from '../src/js/engine/history.js';
import { renderFrame } from '../src/js/engine/compositor.js';
import { defaultMotionAndVisualSettings } from '../src/js/engine/motionfx.js';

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
    quadraticCurveTo(...a) { ops.push(['quadraticCurveTo', ...a]); },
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
// 1. Built-in Studio Style Templates
// =============================================================================
test('templates: all 6 built-in templates have unique ids, swatches, and deep-cloneable settings', () => {
  assert.equal(BUILTIN_TEMPLATES.length, 6);
  const seen = new Set();
  for (const t of BUILTIN_TEMPLATES) {
    assert.ok(t.id && !seen.has(t.id), `unique id ${t.id}`);
    seen.add(t.id);
    assert.ok(t.name && t.subtitle && t.swatch);
    assert.ok(t.settings && typeof t.settings === 'object');
    assert.equal(getTemplateById(t.id), t);

    // Deep clone does not alias nested bgGradient objects.
    const cloned = cloneTemplateSettings(t.id);
    if (cloned.bgGradient) {
      cloned.bgGradient.c1 = '#000000';
      assert.notEqual(t.settings.bgGradient.c1, '#000000');
    }
  }
  assert.equal(getTemplateById('nonexistent'), null);
  assert.equal(cloneTemplateSettings('nonexistent'), null);

  // Social Vertical template specifically enables 9:16 + Smart Vertical Framing.
  const vert = getTemplateById('social-vertical');
  assert.equal(vert.settings.aspect, '9:16');
  assert.equal(vert.settings.verticalTrack, true);
});

// =============================================================================
// 2. macOS Window Chrome, Watermark, Intro & Outro Title Cards
// =============================================================================
test('branding: windowChromeHeight, traffic-light bar, and title card fade envelope', () => {
  assert.deepEqual(WINDOW_CHROME_MODES, ['none', 'dark', 'light']);
  assert.deepEqual(WATERMARK_POSITIONS, ['tl', 'tr', 'bl', 'br']);
  assert.deepEqual(WATERMARK_STYLES, ['glass', 'minimal', 'badge']);

  assert.equal(windowChromeHeight({ windowChrome: 'none' }, 1), 0);
  assert.equal(windowChromeHeight({ windowChrome: 'dark' }, 1), 34);
  assert.equal(windowChromeHeight({ windowChrome: 'light' }, 2), 68);

  // Dark & light chrome bars draw 3 traffic lights + optional centered window title.
  for (const mode of ['dark', 'light']) {
    const ctx = makeMockCtx();
    drawWindowChromeBar(ctx, 100, 50, 1600, 34, { windowChrome: mode, windowChromeTitle: 'app.arcmotion.dev' }, 1);
    const arcs = ctx.ops.filter((o) => Array.isArray(o) && o[0] === 'arc');
    assert.equal(arcs.length, 3, `${mode} chrome draws 3 traffic light dots`);
    const texts = ctx.ops.filter((o) => Array.isArray(o) && o[0] === 'fillText');
    assert.ok(texts.some((t) => t[1] === 'app.arcmotion.dev'));
  }

  // Title card envelope: inactive outside, fades in smoothly, holds at 1.0, fades out cleanly.
  assert.equal(titleCardEnvelopeAt(-10, 0, 2500).active, false);
  assert.equal(titleCardEnvelopeAt(2600, 0, 2500).active, false);
  const fadeIn = titleCardEnvelopeAt(190, 0, 2500);
  assert.equal(fadeIn.active, true);
  assert.ok(fadeIn.alpha > 0.3 && fadeIn.alpha < 0.7);
  assert.ok(fadeIn.liftPx > 0);
  const hold = titleCardEnvelopeAt(1250, 0, 2500);
  assert.equal(hold.alpha, 1);
  assert.equal(hold.liftPx, 0);
  const fadeOut = titleCardEnvelopeAt(2400, 0, 2500);
  assert.ok(fadeOut.alpha > 0 && fadeOut.alpha < 0.7);
});

test('branding: drawTitleCards & drawWatermark render intro, outro, text & logo cleanly', () => {
  const project = { name: 'Launch Demo', durationMs: 10000, trim: { inMs: 0, outMs: 10000 } };
  const settings = {
    ...defaultBrandingSettings(),
    outputW: 1920,
    outputH: 1080,
    introCardEnabled: true,
    introCardTitle: 'Introducing v2.0',
    introCardSubtitle: 'Faster renders, studio audio',
    introCardDurationMs: 2500,
    outroCardEnabled: true,
    outroCardTitle: 'Ready to ship?',
    outroCardCta: 'Try free at arcmotion.app',
    outroCardDurationMs: 2500,
    watermarkEnabled: true,
    watermarkText: '@arcmotion',
    watermarkPos: 'tr',
    watermarkStyle: 'badge',
    watermarkImage: { naturalWidth: 64, naturalHeight: 64, complete: true },
  };

  // At t=1000ms -> Intro card renders headline & subtitle.
  const ctxIntro = makeMockCtx();
  drawTitleCards(ctxIntro, project, 1000, settings);
  const introTexts = ctxIntro.ops.filter((o) => Array.isArray(o) && o[0] === 'fillText').map((o) => o[1]);
  assert.ok(introTexts.includes('Introducing v2.0'));
  assert.ok(introTexts.includes('Faster renders, studio audio'));

  // At t=5000ms -> neither Intro nor Outro renders.
  const ctxMid = makeMockCtx();
  drawTitleCards(ctxMid, project, 5000, settings);
  assert.equal(ctxMid.ops.length, 0);

  // At t=9000ms -> Outro card renders CTA pill.
  const ctxOutro = makeMockCtx();
  drawTitleCards(ctxOutro, project, 9000, settings);
  const outroTexts = ctxOutro.ops.filter((o) => Array.isArray(o) && o[0] === 'fillText').map((o) => o[1]);
  assert.ok(outroTexts.includes('Ready to ship?'));
  assert.ok(outroTexts.includes('Try free at arcmotion.app'));

  // Watermark renders logo drawImage + brand text.
  const ctxWm = makeMockCtx();
  drawWatermark(ctxWm, project, settings);
  assert.ok(ctxWm.ops.some((o) => Array.isArray(o) && o[0] === 'drawImage'));
  assert.ok(ctxWm.ops.some((o) => Array.isArray(o) && o[0] === 'fillText' && o[1] === '@arcmotion'));
});

// =============================================================================
// 3. Interactive Timed Callout Annotations
// =============================================================================
test('annotations: create, normalize, fade timing, and draw all 3 kinds (arrow, spotlight, banner)', () => {
  assert.deepEqual(ANNOTATION_KINDS, ['arrow', 'spotlight', 'banner']);
  assert.ok(ANNOTATION_COLORS.length >= 5);

  const a1 = createAnnotation(1000, 1050, { kind: 'arrow', text: 'Click Deploy', stepNum: 1, x: -0.5, y: 1.5 });
  assert.equal(a1.tEnd - a1.tStart, MIN_ANNOTATION_MS, 'enforces minimum callout duration');
  assert.equal(a1.x, 0, 'clamps x to [0..1]');
  assert.equal(a1.y, 1, 'clamps y to [0..1]');
  assert.equal(a1.stepNum, 1);

  const list = normalizeAnnotations([
    createAnnotation(3000, 5000, { kind: 'spotlight', text: 'API Key', stepNum: 2, tx: 0.6, ty: 0.4 }),
    createAnnotation(1000, 2800, { kind: 'arrow', text: 'Start here', stepNum: 1, x: 0.25, y: 0.25, tx: 0.5, ty: 0.5 }),
    createAnnotation(6000, 8000, { kind: 'banner', text: 'Done!' }),
  ], 10000);
  assert.equal(list[0].tStart, 1000, 'sorts annotations by tStart');

  // Active timing + spring entry fade
  assert.equal(activeAnnotationsAt(list, 500).length, 0);
  const fadeEntry = activeAnnotationsAt(list, 1060);
  assert.equal(fadeEntry.length, 1);
  assert.ok(fadeEntry[0].alpha > 0 && fadeEntry[0].alpha < 0.8);
  assert.ok(fadeEntry[0].pop < 1);

  const mapPt = (nx, ny) => ({ x: 100 + nx * 1600, y: 60 + ny * 900, scale: 1 });
  const cardRect = { x: 100, y: 60, w: 1600, h: 900 };

  // Arrow draws quadratic curve + step badge + label text
  const ctxArrow = makeMockCtx();
  drawAnnotations(ctxArrow, list, 1800, mapPt, cardRect, 1);
  assert.ok(ctxArrow.ops.some((o) => Array.isArray(o) && o[0] === 'quadraticCurveTo'));
  const arrowTexts = ctxArrow.ops.filter((o) => Array.isArray(o) && o[0] === 'fillText').map((o) => o[1]);
  assert.ok(arrowTexts.includes('1') && arrowTexts.includes('Start here'));

  // Spotlight draws glowing arc ring + label
  const ctxSpot = makeMockCtx();
  drawAnnotations(ctxSpot, list, 4000, mapPt, cardRect, 1);
  assert.ok(ctxSpot.ops.some((o) => Array.isArray(o) && o[0] === 'arc'));
  assert.ok(ctxSpot.ops.some((o) => Array.isArray(o) && o[0] === 'fillText' && o[1] === 'API Key'));

  // Banner draws note pill cleanly
  const ctxBanner = makeMockCtx();
  drawAnnotations(ctxBanner, list, 7000, mapPt, cardRect, 1);
  assert.ok(ctxBanner.ops.some((o) => Array.isArray(o) && o[0] === 'fillText' && o[1] === 'Done!'));
});

// =============================================================================
// 4. Auto-Chapters, YouTube Timestamps, .srt Captions & Platform Profiles
// =============================================================================
test('chapters: maps manual chapters, freeze-frames & callouts into edit-space YouTube chapters & SRT', () => {
  assert.equal(formatChapterTime(0), '0:00');
  assert.equal(formatChapterTime(65000), '1:05');
  assert.equal(formatChapterTime(3661000), '1:01:01');
  assert.equal(formatSrtTime(12345), '00:00:12,345');

  // 10s clip with a 3s Freeze-Frame at 4s (total edit = 13s)!
  const segments = [{ inMs: 0, outMs: 10000 }];
  insertFreezeFrameAt(segments, 4000, { durationMs: 3000, label: 'Configure Webhook' });

  const project = {
    durationMs: 10000,
    trim: { inMs: 0, outMs: 10000 },
    segments,
    chapters: normalizeChapters([{ t: 8000, title: 'Live Test' }], 10000),
    annotations: [createAnnotation(2000, 3500, { text: 'Open Settings' })],
    settings: { introCardEnabled: true, introCardTitle: 'Quick Setup', introCardDurationMs: 2000 },
  };

  const chapters = collectEditChapters(project);
  // 0:00 Quick Setup -> 0:02 Open Settings -> 0:04 Configure Webhook -> 0:11 Live Test (8s + 3s freeze!)
  assert.equal(chapters.length, 4);
  assert.equal(chapters[0].editMs, 0);
  assert.equal(chapters[0].title, 'Quick Setup');
  assert.equal(chapters[1].editMs, 2000);
  assert.equal(chapters[1].title, 'Open Settings');
  assert.equal(chapters[2].editMs, 4000);
  assert.equal(chapters[2].title, 'Configure Webhook');
  assert.equal(chapters[3].editMs, 11000, 'chapter after 3s freeze shifts into exact edit time!');

  const yt = buildYouTubeChaptersText(project);
  assert.equal(yt, '0:00 Quick Setup\n0:02 Open Settings\n0:04 Configure Webhook\n0:11 Live Test');

  const srt = buildSubtitlesSrt(project);
  assert.match(srt, /00:00:00,000 --> 00:00:02,000\nQuick Setup/);
  assert.match(srt, /00:00:04,000 --> 00:00:07,000\nConfigure Webhook/);
  assert.match(srt, /00:00:02,000 --> 00:00:03,500\nOpen Settings/);

  // Platform Export Profiles
  assert.equal(PLATFORM_EXPORT_PROFILES.length, 4);
  const yt4k = getPlatformProfile('youtube-4k');
  assert.equal(yt4k.prefs.resolution, '2160');
  assert.equal(yt4k.prefs.fps, 60);
  const reels = getPlatformProfile('reels-vertical');
  assert.equal(reels.prefs.aspectOverride, '9:16');
  assert.equal(reels.prefs.verticalTrack, true);
  assert.equal(getPlatformProfile('docs-gif').prefs.format, 'gif');
});

// =============================================================================
// 5. History round-trip & Full Compositor Phase 3 Integration
// =============================================================================
test('history: snapshotProject + applySnapshot round-trip annotations, chapters, and preserve watermarkImage', () => {
  const fakeImg = { naturalWidth: 64, naturalHeight: 64, src: 'data:image/png;base64,AA==' };
  const project = {
    segments: [{ inMs: 0, outMs: 5000 }],
    zooms: [],
    redactions: [],
    annotations: [createAnnotation(500, 2000, { text: 'Step 1', stepNum: 1 })],
    chapters: [{ t: 1000, title: 'Overview' }],
    keys: [],
    settings: {
      ...defaultBrandingSettings(),
      watermarkEnabled: true,
      watermarkText: 'ArcMotion',
      watermarkImage: fakeImg,
    },
  };

  const snap = snapshotProject(project, { selectedAnnIdx: 0 });
  assert.equal('watermarkImage' in snap.settings, false, 'strips non-serializable watermarkImage');
  assert.equal(snap.annotations.length, 1);
  assert.equal(snap.chapters.length, 1);
  assert.equal(snap.selectedAnnIdx, 0);

  // Mutate project then restore snapshot
  project.annotations = [];
  project.chapters = [];
  project.settings.watermarkText = 'Changed';
  applySnapshot(project, snap);

  assert.equal(project.annotations.length, 1);
  assert.equal(project.annotations[0].text, 'Step 1');
  assert.equal(project.chapters.length, 1);
  assert.equal(project.settings.watermarkText, 'ArcMotion');
  assert.equal(project.settings.watermarkImage, fakeImg, 'preserves live watermarkImage element');
});

test('compositor renderFrame runs cleanly with macOS Window Chrome + 2.5D Tilt + Callout Arrow + Intro Card + Watermark', () => {
  const ctx = makeMockCtx(1920, 1080);
  const prevOffscreen = globalThis.OffscreenCanvas;
  const offscreenLog = [];
  globalThis.OffscreenCanvas = class MockOffscreenCanvas {
    constructor(w, h) {
      this.width = w;
      this.height = h;
      this._ctx = makeMockCtx(w, h);
      offscreenLog.push(this._ctx);
    }
    getContext() { return this._ctx; }
  };

  try {
    const project = {
      name: 'ArcMotion Demo',
      videoW: 1920,
      videoH: 1080,
      durationMs: 10000,
      trim: { inMs: 0, outMs: 10000 },
      video: { readyState: 4, videoWidth: 1920, videoHeight: 1080 },
      cursorExcluded: true,
      cursorRaw: [{ t: 0, x: 0.3, y: 0.3 }, { t: 2000, x: 0.6, y: 0.5 }],
      cursorSmooth: [{ t: 0, x: 0.3, y: 0.3 }, { t: 2000, x: 0.6, y: 0.5 }],
      clicks: [],
      zooms: [],
      cameraPath: [{ t: 0, level: 1, cx: 0.5, cy: 0.5 }, { t: 10000, level: 1, cx: 0.5, cy: 0.5 }],
      redactions: [],
      annotations: [
        createAnnotation(500, 3500, { kind: 'arrow', text: 'Deploy Button', stepNum: 1, x: 0.3, y: 0.3, tx: 0.55, ty: 0.5 }),
      ],
      keys: [],
    };

    const settings = {
      ...defaultMotionAndVisualSettings(),
      ...defaultBrandingSettings(),
      outputW: 1920,
      outputH: 1080,
      padding: 72,
      radius: 16,
      shadow: 55,
      backgroundId: 'solid-obsidian',
      tiltMode: 'hero',
      tiltIntensity: 0.6,
      windowChrome: 'dark',
      windowChromeTitle: 'studio.arcmotion.app',
      watermarkEnabled: true,
      watermarkText: 'arcmotion.app',
      introCardEnabled: true,
      introCardTitle: 'Meet ArcMotion v2',
      introCardDurationMs: 2500,
    };

    renderFrame(ctx, project, 1000, settings);

    const mainTexts = ctx.ops.filter((o) => Array.isArray(o) && o[0] === 'fillText').map((o) => o[1]);
    assert.ok(mainTexts.includes('Deploy Button'), 'Callout arrow label rendered on tilted scene');
    assert.ok(mainTexts.includes('Meet ArcMotion v2'), 'Intro title card rendered');
    assert.ok(mainTexts.includes('arcmotion.app'), 'Corner brand watermark rendered');

    const offscreenTexts = offscreenLog.flatMap((c) => c.ops)
      .filter((o) => Array.isArray(o) && o[0] === 'fillText')
      .map((o) => o[1]);
    assert.ok(offscreenTexts.includes('studio.arcmotion.app'), 'macOS window chrome title rendered inside tilted card');
  } finally {
    if (prevOffscreen === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = prevOffscreen;
  }
});
