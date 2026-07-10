// cameraplan.js — CameraController (state machine) + MotionEngine (springs).
//
// Consumes the editable zoom blocks on the timeline (project.zooms — the
// user-visible, deletable/resizable representation of the director's shots)
// and bakes ONE continuous, deterministic camera path for the whole
// recording: [{ t, cx, cy, level }] sampled on a fixed 60Hz grid.
//
// The compositor samples this path (cameraAt) for both preview and export,
// exactly like the precomputed cursorSmooth path — no live simulation at
// render time, so preview and export are pixel-identical.
//
// Camera state machine (director spec §8):
//
//   OVERVIEW → FOCUSING → (FOCUSED_STATIC | FOLLOWING | LOCKED_INTERACTION |
//   DRAG_FOLLOW) → RETURNING_TO_OVERVIEW → OVERVIEW
//
// Human-feel guarantees (spec §12): critically-damped springs only (no
// overshoot), dead zones before the camera chases the cursor, look-ahead
// space in the travel direction, minimum meaningful movement, cooldown
// between reframes, and a slight zoom-out during long cross-screen moves.

import { smoothDamp, sampleAt } from './springs.js';

export const CAM_STEP_MS = 1000 / 60;

// Camera states (exported for tests/debugging).
export const CAM_STATE = {
  OVERVIEW: 'overview',
  FOCUSING: 'focusing',
  FOCUSED_STATIC: 'focused_static',
  FOLLOWING: 'following',
  LOCKED_INTERACTION: 'locked_interaction',
  DRAG_FOLLOW: 'drag_follow',
  RETURNING: 'returning_to_overview',
};

// Motion tunables. smoothTime values in seconds; distances normalized.
// Camera springs damp motion; the follow *target* tracks the cursor tightly
// so the baked path stays aligned with the on-video cursor (no double lag).
const MOTION = {
  levelIn: 0.45,     // zoom-in spring
  levelOut: 0.65,    // zoom-out spring (slightly lazier feels calmer)
  panFocus: 0.38,    // pan while acquiring a new target
  panFollow: 0.32,   // pan while following the cursor (responsive, still damped)
  panReturn: 0.7,
  deadZoneBase: 0.04,   // follow dead-zone radius at level 2 (in video units)
  lookAheadBase: 0.04,  // look-ahead offset at full speed
  minMove: 0.01,        // ignore target changes smaller than this
  reframeCooldownMs: 50, // allow continuous follow; only filters micro-jitter
  travelZoomOut: 0.18,  // fraction of (level-1) released during long pans
  travelDist: 0.28,     // pan distance that counts as "long"
};

/**
 * Bake the camera path.
 *
 * @param {Array} zooms     timeline blocks [{tStart,tEnd,cx,cy,level,mode,
 *                          behavior?, region?, from?, to?}] (sorted or not)
 * @param {Array} cursor    smoothed cursor samples [{t,x,y}] (may be empty)
 * @param {number} durationMs
 * @param {object} opts     { zoomIntensity, motionIntensity (0..1, default .5) }
 * @returns {Array<{t,cx,cy,level,state}>}
 */
export function buildCameraPath(zooms, cursor, durationMs, opts = {}) {
  const MAX_MS = 2 * 60 * 60 * 1000;
  if (!(durationMs > 0)) return [];
  const endMs = Math.min(durationMs, MAX_MS);
  const blocks = [...(zooms || [])].sort((a, b) => a.tStart - b.tStart);
  const intensity = opts.zoomIntensity != null ? opts.zoomIntensity : null;
  // motionIntensity scales all smoothTimes: 0 = very calm/slow, 1 = snappy.
  const mi = opts.motionIntensity != null ? opts.motionIntensity : 0.5;
  const timeScale = 1.45 - mi * 0.9; // 0 → 1.45× lazier, 1 → 0.55× snappier

  const dt = CAM_STEP_MS / 1000;
  const path = [];

  // MotionEngine state.
  let cx = 0.5;
  let cy = 0.5;
  let level = 1;
  let vcx = 0;
  let vcy = 0;
  let vlevel = 0;

  // CameraController state.
  let state = CAM_STATE.OVERVIEW;
  let followX = 0.5;
  let followY = 0.5;
  let lastReframeT = -Infinity;
  let travelBoost = 0; // extra zoom-out while covering distance

  for (let t = 0; t <= endMs; t += CAM_STEP_MS) {
    const block = blockAt(blocks, t);

    // --- state transitions --------------------------------------------------
    if (!block) {
      state = level > 1.02 ? CAM_STATE.RETURNING : CAM_STATE.OVERVIEW;
    } else {
      // Auto blocks without an explicit behavior follow the cursor (hold).
      const behavior =
        block.behavior || (block.mode === 'manual' ? 'static' : 'hold');
      const targetLevel = effectiveLevel(block, intensity);
      const wantFollow = behavior === 'hold' || behavior === 'follow' || behavior === 'drag';
      // Settle against the live follow target (not the static block anchor),
      // otherwise cursor-led pans never leave FOCUSING.
      const settleX = wantFollow ? followX : block.cx;
      const settleY = wantFollow ? followY : block.cy;
      const settled =
        Math.abs(level - targetLevel) < 0.08 &&
        Math.hypot(cx - settleX, cy - settleY) < 0.16;
      if (!settled && state !== followState(behavior)) {
        state = CAM_STATE.FOCUSING;
      }
      if (settled || state === followState(behavior)) {
        state = followState(behavior);
      }
      if (state === CAM_STATE.FOCUSING) {
        // Entering the block: seed on the cursor when available so zoom
        // opens on attention, not a stale click point.
        if (t <= block.tStart + CAM_STEP_MS) {
          const cur = sampleAt(cursor, t);
          followX = cur ? cur.x : block.cx;
          followY = cur ? cur.y : block.cy;
          lastReframeT = -Infinity;
        }
      }
    }

    // --- target selection ---------------------------------------------------
    let tx = 0.5;
    let ty = 0.5;
    let tLevel = 1;
    let panTime = MOTION.panReturn;
    let levelTime = MOTION.levelOut;

    if (block) {
      const behavior =
        block.behavior || (block.mode === 'manual' ? 'static' : 'hold');
      tLevel = effectiveLevel(block, intensity);
      levelTime = level < tLevel ? MOTION.levelIn : MOTION.levelOut;

      if (behavior === 'drag' && block.from && block.to) {
        // DRAG_FOLLOW: glide from source to destination, tracking the cursor
        // when available; keep a slightly wider shot (planner capped level).
        const cur = sampleAt(cursor, t);
        const f = clamp01((t - block.tStart) / Math.max(1, block.tEnd - block.tStart));
        tx = cur ? cur.x : block.from.x + (block.to.x - block.from.x) * f;
        ty = cur ? cur.y : block.from.y + (block.to.y - block.from.y) * f;
        panTime = MOTION.panFollow * 0.85;
      } else if (behavior === 'hold' || behavior === 'follow') {
        // FOLLOWING: keep the attention/cursor framed. Dead-zone filters
        // twitches; outside it the follow target snaps to the cursor (+ look
        // ahead). Camera springs (panFollow) provide the only smoothing —
        // the target itself must not lag behind the on-video cursor.
        const cur = sampleAt(cursor, t);
        if (cur) {
          const dz = deadZoneRadius(level);
          const dx = cur.x - followX;
          const dy = cur.y - followY;
          const dist = Math.hypot(dx, dy);
          if (
            dist > dz &&
            dist > MOTION.minMove &&
            t - lastReframeT >= MOTION.reframeCooldownMs
          ) {
            const look = lookAhead(cursor, t);
            followX = clamp01(cur.x + look.x);
            followY = clamp01(cur.y + look.y);
            lastReframeT = t;
          }
        }
        // Soft region leash: allow a full zoomed viewport of travel beyond
        // the attention box so the camera can pan with the cursor.
        const reg = block.region;
        if (reg) {
          const viewPad = 0.5 / Math.max(1.05, level);
          const rx = reg.w / 2 + viewPad * 0.9;
          const ry = reg.h / 2 + viewPad * 0.9;
          followX = Math.min(reg.x + rx, Math.max(reg.x - rx, followX));
          followY = Math.min(reg.y + ry, Math.max(reg.y - ry, followY));
        }
        tx = followX;
        ty = followY;
        panTime = MOTION.panFollow;
      } else {
        // FOCUSED_STATIC / LOCKED_INTERACTION / manual blocks: fixed target.
        tx = block.cx;
        ty = block.cy;
        panTime = MOTION.panFocus;
      }
    }

    // --- travel zoom-out: long pans breathe out slightly, then settle ------
    const panDist = Math.hypot(tx - cx, ty - cy);
    const wantBoost =
      level > 1.05 && tLevel > 1.05 && panDist > MOTION.travelDist * (1 / level)
        ? (tLevel - 1) * MOTION.travelZoomOut
        : 0;
    travelBoost += (wantBoost - travelBoost) * Math.min(1, dt / 0.25);
    const effLevel = Math.max(1, tLevel - travelBoost);

    // --- springs (critically damped — never overshoot, never twitch) -------
    [cx, vcx] = smoothDamp(cx, tx, vcx, panTime * timeScale, dt);
    [cy, vcy] = smoothDamp(cy, ty, vcy, panTime * timeScale, dt);
    [level, vlevel] = smoothDamp(level, effLevel, vlevel, levelTime * timeScale, dt);

    path.push({ t, cx, cy, level, state });
  }

  return path;
}

function followState(behavior) {
  switch (behavior) {
    case 'hold':
    case 'follow':
      return CAM_STATE.FOLLOWING;
    case 'lock':
      return CAM_STATE.LOCKED_INTERACTION;
    case 'drag':
      return CAM_STATE.DRAG_FOLLOW;
    default:
      return CAM_STATE.FOCUSED_STATIC;
  }
}

function effectiveLevel(block, intensityOverride) {
  if (block.mode === 'manual') return block.level;
  // Auto blocks follow the global intensity slider but keep the planner's
  // adaptive cap (a wide region must not be over-zoomed by the slider).
  const want = intensityOverride != null ? intensityOverride : block.level;
  const cap = block.levelCap != null ? block.levelCap : Infinity;
  return Math.max(1, Math.min(want, cap));
}

/** Dead zone shrinks as we zoom in (a zoomed viewport is smaller). */
function deadZoneRadius(level) {
  return MOTION.deadZoneBase * (2 / Math.max(1.2, level));
}

/** Look-ahead offset from cursor velocity around t (capped). */
function lookAhead(cursor, t) {
  const a = sampleAt(cursor, t - 60);
  const b = sampleAt(cursor, t + 60);
  if (!a || !b) return { x: 0, y: 0 };
  const vx = (b.x - a.x) / 0.12;
  const vy = (b.y - a.y) / 0.12;
  const speed = Math.hypot(vx, vy);
  if (speed < 0.15) return { x: 0, y: 0 };
  const f = Math.min(1, speed / 1.5) * MOTION.lookAheadBase;
  return { x: (vx / speed) * f, y: (vy / speed) * f };
}

function blockAt(blocks, t) {
  for (const b of blocks) {
    if (t >= b.tStart && t <= b.tEnd) return b;
  }
  return null;
}

/**
 * Sample the baked camera path at a time. Returns { level, cx, cy }.
 * Falls back to overview when the path is empty.
 */
export function cameraAt(path, timeMs) {
  if (!path || path.length === 0) return { level: 1, cx: 0.5, cy: 0.5 };
  if (timeMs <= path[0].t) return pick(path[0]);
  const last = path[path.length - 1];
  if (timeMs >= last.t) return pick(last);
  let lo = 0;
  let hi = path.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (path[mid].t <= timeMs) lo = mid;
    else hi = mid;
  }
  const a = path[lo];
  const b = path[hi];
  const f = (timeMs - a.t) / Math.max(1, b.t - a.t);
  return {
    level: a.level + (b.level - a.level) * f,
    cx: a.cx + (b.cx - a.cx) * f,
    cy: a.cy + (b.cy - a.cy) * f,
  };
}

function pick(s) {
  return { level: s.level, cx: s.cx, cy: s.cy };
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}
