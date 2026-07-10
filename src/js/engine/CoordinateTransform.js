// CoordinateTransform.js — OS → capture-local → normalized video space.

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

/**
 * Map global screen (DIP) coordinates into 0..1 capture space.
 * @param {Array<{t:number,x:number,y:number}>} samples
 * @param {{ x:number, y:number, width:number, height:number }} bounds
 */
export function normalizeToCaptureSpace(samples, bounds) {
  if (!bounds || !bounds.width || !bounds.height) return [];
  return (samples || []).map((s) => ({
    ...s,
    x: clamp01((s.x - bounds.x) / bounds.width),
    y: clamp01((s.y - bounds.y) / bounds.height),
  }));
}

/**
 * Remap normalized samples from full-frame space into a crop sub-rect.
 * @param {Array<{t:number,x:number,y:number}>} samples
 * @param {{ x:number, y:number, w:number, h:number }} crop
 */
export function remapCropSpace(samples, crop) {
  if (!crop || !(crop.w > 0.005) || !(crop.h > 0.005)) return samples || [];
  return (samples || []).map((s) => ({
    ...s,
    x: clamp01((s.x - crop.x) / crop.w),
    y: clamp01((s.y - crop.y) / crop.h),
  }));
}

/**
 * Normalized capture coords → source video pixel coords (before camera).
 * @param {number} nx 0..1 in capture space
 * @param {number} ny 0..1 in capture space
 * @param {number} videoW
 * @param {number} videoH
 * @param {{ x:number, y:number, w:number, h:number }|null} crop
 */
export function captureToSourcePixels(nx, ny, videoW, videoH, crop) {
  let x = nx;
  let y = ny;
  if (crop && crop.w > 0.005 && crop.h > 0.005) {
    x = crop.x + nx * crop.w;
    y = crop.y + ny * crop.h;
  }
  return { x: x * videoW, y: y * videoH };
}

/**
 * Apply the same camera transform used by the compositor to a normalized point.
 * @param {{ x:number, y:number }} pt normalized in framed video space
 * @param {{ level:number, cx:number, cy:number }} camera
 */
export function applyCameraTransform(pt, camera) {
  if (!camera || camera.level <= 1.001) return { ...pt };
  const cx = camera.cx;
  const cy = camera.cy;
  const k = camera.level;
  return {
    x: cx + (pt.x - cx) * k,
    y: cy + (pt.y - cy) * k,
  };
}
