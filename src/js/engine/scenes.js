// scenes.js — InteractionSequenceDetector.
//
// Groups the attention-event stream (intent.js) into SCENES: bursts of
// related activity that should be covered by ONE continuous camera shot.
// Narrative continuity rule (director spec §10): events close in time
// (< ~2.5s apart) and close in space belong to the same scene; a new distant
// cluster starts a new scene.
//
// A scene carries the union bounding region of its events plus the dominant
// event type, which the shot planner uses to select a behavior.

export const SCENE_GAP_MS = 1700;   // max silence between events in one scene (was 2600)
export const SCENE_DIST = 0.26;     // max normalized distance to stay in scene (was 0.32)
export const MAX_SCENE_REGION = 0.72; // beyond this the union is "whole screen"

/**
 * @param {Array} events attention events from buildAttentionEvents()
 * @returns {Array<Scene>} Scene = { t0, t1, events, region:{x,y,w,h},
 *   dominant, confidence }
 */
export function groupScenes(events) {
  if (!events || events.length === 0) return [];
  const scenes = [];
  let cur = null;

  for (const e of events) {
    if (!cur) {
      cur = newScene(e);
      continue;
    }
    const gap = e.t0 - cur.t1;
    const dist = Math.hypot(e.x - cur.cx, e.y - cur.cy);
    // Typing extends its scene generously (locks shouldn't fragment), and a
    // drag whose start is near the scene belongs to it even if it travels far.
    const near = dist <= SCENE_DIST || (e.from && Math.hypot(e.from.x - cur.cx, e.from.y - cur.cy) <= SCENE_DIST);
    // Scroll sessions must never share a scene with clicks/dwells/typing: the
    // scroll region is huge, so merging would bloat the union box, push the
    // adaptive zoom below MIN_LEVEL, and silently drop every shot.
    const scrollMix =
      (e.type === 'scroll') !== cur.events.some((ev) => ev.type === 'scroll');
    if (gap <= SCENE_GAP_MS && near && !scrollMix) {
      addToScene(cur, e);
    } else {
      scenes.push(finishScene(cur));
      cur = newScene(e);
    }
  }
  scenes.push(finishScene(cur));
  return scenes;
}

function newScene(e) {
  return {
    t0: e.t0,
    t1: e.t1,
    events: [e],
    // Running centroid used only for grouping decisions.
    cx: e.x,
    cy: e.y,
  };
}

function addToScene(scene, e) {
  scene.events.push(e);
  scene.t1 = Math.max(scene.t1, e.t1);
  const n = scene.events.length;
  scene.cx += (e.x - scene.cx) / n;
  scene.cy += (e.y - scene.cy) / n;
}

// Priority when picking a scene's dominant type (higher wins).
const TYPE_PRIORITY = { typing: 5, drag: 4, click: 3, scroll: 2, dwell: 1 };

function finishScene(scene) {
  // Union region of the events (each event contributes its own box).
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let best = scene.events[0];
  let conf = 0;
  for (const e of scene.events) {
    x0 = Math.min(x0, e.x - e.w / 2);
    y0 = Math.min(y0, e.y - e.h / 2);
    x1 = Math.max(x1, e.x + e.w / 2);
    y1 = Math.max(y1, e.y + e.h / 2);
    conf = Math.max(conf, e.confidence);
    if (
      (TYPE_PRIORITY[e.type] || 0) > (TYPE_PRIORITY[best.type] || 0) ||
      ((TYPE_PRIORITY[e.type] || 0) === (TYPE_PRIORITY[best.type] || 0) &&
        e.confidence > best.confidence)
    ) {
      best = e;
    }
  }
  x0 = Math.max(0, x0);
  y0 = Math.max(0, y0);
  x1 = Math.min(1, x1);
  y1 = Math.min(1, y1);
  return {
    t0: scene.t0,
    t1: scene.t1,
    events: scene.events,
    dominant: best.type,
    confidence: conf,
    region: {
      x: (x0 + x1) / 2,
      y: (y0 + y1) / 2,
      w: Math.max(0.01, x1 - x0),
      h: Math.max(0.01, y1 - y0),
    },
  };
}
