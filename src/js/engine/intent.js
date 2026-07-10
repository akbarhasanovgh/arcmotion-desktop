// intent.js — IntentEngine / AttentionModel.
//
// Turns raw interaction signals (cursor samples, clicks, mouse-ups, wheel
// events, key timings) into ATTENTION EVENTS: regions of likely user focus
// with a confidence score and a semantic type. This is the first stage of the
// auto-director pipeline:
//
//   signals → infer intent (this file) → scenes (scenes.js) →
//   shot plan (shotplanner.js) → camera path (cameraplan.js)
//
// Design rules (see the director spec):
//  - The cursor position is EVIDENCE, never a camera target by itself.
//  - Fast cursor travel = navigation → produces no attention.
//  - Slowdown/dwell = rising interest; click = strong confirmation.
//  - Typing locks attention; scrolling suppresses it; drags follow the action.
//  - Attention is a REGION ({x,y,w,h}), not a point.
//  - Everything degrades gracefully: with cursor-only recordings the dwell
//    detector still yields a usable attention stream.
//
// All coordinates are normalized 0..1 in video space. All times are ms.

import { sampleAt, smoothDamp } from './springs.js';

// Attention event types.
export const ATTN = {
  CLICK: 'click',
  DWELL: 'dwell',
  TYPING: 'typing',
  DRAG: 'drag',
  SCROLL: 'scroll',
};

// --- tunables (exported for tests) -----------------------------------------
export const KIN_STEP_MS = 1000 / 60; // kinematics sample grid
export const TYPING_GAP_MS = 1400;    // max gap between keys in one burst
export const TYPING_MIN_KEYS = 3;     // keys needed to call it "typing"
export const SCROLL_GAP_MS = 700;     // max gap between wheel ticks in a session
export const DRAG_MIN_MS = 250;       // press shorter than this is a click
export const DRAG_MIN_DIST = 0.045;   // press must travel this far to be a drag
export const DOUBLE_CLICK_MS = 450;
export const DOUBLE_CLICK_DIST = 0.03;
export const DWELL_MIN_MS = 550;      // stillness needed for a dwell event

// Default region sizes (normalized). A click frames the interaction region
// around it, not the exact pixel; typing frames a wider working area.
const REGION = {
  click: { w: 0.22, h: 0.22 },
  dwell: { w: 0.26, h: 0.26 },
  typing: { w: 0.42, h: 0.28 },
  scroll: { w: 0.5, h: 0.5 },
};

// ---------------------------------------------------------------------------
// Kinematics: resample the raw cursor onto a fixed grid with a light,
// FIXED smoothing pass (independent of the user's cursor-smoothness setting,
// so the director's decisions never change when that slider moves), and
// compute speed (normalized units/second) + unit direction per sample.
// ---------------------------------------------------------------------------
export function computeKinematics(cursor, durationMs, stepMs = KIN_STEP_MS) {
  if (!cursor || cursor.length === 0 || !(durationMs > 0)) return [];
  const MAX_MS = 2 * 60 * 60 * 1000;
  const endMs = Math.min(durationMs, MAX_MS);
  const smoothTime = 0.06; // fixed light smoothing for analysis only
  const dt = stepMs / 1000;

  let x = cursor[0].x;
  let y = cursor[0].y;
  let vx = 0;
  let vy = 0;
  const out = [];
  for (let t = 0; t <= endMs; t += stepMs) {
    const target = sampleAt(cursor, t);
    [x, vx] = smoothDamp(x, target.x, vx, smoothTime, dt);
    [y, vy] = smoothDamp(y, target.y, vy, smoothTime, dt);
    out.push({ t, x, y, speed: 0, dirX: 0, dirY: 0 });
  }
  // Central-difference speed/direction over ~50ms.
  const K = Math.max(1, Math.round(50 / stepMs / 2));
  for (let i = 0; i < out.length; i++) {
    const a = out[Math.max(0, i - K)];
    const b = out[Math.min(out.length - 1, i + K)];
    const dts = Math.max(1, b.t - a.t) / 1000;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    out[i].speed = dist / dts;
    if (dist > 1e-6) {
      out[i].dirX = dx / dist;
      out[i].dirY = dy / dist;
    }
  }
  return out;
}

/**
 * Aggregate statistics used to ADAPT thresholds to this recording: how fast
 * this user moves the mouse, how densely they interact. (Spec §14.)
 */
export function signalStats(kin, clicks, durationMs) {
  const moving = [];
  for (const k of kin) if (k.speed > 0.02) moving.push(k.speed);
  moving.sort((a, b) => a - b);
  const medianSpeed = moving.length ? moving[(moving.length / 2) | 0] : 0.3;
  const minutes = Math.max(1 / 60, (durationMs || 0) / 60000);
  const clickRate = ((clicks && clicks.length) || 0) / minutes;
  return { medianSpeed, clickRate };
}

/** Adaptive "the cursor is basically still" speed threshold. */
export function dwellSpeedThreshold(stats) {
  const s = (stats && stats.medianSpeed) || 0.3;
  return Math.max(0.04, Math.min(0.15, s * 0.3));
}

// ---------------------------------------------------------------------------
// Detectors. Each returns attention events { type, t0, t1, x, y, w, h,
// confidence } sorted by t0. Detectors are pure and independently testable.
// ---------------------------------------------------------------------------

/** Typing bursts: >= TYPING_MIN_KEYS key events with gaps <= TYPING_GAP_MS. */
export function detectTypingBursts(keys, clicks, kin) {
  if (!keys || keys.length < TYPING_MIN_KEYS) return [];
  const ts = keys.map((k) => (typeof k === 'number' ? k : k.t)).sort((a, b) => a - b);
  const events = [];
  let start = 0;
  const flush = (from, to) => {
    const count = to - from + 1;
    if (count < TYPING_MIN_KEYS) return;
    const t0 = ts[from];
    const t1 = ts[to];
    // Anchor the locked region on the click that most likely focused the
    // text field (last click <= 3s before the burst), else the cursor pos.
    let anchor = null;
    if (clicks) {
      for (let i = clicks.length - 1; i >= 0; i--) {
        if (clicks[i].t <= t0 && t0 - clicks[i].t < 3000) {
          anchor = { x: clicks[i].x, y: clicks[i].y };
          break;
        }
      }
    }
    if (!anchor) {
      const c = sampleAt(kin || [], t0);
      anchor = c ? { x: c.x, y: c.y } : { x: 0.5, y: 0.5 };
    }
    events.push({
      type: ATTN.TYPING,
      t0,
      t1,
      x: anchor.x,
      y: anchor.y,
      w: REGION.typing.w,
      h: REGION.typing.h,
      confidence: Math.min(0.95, 0.8 + count * 0.01),
    });
  };
  for (let i = 1; i <= ts.length; i++) {
    if (i === ts.length || ts[i] - ts[i - 1] > TYPING_GAP_MS) {
      flush(start, i - 1);
      start = i;
    }
  }
  return events;
}

/** Scroll sessions: wheel ticks clustered with gaps <= SCROLL_GAP_MS. */
export function detectScrollSessions(wheels) {
  if (!wheels || wheels.length === 0) return [];
  const sorted = [...wheels].sort((a, b) => a.t - b.t);
  const events = [];
  let group = [sorted[0]];
  const flush = () => {
    const t0 = group[0].t;
    const t1 = group[group.length - 1].t;
    const mid = group[(group.length / 2) | 0];
    events.push({
      type: ATTN.SCROLL,
      t0,
      t1,
      x: mid.x != null ? mid.x : 0.5,
      y: mid.y != null ? mid.y : 0.5,
      w: REGION.scroll.w,
      h: REGION.scroll.h,
      confidence: 0.4,
    });
  };
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].t - group[group.length - 1].t <= SCROLL_GAP_MS) group.push(sorted[i]);
    else {
      flush();
      group = [sorted[i]];
    }
  }
  flush();
  return events;
}

/**
 * Drags: a mousedown paired with the next mouseup, where the press lasted
 * >= DRAG_MIN_MS AND the cursor traveled >= DRAG_MIN_DIST. Returns both the
 * drag events and the set of click indices consumed by drags.
 */
export function detectDrags(clicks, mouseups, kin) {
  const drags = [];
  const consumed = new Set();
  if (!clicks || !mouseups || mouseups.length === 0) return { drags, consumed };
  const ups = [...mouseups].sort((a, b) => a.t - b.t);
  let ui = 0;
  for (let ci = 0; ci < clicks.length; ci++) {
    const down = clicks[ci];
    while (ui < ups.length && ups[ui].t <= down.t) ui++;
    if (ui >= ups.length) break;
    const up = ups[ui];
    // Only pair when the up belongs to this press (no later mousedown between).
    const nextDown = clicks[ci + 1];
    if (nextDown && nextDown.t < up.t) continue;
    const dur = up.t - down.t;
    const dist = Math.hypot(up.x - down.x, up.y - down.y);
    if (dur >= DRAG_MIN_MS && dist >= DRAG_MIN_DIST) {
      const x0 = Math.min(down.x, up.x);
      const y0 = Math.min(down.y, up.y);
      const bw = Math.abs(up.x - down.x);
      const bh = Math.abs(up.y - down.y);
      drags.push({
        type: ATTN.DRAG,
        t0: down.t,
        t1: up.t,
        x: x0 + bw / 2,
        y: y0 + bh / 2,
        w: Math.max(0.2, bw + 0.12), // frame source AND destination
        h: Math.max(0.2, bh + 0.12),
        from: { x: down.x, y: down.y },
        to: { x: up.x, y: up.y },
        confidence: 0.8,
      });
      consumed.add(ci);
    }
  }
  return { drags, consumed };
}

/** Click events (double-clicks merged into one, higher confidence). */
export function detectClickEvents(clicks, consumedByDrag) {
  const events = [];
  if (!clicks) return events;
  for (let i = 0; i < clicks.length; i++) {
    if (consumedByDrag && consumedByDrag.has(i)) continue;
    const c = clicks[i];
    const prev = events[events.length - 1];
    if (
      prev &&
      prev.type === ATTN.CLICK &&
      c.t - prev.t1 <= DOUBLE_CLICK_MS &&
      Math.hypot(c.x - prev.x, c.y - prev.y) <= DOUBLE_CLICK_DIST
    ) {
      prev.t1 = c.t;
      prev.confidence = 0.95;
      prev.double = true;
      continue;
    }
    events.push({
      type: ATTN.CLICK,
      t0: c.t,
      t1: c.t,
      x: clamp01(c.x),
      y: clamp01(c.y),
      w: REGION.click.w,
      h: REGION.click.h,
      confidence: 0.9,
    });
  }
  return events;
}

/**
 * Dwell events from kinematics: sustained slowdown/stillness away from other
 * events. `occupied` is a list of [t0,t1] spans (clicks/typing/drags/scrolls)
 * during which dwells are redundant or unwanted and get suppressed.
 */
export function detectDwellEvents(kin, stats, occupied = []) {
  if (!kin || kin.length < 4) return [];
  const threshold = dwellSpeedThreshold(stats);
  const events = [];
  let start = -1;
  for (let i = 0; i < kin.length; i++) {
    const still = kin[i].speed < threshold;
    if (still && start < 0) start = i;
    const ends = !still || i === kin.length - 1;
    if (start >= 0 && ends) {
      const t0 = kin[start].t;
      const t1 = kin[i].t;
      if (t1 - t0 >= DWELL_MIN_MS) {
        const midT = (t0 + t1) / 2;
        const p = sampleAt(kin, midT);
        if (!inOccupied(midT, occupied)) {
          const durBoost = Math.min(0.2, ((t1 - t0 - DWELL_MIN_MS) / 4000) * 0.2);
          events.push({
            type: ATTN.DWELL,
            t0,
            t1,
            x: p.x,
            y: p.y,
            w: REGION.dwell.w,
            h: REGION.dwell.h,
            confidence: 0.5 + durBoost,
          });
        }
      }
      start = -1;
    }
  }
  return events;
}

function inOccupied(t, spans) {
  for (const [a, b] of spans) if (t >= a && t <= b) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Top-level: merge all detectors into one sorted attention stream.
// ---------------------------------------------------------------------------

/**
 * @param {object} signals { cursor, clicks, mouseups, wheels, keys } — cursor
 *   and clicks are required-ish (may be empty), the rest optional.
 * @param {number} durationMs
 * @returns {{ events, kin, stats }}
 */
export function buildAttentionEvents(signals, durationMs) {
  const cursor = signals.cursor || [];
  const clicks = (signals.clicks || []).filter((c) => c.t >= 0 && c.t <= durationMs);
  const kin = computeKinematics(cursor, durationMs);
  const stats = signalStats(kin, clicks, durationMs);

  const typing = detectTypingBursts(signals.keys || [], clicks, kin);
  const scrolls = detectScrollSessions(signals.wheels || []);
  const { drags, consumed } = detectDrags(clicks, signals.mouseups || [], kin);
  const clickEvents = detectClickEvents(clicks, consumed);

  // Suppress clicks that are part of a typing burst's focus action? No —
  // the focusing click is exactly where the lock region anchors; keep it,
  // the scene grouper will fold it into the same scene.

  // Dwells are the weakest evidence: suppress them wherever stronger events
  // (or scroll sessions, where the camera must stay still) already speak.
  const occupied = [];
  for (const e of [...typing, ...drags, ...scrolls]) {
    occupied.push([e.t0 - 400, e.t1 + 600]);
  }
  for (const e of clickEvents) occupied.push([e.t0 - 500, e.t1 + 900]);
  const dwells = detectDwellEvents(kin, stats, occupied);

  const events = [...typing, ...scrolls, ...drags, ...clickEvents, ...dwells]
    .filter((e) => e.t1 >= 0 && e.t0 <= durationMs)
    .sort((a, b) => a.t0 - b.t0);
  return { events, kin, stats };
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}
