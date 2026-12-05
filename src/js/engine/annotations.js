// annotations.js — Timed Interactive Callout Annotations & Step Badges.
// Three crisp Screen-Studio-grade styles:
//   - 'arrow':     Floating pill badge + curved vector arrow pointing to target (tx, ty)
//   - 'spotlight': Glowing accent ring around (tx, ty) with optional step badge & label
//   - 'banner':    Frosted floating note pill anchored at (x, y)
//
// Coordinates (x, y, tx, ty) are normalized [0..1] in card space so annotations
// stay pixel-locked through zooms, aspect changes, and 2.5D perspective tilt!

import { easeInOut } from './springs.js';

export const ANNOTATION_KINDS = ['arrow', 'spotlight', 'banner'];
export const ANNOTATION_COLORS = ['#0a84ff', '#30d158', '#ff9f0a', '#ff453a', '#bf5af2', '#ffffff'];
export const MIN_ANNOTATION_MS = 350;
export const ANNOTATION_FADE_MS = 180;

const clamp01 = (v) => Math.max(0, Math.min(1, Number.isFinite(Number(v)) ? Number(v) : 0.5));

let _annSeq = 1;

/** Create a sanitized timed callout annotation. */
export function createAnnotation(tStart, tEnd, opts = {}) {
  const kind = ANNOTATION_KINDS.includes(opts.kind) ? opts.kind : 'arrow';
  const start = Math.max(0, Math.round(Number(tStart) || 0));
  const end = Math.max(start + MIN_ANNOTATION_MS, Math.round(Number(tEnd) || start + 2500));
  const x = clamp01(opts.x != null ? opts.x : 0.34);
  const y = clamp01(opts.y != null ? opts.y : 0.28);
  const tx = clamp01(opts.tx != null ? opts.tx : Math.min(0.92, x + 0.16));
  const ty = clamp01(opts.ty != null ? opts.ty : Math.min(0.92, y + 0.14));
  const color = typeof opts.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(opts.color.trim())
    ? opts.color.trim()
    : '#0a84ff';
  const text = typeof opts.text === 'string' ? opts.text.trim().slice(0, 120) : 'Click here';
  const stepNum = opts.stepNum != null && Number(opts.stepNum) > 0
    ? Math.min(99, Math.round(Number(opts.stepNum)))
    : null;
  const radius = Math.max(0.025, Math.min(0.22, Number(opts.radius) || 0.055));

  const ann = {
    id: opts.id || `ann_${Date.now().toString(36)}_${_annSeq++}`,
    kind,
    tStart: start,
    tEnd: end,
    x,
    y,
    tx,
    ty,
    text,
    color,
    radius,
  };
  if (stepNum != null) ann.stepNum = stepNum;
  return ann;
}

/** Sanitize an array of annotations loaded from disk or undo snapshots. */
export function normalizeAnnotations(list, durationMs = Infinity) {
  if (!Array.isArray(list)) return [];
  const cap = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : Infinity;
  const maxStart = Number.isFinite(cap) ? Math.max(0, cap - MIN_ANNOTATION_MS) : Infinity;
  return list
    .filter((a) => a && typeof a === 'object')
    .map((a) => {
      const start = Math.min(maxStart, Math.max(0, Number(a.tStart) || 0));
      const end = Math.min(cap, Math.max(start + MIN_ANNOTATION_MS, Number(a.tEnd) || start + 2500));
      return createAnnotation(start, end, a);
    })
    .sort((a, b) => a.tStart - b.tStart);
}

/** Return annotations active at `timeMs` with smooth spring entry/exit envelope. */
export function activeAnnotationsAt(annotations, timeMs) {
  if (!Array.isArray(annotations) || annotations.length === 0) return [];
  const out = [];
  for (let i = 0; i < annotations.length; i++) {
    const a = annotations[i];
    if (!a || timeMs < a.tStart || timeMs > a.tEnd) continue;
    const dur = Math.max(1, a.tEnd - a.tStart);
    const fade = Math.min(ANNOTATION_FADE_MS, dur * 0.35);
    const elapsed = timeMs - a.tStart;
    const remain = a.tEnd - timeMs;
    let alpha = 1;
    let pop = 1;
    if (fade > 1 && elapsed < fade) {
      const f = easeInOut(elapsed / fade);
      alpha = f;
      pop = 0.88 + 0.12 * f;
    } else if (fade > 1 && remain < fade) {
      const f = easeInOut(remain / fade);
      alpha = f;
      pop = 0.92 + 0.08 * f;
    }
    out.push({ annotation: a, index: i, alpha, pop });
  }
  return out;
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function drawPillBadge(ctx, cx, cy, text, stepNum, color, k, pop = 1) {
  const fontPx = Math.max(11, Math.round(17 * k));
  const stepR = stepNum != null ? Math.max(8, Math.round(11 * k)) : 0;
  const padX = Math.round(16 * k);
  const padY = Math.round(9 * k);
  const gap = stepR > 0 && text ? Math.round(8 * k) : 0;

  ctx.save();
  ctx.translate(cx, cy);
  if (Math.abs(pop - 1) > 0.002) ctx.scale(pop, pop);

  ctx.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif`;
  const textW = text ? Math.min(480 * k, ctx.measureText(text).width) : 0;
  const innerW = (stepR > 0 ? stepR * 2 : 0) + gap + textW;
  const w = Math.max(stepR * 2 + padX, innerW + padX * 2);
  const h = Math.max(stepR * 2 + 8 * k, fontPx * 1.25 + padY * 2);
  const bx = -w * 0.5;
  const by = -h * 0.5;

  // Frosted dark pill shell with colored accent edge
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = 18 * k;
  ctx.shadowOffsetY = 6 * k;
  roundRectPath(ctx, bx, by, w, h, h * 0.5);
  ctx.fillStyle = 'rgba(18, 19, 24, 0.92)';
  ctx.fill();

  ctx.shadowColor = 'transparent';
  ctx.lineWidth = Math.max(1.2, 1.8 * k);
  ctx.strokeStyle = color;
  ctx.stroke();

  let xCursor = bx + padX;
  if (stepR > 0) {
    ctx.beginPath();
    ctx.arc(xCursor + stepR, 0, stepR, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.font = `700 ${Math.max(9, Math.round(12.5 * k))}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color.toLowerCase() === '#ffffff' ? '#111111' : '#ffffff';
    ctx.fillText(String(stepNum), xCursor + stepR, 0.5 * k);
    xCursor += stepR * 2 + gap;
  }

  if (text) {
    ctx.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f5f5f7';
    ctx.fillText(text, xCursor, 0.5 * k, 480 * k);
  }

  ctx.restore();
  return { w, h };
}

/**
 * Render all active timed callout annotations for `timeMs` onto `ctx`.
 * `mapPoint(nx, ny)` maps normalized card coordinates `[0..1]²` into canvas pixels
 * (supporting zoom AND 2.5D perspective projection automatically!).
 */
export function drawAnnotations(ctx, annotations, timeMs, mapPoint, cardRect, k = 1) {
  const active = activeAnnotationsAt(annotations, timeMs);
  if (active.length === 0) return;

  for (const { annotation: a, alpha, pop } of active) {
    ctx.save();
    ctx.globalAlpha *= alpha;
    const color = a.color || '#0a84ff';
    const pBadge = mapPoint(a.x, a.y);
    const pTarget = mapPoint(a.tx, a.ty);
    const localScale = Math.max(0.65, Math.min(1.5, pBadge.scale || 1));
    const sk = k * localScale;

    if (a.kind === 'arrow') {
      // Curved vector pointer from badge toward target tip
      const dx = pTarget.x - pBadge.x;
      const dy = pTarget.y - pBadge.y;
      const dist = Math.hypot(dx, dy);
      if (dist > 14 * sk) {
        const mx = (pBadge.x + pTarget.x) * 0.5;
        const my = (pBadge.y + pTarget.y) * 0.5;
        const bend = Math.min(48 * sk, dist * 0.18);
        const nx = -dy / dist;
        const ny = dx / dist;
        const ctrlX = mx + nx * bend;
        const ctrlY = my + ny * bend;

        // Soft shadow + smooth stroke
        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.45)';
        ctx.shadowBlur = 10 * sk;
        ctx.shadowOffsetY = 3 * sk;
        ctx.strokeStyle = color;
        ctx.lineWidth = Math.max(2.2, 3.6 * sk);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(pBadge.x, pBadge.y);
        ctx.quadraticCurveTo(ctrlX, ctrlY, pTarget.x, pTarget.y);
        ctx.stroke();

        // Crisp arrowhead aligned to final tangent (ctrl -> target)
        const ang = Math.atan2(pTarget.y - ctrlY, pTarget.x - ctrlX);
        const headLen = Math.max(9, 14 * sk);
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(pTarget.x, pTarget.y);
        ctx.lineTo(
          pTarget.x - headLen * Math.cos(ang - 0.48),
          pTarget.y - headLen * Math.sin(ang - 0.48)
        );
        ctx.lineTo(
          pTarget.x - headLen * Math.cos(ang + 0.48),
          pTarget.y - headLen * Math.sin(ang + 0.48)
        );
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
      drawPillBadge(ctx, pBadge.x, pBadge.y, a.text, a.stepNum, color, sk, pop);
    } else if (a.kind === 'spotlight') {
      const rPx = Math.max(16 * sk, (a.radius || 0.055) * Math.min(cardRect.w, cardRect.h) * (pTarget.scale || 1));
      ctx.save();
      // Subtle translucent highlight fill
      ctx.beginPath();
      ctx.arc(pTarget.x, pTarget.y, rPx * pop, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.globalAlpha *= 0.14;
      ctx.fill();

      // Crisp outer glow ring
      ctx.globalAlpha = alpha;
      ctx.shadowColor = color;
      ctx.shadowBlur = 16 * sk;
      ctx.lineWidth = Math.max(2.2, 3.4 * sk);
      ctx.strokeStyle = color;
      ctx.stroke();
      ctx.restore();

      if (a.text || a.stepNum != null) {
        const labelY = pTarget.y - rPx - 24 * sk;
        const clampedY = labelY < 32 * sk ? pTarget.y + rPx + 24 * sk : labelY;
        drawPillBadge(ctx, pTarget.x, clampedY, a.text, a.stepNum, color, sk, pop);
      }
    } else {
      // 'banner' — clean frosted floating caption pill
      drawPillBadge(ctx, pBadge.x, pBadge.y, a.text || 'Note', a.stepNum, color, sk, pop);
    }

    ctx.restore();
  }
}
