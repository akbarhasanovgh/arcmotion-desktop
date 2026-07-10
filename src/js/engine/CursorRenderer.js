// CursorRenderer.js — vector procedural cursor (hotspot at arrow tip).

const CLICK_ANIM_MS = 550;

// Path2D geometry in a ~16×24 unit box; hotspot at (0, 0) = arrow tip.
const CURSOR_STYLES = {
  mac: {
    path: new Path2D('M 0 0 L 0 20.5 L 4.6 16.4 L 7.6 23.2 L 11 21.7 L 8 15 L 14.2 14.6 Z'),
    fill: '#111111',
    outline: '#ffffff',
    outlineWidth: 3.2,
  },
  tahoe: {
    path: new Path2D('M 0 0 L 0 21.5 L 5.2 17.2 L 8.2 24 L 12 22.3 L 9 15.6 L 15 15 Z'),
    fill: '#f5f5f7',
    outline: '#1c1c1e',
    outlineWidth: 2.6,
  },
};

/**
 * Click press scale at video time (spring-back around hotspot).
 * @param {Array<{t:number}>} clicks
 * @param {number} timeMs
 */
export function clickPressScaleAt(clicks, timeMs) {
  let pressScale = 1;
  for (const c of clicks || []) {
    const age = timeMs - c.t;
    if (age < 0 || age > CLICK_ANIM_MS) continue;
    const s = age / 1000;
    pressScale = Math.min(
      pressScale,
      1 - 0.12 * Math.exp(-s * 9) * Math.cos(s * 14)
    );
  }
  return pressScale;
}

/**
 * Draw the vector pointer. (x, y) is the hotspot (arrow tip), not bbox center.
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} x hotspot canvas x
 * @param {number} y hotspot canvas y
 * @param {number} scale
 * @param {number} [tiltRad]
 * @param {string} [style]
 * @param {number} [pressScale] click animation scale around hotspot
 */
export function drawCursor(ctx, x, y, scale, tiltRad = 0, style = 'mac', pressScale = 1) {
  const st = CURSOR_STYLES[style] || CURSOR_STYLES.mac;
  const s = scale * pressScale;
  ctx.save();
  ctx.translate(x, y);
  if (tiltRad) ctx.rotate(tiltRad);
  ctx.scale(s, s);
  ctx.shadowColor = 'rgba(0,0,0,0.4)';
  ctx.shadowBlur = 3;
  ctx.shadowOffsetY = 1.5;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = st.outline;
  ctx.lineWidth = st.outlineWidth;
  ctx.stroke(st.path);
  ctx.shadowColor = 'transparent';
  ctx.fillStyle = st.fill;
  ctx.fill(st.path);
  ctx.restore();
}

export { CURSOR_STYLES, CLICK_ANIM_MS };
