// Tests for the intent-aware auto-director pipeline:
// intent.js (attention), scenes.js (grouping), shotplanner.js (behavior),
// cameraplan.js (state machine + springs), director.js (facade).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAttentionEvents,
  detectTypingBursts,
  detectScrollSessions,
  detectDrags,
  detectClickEvents,
  detectDwellEvents,
  computeKinematics,
  signalStats,
  ATTN,
} from '../src/js/engine/intent.js';
import { groupScenes, SCENE_GAP_MS } from '../src/js/engine/scenes.js';
import {
  planShots,
  decideBehavior,
  composeLevel,
  enforceCoverage,
  dedupeOverlaps,
  MAX_COVERAGE,
  STATIC_TAIL_MS,
  MAX_STATIC_MS,
} from '../src/js/engine/shotplanner.js';
import {
  buildCameraPath,
  cameraAt,
  CAM_STATE,
} from '../src/js/engine/cameraplan.js';
import { generateDirectorZooms, bakeCameraPath } from '../src/js/engine/director.js';

// ------------------------------ helpers ------------------------------------
function stillPath(x, y, fromMs, toMs, stepMs = 16) {
  const out = [];
  for (let t = fromMs; t <= toMs; t += stepMs) out.push({ t, x, y });
  return out;
}

function sweepPath(x0, y0, x1, y1, fromMs, toMs, stepMs = 16) {
  const out = [];
  for (let t = fromMs; t <= toMs; t += stepMs) {
    const f = (t - fromMs) / (toMs - fromMs);
    out.push({ t, x: x0 + (x1 - x0) * f, y: y0 + (y1 - y0) * f });
  }
  return out;
}

// ------------------------------ intent -------------------------------------
test('typing bursts detected and anchored on the focusing click', () => {
  const keys = [];
  for (let t = 5000; t < 8000; t += 180) keys.push({ t });
  const clicks = [{ t: 4600, x: 0.3, y: 0.4 }];
  const bursts = detectTypingBursts(keys, clicks, []);
  assert.equal(bursts.length, 1);
  assert.equal(bursts[0].type, ATTN.TYPING);
  assert.equal(bursts[0].x, 0.3);
  assert.equal(bursts[0].y, 0.4);
  assert.ok(bursts[0].confidence >= 0.8);
});

test('sparse keypresses do not become a typing burst', () => {
  const keys = [{ t: 1000 }, { t: 4000 }, { t: 9000 }];
  assert.deepEqual(detectTypingBursts(keys, [], []), []);
});

test('wheel ticks cluster into scroll sessions', () => {
  const wheels = [
    { t: 1000, x: 0.5, y: 0.5 },
    { t: 1200, x: 0.5, y: 0.5 },
    { t: 1500, x: 0.5, y: 0.5 },
    { t: 6000, x: 0.8, y: 0.2 }, // far later → second session
  ];
  const sessions = detectScrollSessions(wheels);
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].type, ATTN.SCROLL);
  assert.equal(sessions[0].t0, 1000);
  assert.equal(sessions[0].t1, 1500);
});

test('long travel press = drag; quick press = click', () => {
  const clicks = [
    { t: 1000, x: 0.2, y: 0.2 }, // drag start
    { t: 5000, x: 0.6, y: 0.6 }, // plain click
  ];
  const mouseups = [
    { t: 1800, x: 0.5, y: 0.5 }, // 800ms press, big travel → drag
    { t: 5060, x: 0.6, y: 0.6 }, // quick tap
  ];
  const { drags, consumed } = detectDrags(clicks, mouseups, []);
  assert.equal(drags.length, 1);
  assert.equal(drags[0].type, ATTN.DRAG);
  assert.ok(consumed.has(0) && !consumed.has(1));
  assert.deepEqual(drags[0].from, { x: 0.2, y: 0.2 });
  assert.deepEqual(drags[0].to, { x: 0.5, y: 0.5 });
  // The drag region spans source and destination.
  assert.ok(drags[0].w >= 0.3);

  const clickEvents = detectClickEvents(clicks, consumed);
  assert.equal(clickEvents.length, 1);
  assert.equal(clickEvents[0].x, 0.6);
});

test('double clicks merge into one higher-confidence event', () => {
  const clicks = [
    { t: 1000, x: 0.5, y: 0.5 },
    { t: 1250, x: 0.505, y: 0.5 },
  ];
  const events = detectClickEvents(clicks, new Set());
  assert.equal(events.length, 1);
  assert.equal(events[0].double, true);
  assert.equal(events[0].confidence, 0.95);
});

test('dwells fire on stillness but never during constant motion', () => {
  const still = [...sweepPath(0, 0, 0.7, 0.4, 0, 900), ...stillPath(0.7, 0.4, 900, 3000)];
  const kinStill = computeKinematics(still, 3000);
  const stats = signalStats(kinStill, [], 3000);
  const dwells = detectDwellEvents(kinStill, stats);
  assert.ok(dwells.length >= 1, 'stillness produces a dwell');
  assert.ok(Math.abs(dwells[0].x - 0.7) < 0.06);

  const moving = sweepPath(0, 0, 1, 1, 0, 3000);
  const kinMove = computeKinematics(moving, 3000);
  const none = detectDwellEvents(kinMove, signalStats(kinMove, [], 3000));
  assert.equal(none.length, 0, 'fast travel = navigation, no attention');
});

test('dwells are suppressed inside occupied (click/typing/scroll) spans', () => {
  const path = stillPath(0.5, 0.5, 0, 4000);
  const kin = computeKinematics(path, 4000);
  const stats = signalStats(kin, [], 4000);
  const dwells = detectDwellEvents(kin, stats, [[0, 4000]]);
  assert.equal(dwells.length, 0);
});

test('buildAttentionEvents degrades gracefully: cursor-only input still works', () => {
  const cursor = [...sweepPath(0, 0, 0.6, 0.6, 0, 1000), ...stillPath(0.6, 0.6, 1000, 3500)];
  const { events } = buildAttentionEvents({ cursor }, 3500);
  assert.ok(events.length >= 1);
  assert.ok(events.every((e) => e.type === ATTN.DWELL));
  // And with nothing at all:
  const empty = buildAttentionEvents({}, 3000);
  assert.deepEqual(empty.events, []);
});

// ------------------------------ scenes -------------------------------------
test('near-in-time-and-space events form ONE scene; distant clusters split', () => {
  const events = [
    { type: 'click', t0: 1000, t1: 1000, x: 0.3, y: 0.3, w: 0.2, h: 0.2, confidence: 0.9 },
    { type: 'click', t0: 2200, t1: 2200, x: 0.35, y: 0.32, w: 0.2, h: 0.2, confidence: 0.9 },
    { type: 'click', t0: 9000, t1: 9000, x: 0.85, y: 0.8, w: 0.2, h: 0.2, confidence: 0.9 },
  ];
  const scenes = groupScenes(events);
  assert.equal(scenes.length, 2);
  assert.equal(scenes[0].events.length, 2);
  assert.equal(scenes[1].events.length, 1);
});

test('a long time gap splits scenes even at the same location', () => {
  const events = [
    { type: 'click', t0: 1000, t1: 1000, x: 0.5, y: 0.5, w: 0.2, h: 0.2, confidence: 0.9 },
    { type: 'click', t0: 1000 + SCENE_GAP_MS + 2000, t1: 1000 + SCENE_GAP_MS + 2000, x: 0.5, y: 0.5, w: 0.2, h: 0.2, confidence: 0.9 },
  ];
  assert.equal(groupScenes(events).length, 2);
});

test('scene dominant type follows priority (typing > click > dwell)', () => {
  const events = [
    { type: 'click', t0: 1000, t1: 1000, x: 0.5, y: 0.5, w: 0.2, h: 0.2, confidence: 0.9 },
    { type: 'typing', t0: 1500, t1: 4000, x: 0.5, y: 0.5, w: 0.4, h: 0.28, confidence: 0.85 },
  ];
  const scenes = groupScenes(events);
  assert.equal(scenes.length, 1);
  assert.equal(scenes[0].dominant, 'typing');
});

// ---------------------------- shot planner ---------------------------------
function sceneOf(type, opts = {}) {
  return {
    t0: opts.t0 != null ? opts.t0 : 2000,
    t1: opts.t1 != null ? opts.t1 : 2500,
    dominant: type,
    confidence: opts.confidence != null ? opts.confidence : 0.9,
    events: opts.events || [{ type, t0: 2000, t1: 2500, x: 0.5, y: 0.5, w: 0.2, h: 0.2 }],
    region: opts.region || { x: 0.5, y: 0.5, w: 0.22, h: 0.22 },
  };
}

test('behavior selection: click→hold, cluster→hold, typing→lock, drag→drag, scroll→nothing', () => {
  assert.equal(decideBehavior(sceneOf('click')).behavior, 'hold');
  const cluster = sceneOf('click', {
    events: [
      { type: 'click', t0: 1, t1: 1, x: 0.5, y: 0.5, w: 0.2, h: 0.2 },
      { type: 'click', t0: 2, t1: 2, x: 0.5, y: 0.5, w: 0.2, h: 0.2 },
    ],
  });
  assert.equal(decideBehavior(cluster).behavior, 'hold');
  assert.equal(decideBehavior(sceneOf('typing')).behavior, 'lock');
  assert.equal(decideBehavior(sceneOf('drag')).behavior, 'drag');
  assert.equal(decideBehavior(sceneOf('scroll')), null, 'scroll: camera stays still');
  assert.equal(decideBehavior(sceneOf('dwell', { confidence: 0.5 })), null, 'weak dwell: do nothing');
});

test('composition: tight region zooms deeper, whole-screen region not at all', () => {
  const tight = composeLevel({ x: 0.5, y: 0.5, w: 0.2, h: 0.2 }, 2.4, 'static');
  const wide = composeLevel({ x: 0.5, y: 0.5, w: 0.8, h: 0.8 }, 2.4, 'static');
  assert.ok(tight > 1.5, `tight region should zoom, got ${tight}`);
  assert.equal(wide, 1, 'whole-screen region gets no zoom');
  assert.ok(tight <= 2.4, 'never exceeds the user intensity');
});

test('planShots: scroll scenes and whole-screen scenes produce NO shots', () => {
  const scenes = [
    sceneOf('scroll'),
    sceneOf('click', { region: { x: 0.5, y: 0.5, w: 0.9, h: 0.9 } }),
  ];
  const shots = planShots(scenes, {}, [], 20_000, { zoomIntensity: 2 });
  assert.equal(shots.length, 0);
});

test('planShots: a normal click scene yields one editable follow shot', () => {
  const shots = planShots([sceneOf('click')], {}, [], 20_000, { zoomIntensity: 2 });
  assert.equal(shots.length, 1);
  assert.equal(shots[0].behavior, 'hold');
  assert.ok(shots[0].t0 < 2000, 'starts before the click (lead)');
  assert.ok(shots[0].t1 > 2500, 'holds after the interaction');
  assert.ok(shots[0].t1 - shots[0].t0 <= MAX_STATIC_MS + 50, 'does not linger for many seconds');
  assert.ok(shots[0].level > 1.2 && shots[0].level <= 2);
});

test('dedupeOverlaps: distant targets split instead of one long static block', () => {
  const shots = [
    {
      t0: 1000, t1: 1000 + STATIC_TAIL_MS + 800, confidence: 0.9, behavior: 'hold',
      region: { x: 0.2, y: 0.2, w: 0.2, h: 0.2 }, level: 2,
    },
    {
      t0: 2200, t1: 2200 + STATIC_TAIL_MS + 800, confidence: 0.85, behavior: 'hold',
      region: { x: 0.8, y: 0.75, w: 0.2, h: 0.2 }, level: 2,
    },
  ];
  const out = dedupeOverlaps(shots);
  assert.equal(out.length, 2, 'distant clusters stay as separate shots');
  assert.ok(out[0].t1 <= out[1].t0 + 1, 'first shot ends when the next begins');
  assert.ok(Math.abs(out[0].region.x - 0.2) < 0.01);
  assert.ok(Math.abs(out[1].region.x - 0.8) < 0.01);
});

test('generateDirectorZooms: multiple distant click clusters → multiple zoom blocks', () => {
  const cursor = [
    ...stillPath(0.2, 0.2, 0, 3000),
    ...sweepPath(0.2, 0.2, 0.8, 0.8, 3000, 4500),
    ...stillPath(0.8, 0.8, 4500, 12_000),
  ];
  const clicks = [
    { t: 1500, x: 0.2, y: 0.2 },
    { t: 6000, x: 0.8, y: 0.8 },
  ];
  const zooms = generateDirectorZooms({ cursor, clicks }, 12_000, { zoomIntensity: 2 });
  assert.ok(zooms.length >= 2, `expected ≥2 zoom blocks, got ${zooms.length}`);
  const span0 = zooms[0].tEnd - zooms[0].tStart;
  assert.ok(span0 < 4500, `first zoom should not stick for 4–5s, got ${span0}ms`);
});

test('coverage cap: weakest shots are dropped until under MAX_COVERAGE', () => {
  const durationMs = 10_000;
  const shots = [
    { t0: 0, t1: 4000, confidence: 0.9, behavior: 'static' },
    { t0: 4200, t1: 8000, confidence: 0.5, behavior: 'static' },
    { t0: 8200, t1: 9800, confidence: 0.7, behavior: 'static' },
  ];
  const kept = enforceCoverage(shots, durationMs);
  const total = kept.reduce((s, z) => s + (z.t1 - z.t0), 0);
  assert.ok(total <= durationMs * MAX_COVERAGE + 1e-9);
  assert.ok(kept.some((s) => s.confidence === 0.9), 'strongest survives');
  assert.ok(!kept.some((s) => s.confidence === 0.5), 'weakest dropped first');
});

// --------------------------- camera state machine --------------------------
test('camera path: no zoom blocks → flat overview, level 1 everywhere', () => {
  const path = buildCameraPath([], [], 5000);
  assert.ok(path.length > 0);
  for (const p of path) {
    assert.equal(p.level, 1);
    assert.equal(p.cx, 0.5);
    assert.equal(p.state, CAM_STATE.OVERVIEW);
  }
});

test('camera path: spring stability — no overshoot, no NaN, smooth steps', () => {
  const blocks = [{ tStart: 1000, tEnd: 4000, cx: 0.8, cy: 0.2, level: 2.2, mode: 'auto', behavior: 'static' }];
  const path = buildCameraPath(blocks, [], 8000);
  let maxLevel = 0;
  for (let i = 1; i < path.length; i++) {
    const p = path[i];
    assert.ok(Number.isFinite(p.cx) && Number.isFinite(p.cy) && Number.isFinite(p.level));
    maxLevel = Math.max(maxLevel, p.level);
    // Per-16ms step limits: motion must stay silky (no teleporting).
    assert.ok(Math.abs(p.level - path[i - 1].level) < 0.06, `level jump at ${p.t}`);
    assert.ok(Math.hypot(p.cx - path[i - 1].cx, p.cy - path[i - 1].cy) < 0.03, `pan jump at ${p.t}`);
  }
  assert.ok(maxLevel <= 2.2 + 1e-6, 'critically damped: never overshoots the target level');
  assert.ok(maxLevel > 1.8, 'actually reaches deep into the zoom');
  // Returns to overview by the end.
  assert.ok(path[path.length - 1].level < 1.1, 'eases back to overview after the block');
});

test('camera reaches the block target and reports focused state', () => {
  const blocks = [{ tStart: 500, tEnd: 5000, cx: 0.7, cy: 0.6, level: 2, mode: 'auto', behavior: 'static' }];
  const path = buildCameraPath(blocks, [], 6000);
  const at4s = cameraAt(path, 4000);
  assert.ok(Math.abs(at4s.cx - 0.7) < 0.03, `cx settled, got ${at4s.cx}`);
  assert.ok(Math.abs(at4s.cy - 0.6) < 0.03);
  assert.ok(Math.abs(at4s.level - 2) < 0.05);
  const sample = path.find((p) => p.t >= 4000);
  assert.equal(sample.state, CAM_STATE.FOCUSED_STATIC);
});

test('hysteresis/dead zone: cursor jitter inside the dead zone does not move the camera', () => {
  const jitter = [];
  for (let t = 0; t <= 6000; t += 16) {
    jitter.push({
      t,
      x: 0.5 + 0.015 * Math.sin(t / 90),
      y: 0.5 + 0.015 * Math.cos(t / 70),
    });
  }
  const blocks = [{
    tStart: 0, tEnd: 6000, cx: 0.5, cy: 0.5, level: 2, mode: 'auto',
    behavior: 'hold', region: { x: 0.5, y: 0.5, w: 0.3, h: 0.3 },
  }];
  const path = buildCameraPath(blocks, jitter, 6000);
  // After settling, the camera center must hold still despite the jitter.
  const late = path.filter((p) => p.t > 3000);
  const xs = late.map((p) => p.cx);
  const spread = Math.max(...xs) - Math.min(...xs);
  assert.ok(spread < 0.01, `camera should not chase jitter, spread=${spread}`);
});

test('follow mode pans when the cursor leaves the dead zone, within region bounds', () => {
  const cursor = [
    ...stillPath(0.4, 0.5, 0, 1500),
    ...sweepPath(0.4, 0.5, 0.62, 0.5, 1500, 2500),
    ...stillPath(0.62, 0.5, 2500, 7000),
  ];
  const blocks = [{
    tStart: 0, tEnd: 7000, cx: 0.5, cy: 0.5, level: 2, mode: 'auto',
    behavior: 'hold', region: { x: 0.5, y: 0.5, w: 0.34, h: 0.2 },
  }];
  const path = buildCameraPath(blocks, cursor, 7000);
  const early = cameraAt(path, 1400);
  const late = cameraAt(path, 6500);
  assert.ok(late.cx > early.cx + 0.03, `camera panned right with the cursor (${early.cx} → ${late.cx})`);
});

test('follow mode tracks a long rightward cursor sweep (not a parked zoom)', () => {
  const cursor = [
    ...stillPath(0.25, 0.5, 0, 800),
    ...sweepPath(0.25, 0.5, 0.78, 0.5, 800, 3200),
    ...stillPath(0.78, 0.5, 3200, 5000),
  ];
  const blocks = [{
    tStart: 0, tEnd: 5000, cx: 0.25, cy: 0.5, level: 2.1, mode: 'auto',
    behavior: 'hold', region: { x: 0.5, y: 0.5, w: 0.5, h: 0.35 },
  }];
  const path = buildCameraPath(blocks, cursor, 5000, { motionIntensity: 0.7 });
  const a = cameraAt(path, 900);
  const b = cameraAt(path, 2800);
  const c = cameraAt(path, 4500);
  assert.ok(b.cx > a.cx + 0.12, `mid-sweep pan (${a.cx} → ${b.cx})`);
  assert.ok(c.cx > b.cx + 0.08, `continues following to the right (${b.cx} → ${c.cx})`);
  assert.ok(Math.abs(c.cx - 0.78) < 0.12, `settles near cursor, got ${c.cx}`);
});

test('auto blocks without behavior default to cursor-follow (hold)', () => {
  const cursor = [
    ...stillPath(0.3, 0.5, 0, 1000),
    ...sweepPath(0.3, 0.5, 0.7, 0.5, 1000, 2500),
    ...stillPath(0.7, 0.5, 2500, 4000),
  ];
  // No behavior field — legacy / incomplete blocks must still follow.
  const blocks = [{
    tStart: 0, tEnd: 4000, cx: 0.3, cy: 0.5, level: 2, mode: 'auto',
    region: { x: 0.5, y: 0.5, w: 0.55, h: 0.4 },
  }];
  const path = buildCameraPath(blocks, cursor, 4000);
  const early = cameraAt(path, 900);
  const late = cameraAt(path, 3500);
  assert.ok(late.cx > early.cx + 0.08, `default-hold pans (${early.cx} → ${late.cx})`);
});

test('locked (typing) blocks ignore cursor wandering entirely', () => {
  const wander = sweepPath(0.2, 0.2, 0.9, 0.9, 0, 6000);
  const blocks = [{
    tStart: 0, tEnd: 6000, cx: 0.35, cy: 0.4, level: 1.7, mode: 'auto', behavior: 'lock',
  }];
  const path = buildCameraPath(blocks, wander, 6000);
  const late = cameraAt(path, 5500);
  assert.ok(Math.abs(late.cx - 0.35) < 0.02, 'locked on the anchor despite cursor travel');
});

test('manual blocks are hard constraints: fixed target, own level, slider ignored', () => {
  const blocks = [{ tStart: 0, tEnd: 5000, cx: 0.25, cy: 0.75, level: 3, mode: 'manual' }];
  const path = buildCameraPath(blocks, [], 5000, { zoomIntensity: 1.4 });
  const mid = cameraAt(path, 4500);
  assert.ok(Math.abs(mid.level - 3) < 0.05, `manual level wins, got ${mid.level}`);
  assert.ok(Math.abs(mid.cx - 0.25) < 0.03);
});

test('camera path is deterministic (two bakes are identical)', () => {
  const cursor = sweepPath(0.1, 0.1, 0.9, 0.9, 0, 4000);
  const blocks = [{ tStart: 500, tEnd: 3000, cx: 0.6, cy: 0.5, level: 2, mode: 'auto', behavior: 'hold', region: { x: 0.6, y: 0.5, w: 0.3, h: 0.3 } }];
  const a = buildCameraPath(blocks, cursor, 4000);
  const b = buildCameraPath(blocks, cursor, 4000);
  assert.deepEqual(a, b);
});

test('cameraAt: interpolation + graceful empty fallback', () => {
  assert.deepEqual(cameraAt([], 100), { level: 1, cx: 0.5, cy: 0.5 });
  const path = [
    { t: 0, cx: 0, cy: 0, level: 1 },
    { t: 100, cx: 1, cy: 1, level: 2 },
  ];
  const mid = cameraAt(path, 50);
  assert.ok(Math.abs(mid.cx - 0.5) < 1e-9 && Math.abs(mid.level - 1.5) < 1e-9);
});

// ------------------------------ facade -------------------------------------
test('generateDirectorZooms: click sequence yields editable auto blocks', () => {
  const cursor = [
    ...sweepPath(0.5, 0.5, 0.3, 0.3, 0, 1500),
    ...stillPath(0.3, 0.3, 1500, 4000),
    ...sweepPath(0.3, 0.3, 0.5, 0.5, 4000, 12_000),
  ];
  const clicks = [
    { t: 2000, x: 0.3, y: 0.3 },
    { t: 2900, x: 0.33, y: 0.31 },
  ];
  const zooms = generateDirectorZooms({ cursor, clicks }, 20_000, { zoomIntensity: 2 });
  assert.ok(zooms.length >= 1);
  for (const z of zooms) {
    assert.equal(z.mode, 'auto');
    assert.ok(z.tEnd > z.tStart);
    assert.ok(z.level > 1 && Number.isFinite(z.cx) && Number.isFinite(z.cy));
    assert.ok(z.behavior, 'blocks carry their director behavior');
  }
});

test('generateDirectorZooms: sparse activity leaves most of the video unzoomed', () => {
  // One click in a 60s recording — the director must not wallpaper it in zooms.
  const cursor = stillPath(0.5, 0.5, 0, 60_000, 50);
  const clicks = [{ t: 30_000, x: 0.5, y: 0.5 }];
  const zooms = generateDirectorZooms({ cursor, clicks }, 60_000, { zoomIntensity: 2 });
  const covered = zooms.reduce((s, z) => s + (z.tEnd - z.tStart), 0);
  assert.ok(covered < 60_000 * 0.4, `covered ${covered}ms of 60s — too much`);
});

test('generateDirectorZooms: typing produces one lock block, not per-key zooms', () => {
  const cursor = stillPath(0.4, 0.4, 0, 15_000, 50);
  const clicks = [{ t: 1000, x: 0.4, y: 0.4 }];
  const keys = [];
  for (let t = 1400; t < 9000; t += 200) keys.push({ t });
  const zooms = generateDirectorZooms({ cursor, clicks, keys }, 15_000, { zoomIntensity: 2 });
  const locks = zooms.filter((z) => z.behavior === 'lock');
  assert.equal(locks.length, 1, `expected one lock block, got ${JSON.stringify(zooms.map((z) => z.behavior))}`);
  assert.ok(locks[0].tEnd - locks[0].tStart >= 7000, 'lock spans the whole burst');
});

test('generateDirectorZooms: scrolling suppresses zooms', () => {
  const cursor = stillPath(0.5, 0.5, 0, 10_000, 50);
  const wheels = [];
  for (let t = 1000; t < 8000; t += 300) wheels.push({ t, x: 0.5, y: 0.5 });
  const zooms = generateDirectorZooms({ cursor, wheels }, 10_000, { zoomIntensity: 2 });
  assert.equal(zooms.length, 0, 'scroll session → camera stays in overview');
});

test('generateDirectorZooms: clicks stay zoomed when scroll happens in the same take', () => {
  const cursor = stillPath(0.3, 0.4, 0, 10_000, 50);
  const clicks = [{ t: 3000, x: 0.3, y: 0.4 }];
  const wheels = [];
  for (let t = 1000; t < 8000; t += 300) wheels.push({ t, x: 0.5, y: 0.5 });
  const zooms = generateDirectorZooms({ cursor, clicks, wheels }, 10_000, { zoomIntensity: 2 });
  assert.ok(zooms.length >= 1, 'click scene must not be swallowed by scroll union');
});

test('generateDirectorZooms: falls back to legacy dwell when the planner plans nothing', () => {
  const cursor = [
    ...sweepPath(0.1, 0.5, 0.25, 0.5, 0, 3500, 50),
    ...stillPath(0.25, 0.5, 3500, 6500, 50),
    ...sweepPath(0.25, 0.5, 0.9, 0.5, 6500, 12_000, 50),
  ];
  const zooms = generateDirectorZooms({ cursor, clicks: [] }, 12_000, { zoomIntensity: 1.8 });
  assert.ok(zooms.length >= 1, 'legacy dwell fallback should yield at least one block');
});

test('bakeCameraPath wires project fields and respects motionIntensity', () => {
  const project = {
    durationMs: 5000,
    cursorSmooth: [],
    zooms: [{ tStart: 500, tEnd: 4000, cx: 0.7, cy: 0.3, level: 2, mode: 'auto', behavior: 'static' }],
    settings: { zoomIntensity: 2, motionIntensity: 0.5 },
  };
  const path = bakeCameraPath(project);
  assert.equal(path, project.cameraPath);
  assert.ok(path.length > 0);

  // Snappier motion reaches the target sooner than calm motion.
  const calm = { ...project, settings: { zoomIntensity: 2, motionIntensity: 0 } };
  const snappy = { ...project, settings: { zoomIntensity: 2, motionIntensity: 1 } };
  const calmAt = cameraAt(bakeCameraPath(calm), 1200);
  const snappyAt = cameraAt(bakeCameraPath(snappy), 1200);
  assert.ok(snappyAt.level > calmAt.level, `snappy ${snappyAt.level} > calm ${calmAt.level}`);
});

test('bakeCameraPath prefers cursorRaw over cursorSmooth for follow targets', () => {
  // Raw jumps right; smooth stays left — camera must track raw (on-video cursor).
  const cursorRaw = [
    ...stillPath(0.2, 0.5, 0, 1000),
    ...sweepPath(0.2, 0.5, 0.85, 0.5, 1000, 2500),
    ...stillPath(0.85, 0.5, 2500, 4000),
  ];
  const cursorSmooth = stillPath(0.2, 0.5, 0, 4000);
  const project = {
    durationMs: 4000,
    cursorRaw,
    cursorSmooth,
    zooms: [{
      tStart: 0, tEnd: 4000, cx: 0.2, cy: 0.5, level: 2, mode: 'auto',
      behavior: 'hold', region: { x: 0.5, y: 0.5, w: 0.7, h: 0.4 },
    }],
    settings: { zoomIntensity: 2, motionIntensity: 0.8 },
  };
  const late = cameraAt(bakeCameraPath(project), 3500);
  assert.ok(late.cx > 0.55, `should follow raw cursor right, got cx=${late.cx}`);
});
