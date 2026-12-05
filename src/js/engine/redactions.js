// redactions.js — pure data model & helpers for Privacy Redaction / Blur Boxes.
//
// Each redaction is a normalized rectangle (0..1 in video-card coordinates)
// active during [tStart, tEnd] (source-video ms):
//   { id, tStart, tEnd, x, y, w, h, style: 'blur' | 'pixelate', strength: 10..100 }
//
// Because coordinates live in video-card space and render inside the zoom
// transform in compositor.js, redacted secrets (API keys, emails, passwords)
// stay pixel-locked even while the auto-director zooms and pans.

export const REDACTION_STYLES = ['blur', 'pixelate'];
export const MIN_REDACTION_MS = 200;
export const MIN_REDACTION_SIZE = 0.03;

let nextSeq = 1;

/** Clamp a normalized redaction rect into [0, 1] with a minimum width/height. */
export function clampRedactionRect(rect) {
  const minS = MIN_REDACTION_SIZE;
  let w = Math.min(1, Math.max(minS, Number(rect && rect.w) || 0.22));
  let h = Math.min(1, Math.max(minS, Number(rect && rect.h) || 0.1));
  let x = Math.min(1 - w, Math.max(0, Number(rect && rect.x) ?? 0.39));
  let y = Math.min(1 - h, Math.max(0, Number(rect && rect.y) ?? 0.45));
  return { x, y, w, h };
}

/** Create a new normalized redaction block. */
export function createRedaction(tStart, tEnd, opts = {}) {
  const start = Math.max(0, Number(tStart) || 0);
  const end = Math.max(start + MIN_REDACTION_MS, Number(tEnd) || start + 3000);
  const rect = clampRedactionRect({
    x: opts.x != null ? opts.x : 0.36,
    y: opts.y != null ? opts.y : 0.42,
    w: opts.w != null ? opts.w : 0.28,
    h: opts.h != null ? opts.h : 0.12,
  });
  const style = opts.style === 'pixelate' ? 'pixelate' : 'blur';
  const strength = Math.min(100, Math.max(10, Math.round(Number(opts.strength) || 65)));
  return {
    id: opts.id || `blur-${Date.now().toString(36)}-${nextSeq++}`,
    tStart: start,
    tEnd: end,
    ...rect,
    style,
    strength,
  };
}

/** Return all redactions active at source-video timestamp `timeMs`. */
export function activeRedactionsAt(redactions, timeMs) {
  if (!Array.isArray(redactions) || redactions.length === 0) return [];
  const out = [];
  for (const r of redactions) {
    if (!r) continue;
    if (timeMs >= r.tStart && timeMs <= r.tEnd) out.push(r);
  }
  return out;
}

/** Sanitize/migrate a saved redactions array. */
export function normalizeRedactions(list, durationMs) {
  if (!Array.isArray(list)) return [];
  const dur = Math.max(MIN_REDACTION_MS, Number(durationMs) || 60_000);
  return list
    .filter((r) => r && typeof r === 'object')
    .map((r) => {
      const tStart = Math.max(0, Math.min(dur - MIN_REDACTION_MS, Number(r.tStart) || 0));
      const tEnd = Math.max(tStart + MIN_REDACTION_MS, Math.min(dur, Number(r.tEnd) || dur));
      return createRedaction(tStart, tEnd, r);
    });
}
