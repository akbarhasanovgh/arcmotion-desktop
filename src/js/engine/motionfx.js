// motionfx.js — deterministic Zoom Motion Blur + Subtle 2.5D Perspective Tilt.
// Pure math & Canvas2D perspective helpers (unit-testable in plain Node).

export const TILT_MODES = ['off', 'hero', 'dynamic'];
export const DEFAULT_SHUTTER_MS = 18;
export const MOTION_BLUR_MIN_VEL = 0.008;

/** Canonical default Phase 2 motion, cursor & webcam studio settings. */
export function defaultMotionAndVisualSettings() {
  return {
    // Zoom motion blur
    motionBlurEnabled: false,
    motionBlurStrength: 0.65, // 0..1
    // 2.5D perspective tilt
    tiltMode: 'off',          // 'off' | 'hero' | 'dynamic'
    tiltIntensity: 0.55,      // 0..1
    // Crisp vector cursor replacement
    vectorCursor: false,
    hideCursorAll: false,
    clickRipple: true,
    // Webcam studio polish
    camAspect: 'circle',      // 'circle' | 'square' | '4:3' | '16:9'
    camFullIntro: false,
    camIntroMs: 3000,         // cap / fallback when auto-detect has no interaction
    camFullOutro: false,
    camOutroMs: 2500,
    camBgBlur: 0,             // 0..100 portrait depth-of-field blur
    camWarmth: 0,             // -50..50 color warmth/exposure polish
    camBorderStyle: 'subtle', // 'subtle' | 'accent' | 'none'
    camZoom: 1.0,             // 1.0..1.6 auto-framing digital zoom
  };
}

/**
 * Compute camera motion velocity across a shutter window and return weighted
 * deterministic sub-frame sample timestamps for cinema shutter motion blur.
 *
 * Returns a single `[{ timeMs, weight: 1 }]` sample when motion blur is off
 * or the camera is stationary (zero overhead on static frames).
 */
export function computeMotionBlurSamples(sampleCam, timeMs, opts = {}) {
  if (!opts.enabled || typeof sampleCam !== 'function') {
    return { active: false, velocity: 0, samples: [{ timeMs, weight: 1 }] };
  }
  const strength = Math.max(0, Math.min(1, Number(opts.strength ?? 0.65)));
  if (strength < 0.02) {
    return { active: false, velocity: 0, samples: [{ timeMs, weight: 1 }] };
  }

  const shutterMs = Math.max(6, Math.min(40, Number(opts.shutterMs) || DEFAULT_SHUTTER_MS));
  const now = sampleCam(timeMs) || { level: 1, cx: 0.5, cy: 0.5 };
  const prev = sampleCam(Math.max(0, timeMs - shutterMs)) || now;

  const dZoom = Math.abs((now.level || 1) - (prev.level || 1));
  const dPan = Math.hypot((now.cx ?? 0.5) - (prev.cx ?? 0.5), (now.cy ?? 0.5) - (prev.cy ?? 0.5))
    * Math.max(now.level || 1, prev.level || 1);
  const velocity = dZoom * 1.65 + dPan * 2.3;

  if (velocity < MOTION_BLUR_MIN_VEL) {
    return { active: false, velocity, samples: [{ timeMs, weight: 1 }] };
  }

  const maxN = Math.max(3, Math.min(7, Math.round(Number(opts.maxSamples) || 5)));
  const scaled = Math.min(1, (velocity - MOTION_BLUR_MIN_VEL) / 0.09) * strength;
  const count = Math.max(3, Math.min(maxN, 3 + Math.round(scaled * (maxN - 3))));
  const spanMs = shutterMs * (0.45 + 0.95 * strength) * Math.min(1.35, 0.7 + velocity * 5);

  // Front-weighted trailing shutter interval [timeMs - spanMs .. timeMs].
  const samples = [];
  let sumW = 0;
  for (let i = 0; i < count; i++) {
    const u = count > 1 ? i / (count - 1) : 1;
    const t = Math.max(0, timeMs - (1 - u) * spanMs);
    const w = 0.45 + 0.55 * (u * u);
    samples.push({ timeMs: t, weight: w });
    sumW += w;
  }
  for (const s of samples) s.weight /= sumW;

  return { active: true, velocity, samples };
}

/**
 * Compute subtle 2.5D perspective tilt angles (yawDeg, pitchDeg) for the card.
 *   - 'off': flat (0°, 0°)
 *   - 'hero': static launch-trailer keynote angle
 *   - 'dynamic': camera-reactive tilt into pans & off-center focus,
 *     attenuated gently at deep zoom (>1.8×) so tiny UI text stays sharp.
 */
export function computeCardTilt(settings, zoom, prevZoom = null, cursorPos = null) {
  const mode = settings && settings.tiltMode;
  if (!mode || mode === 'off') {
    return { yawDeg: 0, pitchDeg: 0, active: false };
  }
  const intensity = Math.max(0, Math.min(1, Number(settings.tiltIntensity ?? 0.55)));
  if (intensity < 0.02) {
    return { yawDeg: 0, pitchDeg: 0, active: false };
  }

  const level = (zoom && zoom.level) || 1;
  const zoomDamp = level > 1.8 ? Math.max(0.25, 1 - (level - 1.8) * 0.45) : 1;

  if (mode === 'hero') {
    const yawDeg = -8.5 * intensity * zoomDamp;
    const pitchDeg = 4.2 * intensity * zoomDamp;
    return { yawDeg, pitchDeg, active: Math.abs(yawDeg) > 0.05 || Math.abs(pitchDeg) > 0.05 };
  }

  const focusX = level > 1.05 ? (zoom.cx ?? 0.5) : (cursorPos ? cursorPos.x : 0.5);
  const focusY = level > 1.05 ? (zoom.cy ?? 0.5) : (cursorPos ? cursorPos.y : 0.5);

  let panVx = 0;
  let panVy = 0;
  if (prevZoom) {
    panVx = ((zoom.cx ?? 0.5) - (prevZoom.cx ?? 0.5)) * 18;
    panVy = ((zoom.cy ?? 0.5) - (prevZoom.cy ?? 0.5)) * 18;
  }

  const maxYaw = 10.5 * intensity * zoomDamp;
  const maxPitch = 6.0 * intensity * zoomDamp;

  const rawYaw = ((focusX - 0.5) * 1.6 + panVx) * maxYaw;
  const rawPitch = (-(focusY - 0.5) * 1.4 - panVy + 0.18) * maxPitch;

  const yawDeg = Math.max(-maxYaw, Math.min(maxYaw, rawYaw));
  const pitchDeg = Math.max(-maxPitch, Math.min(maxPitch, rawPitch));
  return {
    yawDeg,
    pitchDeg,
    active: Math.abs(yawDeg) > 0.08 || Math.abs(pitchDeg) > 0.08,
  };
}

/**
 * Project normalized card point `(u, v)` in [0..1]² through a 3D pinhole camera
 * rotated by `yawDeg` (Y) and `pitchDeg` (X). Shared by the 2.5D card renderer,
 * shadow polygon, and pixel-locked cursor / click ripple projections.
 */
export function projectPoint25D(u, v, drawX, drawY, drawW, drawH, yawDeg, pitchDeg) {
  const cx = drawX + drawW * 0.5;
  const cy = drawY + drawH * 0.5;
  const lx = (u - 0.5) * drawW;
  const ly = (v - 0.5) * drawH;

  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const cyaw = Math.cos(yaw);
  const syaw = Math.sin(yaw);
  const cpitch = Math.cos(pitch);
  const spitch = Math.sin(pitch);

  const x1 = lx * cyaw;
  const z1 = -lx * syaw;
  const y2 = ly * cpitch - z1 * spitch;
  const z2 = ly * spitch + z1 * cpitch;

  const fovDist = Math.max(drawW, drawH) * 2.45;
  // Tiny fit shrink (~3%) so closer protruding corner never clips out of frame padding.
  const tiltMag = Math.min(1, Math.hypot(yawDeg, pitchDeg) / 15);
  const fit = 1 - 0.03 * tiltMag;
  const scale = (fovDist / Math.max(fovDist * 0.35, fovDist + z2)) * fit;

  return {
    x: cx + x1 * scale,
    y: cy + y2 * scale,
    z: z2,
    scale,
  };
}

/** Project the 4 corners of the card rect in 2.5D perspective space. */
export function projectCardQuad(drawX, drawY, drawW, drawH, yawDeg, pitchDeg) {
  const tl = projectPoint25D(0, 0, drawX, drawY, drawW, drawH, yawDeg, pitchDeg);
  const tr = projectPoint25D(1, 0, drawX, drawY, drawW, drawH, yawDeg, pitchDeg);
  const br = projectPoint25D(1, 1, drawX, drawY, drawW, drawH, yawDeg, pitchDeg);
  const bl = projectPoint25D(0, 1, drawX, drawY, drawW, drawH, yawDeg, pitchDeg);
  return {
    tl, tr, br, bl,
    leftHeight: Math.hypot(bl.x - tl.x, bl.y - tl.y),
    rightHeight: Math.hypot(br.x - tr.x, br.y - tr.y),
    topWidth: Math.hypot(tr.x - tl.x, tr.y - tl.y),
    bottomWidth: Math.hypot(br.x - bl.x, br.y - bl.y),
  };
}

/**
 * Render an offscreen card bitmap onto `ctx` with true 2.5D perspective
 * foreshortening via smooth anti-aliased strip subdivision + directional glass sheen.
 */
export function drawTiltedCardCanvas(ctx, cardCanvas, drawX, drawY, drawW, drawH, yawDeg, pitchDeg, k = 1) {
  const sw = cardCanvas.width;
  const sh = cardCanvas.height;
  if (!(sw > 0) || !(sh > 0)) return;

  const quad = projectCardQuad(drawX, drawY, drawW, drawH, yawDeg, pitchDeg);
  const strips = 30;

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  for (let i = 0; i < strips; i++) {
    const u0 = i / strips;
    const u1 = (i + 1) / strips;
    const u1Pad = i < strips - 1 ? Math.min(1, u1 + 0.0025) : 1;

    const top0 = projectPoint25D(u0, 0, drawX, drawY, drawW, drawH, yawDeg, pitchDeg);
    const bot0 = projectPoint25D(u0, 1, drawX, drawY, drawW, drawH, yawDeg, pitchDeg);
    const top1 = projectPoint25D(u1Pad, 0, drawX, drawY, drawW, drawH, yawDeg, pitchDeg);

    const srcX = u0 * sw;
    const srcW = Math.max(0.5, (u1Pad - u0) * sw);

    const a = (top1.x - top0.x) / srcW;
    const b = (top1.y - top0.y) / srcW;
    const c = (bot0.x - top0.x) / sh;
    const d = (bot0.y - top0.y) / sh;

    ctx.save();
    ctx.transform(a, b, c, d, top0.x, top0.y);
    ctx.drawImage(cardCanvas, srcX, 0, srcW, sh, 0, 0, srcW, sh);
    ctx.restore();
  }

  // Subtle directional glass sheen + crisp specular rim on closer edge.
  const sheenStrength = Math.min(0.11, (Math.abs(yawDeg) + Math.abs(pitchDeg)) * 0.006);
  if (sheenStrength > 0.01 && typeof ctx.createLinearGradient === 'function') {
    const fromLeft = yawDeg <= 0;
    const grad = ctx.createLinearGradient(
      fromLeft ? quad.tl.x : quad.tr.x,
      quad.tl.y,
      fromLeft ? quad.tr.x : quad.tl.x,
      quad.br.y
    );
    grad.addColorStop(0, `rgba(255,255,255,${sheenStrength.toFixed(3)})`);
    grad.addColorStop(0.45, 'rgba(255,255,255,0)');
    grad.addColorStop(1, `rgba(0,0,0,${(sheenStrength * 0.65).toFixed(3)})`);

    ctx.beginPath();
    ctx.moveTo(quad.tl.x, quad.tl.y);
    ctx.lineTo(quad.tr.x, quad.tr.y);
    ctx.lineTo(quad.br.x, quad.br.y);
    ctx.lineTo(quad.bl.x, quad.bl.y);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
  }

  ctx.restore();
}

/** Draw a perspective-projected soft drop shadow beneath the tilted 2.5D card. */
export function drawTiltedCardShadow(ctx, drawX, drawY, drawW, drawH, yawDeg, pitchDeg, shadow, k = 1) {
  if (!(shadow > 0)) return;
  const s = shadow / 100;
  const quad = projectCardQuad(drawX, drawY, drawW, drawH, yawDeg, pitchDeg);
  const offX = yawDeg * 1.1 * k;
  const offY = (10 + s * 28) * k;

  ctx.save();
  ctx.shadowColor = `rgba(0, 0, 0, ${(0.25 + s * 0.55).toFixed(3)})`;
  ctx.shadowBlur = (16 + s * 72) * k;
  ctx.shadowOffsetX = offX;
  ctx.shadowOffsetY = offY;
  ctx.fillStyle = 'rgba(0,0,0,0.85)';
  ctx.beginPath();
  ctx.moveTo(quad.tl.x, quad.tl.y);
  ctx.lineTo(quad.tr.x, quad.tr.y);
  ctx.lineTo(quad.br.x, quad.br.y);
  ctx.lineTo(quad.bl.x, quad.bl.y);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}
