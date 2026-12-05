// CursorRenderer.js — crisp vector procedural cursors (hotspot at arrow tip),
// smooth click-press spring animation, and velocity-based glide tilt.

import { sampleAt } from './springs.js';

const CLICK_ANIM_MS = 550;

export const CURSOR_STYLE_IDS = ['mac', 'tahoe', 'minimal', 'circle', 'highlight'];

// Path2D geometry in a ~16×24 unit box; hotspot at (0, 0) = arrow tip.
const makePath = (d) => (typeof Path2D !== 'undefined' ? new Path2D(d) : { d });
const CURSOR_STYLES = {
  mac: {
    kind: 'arrow',
    path: makePath('M 0 0 L 0 20.5 L 4.6 16.4 L 7.6 23.2 L 11 21.7 L 8 15 L 14.2 14.6 Z'),
    fill: '#111111',
    outline: '#ffffff',
    outlineWidth: 3.2,
  },
  tahoe: {
    kind: 'arrow',
    path: makePath('M 0 0 L 0 21.5 L 5.2 17.2 L 8.2 24 L 12 22.3 L 9 15.6 L 15 15 Z'),
    fill: '#f5f5f7',
    outline: '#1c1c1e',
    outlineWidth: 2.6,
  },
  minimal: {
    kind: 'arrow',
    path: makePath('M 0 0 L 1.2 18.8 L 6.4 13.8 L 13.6 14.2 Z'),
    fill: '#0a84ff',
    outline: '#ffffff',
    outlineWidth: 2.6,
  },
  circle: {
    kind: 'dot',
    fill: 'rgba(10, 132, 255, 0.28)',
    outline: '#ffffff',
    dotFill: '#0a84ff',
    radius: 11,
  },
  highlight: {
    kind: 'highlight',
    path: makePath('M 0 0 L 0 20.5 L 4.6 16.4 L 7.6 23.2 L 11 21.7 L 8 15 L 14.2 14.6 Z'),
    fill: '#111111',
    outline: '#ffffff',
    outlineWidth: 3.2,
    haloFill: 'rgba(255, 214, 10, 0.28)',
    haloStroke: 'rgba(255, 214, 10, 0.72)',
    haloRadius: 19,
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
      1 - 0.18 * Math.exp(-s * 10) * Math.cos(s * 15)
    );
  }
  return pressScale;
}

/**
 * Compute subtle dynamic cursor banking angle (radians) from two cursor
 * positions separated by `dtMs` when `rotateOnMove` > 0 (0..1).
 */
export function cursorVelocityTilt(pBefore, pAfter, dtMs = 32, rotateOnMove = 0) {
  const amt = Math.max(0, Math.min(1, Number(rotateOnMove) || 0));
  if (amt <= 0.005 || !pBefore || !pAfter || !(dtMs > 0)) return 0;
  const vx = (pAfter.x - pBefore.x) / (dtMs / 1000);
  const maxRad = (18 * Math.PI) / 180;
  return Math.max(-maxRad, Math.min(maxRad, vx * 0.26 * amt));
}

/**
 * Compute subtle dynamic cursor banking angle (radians) from horizontal
 * cursor glide velocity when `rotateOnMove` > 0 (0..1).
 */
export function cursorTiltAt(samples, timeMs, rotateOnMove = 0) {
  const amt = Math.max(0, Math.min(1, Number(rotateOnMove) || 0));
  if (amt <= 0.005 || !samples || samples.length < 2) return 0;
  const a = sampleAt(samples, Math.max(0, timeMs - 24));
  const b = sampleAt(samples, timeMs + 24);
  return cursorVelocityTilt(a, b, 48, amt);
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
 * @param {number} [alpha=1] opacity (e.g. from auto-hide static cursor)
 */
export function drawCursor(
  ctx,
  x,
  y,
  scale,
  tiltRad = 0,
  style = 'mac',
  pressScale = 1,
  alpha = 1
) {
  if (!(alpha > 0.01)) return;
  const st = CURSOR_STYLES[style] || CURSOR_STYLES.mac;
  const s = scale * pressScale;
  ctx.save();
  ctx.globalAlpha *= alpha;
  ctx.translate(x, y);

  if (st.kind === 'dot') {
    ctx.scale(s, s);
    ctx.beginPath();
    ctx.arc(0, 0, st.radius, 0, Math.PI * 2);
    ctx.fillStyle = st.fill;
    ctx.fill();
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = st.outline;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(0, 0, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = st.dotFill;
    ctx.fill();
    ctx.restore();
    return;
  }

  if (st.kind === 'highlight') {
    ctx.save();
    ctx.scale(scale, scale);
    ctx.beginPath();
    ctx.arc(4, 6, st.haloRadius * (0.9 + 0.1 * pressScale), 0, Math.PI * 2);
    ctx.fillStyle = st.haloFill;
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = st.haloStroke;
    ctx.stroke();
    ctx.restore();
  }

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
