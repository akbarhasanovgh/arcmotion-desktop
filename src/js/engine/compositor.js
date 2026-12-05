// compositor.js — THE CORE. Pure, deterministic canvas renderer.
//
// renderFrame(ctx, project, timeMs, settings) draws, in order:
//   background → drop shadow → rounded-corner padded video frame →
//   zoom transform → click ripples.
//   (Native OS cursor is left in the captured video; no synthetic overlay.)
//
// Everything is a pure function of (project, timeMs, settings), so the
// realtime preview and the offline export are pixel-identical.

import { paintBackground, BG_VIDEO_ID, CUSTOM_IMAGE_ID, BACKGROUNDS, loadWallpaperImage } from './backgrounds.js';
import { zoomAt } from './autozoom.js';
import { cameraAt } from './cameraplan.js';
import { sampleAt, easeInOut } from './springs.js';
import { getCursorPositionAt } from './CursorEvaluator.js';
import { rawPositionAt } from './CursorTrajectoryProcessor.js';
import { drawCursor, clickPressScaleAt, cursorVelocityTilt } from './CursorRenderer.js';
import { eraseNativeCursor, shouldEraseNativeCursor, eraseRadiusFor } from './CursorEraser.js';
import { activeRedactionsAt } from './redactions.js';
import { drawKeystrokeHud } from './keystrokes.js';
import {
  computeMotionBlurSamples,
  computeCardTilt,
  projectPoint25D,
  drawTiltedCardCanvas,
  drawTiltedCardShadow,
} from './motionfx.js';
import {
  computeWebcamRect,
  computeWebcamSourceCrop,
  paintWebcamContent,
} from './webcamstudio.js';
import {
  windowChromeHeight,
  drawWindowChromeBar,
  drawTitleCards,
  drawWatermark,
} from './branding.js';
import { drawAnnotations } from './annotations.js';

const RIPPLE_MS = 550;

// Reusable offscreen caches (browser/Electron only; gracefully skipped in Node).
let _bgCacheCanvas = null;
let _bgCacheKey = '';
let _shadowCacheCanvas = null;
let _shadowCacheKey = '';
let _redactCanvas = null;
let _redactBlurCanvas = null;
let _motionSampleCanvas = null;
let _cardTiltCanvas = null;

function makeScratchCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(Math.max(1, w), Math.max(1, h));
  }
  if (typeof document !== 'undefined' && document.createElement) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, w);
    c.height = Math.max(1, h);
    return c;
  }
  return null;
}

function isStaticBgReady(settings) {
  if (!settings || settings.backgroundId === BG_VIDEO_ID) return false;
  if (settings.backgroundId === CUSTOM_IMAGE_ID) {
    const img = settings.bgImage;
    return !!(img && (img.complete !== false) && (img.naturalWidth || img.width));
  }
  const preset = BACKGROUNDS.find((b) => b.id === settings.backgroundId);
  if (preset && preset.src) {
    const img = loadWallpaperImage(preset.src);
    return !!(img && img.complete && (img.naturalWidth || img.width));
  }
  return true;
}

function bgCacheKeyFor(W, H, settings) {
  const g = settings.bgGradient || {};
  const imgTag = settings.backgroundId === CUSTOM_IMAGE_ID && settings.bgImage
    ? `${settings.bgImage.naturalWidth || settings.bgImage.width}x${settings.bgImage.naturalHeight || settings.bgImage.height}:${settings.bgImage.src ? settings.bgImage.src.slice(-32) : 'img'}`
    : '';
  return `${W}x${H}|${settings.backgroundId || ''}|${settings.bgBlur || 0}|${settings.bgColor || ''}|${g.c1 || ''}|${g.c2 || ''}|${g.angle ?? ''}|${imgTag}`;
}

/**
 * Paint background using a 1-slot offscreen bitmap cache for static wallpapers,
 * gradients, solid colors, and blurred images. Eliminates redundant 4K/8K
 * Gaussian blur & wallpaper scaling on every frame during export & playback.
 */
function paintCachedBackground(ctx, W, H, settings, timeMs) {
  if (!isStaticBgReady(settings)) {
    paintBackground(ctx, W, H, settings, timeMs);
    return;
  }
  const key = bgCacheKeyFor(W, H, settings);
  if (_bgCacheCanvas && _bgCacheKey === key) {
    ctx.drawImage(_bgCacheCanvas, 0, 0);
    return;
  }
  const scratch = (_bgCacheCanvas && _bgCacheCanvas.width === W && _bgCacheCanvas.height === H)
    ? _bgCacheCanvas
    : makeScratchCanvas(W, H);
  if (!scratch) {
    paintBackground(ctx, W, H, settings, timeMs);
    return;
  }
  const sctx = scratch.getContext('2d', { alpha: false });
  if (!sctx) {
    paintBackground(ctx, W, H, settings, timeMs);
    return;
  }
  paintBackground(sctx, W, H, settings, timeMs);
  _bgCacheCanvas = scratch;
  _bgCacheKey = key;
  ctx.drawImage(scratch, 0, 0);
}

/**
 * Draw the card drop shadow via an offscreen bitmap cache.
 * At 4K/8K `shadowBlur` reaches 180–360px and costs 20–60ms per frame in Skia;
 * caching the static shadow bitmap reduces it to a <0.5ms GPU blit.
 */
function drawCachedCardShadow(ctx, W, H, drawX, drawY, drawW, drawH, radius, shadow, k) {
  const s = shadow / 100;
  const blur = (12 + s * 80) * k;
  const offY = (6 + s * 26) * k;
  const key = `${W}x${H}|${Math.round(drawX)}|${Math.round(drawY)}|${Math.round(drawW)}|${Math.round(drawH)}|${radius.toFixed(1)}|${shadow}`;
  if (_shadowCacheCanvas && _shadowCacheKey === key) {
    ctx.drawImage(_shadowCacheCanvas, 0, 0);
    return;
  }
  const scratch = (_shadowCacheCanvas && _shadowCacheCanvas.width === W && _shadowCacheCanvas.height === H)
    ? _shadowCacheCanvas
    : makeScratchCanvas(W, H);
  if (!scratch) {
    ctx.save();
    ctx.shadowColor = `rgba(0, 0, 0, ${0.25 + s * 0.55})`;
    ctx.shadowBlur = blur;
    ctx.shadowOffsetY = offY;
    ctx.fillStyle = '#000';
    squirclePath(ctx, drawX, drawY, drawW, drawH, radius);
    ctx.fill();
    ctx.restore();
    return;
  }
  const sctx = scratch.getContext('2d');
  if (!sctx) {
    ctx.save();
    ctx.shadowColor = `rgba(0, 0, 0, ${0.25 + s * 0.55})`;
    ctx.shadowBlur = blur;
    ctx.shadowOffsetY = offY;
    ctx.fillStyle = '#000';
    squirclePath(ctx, drawX, drawY, drawW, drawH, radius);
    ctx.fill();
    ctx.restore();
    return;
  }
  sctx.clearRect(0, 0, W, H);
  sctx.save();
  sctx.shadowColor = `rgba(0, 0, 0, ${0.25 + s * 0.55})`;
  sctx.shadowBlur = blur;
  sctx.shadowOffsetY = offY;
  sctx.fillStyle = '#000';
  squirclePath(sctx, drawX, drawY, drawW, drawH, radius);
  sctx.fill();
  sctx.restore();
  _shadowCacheCanvas = scratch;
  _shadowCacheKey = key;
  ctx.drawImage(scratch, 0, 0);
}

// Auto-hide static cursor helpers (kept for tests / legacy settings).
const AUTO_HIDE_MS = 2500;
const FADE_OUT_MS = 400;
const FADE_IN_MS = 250;
const STATIC_SPEED = 0.02; // normalized units / second considered "still"

// Loop-cursor: ease back toward the first position over the final window.
const LOOP_MS = 800;

/**
 * @param {CanvasRenderingContext2D} ctx  target 2D context
 * @param {object} project  Project (see ARCHITECTURE.md data contract);
 *                          project.video must be a ready HTMLVideoElement
 *                          seeked to `timeMs`.
 * @param {number} timeMs   time in recording space
 * @param {object} settings render settings (padding, radius, shadow, ...)
 */
export function renderFrame(ctx, project, timeMs, settings) {
  const W = settings.outputW;
  const H = settings.outputH;

  ctx.save();
  ctx.clearRect(0, 0, W, H);

  // Deterministic cinema shutter Zoom Motion Blur: zero overhead on static frames;
  // during fast zoom/pan transitions blends exact weighted sub-frame camera poses.
  const blurPlan = computeMotionBlurSamples(
    (t) => cameraFor(project, t, settings),
    timeMs,
    {
      enabled: !!settings.motionBlurEnabled,
      strength: settings.motionBlurStrength,
      maxSamples: W > 2560 ? 5 : 7,
    }
  );

  if (blurPlan.active && blurPlan.samples.length > 1) {
    const sampleScratch =
      _motionSampleCanvas && _motionSampleCanvas.width === W && _motionSampleCanvas.height === H
        ? _motionSampleCanvas
        : makeScratchCanvas(W, H);
    const sctx = sampleScratch && sampleScratch.getContext('2d', { alpha: false });
    if (sampleScratch && sctx) {
      _motionSampleCanvas = sampleScratch;
      const samples = blurPlan.samples;
      // Sample 0 paints directly onto ctx at alpha 1.
      paintCachedBackground(ctx, W, H, settings, timeMs);
      renderScene(ctx, project, timeMs, settings, samples[0].timeMs);
      let cumW = samples[0].weight;

      for (let i = 1; i < samples.length; i++) {
        const s = samples[i];
        sctx.clearRect(0, 0, W, H);
        paintCachedBackground(sctx, W, H, settings, timeMs);
        renderScene(sctx, project, timeMs, settings, s.timeMs);
        cumW += s.weight;
        ctx.save();
        ctx.globalAlpha = s.weight / cumW;
        ctx.drawImage(sampleScratch, 0, 0);
        ctx.restore();
      }
    } else {
      paintCachedBackground(ctx, W, H, settings, timeMs);
      renderScene(ctx, project, timeMs, settings, timeMs);
    }
  } else {
    // 1) Background — painted via static bitmap cache when static (huge 4K/8K
    //    speedup); video backgrounds paint live per frame.
    paintCachedBackground(ctx, W, H, settings, timeMs);
    renderScene(ctx, project, timeMs, settings, timeMs);
  }

  ctx.restore();

  // Webcam overlay — screen space, supports circle/square/4:3/16:9,
  // Full-Screen Intro/Outro transitions, portrait background blur & warmth.
  drawWebcamOverlay(ctx, project, settings, timeMs);

  // Keystroke & Shortcut HUD — drawn in screen space so pills stay crisp
  // and readable even during deep camera zooms.
  drawKeystrokeHud(ctx, project, timeMs, settings);

  // Smart Freeze-Frame callout badge (when inside an annotated freeze hold).
  drawFreezeCallout(ctx, settings);

  // Intro / Outro animated hero title cards.
  drawTitleCards(ctx, project, timeMs, settings);

  // Corner brand watermark (text and/or uploaded logo image).
  drawWatermark(ctx, project, settings);
}

/**
 * Camera transform at a time: the baked director path (project.cameraPath)
 * when present, else the legacy per-region zoom evaluation. Pure function,
 * shared by preview and export.
 */
export function cameraFor(project, timeMs, settings) {
  if (!settings.zoomEnabled) return { level: 1, cx: 0.5, cy: 0.5 };
  if (project.cameraPath && project.cameraPath.length > 0) {
    return cameraAt(project.cameraPath, timeMs);
  }
  return zoomAt(project.zooms || [], timeMs, settings.zoomIntensity);
}

// One full scene pass (everything except background + webcam + HUD) at a
// given camera time. Pure function of (project, timeMs, settings, camTimeMs).
function renderScene(ctx, project, timeMs, settings, camTimeMs = timeMs) {
  const W = settings.outputW;
  const H = settings.outputH;

  ctx.save();

  // Settings with absolute pixel values (padding, radius, shadow) are
  // authored against a 1920×1080 reference canvas. Scale them by `k` so any
  // output resolution (720p…8K, or source-aspect) composes identically.
  const k = Math.min(W / 1920, H / 1080);

  // 2) Layout: fit the video inside the padded area, preserving aspect (or
  //    using smart vertical tracking when exporting/previewing 9:16 portrait).
  const { x: drawX, y: drawY, w: drawW, h: drawH, verticalCrop } = layoutRect(project, settings);

  // 3) Zoom transform: scale the whole framed video about the camera target.
  //    Integer pivot reduces subpixel shimmer during cursor-follow / zoom-out
  //    (high-frequency sparkle burns H.264 bitrate → macroblocks).
  const zoom = cameraFor(project, camTimeMs, settings);
  const fullSc = sourceCrop(project);
  const curSmooth = cursorPosAt(project, timeMs, settings);
  // Compute effective focus X in 0..1 source space for vertical smart framing.
  let focusX = 0.5;
  if (verticalCrop) {
    focusX = zoom.level > 1.01 ? zoom.cx : (curSmooth ? curSmooth.x : zoom.cx);
  }
  const activeSc = verticalCrop
    ? verticalFocusCrop(fullSc, drawW, drawH, focusX)
    : fullSc;

  const chromeH = windowChromeHeight(settings, k);
  const chromeFrac = chromeH > 0 ? Math.min(0.18, chromeH / Math.max(1, drawH)) : 0;

  // Map normalized 0..1 full-card coordinate (nx, ny) → card-local 0..1 (u, v),
  // accounting for optional macOS Window Chrome title bar height cleanly.
  const normToCardUV = (nx, ny) => {
    const srcPx = fullSc.sx + nx * fullSc.sw;
    const srcPy = fullSc.sy + ny * fullSc.sh;
    const vVid = (srcPy - activeSc.sy) / Math.max(1, activeSc.sh);
    return {
      u: (srcPx - activeSc.sx) / Math.max(1, activeSc.sw),
      v: chromeFrac + vVid * (1 - chromeFrac),
    };
  };
  const normToCanvasX = (nx) => drawX + normToCardUV(nx, 0).u * drawW;
  const normToCanvasY = (ny) => drawY + normToCardUV(0, ny).v * drawH;

  if (zoom.level > 1.001) {
    // Target point in canvas space (zoom.cx/cy are normalized video coords).
    const tx = Math.round(normToCanvasX(zoom.cx));
    const ty = Math.round(normToCanvasY(zoom.cy));
    ctx.translate(tx, ty);
    ctx.scale(zoom.level, zoom.level);
    ctx.translate(-tx, -ty);
  }

  // Optional 2.5D Perspective Tilt (static 'hero' or camera-reactive 'dynamic').
  const prevZoom = settings.tiltMode === 'dynamic'
    ? cameraFor(project, Math.max(0, camTimeMs - 32), settings)
    : null;
  const tilt = computeCardTilt(settings, zoom, prevZoom, curSmooth);
  const radius = settings.radius * k;
  const videoSrc = drawableVideoSource(project);

  // Paint the framed card contents (video + native cursor erase + redactions +
  // inset + subtle border) either directly into `ctx` (flat path) or into a
  // reusable offscreen card buffer when 2.5D perspective tilt is active.
  const paintCardContents = (targetCtx, ox, oy, cw, ch) => {
    const barH = chromeFrac > 0 ? Math.round(ch * chromeFrac) : 0;
    const vidY = oy + barH;
    const vidH = Math.max(1, ch - barH);

    targetCtx.save();
    squirclePath(targetCtx, ox, oy, cw, ch, radius);
    targetCtx.clip();

    if (barH > 0) {
      drawWindowChromeBar(targetCtx, ox, oy, cw, barH, settings, k);
    }

    if (videoSrc) {
      const prevSmooth = targetCtx.imageSmoothingEnabled;
      const prevQuality = targetCtx.imageSmoothingQuality;
      targetCtx.imageSmoothingEnabled = true;
      targetCtx.imageSmoothingQuality = 'high';
      targetCtx.drawImage(videoSrc, activeSc.sx, activeSc.sy, activeSc.sw, activeSc.sh, ox, vidY, cw, vidH);

      // Erase baked-in native OS cursor at raw capture coordinates before
      // drawing crisp vector cursor (eliminates ghost-cursor double rendering).
      if (settings.vectorCursor && shouldEraseNativeCursor(project, settings)) {
        const rawCur = rawPositionAt(project.cursorRaw || [], timeMs);
        if (rawCur) {
          const uv = normToCardUV(rawCur.x, rawCur.y);
          if (uv.u >= -0.05 && uv.u <= 1.05 && uv.v >= -0.05 && uv.v <= 1.05) {
            const rx = ox + uv.u * cw;
            const ry = oy + uv.v * ch;
            eraseNativeCursor(
              targetCtx,
              rx,
              ry,
              eraseRadiusFor(cw, k),
              { x: ox, y: vidY, w: cw, h: vidH }
            );
          }
        }
      }

      // 5a) Privacy Redaction / Blur Boxes — rendered inside the video clip and
      //     zoom transform so redacted secrets stay pixel-locked during pans/zooms.
      const activeBlurs = activeRedactionsAt(project.redactions, timeMs);
      if (activeBlurs.length > 0) {
        drawRedactions(targetCtx, videoSrc, activeBlurs, fullSc, activeSc, ox, vidY, cw, vidH, k);
      }

      targetCtx.imageSmoothingEnabled = prevSmooth;
      targetCtx.imageSmoothingQuality = prevQuality;
    } else {
      targetCtx.fillStyle = '#000';
      targetCtx.fillRect(ox, vidY, cw, vidH);
    }
    targetCtx.restore();

    // 5b) Inset frame: an inner stroke floating just inside the video edge.
    const insetPx = (settings.inset || 0) * k;
    const insetOpacity = settings.insetOpacity != null ? settings.insetOpacity : 1;
    if (insetPx > 0.5 && insetOpacity > 0.01) {
      targetCtx.save();
      squirclePath(targetCtx, ox, oy, cw, ch, radius);
      targetCtx.clip();
      targetCtx.globalAlpha *= insetOpacity;
      targetCtx.strokeStyle = settings.insetColor || '#ffffff';
      targetCtx.lineWidth = Math.max(1, insetPx * 0.35);
      const inR = Math.max(0, radius - insetPx);
      squirclePath(
        targetCtx,
        ox + insetPx, oy + insetPx,
        cw - insetPx * 2, ch - insetPx * 2,
        inR
      );
      targetCtx.stroke();
      targetCtx.restore();
    }

    // Subtle inner border for definition on light backgrounds (1px at 1080p).
    const bw = Math.max(1, k);
    targetCtx.save();
    squirclePath(targetCtx, ox + bw / 2, oy + bw / 2, cw - bw, ch - bw, radius);
    targetCtx.strokeStyle = 'rgba(255,255,255,0.09)';
    targetCtx.lineWidth = bw;
    targetCtx.stroke();
    targetCtx.restore();
  };

  const needOffscreenErase =
    !!(settings.vectorCursor && shouldEraseNativeCursor(project, settings) && zoom.level > 1.001);

  let usedTilt = false;
  let usedOffscreenCard = false;
  if (tilt.active || needOffscreenErase) {
    const cw = Math.max(8, Math.round(drawW));
    const ch = Math.max(8, Math.round(drawH));
    const scratch =
      _cardTiltCanvas && _cardTiltCanvas.width === cw && _cardTiltCanvas.height === ch
        ? _cardTiltCanvas
        : makeScratchCanvas(cw, ch);
    const tctx = scratch && scratch.getContext('2d');
    if (scratch && tctx) {
      _cardTiltCanvas = scratch;
      tctx.clearRect(0, 0, cw, ch);
      paintCardContents(tctx, 0, 0, cw, ch);
      if (tilt.active) {
        if (settings.shadow > 0) {
          drawTiltedCardShadow(ctx, drawX, drawY, drawW, drawH, tilt.yawDeg, tilt.pitchDeg, settings.shadow, k);
        }
        drawTiltedCardCanvas(ctx, scratch, drawX, drawY, drawW, drawH, tilt.yawDeg, tilt.pitchDeg, k);
        usedTilt = true;
      } else {
        if (settings.shadow > 0) {
          drawCachedCardShadow(ctx, W, H, drawX, drawY, drawW, drawH, radius, settings.shadow, k);
        }
        ctx.drawImage(scratch, drawX, drawY, drawW, drawH);
      }
      usedOffscreenCard = true;
    }
  }

  if (!usedOffscreenCard) {
    // 4) Drop shadow behind the flat video card (bitmap-cached for 4K/8K speed).
    if (settings.shadow > 0) {
      drawCachedCardShadow(ctx, W, H, drawX, drawY, drawW, drawH, radius, settings.shadow, k);
    }
    paintCardContents(ctx, drawX, drawY, drawW, drawH);
  }

  // Helper mapping normalized 0..1 screen coordinate onto the (flat or tilted) card surface.
  const projectNorm = (nx, ny) => {
    const uv = normToCardUV(nx, ny);
    if (usedTilt) {
      return projectPoint25D(uv.u, uv.v, drawX, drawY, drawW, drawH, tilt.yawDeg, tilt.pitchDeg);
    }
    return { x: drawX + uv.u * drawW, y: drawY + uv.v * drawH, scale: 1 };
  };

  // 6) Click ripples (pixel-locked to tilted or flat card plane).
  if (settings.clickRipple !== false) {
    const clicks = project.clicks || [];
    for (const c of clicks) {
      const age = timeMs - c.t;
      if (age < 0 || age > RIPPLE_MS) continue;
      const f = age / RIPPLE_MS;
      const pt = projectNorm(c.x, c.y);
      const rad = (8 + f * 42) * (settings.cursorScale || 1) * k * pt.scale;
      ctx.save();
      ctx.globalAlpha *= (1 - f) * 0.8;
      ctx.strokeStyle = '#a5b4fc';
      ctx.lineWidth = (3 * (1 - f) + 1) * k;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, rad, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  // 7) Crisp Vector Cursor + Smooth Glide + Idle Auto-Hide + Click Press Animation.
  if (settings.vectorCursor && !settings.hideCursorAll && curSmooth) {
    const path =
      project.cursorSmooth && project.cursorSmooth.length > 0
        ? project.cursorSmooth
        : project.cursorRaw || [];
    const alpha = settings.autoHideStaticCursor ? cursorAlphaAt(path, timeMs) : 1;
    if (alpha > 0.01) {
      const uv = normToCardUV(curSmooth.x, curSmooth.y);
      if (uv.u >= -0.02 && uv.u <= 1.02 && uv.v >= -0.02 && uv.v <= 1.02) {
        const pt = projectNorm(curSmooth.x, curSmooth.y);
        const pBefore = cursorPosAt(project, Math.max(0, timeMs - 16), settings);
        const pAfter = cursorPosAt(project, timeMs + 16, settings);
        const tiltRad = cursorVelocityTilt(pBefore, pAfter, 32, settings.rotateOnMove || 0);
        const pressScale = clickPressScaleAt(project.clicks, timeMs);
        const curScale = (settings.cursorScale || 1.4) * k * pt.scale;
        ctx.save();
        ctx.globalAlpha *= alpha;
        drawCursor(ctx, pt.x, pt.y, curScale, tiltRad, settings.cursorStyle || 'mac', pressScale);
        ctx.restore();
      }
    }
  }

  // 8) Timed Callout Annotations (arrows, spotlight rings, step badges) —
  //    projected onto the flat or 2.5D-tilted card plane so they stay locked!
  if (Array.isArray(project.annotations) && project.annotations.length > 0) {
    drawAnnotations(
      ctx,
      project.annotations,
      timeMs,
      projectNorm,
      { x: drawX, y: drawY, w: drawW, h: drawH },
      k
    );
  }

  ctx.restore();
}

/**
 * Cursor position at a time, honoring the loop-cursor option: within the
 * final LOOP_MS of the kept range, ease back toward the position at the
 * start of the kept range (for seamless social-media loops). Deterministic.
 */
export function cursorPosAt(project, timeMs, settings) {
  const path =
    project.cursorSmooth?.length > 0 ? project.cursorSmooth : project.cursorRaw || [];
  const cur = getCursorPositionAt(path, timeMs);
  if (!cur || !settings.loopCursor) return cur;
  const startMs = (project.trim && project.trim.inMs) || 0;
  const endMs = (project.trim && project.trim.outMs) || project.durationMs || 0;
  if (!(endMs > startMs + LOOP_MS) || timeMs <= endMs - LOOP_MS) return cur;
  const first = sampleAt(path, startMs);
  if (!first) return cur;
  const f = easeInOut((timeMs - (endMs - LOOP_MS)) / LOOP_MS);
  return { x: cur.x + (first.x - cur.x) * f, y: cur.y + (first.y - cur.y) * f };
}

/**
 * Auto-hide-static-cursor opacity at a time — a pure function of the
 * precomputed cursorSmooth path, so preview and export agree exactly.
 *
 * Stationary for > AUTO_HIDE_MS → fade out over FADE_OUT_MS; when movement
 * resumes, fade back in over FADE_IN_MS from whatever opacity the fade-out
 * had reached.
 */
export function cursorAlphaAt(samples, t) {
  if (!samples || samples.length < 2) return 1;

  // Index of the last sample at or before t.
  let lo = 0;
  let hi = samples.length - 1;
  if (t <= samples[0].t) return 1;
  if (t > samples[hi].t) t = samples[hi].t;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= t) lo = mid;
    else hi = mid;
  }

  const speedAt = (i) => {
    const a = samples[Math.max(0, i - 1)];
    const b = samples[i];
    const dt = Math.max(1, b.t - a.t) / 1000;
    return Math.hypot(b.x - a.x, b.y - a.y) / dt;
  };

  // Walk back through the current static stretch (if any).
  let i = lo;
  while (i > 0 && speedAt(i) < STATIC_SPEED) i--;
  const staticFor = t - samples[i].t;

  if (staticFor >= AUTO_HIDE_MS) {
    return 1 - clamp01((staticFor - AUTO_HIDE_MS) / FADE_OUT_MS);
  }

  // Currently moving (or only briefly still). If the movement started less
  // than FADE_IN_MS ago AND the cursor was faded before it, ease back in.
  // The backward scan bails out as soon as the moving stretch is older than
  // the fade-in window (alpha is already 1 then).
  let m = i;
  while (m > 0 && speedAt(m) >= STATIC_SPEED) {
    if (t - samples[m].t >= FADE_IN_MS) return 1;
    m--;
  }
  const moveStartT = samples[m].t;
  if (t - moveStartT >= FADE_IN_MS) return 1;

  // Measure the static stretch that preceded the movement.
  let sIdx = m;
  const scanLimit = moveStartT - (AUTO_HIDE_MS + FADE_OUT_MS + 1000);
  while (sIdx > 0 && speedAt(sIdx) < STATIC_SPEED && samples[sIdx].t > scanLimit) sIdx--;
  const priorStatic = moveStartT - samples[sIdx].t;
  if (priorStatic < AUTO_HIDE_MS) return 1;

  const alphaAtMoveStart = 1 - clamp01((priorStatic - AUTO_HIDE_MS) / FADE_OUT_MS);
  const f = clamp01((t - moveStartT) / FADE_IN_MS);
  return alphaAtMoveStart + (1 - alphaAtMoveStart) * f;
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

/**
 * Canvas image source for the main recording: a live HTMLVideoElement, or a
 * VideoFrame wrapped by the offline exporter (`__exportVideoFrame`).
 *
 * Preview/playback MUST use the HTMLVideoElement path (cheap drawImage).
 * SequentialSourceDecoder / VideoFrame is export-only — never install a
 * decoder on project.video for the editor preview loop.
 *
 * Ownership: when the source is a VideoFrame, the compositor only borrows it
 * for synchronous drawImage calls inside renderFrame. It never close()s the
 * frame — the exporter (owner from SequentialSourceDecoder.frameAt) must
 * close after composite completes.
 */
function drawableVideoSource(project) {
  const v = project && project.video;
  if (!v) return null;
  // Export-only wrappers (never used by the live preview loop).
  if (v.__exportVideoFrame) {
    const f = v.__exportVideoFrame;
    // Skip closed/invalid frames rather than throwing inside rAF.
    if (f && typeof f.closed === 'boolean' && f.closed) return null;
    return f;
  }
  if (typeof VideoFrame !== 'undefined' && v instanceof VideoFrame) {
    if (typeof v.closed === 'boolean' && v.closed) return null;
    return v;
  }
  // Live preview: HTMLVideoElement with decoded data.
  if (typeof v.readyState === 'number' && v.readyState >= 2) return v;
  return null;
}

/**
 * Webcam CanvasImageSource: prefer an explicit export VideoFrame, then a
 * wrapped `__exportVideoFrame` on cam.video, else the live <video>.
 * Same borrow-only ownership as drawableVideoSource — compositor does not close.
 */
function drawableCamSource(cam) {
  if (!cam) return null;
  if (cam.__exportVideoFrame) {
    const f = cam.__exportVideoFrame;
    if (f && typeof f.closed === 'boolean' && f.closed) return null;
    return f;
  }
  const v = cam.video;
  if (!v) return null;
  if (v.__exportVideoFrame) {
    const f = v.__exportVideoFrame;
    if (f && typeof f.closed === 'boolean' && f.closed) return null;
    return f;
  }
  if (typeof VideoFrame !== 'undefined' && v instanceof VideoFrame) {
    if (typeof v.closed === 'boolean' && v.closed) return null;
    return v;
  }
  return v;
}

/**
 * Source rect (in video pixels) the compositor samples from — the whole frame,
 * or the normalized `project.crop = {x,y,w,h}` for area recordings.
 */
export function sourceCrop(project) {
  const vw = project.videoW || 1920;
  const vh = project.videoH || 1080;
  const c = project.crop;
  if (!c || !(c.w > 0.005) || !(c.h > 0.005)) {
    return { sx: 0, sy: 0, sw: vw, sh: vh };
  }
  // Integer pixel rects — fractional source samples shimmer under zoom motion.
  const sx = Math.max(0, Math.min(vw - 8, Math.round(c.x * vw)));
  const sy = Math.max(0, Math.min(vh - 8, Math.round(c.y * vh)));
  const sw = Math.max(8, Math.min(vw - sx, Math.round(c.w * vw)));
  const sh = Math.max(8, Math.min(vh - sy, Math.round(c.h * vh)));
  return { sx, sy, sw, sh };
}

/**
 * Resolve webcam bubble placement + size in output pixels.
 * camX/camY are 0..1 anchors inside the padded frame (0,0 = top-left).
 * Legacy camPos strings still work when camX/camY are unset.
 * When zoomLevel > 1, size blends toward camZoomSize.
 */
export function webcamLayout(settings, zoomLevel = 1) {
  const W = settings.outputW;
  const H = settings.outputH;
  const k = Math.min(W / 1920, H / 1080);
  const margin = 30 * k;

  const baseFrac = settings.camSize != null ? settings.camSize : 0.28;
  const zoomFrac = settings.camZoomSize != null ? settings.camZoomSize : baseFrac;
  const blend = zoomLevel > 1.02
    ? Math.min(1, (zoomLevel - 1) / 0.75)
    : 0;
  const frac = baseFrac + (zoomFrac - baseFrac) * blend;
  // Integer size/position — fractional PIP rects shimmer under camZoomSize
  // blends during zoom and burn encoder bitrate as edge noise.
  const size = Math.max(Math.round(48 * k), Math.round(frac * H));

  const { ax, ay } = camAnchor(settings);
  const maxX = Math.max(0, W - 2 * margin - size);
  const maxY = Math.max(0, H - 2 * margin - size);
  const x = Math.round(margin + maxX * ax);
  const y = Math.round(margin + maxY * ay);

  const roundPct = settings.camRound != null ? settings.camRound : 50;
  const radius = Math.round((size / 2) * Math.min(1, Math.max(0, roundPct / 50)));

  return { x, y, size, radius, margin, ax, ay };
}

/** Map camPos preset → 0..1 anchors; prefer explicit camX/camY when set. */
export function camAnchor(settings) {
  if (
    typeof settings.camX === 'number' &&
    typeof settings.camY === 'number' &&
    Number.isFinite(settings.camX) &&
    Number.isFinite(settings.camY)
  ) {
    return {
      ax: Math.min(1, Math.max(0, settings.camX)),
      ay: Math.min(1, Math.max(0, settings.camY)),
    };
  }
  return camPosToAnchor(settings.camPos || 'br');
}

export function camPosToAnchor(pos) {
  switch (pos) {
    case 'tl': return { ax: 0, ay: 0 };
    case 'tc': return { ax: 0.5, ay: 0 };
    case 'tr': return { ax: 1, ay: 0 };
    case 'ml': return { ax: 0, ay: 0.5 };
    case 'c':  return { ax: 0.5, ay: 0.5 };
    case 'mr': return { ax: 1, ay: 0.5 };
    case 'bl': return { ax: 0, ay: 1 };
    case 'bc': return { ax: 0.5, ay: 1 };
    case 'br':
    default:   return { ax: 1, ay: 1 };
  }
}

/** Nearest 3×3 preset for a free-drag anchor (or 'custom' if far from all). */
export function nearestCamPos(ax, ay, snap = 0.12) {
  const presets = ['tl', 'tc', 'tr', 'ml', 'c', 'mr', 'bl', 'bc', 'br'];
  let best = 'custom';
  let bestD = snap;
  for (const p of presets) {
    const a = camPosToAnchor(p);
    const d = Math.hypot(a.ax - ax, a.ay - ay);
    if (d <= bestD) {
      bestD = d;
      best = p;
    }
  }
  return best;
}

/**
 * Resolve full Webcam Studio layout rect `{ x, y, w, h, radius, fullBlend, aspect, margin }`
 * at `timeMs`, including aspect ratio ('circle'|'square'|'4:3'|'16:9') and
 * smooth Full-Screen Intro/Outro interpolation. Shared by compositor and drag hit-testing.
 */
export function webcamRectAt(project, timeMs, settings, zoomLevel = 1) {
  const base = webcamLayout(settings, zoomLevel);
  return computeWebcamRect(project, timeMs, settings, base);
}

/**
 * Webcam Studio overlay: supports circle/square/4:3/16:9 shapes, Full-Screen
 * Intro/Outro smooth auto-transitions, Studio Portrait Background Blur,
 * color warmth polish, auto-framing digital zoom, and custom border styles.
 */
function drawWebcamOverlay(ctx, project, settings, timeMs = 0) {
  const cam = project.webcam;
  if (!cam || settings.camHide) return;
  const camSrc = drawableCamSource(cam);
  if (!camSrc) return;
  const isExportFrame = !!(cam.__exportVideoFrame || (cam.video && cam.video.__exportVideoFrame));
  if (camSrc.readyState != null && camSrc.readyState < 2 && !isExportFrame) return;

  const zoom = cameraFor(project, timeMs, settings);
  const rect = webcamRectAt(project, timeMs, settings, zoom.level);
  const { x, y, w, h, radius } = rect;
  const k = Math.min(settings.outputW / 1920, settings.outputH / 1080);

  const vw = (camSrc.videoWidth || camSrc.displayWidth || camSrc.codedWidth) || 1280;
  const vh = (camSrc.videoHeight || camSrc.displayHeight || camSrc.codedHeight) || 720;
  const sc = computeWebcamSourceCrop(vw, vh, w, h, settings.camZoom || 1);

  ctx.save();
  // Soft shadow behind the webcam card/bubble.
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = (26 + rect.fullBlend * 18) * k;
  ctx.shadowOffsetY = (8 + rect.fullBlend * 6) * k;
  ctx.fillStyle = '#000';
  squirclePath(ctx, x, y, w, h, radius);
  ctx.fill();
  ctx.restore();

  squirclePath(ctx, x, y, w, h, radius);
  ctx.clip();
  // Opaque underlay avoids premultiplied-alpha fringe from webcam VideoFrames.
  ctx.fillStyle = '#000';
  ctx.fillRect(x, y, w, h);

  const prevSmooth = ctx.imageSmoothingEnabled;
  const prevQuality = ctx.imageSmoothingQuality;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  ctx.save();
  if (settings.camMirror) {
    ctx.translate(x + w, y);
    ctx.scale(-1, 1);
  } else {
    ctx.translate(x, y);
  }
  paintWebcamContent(ctx, camSrc, sc, w, h, settings, k);
  ctx.restore();

  ctx.imageSmoothingEnabled = prevSmooth;
  ctx.imageSmoothingQuality = prevQuality;
  ctx.restore();

  // Studio border styling ('subtle' | 'accent' | 'none').
  const borderStyle = settings.camBorderStyle || 'subtle';
  if (borderStyle !== 'none') {
    const bw = Math.max(1, (borderStyle === 'accent' ? 2.5 : 1.5) * k);
    ctx.save();
    squirclePath(ctx, x + bw / 2, y + bw / 2, w - bw, h - bw, radius);
    ctx.strokeStyle = borderStyle === 'accent' ? '#0a84ff' : 'rgba(255,255,255,0.22)';
    ctx.lineWidth = bw;
    ctx.stroke();
    ctx.restore();
  }
}

/**
 * Sleek minimal callout pill rendered when inside an annotated Smart Freeze-Frame
 * ("Pause to Explain") hold. Smooth 200ms fade-in/out; invisible if no label.
 */
function drawFreezeCallout(ctx, settings) {
  const fz = settings && settings.__activeFreeze;
  if (!fz || !fz.label) return;
  const dur = Math.max(200, Number(fz.durationMs) || 3000);
  const el = Math.max(0, Number(fz.elapsedMs) || 0);
  const fadeMs = Math.min(200, dur * 0.2);
  const alphaIn = fadeMs > 0 ? Math.min(1, el / fadeMs) : 1;
  const alphaOut = fadeMs > 0 ? Math.min(1, Math.max(0, (dur - el) / fadeMs)) : 1;
  const alpha = Math.min(alphaIn, alphaOut);
  if (alpha < 0.01) return;

  const W = settings.outputW;
  const H = settings.outputH;
  const k = Math.min(W / 1920, H / 1080);
  const fontSize = Math.round(18 * k);
  const padX = Math.round(18 * k);
  const padY = Math.round(10 * k);
  const dotR = Math.round(4.5 * k);
  const gap = Math.round(10 * k);

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.font = `500 ${fontSize}px -apple-system, "SF Pro Text", "Segoe UI", Inter, system-ui, sans-serif`;
  const textW = ctx.measureText(fz.label).width;
  const pillW = Math.min(W * 0.86, padX * 2 + dotR * 2 + gap + textW);
  const pillH = Math.round(fontSize + padY * 2);
  const px = Math.round((W - pillW) / 2);
  const py = Math.round(28 * k);
  const r = Math.round(pillH / 2);

  // Soft shadow + calm dark pill surface
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.42)';
  ctx.shadowBlur = 18 * k;
  ctx.shadowOffsetY = 6 * k;
  ctx.fillStyle = 'rgba(24, 24, 27, 0.9)';
  roundedRectPath(ctx, px, py, pillW, pillH, r);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = Math.max(1, k);
  roundedRectPath(ctx, px, py, pillW, pillH, r);
  ctx.stroke();

  // Accent indicator dot
  ctx.fillStyle = '#0a84ff';
  ctx.beginPath();
  ctx.arc(px + padX + dotR, py + pillH / 2, dotR, 0, Math.PI * 2);
  ctx.fill();

  // Label text
  ctx.fillStyle = '#f2f2f5';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(fz.label, px + padX + dotR * 2 + gap, py + pillH / 2 + 0.5 * k, pillW - padX * 2 - dotR * 2 - gap);
  ctx.restore();
}

/**
 * Compute a horizontally-focused sub-crop of a landscape source for portrait
 * (9:16) smart framing, centered on `focusX` (0..1) and clamped to source bounds.
 */
export function verticalFocusCrop(sc, cardW, cardH, focusX = 0.5) {
  const cardAspect = cardW / Math.max(1, cardH);
  const srcAspect = sc.sw / Math.max(1, sc.sh);
  if (srcAspect <= cardAspect + 0.01) return sc;
  const subW = Math.max(8, Math.min(sc.sw, Math.round(sc.sh * cardAspect)));
  const fx = Math.min(1, Math.max(0, Number.isFinite(focusX) ? focusX : 0.5));
  const centerPx = sc.sx + fx * sc.sw;
  const sx = Math.max(sc.sx, Math.min(sc.sx + sc.sw - subW, Math.round(centerPx - subW / 2)));
  return { sx, sy: sc.sy, sw: subW, sh: sc.sh };
}

/**
 * Deterministic renderer for Privacy Redaction / Blur Boxes inside the video
 * clip. Supports both `pixelate` (fast crisp mosaic) and `blur` (downscaled
 * Gaussian blur — fast even at 4K/8K, identical in preview and export).
 */
function drawRedactions(ctx, videoSrc, redactions, fullSc, activeSc, drawX, drawY, drawW, drawH, k) {
  const scaleX = drawW / Math.max(1, activeSc.sw);
  const scaleY = drawH / Math.max(1, activeSc.sh);

  for (const r of redactions) {
    const srcX = fullSc.sx + r.x * fullSc.sw;
    const srcY = fullSc.sy + r.y * fullSc.sh;
    const srcW = Math.max(2, r.w * fullSc.sw);
    const srcH = Math.max(2, r.h * fullSc.sh);

    const dx = drawX + (srcX - activeSc.sx) * scaleX;
    const dy = drawY + (srcY - activeSc.sy) * scaleY;
    const dw = srcW * scaleX;
    const dh = srcH * scaleY;

    // Skip boxes completely outside the visible crop.
    if (dx + dw <= drawX || dx >= drawX + drawW || dy + dh <= drawY || dy >= drawY + drawH) {
      continue;
    }

    const strength = Math.min(100, Math.max(10, Number(r.strength) || 65));
    const cornerR = Math.min(8 * k, dw * 0.15, dh * 0.15);

    ctx.save();
    roundedRectPath(ctx, dx, dy, dw, dh, cornerR);
    ctx.clip();

    if (r.style === 'pixelate') {
      // Block size scales with resolution & strength (6px..36px at 1080p).
      const block = Math.max(4, Math.round((6 + (strength / 100) * 30) * k));
      const tw = Math.max(2, Math.ceil(dw / block));
      const th = Math.max(2, Math.ceil(dh / block));
      if (!_redactCanvas || _redactCanvas.width !== tw || _redactCanvas.height !== th) {
        _redactCanvas = makeScratchCanvas(tw, th);
      }
      const rctx = _redactCanvas && _redactCanvas.getContext('2d', { alpha: false });
      if (rctx) {
        rctx.imageSmoothingEnabled = true;
        rctx.imageSmoothingQuality = 'low';
        rctx.drawImage(videoSrc, srcX, srcY, srcW, srcH, 0, 0, tw, th);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(_redactCanvas, 0, 0, tw, th, dx, dy, dw, dh);
      } else {
        ctx.fillStyle = '#18181b';
        ctx.fillRect(dx, dy, dw, dh);
      }
    } else {
      // Smooth Gaussian blur via 1/4-scale scratch canvas (fast + edge-clean).
      const blurPx = Math.max(3, (4 + (strength / 100) * 24) * k);
      const padSrc = Math.round(blurPx / Math.max(0.2, Math.min(scaleX, scaleY)));
      const padX0 = Math.max(0, srcX - padSrc);
      const padY0 = Math.max(0, srcY - padSrc);
      const padX1 = Math.min(fullSc.sx + fullSc.sw, srcX + srcW + padSrc);
      const padY1 = Math.min(fullSc.sy + fullSc.sh, srcY + srcH + padSrc);
      const pw = Math.max(2, padX1 - padX0);
      const ph = Math.max(2, padY1 - padY0);

      const ds = 0.25;
      const sw = Math.max(8, Math.round(dw * ds));
      const sh = Math.max(8, Math.round(dh * ds));
      if (!_redactBlurCanvas || _redactBlurCanvas.width < sw || _redactBlurCanvas.height < sh) {
        _redactBlurCanvas = makeScratchCanvas(Math.max(sw, 64), Math.max(sh, 64));
      }
      const bctx = _redactBlurCanvas && _redactBlurCanvas.getContext('2d', { alpha: false });
      if (bctx) {
        bctx.save();
        bctx.filter = `blur(${Math.max(1.5, blurPx * ds).toFixed(2)}px)`;
        bctx.imageSmoothingEnabled = true;
        bctx.imageSmoothingQuality = 'medium';
        bctx.drawImage(videoSrc, padX0, padY0, pw, ph, 0, 0, sw, sh);
        bctx.restore();
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(_redactBlurCanvas, 0, 0, sw, sh, dx, dy, dw, dh);
      } else {
        ctx.fillStyle = 'rgba(24, 24, 27, 0.92)';
        ctx.fillRect(dx, dy, dw, dh);
      }
    }

    ctx.restore();
  }
}

/**
 * Where the (un-zoomed) video card sits on the output canvas. Shared by the
 * renderer and the editor's click-to-position-zoom mapping.
 */
export function layoutRect(project, settings) {
  const W = settings.outputW;
  const H = settings.outputH;
  const k = Math.min(W / 1920, H / 1080);
  // Area recordings lay out with the cropped region's aspect ratio.
  const sc = sourceCrop(project);
  const vw = sc.sw;
  const vh = sc.sh;
  const pad = settings.padding * k;
  const availW = Math.max(16, W - pad * 2);
  const availH = Math.max(16, H - pad * 2);

  // Smart Vertical Framing (9:16 Reels/Shorts/X): when output is portrait and
  // source is landscape, expand card height to a generous ~3:4 portrait card
  // and pan horizontally with the auto-director's focus point instead of
  // letterboxing into a tiny horizontal strip.
  if (settings.verticalTrack && H > W * 1.15 && vw > vh * 1.15) {
    const w = availW;
    const h = Math.min(availH, Math.round(availW * 1.32));
    return { x: (W - w) / 2, y: (H - h) / 2, w, h, verticalCrop: true };
  }

  const fit = Math.min(availW / vw, availH / vh);
  const w = vw * fit;
  const h = vh * fit;
  return { x: (W - w) / 2, y: (H - h) / 2, w, h, verticalCrop: false };
}

/**
 * Video content rect inside the card, accounting for optional macOS Window Chrome bar.
 * Shared by preview selection overlays & pointer hit-tests so blur/callout handles align
 * identically whether Window Chrome is off, dark, or light.
 */
export function videoContentRect(project, settings) {
  const card = layoutRect(project, settings);
  const W = settings.outputW;
  const H = settings.outputH;
  const k = Math.min(W / 1920, H / 1080);
  const rawBar = windowChromeHeight(settings, k);
  const frac = rawBar > 0 ? Math.min(0.18, rawBar / Math.max(1, card.h)) : 0;
  const barH = frac > 0 ? Math.round(card.h * frac) : 0;
  return {
    x: card.x,
    y: card.y + barH,
    w: card.w,
    h: Math.max(1, card.h - barH),
    barH,
    card,
  };
}

/** Rounded-rect path helper (does not fill/stroke). */
export function roundedRectPath(ctx, x, y, w, h, r) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * Superellipse ("squircle") path with iOS-style continuous corners.
 * Each corner traces |u|^n + |v|^n = 1 (n = 4) scaled to `r`, blending the
 * straight edges smoothly into the curve. Falls back to a plain rounded rect
 * at very small radii, where the superellipse sampling gains nothing.
 */
export function squirclePath(ctx, x, y, w, h, r, n = 4) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  if (r < 3) {
    roundedRectPath(ctx, x, y, w, h, r);
    return;
  }
  const STEPS = 12; // per corner; smooth even at 8K
  const pow = (v) => Math.sign(v) * Math.pow(Math.abs(v), 2 / n);
  // Corner centers, traversed clockwise starting after the top-left corner.
  const corners = [
    { cx: x + w - r, cy: y + r, a0: -Math.PI / 2 },     // top-right
    { cx: x + w - r, cy: y + h - r, a0: 0 },            // bottom-right
    { cx: x + r, cy: y + h - r, a0: Math.PI / 2 },      // bottom-left
    { cx: x + r, cy: y + r, a0: Math.PI },              // top-left
  ];
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  for (const c of corners) {
    for (let i = 0; i <= STEPS; i++) {
      const a = c.a0 + (i / STEPS) * (Math.PI / 2);
      ctx.lineTo(c.cx + pow(Math.cos(a)) * r, c.cy + pow(Math.sin(a)) * r);
    }
  }
  ctx.closePath();
}

// Re-export drawCursor for tests and legacy imports.
export { drawCursor } from './CursorRenderer.js';
export {
  eraseNativeCursor,
  shouldEraseNativeCursor,
  resolveCursorExcluded,
} from './CursorEraser.js';
