// compositor.js — THE CORE. Pure, deterministic canvas renderer.
//
// renderFrame(ctx, project, timeMs, settings) draws, in order:
//   background → drop shadow → rounded-corner padded video frame →
//   zoom transform → click ripples.
//   (Native OS cursor is left in the captured video; no synthetic overlay.)
//
// Everything is a pure function of (project, timeMs, settings), so the
// realtime preview and the offline export are pixel-identical.

import { paintBackground } from './backgrounds.js';
import { zoomAt } from './autozoom.js';
import { cameraAt } from './cameraplan.js';
import { sampleAt, easeInOut } from './springs.js';
import { getCursorPositionAt } from './CursorEvaluator.js';

const RIPPLE_MS = 550;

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

  // 1) Background — painted once (motion blur passes never touch it).
  //    Animated presets are pure functions of timeMs; video backgrounds draw
  //    the current frame of settings.bgVideo.video, which the callers keep
  //    seeked/synced to the looped timestamp for timeMs.
  paintBackground(ctx, W, H, settings, timeMs);

  renderScene(ctx, project, timeMs, settings);

  ctx.restore();

  // Webcam overlay bubble — drawn in screen space, outside the zoom
  // transform, so it stays pinned while the video zooms. Size can grow/shrink
  // via camZoomSize when the screen is zoomed in.
  drawWebcamOverlay(ctx, project, settings, timeMs);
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

// One full scene pass (everything except background + webcam bubble) at a
// given transform time. Pure function of (project, timeMs, settings).
function renderScene(ctx, project, timeMs, settings) {
  const W = settings.outputW;
  const H = settings.outputH;

  ctx.save();

  // Settings with absolute pixel values (padding, radius, shadow) are
  // authored against a 1920×1080 reference canvas. Scale them by `k` so any
  // output resolution (720p…8K, or source-aspect) composes identically.
  const k = Math.min(W / 1920, H / 1080);

  // 2) Layout: fit the video inside the padded area, preserving aspect.
  const { x: drawX, y: drawY, w: drawW, h: drawH } = layoutRect(project, settings);

  // 3) Zoom transform: scale the whole framed video about the camera target.
  //    Integer pivot reduces subpixel shimmer during cursor-follow / zoom-out
  //    (high-frequency sparkle burns H.264 bitrate → macroblocks).
  const zoom = cameraFor(project, timeMs, settings);
  if (zoom.level > 1.001) {
    // Target point in canvas space (zoom.cx/cy are normalized video coords).
    const tx = Math.round(drawX + zoom.cx * drawW);
    const ty = Math.round(drawY + zoom.cy * drawH);
    ctx.translate(tx, ty);
    ctx.scale(zoom.level, zoom.level);
    ctx.translate(-tx, -ty);
  }

  // 4) Drop shadow behind the video card.
  const radius = settings.radius * k;
  if (settings.shadow > 0) {
    const s = settings.shadow / 100;
    ctx.save();
    ctx.shadowColor = `rgba(0, 0, 0, ${0.25 + s * 0.55})`;
    ctx.shadowBlur = (12 + s * 80) * k;
    ctx.shadowOffsetY = (6 + s * 26) * k;
    ctx.fillStyle = '#000';
    squirclePath(ctx, drawX, drawY, drawW, drawH, radius);
    ctx.fill();
    ctx.restore();
  }

  // 5) Squircle-corner video frame (continuous, iOS-style corners).
  //    An area recording ("crop") maps only the selected source rect onto
  //    the card; cursor/click samples were remapped into crop space when the
  //    project was built, so everything downstream stays in 0..1 card coords.
  ctx.save();
  squirclePath(ctx, drawX, drawY, drawW, drawH, radius);
  ctx.clip();
  const videoSrc = drawableVideoSource(project);
  if (videoSrc) {
    const sc = sourceCrop(project);
    // Always high-quality smoothing. Toggling nearest↔smooth when zoom.level
    // crosses ~1.0 caused a one-frame edge discontinuity (export-only mini
    // glitch on zoom-out) that H.264 amplifies even when preview looked fine.
    const prevSmooth = ctx.imageSmoothingEnabled;
    const prevQuality = ctx.imageSmoothingQuality;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(videoSrc, sc.sx, sc.sy, sc.sw, sc.sh, drawX, drawY, drawW, drawH);
    ctx.imageSmoothingEnabled = prevSmooth;
    ctx.imageSmoothingQuality = prevQuality;
    // Native OS cursor stays in the captured frames — no CursorEraser /
    // synthetic overlay on the normal playback path.
  } else {
    ctx.fillStyle = '#000';
    ctx.fillRect(drawX, drawY, drawW, drawH);
  }
  ctx.restore();

  // 5b) Inset frame: an inner stroke floating just inside the video edge.
  const insetPx = (settings.inset || 0) * k;
  const insetOpacity = settings.insetOpacity != null ? settings.insetOpacity : 1;
  if (insetPx > 0.5 && insetOpacity > 0.01) {
    ctx.save();
    squirclePath(ctx, drawX, drawY, drawW, drawH, radius);
    ctx.clip();
    ctx.globalAlpha *= insetOpacity; // multiply: motion-blur passes carry alpha
    ctx.strokeStyle = settings.insetColor || '#ffffff';
    ctx.lineWidth = Math.max(1, insetPx * 0.35);
    const inR = Math.max(0, radius - insetPx);
    squirclePath(
      ctx,
      drawX + insetPx, drawY + insetPx,
      drawW - insetPx * 2, drawH - insetPx * 2,
      inR
    );
    ctx.stroke();
    ctx.restore();
  }

  // Subtle inner border for definition on light backgrounds (1px at 1080p).
  const bw = Math.max(1, k);
  ctx.save();
  squirclePath(ctx, drawX + bw / 2, drawY + bw / 2, drawW - bw, drawH - bw, radius);
  ctx.strokeStyle = 'rgba(255,255,255,0.09)';
  ctx.lineWidth = bw;
  ctx.stroke();
  ctx.restore();

  // 6) Click ripples (visual feedback only — no synthetic cursor overlay).
  const clicks = project.clicks || [];
  for (const c of clicks) {
    const age = timeMs - c.t;
    if (age < 0 || age > RIPPLE_MS) continue;
    const f = age / RIPPLE_MS;
    const rx = drawX + c.x * drawW;
    const ry = drawY + c.y * drawH;
    const rad = (8 + f * 42) * (settings.cursorScale || 1) * k;
    ctx.save();
    ctx.globalAlpha *= (1 - f) * 0.8; // multiply: motion-blur passes carry alpha
    ctx.strokeStyle = '#a5b4fc';
    ctx.lineWidth = (3 * (1 - f) + 1) * k;
    ctx.beginPath();
    ctx.arc(rx, ry, rad, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // Native cursor is baked into the recording — CursorRenderer is unused here.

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
 * Camera bubble: square cover-crop of the webcam feed in a rounded card.
 * Pure function of (webcam frame, settings, zoom) — the callers keep the
 * webcam <video> seeked in sync with the main video, so preview and export
 * stay identical.
 */
function drawWebcamOverlay(ctx, project, settings, timeMs = 0) {
  const cam = project.webcam;
  if (!cam || settings.camHide) return;
  const camSrc = drawableCamSource(cam);
  if (!camSrc) return;
  const isExportFrame = !!(cam.__exportVideoFrame || (cam.video && cam.video.__exportVideoFrame));
  if (camSrc.readyState != null && camSrc.readyState < 2 && !isExportFrame) return;

  const zoom = cameraFor(project, timeMs, settings);
  const { x, y, size, radius } = webcamLayout(settings, zoom.level);
  const k = Math.min(settings.outputW / 1920, settings.outputH / 1080);

  const vw = (camSrc.videoWidth || camSrc.displayWidth || camSrc.codedWidth) || 1280;
  const vh = (camSrc.videoHeight || camSrc.displayHeight || camSrc.codedHeight) || 720;
  const side = Math.max(1, Math.round(Math.min(vw, vh)));
  const sx = Math.round((vw - side) / 2);
  const sy = Math.round((vh - side) / 2);

  ctx.save();
  // Soft shadow behind the bubble.
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = 26 * k;
  ctx.shadowOffsetY = 8 * k;
  ctx.fillStyle = '#000';
  squirclePath(ctx, x, y, size, size, radius);
  ctx.fill();
  ctx.restore();

  squirclePath(ctx, x, y, size, size, radius);
  ctx.clip();
  // Opaque underlay avoids premultiplied-alpha fringe from webcam VideoFrames
  // (shows up as sparkle around the PIP in H.264 exports).
  ctx.fillStyle = '#000';
  ctx.fillRect(x, y, size, size);
  const prevSmooth = ctx.imageSmoothingEnabled;
  const prevQuality = ctx.imageSmoothingQuality;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (settings.camMirror) {
    ctx.translate(x + size / 2, y + size / 2);
    ctx.scale(-1, 1);
    ctx.drawImage(camSrc, sx, sy, side, side, -size / 2, -size / 2, size, size);
  } else {
    ctx.drawImage(camSrc, sx, sy, side, side, x, y, size, size);
  }
  ctx.imageSmoothingEnabled = prevSmooth;
  ctx.imageSmoothingQuality = prevQuality;
  ctx.restore();

  // Thin border for definition.
  ctx.save();
  squirclePath(ctx, x + k / 2, y + k / 2, size - k, size - k, radius);
  ctx.strokeStyle = 'rgba(255,255,255,0.22)';
  ctx.lineWidth = Math.max(1, 1.5 * k);
  ctx.stroke();
  ctx.restore();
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
  const fit = Math.min(availW / vw, availH / vh);
  const w = vw * fit;
  const h = vh * fit;
  return { x: (W - w) / 2, y: (H - h) / 2, w, h };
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
