// webcamstudio.js — Webcam Studio Polish:
//   - Full-Screen Intro & Outro auto-transitions (shrinks smoothly into PiP
//     when first screen interaction occurs, expands cleanly for outro)
//   - Clean aspect ratios: 'circle' | 'square' | '4:3' | '16:9'
//   - Studio Portrait Depth-of-Field Background Blur (100% offline, deterministic,
//     fast at 4K60, zero green-screen flicker)
//   - Subtle color warmth, border styling ('subtle' | 'accent' | 'none'), and auto-framing zoom

import { easeInOut } from './springs.js';

export const CAM_ASPECTS = ['circle', 'square', '4:3', '16:9'];
export const CAM_BORDER_STYLES = ['subtle', 'accent', 'none'];
export const CAM_TRANSITION_MS = 650;

/** Numeric width/height ratio for each webcam shape preset. */
export function camAspectRatioFor(aspect) {
  if (aspect === '16:9') return 16 / 9;
  if (aspect === '4:3') return 4 / 3;
  return 1; // 'circle' or 'square'
}

/**
 * Detect the source timestamp of the first meaningful screen interaction
 * (click, key press, or >14% cursor travel) to auto-shrink the full-screen
 * webcam intro into its corner PiP bubble.
 */
export function detectFirstInteractionMs(project, settings = {}) {
  const maxIntro = Math.max(1200, Math.min(12000, Number(settings.camIntroMs) || 3500));
  const dur = Number(project && project.durationMs) || 0;
  const trimIn = (project && project.trim && Number(project.trim.inMs)) || 0;
  const cap = dur > 0 ? Math.min(trimIn + maxIntro, dur * 0.45) : trimIn + maxIntro;
  const minT = trimIn + 1000;

  let earliest = Infinity;
  for (const c of (project && project.clicks) || []) {
    if (c && Number.isFinite(c.t) && c.t >= minT) {
      earliest = Math.min(earliest, c.t);
      break;
    }
  }
  for (const k of (project && project.keys) || []) {
    if (k && Number.isFinite(k.t) && k.t >= minT) {
      earliest = Math.min(earliest, k.t);
      break;
    }
  }
  const cursor = (project && project.cursorRaw) || [];
  if (cursor.length > 2) {
    const startPt = cursor.find((p) => p && p.t >= trimIn) || cursor[0];
    for (const p of cursor) {
      if (!p || p.t < minT) continue;
      if (Math.hypot(p.x - startPt.x, p.y - startPt.y) >= 0.14) {
        earliest = Math.min(earliest, p.t);
        break;
      }
    }
  }

  if (!Number.isFinite(earliest)) return Math.max(trimIn + 800, cap);
  return Math.max(minT, Math.min(cap, earliest));
}

/**
 * Compute full-screen blend factor `[0..1]` at `timeMs` (`0` = corner PiP,
 * `1` = centered full-screen hero) for Intro and Outro transitions.
 */
export function webcamFullBlendAt(project, timeMs, settings = {}) {
  let blend = 0;
  const trimIn = (project && project.trim && Number(project.trim.inMs)) || 0;
  const trimOut = (project && project.trim && Number(project.trim.outMs))
    || (project && project.durationMs)
    || 0;

  if (settings.camFullIntro) {
    const shrinkStart = detectFirstInteractionMs(project, settings);
    if (timeMs <= shrinkStart) {
      blend = 1;
    } else if (timeMs < shrinkStart + CAM_TRANSITION_MS) {
      const f = (timeMs - shrinkStart) / CAM_TRANSITION_MS;
      blend = Math.max(blend, 1 - easeInOut(f));
    }
  }

  if (settings.camFullOutro && trimOut > trimIn + 1500) {
    const outroDur = Math.max(800, Math.min(10000, Number(settings.camOutroMs) || 2500));
    const outroStart = Math.max(trimIn + 800, trimOut - outroDur);
    if (timeMs >= outroStart) {
      blend = 1;
    } else if (timeMs > outroStart - CAM_TRANSITION_MS) {
      const f = (timeMs - (outroStart - CAM_TRANSITION_MS)) / CAM_TRANSITION_MS;
      blend = Math.max(blend, easeInOut(f));
    }
  }

  return Math.max(0, Math.min(1, blend));
}

/**
 * Compute exact webcam rectangle `{ x, y, w, h, radius, fullBlend, aspect, margin }`
 * seamlessly blending between corner PiP and centered Full-Screen Intro/Outro hero.
 */
export function computeWebcamRect(project, timeMs, settings, basePipLayout) {
  const W = settings.outputW;
  const H = settings.outputH;
  const k = Math.min(W / 1920, H / 1080);
  const aspect = CAM_ASPECTS.includes(settings.camAspect) ? settings.camAspect : 'circle';
  const ratio = camAspectRatioFor(aspect);

  const areaComp = aspect === '16:9' ? 0.80 : aspect === '4:3' ? 0.90 : 1;
  const pipH = Math.max(Math.round(48 * k), Math.round(basePipLayout.size * areaComp));
  const pipW = Math.min(Math.round(W - 2 * basePipLayout.margin), Math.round(pipH * ratio));
  const margin = basePipLayout.margin;
  const maxX = Math.max(0, W - 2 * margin - pipW);
  const maxY = Math.max(0, H - 2 * margin - pipH);
  const pipX = Math.round(margin + maxX * basePipLayout.ax);
  const pipY = Math.round(margin + maxY * basePipLayout.ay);

  let pipRadius;
  if (aspect === 'circle') {
    pipRadius = Math.round(Math.min(pipW, pipH) / 2);
  } else {
    const roundPct = settings.camRound != null ? settings.camRound : 50;
    const maxR = aspect === 'square'
      ? Math.min(pipW, pipH) / 2
      : Math.min(pipW, pipH) * 0.22;
    pipRadius = Math.round(maxR * Math.min(1, Math.max(0, roundPct / 50)));
  }

  const fullBlend = webcamFullBlendAt(project, timeMs, settings);
  if (fullBlend <= 0.001) {
    return {
      x: pipX,
      y: pipY,
      w: pipW,
      h: pipH,
      radius: pipRadius,
      fullBlend: 0,
      aspect,
      margin,
    };
  }

  const pad = Math.max(24 * k, (settings.padding || 72) * k * 0.75);
  const availW = Math.max(64, W - pad * 2);
  const availH = Math.max(64, H - pad * 2);
  const fullAspect = W >= H ? 16 / 9 : Math.max(0.75, availW / availH);
  let fullW = availW;
  let fullH = fullW / fullAspect;
  if (fullH > availH) {
    fullH = availH;
    fullW = fullH * fullAspect;
  }
  const fullX = (W - fullW) / 2;
  const fullY = (H - fullH) / 2;
  const fullRadius = Math.round(Math.max(12, settings.radius || 16) * k);

  const lerp = (a, b, t) => a + (b - a) * t;
  return {
    x: Math.round(lerp(pipX, fullX, fullBlend)),
    y: Math.round(lerp(pipY, fullY, fullBlend)),
    w: Math.round(lerp(pipW, fullW, fullBlend)),
    h: Math.round(lerp(pipH, fullH, fullBlend)),
    radius: Math.round(lerp(pipRadius, fullRadius, fullBlend)),
    fullBlend,
    aspect,
    margin,
  };
}

/**
 * Compute source cover-crop rect `{ sx, sy, sw, sh }` honoring target aspect
 * ratio AND optional auto-framing digital zoom (`camZoom` 1.0..1.6).
 */
export function computeWebcamSourceCrop(vw, vh, targetW, targetH, camZoom = 1) {
  const srcW = Math.max(1, Number(vw) || 1280);
  const srcH = Math.max(1, Number(vh) || 720);
  const targetRatio = Math.max(0.2, targetW / Math.max(1, targetH));
  const srcRatio = srcW / srcH;

  let baseW;
  let baseH;
  if (srcRatio > targetRatio) {
    baseH = srcH;
    baseW = srcH * targetRatio;
  } else {
    baseW = srcW;
    baseH = srcW / targetRatio;
  }

  const z = Math.max(1, Math.min(1.8, Number(camZoom) || 1));
  const sw = Math.max(8, Math.round(baseW / z));
  const sh = Math.max(8, Math.round(baseH / z));
  const sx = Math.max(0, Math.min(srcW - sw, Math.round((srcW - sw) * 0.5)));
  const syBias = z > 1.02 ? 0.42 : 0.5;
  const sy = Math.max(0, Math.min(srcH - sh, Math.round((srcH - sh) * syBias)));
  return { sx, sy, sw, sh };
}

/** Deterministic CSS filter string for subtle studio webcam warmth & tone. */
export function webcamWarmthFilter(warmth = 0) {
  const w = Math.max(-50, Math.min(50, Number(warmth) || 0));
  if (Math.abs(w) < 1) return 'none';
  const norm = w / 50;
  const sat = (1 + norm * 0.14).toFixed(3);
  const contrast = (1 + Math.abs(norm) * 0.05).toFixed(3);
  const bright = (1 + norm * 0.04).toFixed(3);
  const sepia = norm > 0 ? (norm * 0.12).toFixed(3) : '0';
  const hue = norm < 0 ? `${(norm * 10).toFixed(1)}deg` : '0deg';
  return `brightness(${bright}) contrast(${contrast}) saturate(${sat}) sepia(${sepia}) hue-rotate(${hue})`;
}

let _camBlurScratch = null;
let _camSharpScratch = null;

function ensureScratch(cur, w, h) {
  const tw = Math.max(8, Math.round(w));
  const th = Math.max(8, Math.round(h));
  if (cur && cur.width === tw && cur.height === th) return cur;
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(tw, th);
  if (typeof document !== 'undefined' && document.createElement) {
    const c = document.createElement('canvas');
    c.width = tw;
    c.height = th;
    return c;
  }
  return null;
}

/**
 * Draw webcam frame into `(0, 0, w, h)` with optional Studio Portrait
 * Depth-of-Field Background Blur & Color Warmth.
 */
export function paintWebcamContent(ctx, camSrc, sc, w, h, settings, k = 1) {
  const blurStrength = Math.max(0, Math.min(100, Number(settings.camBgBlur) || 0));
  const warmthF = webcamWarmthFilter(settings.camWarmth || 0);

  if (blurStrength < 2) {
    ctx.save();
    if (warmthF !== 'none') ctx.filter = warmthF;
    ctx.drawImage(camSrc, sc.sx, sc.sy, sc.sw, sc.sh, 0, 0, w, h);
    ctx.restore();
    return;
  }

  const ds = 0.35;
  const bw = Math.max(16, Math.round(w * ds));
  const bh = Math.max(16, Math.round(h * ds));
  _camBlurScratch = ensureScratch(_camBlurScratch, bw, bh);
  const bctx = _camBlurScratch && _camBlurScratch.getContext('2d', { alpha: false });
  const blurPx = Math.max(2, (3 + (blurStrength / 100) * 18) * k * ds);

  if (bctx) {
    bctx.save();
    bctx.filter = `${warmthF !== 'none' ? warmthF + ' ' : ''}blur(${blurPx.toFixed(2)}px)`;
    bctx.imageSmoothingEnabled = true;
    bctx.imageSmoothingQuality = 'medium';
    const padX = bw * 0.04;
    const padY = bh * 0.04;
    bctx.drawImage(camSrc, sc.sx, sc.sy, sc.sw, sc.sh, -padX, -padY, bw + padX * 2, bh + padY * 2);
    bctx.restore();
    ctx.drawImage(_camBlurScratch, 0, 0, bw, bh, 0, 0, w, h);
  } else {
    ctx.drawImage(camSrc, sc.sx, sc.sy, sc.sw, sc.sh, 0, 0, w, h);
    return;
  }

  _camSharpScratch = ensureScratch(_camSharpScratch, w, h);
  const sctx = _camSharpScratch && _camSharpScratch.getContext('2d');
  if (!sctx) return;

  sctx.clearRect(0, 0, w, h);
  sctx.save();
  if (warmthF !== 'none') sctx.filter = warmthF;
  sctx.imageSmoothingEnabled = true;
  sctx.imageSmoothingQuality = 'high';
  sctx.drawImage(camSrc, sc.sx, sc.sy, sc.sw, sc.sh, 0, 0, w, h);
  sctx.restore();

  sctx.save();
  sctx.globalCompositeOperation = 'destination-in';
  const cx = w * 0.5;
  const cy = h * 0.46;
  const rx = w * 0.36;
  const ry = h * 0.46;
  sctx.translate(cx, cy);
  sctx.scale(1, ry / Math.max(1, rx));
  const maskGrad = sctx.createRadialGradient(0, 0, rx * 0.48, 0, 0, rx * 1.15);
  maskGrad.addColorStop(0, 'rgba(0,0,0,1)');
  maskGrad.addColorStop(0.58, 'rgba(0,0,0,0.92)');
  maskGrad.addColorStop(0.84, 'rgba(0,0,0,0.32)');
  maskGrad.addColorStop(1, 'rgba(0,0,0,0)');
  sctx.fillStyle = maskGrad;
  sctx.fillRect(-w, -h * 2, w * 2, h * 4);
  sctx.restore();

  ctx.drawImage(_camSharpScratch, 0, 0, w, h);
}
