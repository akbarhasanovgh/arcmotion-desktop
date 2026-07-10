// CursorEraser.js — paint out a baked-in OS cursor before drawing the synthetic one.
//
// On Windows, Chromium/Electron often still composites the system cursor into
// desktop-capture frames even when getDisplayMedia reports cursor:'never'.
// Given telemetry of where the OS cursor was, we inpaint a small region around
// that hotspot so the compositor can draw exactly one (synthetic) cursor.

/** Default erase radius at 1080p reference (physical cursor ~32px + margin). */
export const DEFAULT_ERASE_RADIUS_1080 = 28;

/**
 * Pixel radius for the erase patch, scaled to the video card size.
 * @param {number} drawW video card width on the output canvas
 * @param {number} [k] resolution scale vs 1920×1080 (optional; derived from drawW)
 */
export function eraseRadiusFor(drawW, k) {
  const scale = k != null ? k : Math.max(0.25, drawW / 1280);
  return Math.max(14, DEFAULT_ERASE_RADIUS_1080 * scale);
}

/**
 * Axis-aligned erase bounds covering a typical OS arrow (hotspot near tip,
 * body extending down-right). Returns integer pixel rect in canvas space.
 *
 * @param {number} cx hotspot x
 * @param {number} cy hotspot y
 * @param {number} radius
 * @param {number} canvasW
 * @param {number} canvasH
 */
export function eraseBounds(cx, cy, radius, canvasW, canvasH) {
  const r = Math.ceil(radius);
  // Bias the patch down-right from the tip (Windows/macOS arrow geometry).
  const x0 = Math.max(0, Math.floor(cx - r * 0.35));
  const y0 = Math.max(0, Math.floor(cy - r * 0.25));
  const x1 = Math.min(canvasW, Math.ceil(cx + r * 1.15));
  const y1 = Math.min(canvasH, Math.ceil(cy + r * 1.35));
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

/**
 * Whether a point (px, py) relative to the hotspot lies inside the erase mask.
 * Elliptical, biased down-right to match arrow sprites.
 */
export function insideEraseMask(dx, dy, radius) {
  if (radius <= 0) return false;
  // Ellipse centered slightly down-right of the tip.
  const ox = dx - radius * 0.35;
  const oy = dy - radius * 0.45;
  const rx = radius * 0.85;
  const ry = radius * 1.05;
  const nx = ox / rx;
  const ny = oy / ry;
  return nx * nx + ny * ny <= 1;
}

/**
 * Soft edge weight: 1 at center of mask, 0 at rim (smoothstep).
 * @param {number} dx
 * @param {number} dy
 * @param {number} radius
 */
export function eraseWeight(dx, dy, radius) {
  if (radius <= 0) return 0;
  const ox = dx - radius * 0.35;
  const oy = dy - radius * 0.45;
  const rx = radius * 0.85;
  const ry = radius * 1.05;
  const d = Math.hypot(ox / rx, oy / ry);
  if (d >= 1) return 0;
  if (d <= 0.55) return 1;
  const t = (d - 0.55) / 0.45;
  return 1 - t * t * (3 - 2 * t);
}

/**
 * Inpaint ImageData in-place for a cursor-sized patch.
 * Samples the patch border and fills interior pixels with angle-weighted
 * border colors, blended by eraseWeight so the rim stays seamless.
 *
 * @param {ImageData} imageData
 * @param {number} localCx hotspot x relative to imageData origin
 * @param {number} localCy hotspot y relative to imageData origin
 * @param {number} radius
 * @returns {ImageData} the same buffer (mutated)
 */
export function inpaintCursorPatch(imageData, localCx, localCy, radius) {
  const { width: w, height: h, data } = imageData;
  if (w < 2 || h < 2 || radius <= 0) return imageData;

  const BORDER = 48;
  const br = new Float64Array(BORDER);
  const bg = new Float64Array(BORDER);
  const bb = new Float64Array(BORDER);

  for (let i = 0; i < BORDER; i++) {
    const a = (i / BORDER) * Math.PI * 2;
    // Sample just outside the ellipse rim.
    const sx = Math.round(localCx + Math.cos(a) * radius * 1.05);
    const sy = Math.round(localCy + Math.sin(a) * radius * 1.15);
    const px = Math.min(w - 1, Math.max(0, sx));
    const py = Math.min(h - 1, Math.max(0, sy));
    const idx = (py * w + px) * 4;
    br[i] = data[idx];
    bg[i] = data[idx + 1];
    bb[i] = data[idx + 2];
  }

  const sampleBorder = (angle) => {
    let u = angle / (Math.PI * 2);
    u = u - Math.floor(u);
    const f = u * BORDER;
    const i0 = Math.floor(f) % BORDER;
    const i1 = (i0 + 1) % BORDER;
    const t = f - Math.floor(f);
    return {
      r: br[i0] + (br[i1] - br[i0]) * t,
      g: bg[i0] + (bg[i1] - bg[i0]) * t,
      b: bb[i0] + (bb[i1] - bb[i0]) * t,
    };
  };

  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const dx = px - localCx;
      const dy = py - localCy;
      const weight = eraseWeight(dx, dy, radius);
      if (weight <= 0.001) continue;
      const col = sampleBorder(Math.atan2(dy, dx));
      const idx = (py * w + px) * 4;
      data[idx] = data[idx] + (col.r - data[idx]) * weight;
      data[idx + 1] = data[idx + 1] + (col.g - data[idx + 1]) * weight;
      data[idx + 2] = data[idx + 2] + (col.b - data[idx + 2]) * weight;
      // leave alpha unchanged
    }
  }
  return imageData;
}

/**
 * Erase the native cursor at canvas hotspot (cx, cy) on an existing frame.
 * No-op when radius is tiny or the rect is empty.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} cx
 * @param {number} cy
 * @param {number} radius
 * @param {{x:number,y:number,w:number,h:number}} [clip] optional card rect —
 *   putImageData ignores canvas clip paths, so we intersect manually
 */
export function eraseNativeCursor(ctx, cx, cy, radius, clip) {
  if (!ctx || !(radius > 2) || !Number.isFinite(cx) || !Number.isFinite(cy)) return;
  const canvas = ctx.canvas;
  let bounds = eraseBounds(cx, cy, radius, canvas.width, canvas.height);
  if (clip && clip.w > 0 && clip.h > 0) {
    const x0 = Math.max(bounds.x, Math.floor(clip.x));
    const y0 = Math.max(bounds.y, Math.floor(clip.y));
    const x1 = Math.min(bounds.x + bounds.w, Math.ceil(clip.x + clip.w));
    const y1 = Math.min(bounds.y + bounds.h, Math.ceil(clip.y + clip.h));
    bounds = { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
  }
  if (bounds.w < 2 || bounds.h < 2) return;

  let img;
  try {
    img = ctx.getImageData(bounds.x, bounds.y, bounds.w, bounds.h);
  } catch (_) {
    // Tainted canvas — skip erase rather than abort the frame.
    return;
  }
  inpaintCursorPatch(img, cx - bounds.x, cy - bounds.y, radius);
  ctx.putImageData(img, bounds.x, bounds.y);
}

/**
 * Decide whether capture frames still contain the OS cursor.
 * Windows Chromium often reports cursor:'never' while still baking it in —
 * treat win32 as not excluded so the eraser path runs.
 *
 * @param {{cursor?: string}|null|undefined} trackSettings from track.getSettings()
 * @param {string} [platform] process.platform / motion.platform
 * @returns {boolean}
 */
export function resolveCursorExcluded(trackSettings, platform) {
  const reported = trackSettings && trackSettings.cursor === 'never';
  if (platform === 'win32') return false;
  return !!reported;
}

/**
 * Normalize the capture-path cursorExcluded flag for a project.
 * Explicit false → eraser path. Explicit true → synthetic only.
 * Missing (legacy saves) → on Windows assume baked-in cursor.
 *
 * @param {unknown} flag
 * @param {string} [platform] override for tests; defaults to motion.platform
 */
export function coerceCursorExcluded(flag, platform) {
  if (flag === true) return true;
  if (flag === false) return false;
  const p =
    platform != null
      ? platform
      : (typeof window !== 'undefined' && window.motion && window.motion.platform) ||
        '';
  return p !== 'win32';
}

/**
 * Should the compositor run the eraser before drawing the synthetic cursor?
 * Only skip when capture verified OS-cursor exclusion (`cursorExcluded === true`).
 * @param {object} project
 * @param {object} [_settings] reserved (hideCursor still draws nothing after erase)
 */
export function shouldEraseNativeCursor(project, _settings) {
  if (!project) return false;
  return project.cursorExcluded !== true;
}
