// shotplanner.js — ShotPlanner: behavior selection + shot composition.
//
// Takes scenes (scenes.js) and decides, per scene, WHETHER the camera should
// move at all and, if so, WHICH behavior to use and HOW to frame it:
//
//   behavior: 'static' — quick isolated interaction → short static zoom
//             'hold'   — cluster of interactions in one area → stay zoomed,
//                        stable, with gentle cursor-follow inside a dead zone
//             'lock'   — typing → camera locked on the active region
//             'drag'   — dynamic follow of a drag action
//
// The most important output of this module is often NOTHING: scroll scenes,
// weak dwells, whole-screen activity and over-dense zoom coverage all result
// in the camera staying still (director spec §13).
//
// All coordinates normalized 0..1, times in ms.

import { MAX_SCENE_REGION } from './scenes.js';

export const LEAD_MS = 350;         // camera starts moving before the event
export const PREDICT_MAX_MS = 750;  // max extra anticipation lead
export const STATIC_TAIL_MS = 1100; // hold after an isolated click (was 2000 — too sticky)
export const HOLD_TAIL_MS = 900;    // hold after the last event of a cluster
export const LOCK_TAIL_MS = 700;    // hold after a typing burst
export const DRAG_TAIL_MS = 600;
export const MIN_LEVEL = 1.22;      // below this a zoom adds no clarity → skip
export const MAX_COVERAGE = 0.55;   // max fraction of the video spent zoomed
export const CONTEXT_FILL = 0.62;   // how much of the viewport the region fills
// Cap how long a single shot may linger so attention can reframe elsewhere.
export const MAX_STATIC_MS = 2600;
export const MAX_HOLD_MS = 3400;
export const MAX_LOCK_MS = 7000;
// Distant overlapping shots: don't glue into one long static block.
export const SPLIT_DIST = 0.22;

/**
 * @param {Array} scenes   from groupScenes()
 * @param {object} stats   from signalStats()
 * @param {Array}  kin     kinematics samples (for prediction)
 * @param {number} durationMs
 * @param {object} opts    { zoomIntensity }
 * @returns {Array<Shot>} Shot = { t0, t1, behavior, region, level,
 *   confidence, from?, to? }
 */
export function planShots(scenes, stats, kin, durationMs, opts = {}) {
  const intensity = opts.zoomIntensity || 1.8;
  const shots = [];

  for (const scene of scenes) {
    const decision = decideBehavior(scene);
    if (!decision) continue; // do nothing — the best shot is often no shot

    const level = composeLevel(scene.region, intensity, decision.behavior);
    if (level < MIN_LEVEL) continue; // region ~whole screen: zoom adds nothing

    const lead = anticipationLead(scene, kin);
    const t0 = Math.max(0, scene.t0 - lead);
    let t1 = Math.min(durationMs, scene.t1 + decision.tail);
    const maxDur = maxShotDuration(decision.behavior);
    t1 = Math.min(t1, t0 + maxDur);
    if (t1 - t0 < 550) continue; // too brief to read

    const dragEvent =
      decision.behavior === 'drag'
        ? scene.events.find((e) => e.type === 'drag')
        : null;

    shots.push({
      t0,
      t1,
      behavior: decision.behavior,
      region: { ...scene.region },
      level,
      confidence: scene.confidence,
      from: dragEvent ? dragEvent.from : undefined,
      to: dragEvent ? dragEvent.to : undefined,
    });
  }

  return enforceCoverage(dedupeOverlaps(shots), durationMs);
}

function maxShotDuration(behavior) {
  switch (behavior) {
    case 'lock': return MAX_LOCK_MS;
    case 'hold':
    case 'follow':
    case 'drag': return MAX_HOLD_MS;
    default: return MAX_STATIC_MS;
  }
}

/** Behavior per scene, or null for "do nothing". */
export function decideBehavior(scene) {
  // Any scroll activity in the scene keeps the camera in overview (spec §13),
  // even if a click landed inside the same time window.
  if (scene.events.some((e) => e.type === 'scroll')) return null;
  const n = scene.events.length;
  switch (scene.dominant) {
    case 'scroll':
      // Content is moving under a still cursor — camera must stay stable.
      return null;
    case 'typing':
      return { behavior: 'lock', tail: LOCK_TAIL_MS };
    case 'drag':
      return { behavior: 'drag', tail: DRAG_TAIL_MS };
    case 'click':
      // Prefer FOLLOWING (hold) over FOCUSED_STATIC so the camera can pan when
      // the cursor keeps moving inside the region — less "stuck" feel.
      return n === 1
        ? { behavior: 'hold', tail: STATIC_TAIL_MS }
        : { behavior: 'hold', tail: HOLD_TAIL_MS };
    case 'dwell': {
      // Dwells alone are weak evidence: only shoot confident, sustained ones.
      if (scene.confidence < 0.58) return null;
      return { behavior: 'hold', tail: STATIC_TAIL_MS * 0.7 };
    }
    default:
      return null;
  }
}

/**
 * Adaptive zoom level: frame the attention region so it fills ~CONTEXT_FILL
 * of the viewport (leaving context visible), capped by the user's intensity
 * setting and floored so we never do a pointless barely-zoom.
 */
export function composeLevel(region, intensity, behavior) {
  const span = Math.max(region.w, region.h);
  if (span >= MAX_SCENE_REGION) return 1; // whole-screen activity
  const fit = CONTEXT_FILL / Math.max(0.08, span);
  let level = Math.min(intensity, fit);
  if (behavior === 'lock') level = Math.min(level, 1.7);  // typing: keep context
  if (behavior === 'drag') level = Math.min(level, 1.6);  // drags need room
  return level;
}

/**
 * Conservative anticipation (spec §6): extend the lead only when the cursor
 * was already heading TOWARD the region and slowing down before the scene
 * began. Wrong anticipation is worse than late movement, so both conditions
 * must hold over a sustained pre-window.
 */
export function anticipationLead(scene, kin) {
  if (!kin || kin.length === 0) return LEAD_MS;
  const t0 = scene.t0;
  const probe = [t0 - 700, t0 - 450, t0 - 200];
  let approach = 0;
  let lastSpeed = Infinity;
  let slowing = true;
  for (const t of probe) {
    const k = kinAt(kin, t);
    if (!k) return LEAD_MS;
    const dx = scene.region.x - k.x;
    const dy = scene.region.y - k.y;
    const d = Math.hypot(dx, dy);
    if (d > 1e-4 && k.speed > 0.05) {
      const dot = (k.dirX * dx + k.dirY * dy) / d;
      if (dot > 0.55) approach++;
    }
    if (k.speed > lastSpeed + 0.05) slowing = false;
    lastSpeed = k.speed;
  }
  if (approach >= 2 && slowing) return Math.min(PREDICT_MAX_MS, LEAD_MS + 350);
  return LEAD_MS;
}

function kinAt(kin, t) {
  if (t < kin[0].t || t > kin[kin.length - 1].t) return null;
  let lo = 0;
  let hi = kin.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (kin[mid].t <= t) lo = mid;
    else hi = mid;
  }
  return kin[lo];
}

/**
 * Overlapping shots: same-area → keep the stronger / extend.
 * Distant targets → truncate the previous shot and start a new one so the
 * camera reframes instead of holding one static zoom across the whole span.
 */
export function dedupeOverlaps(shots) {
  const sorted = [...shots].sort((a, b) => a.t0 - b.t0);
  const out = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    if (prev && s.t0 < prev.t1) {
      const dist = regionDist(prev, s);
      if (dist > SPLIT_DIST) {
        // Attention moved elsewhere — end previous early, keep the new shot.
        prev.t1 = Math.max(prev.t0 + 500, Math.min(prev.t1, s.t0));
        if (prev.t1 - prev.t0 < 500) out.pop();
        out.push({ ...s });
        continue;
      }
      if (s.confidence > prev.confidence + 0.1) {
        prev.behavior = s.behavior;
        prev.region = s.region;
        prev.level = s.level;
        prev.confidence = s.confidence;
        prev.from = s.from;
        prev.to = s.to;
      }
      prev.t1 = Math.max(prev.t1, s.t1);
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

function regionDist(a, b) {
  const ax = a.region ? a.region.x : 0.5;
  const ay = a.region ? a.region.y : 0.5;
  const bx = b.region ? b.region.x : 0.5;
  const by = b.region ? b.region.y : 0.5;
  return Math.hypot(ax - bx, ay - by);
}

/**
 * "Not the whole video should be zoomed": when planned shots cover more than
 * MAX_COVERAGE of the recording, drop the weakest shots until under the cap.
 */
export function enforceCoverage(shots, durationMs) {
  if (!(durationMs > 0) || shots.length === 0) return shots;
  const kept = [...shots];
  while (kept.length > 1) {
    const total = kept.reduce((s, z) => s + (z.t1 - z.t0), 0);
    if (total <= durationMs * MAX_COVERAGE) break;
    let weakest = 0;
    for (let i = 1; i < kept.length; i++) {
      if (kept[i].confidence < kept[weakest].confidence) weakest = i;
    }
    kept.splice(weakest, 1);
  }
  return kept;
}
