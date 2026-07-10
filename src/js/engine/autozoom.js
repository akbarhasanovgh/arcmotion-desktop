// autozoom.js — generates zoom keyframes for the compositor.
//
// Priority: real click events (from the optional global hook). When no clicks
// were captured, fall back to dwell detection on the smoothed cursor path:
// if the cursor's velocity stays below a threshold for >600ms, that's a spot
// the user was focusing on, so we zoom there.
//
// Output zoom regions: [{ tStart, tEnd, cx, cy, level }] with cx/cy in
// normalized 0..1 video coordinates.

import { easeInOut, sampleAt } from './springs.js';

const ZOOM_LEAD_MS = 300;     // start zooming slightly before the event
const ZOOM_HOLD_MS = 1400;    // how long a zoom stays after the trigger (was 2200)
const MERGE_GAP_MS = 550;     // merge regions closer than this
const DWELL_MS = 600;         // dwell threshold per the spec
const DWELL_SPEED = 0.10;     // normalized units / second considered "still"
const RAMP_MS = 550;          // ease in/out ramp duration inside a region

/**
 * Build zoom regions from click events or dwell detection.
 *
 * @param {Array<{t,x,y}>} clicks       normalized click samples (may be empty)
 * @param {Array<{t,x,y}>} cursorPath   normalized smoothed cursor samples
 * @param {number} durationMs
 * @param {number} level                zoom level (e.g. 1.8)
 * @returns {Array<{tStart,tEnd,cx,cy,level}>}
 */
export function generateZooms(clicks, cursorPath, durationMs, level = 1.8) {
  let events;
  if (clicks && clicks.length > 0) {
    events = clicks.map((c) => ({ t: c.t, x: c.x, y: c.y }));
  } else {
    events = detectDwells(cursorPath);
  }

  const regions = events
    .filter((e) => e.t >= 0 && e.t <= durationMs)
    .map((e) => ({
      tStart: Math.max(0, e.t - ZOOM_LEAD_MS),
      tEnd: Math.min(durationMs, e.t + ZOOM_HOLD_MS),
      cx: clamp01(e.x),
      cy: clamp01(e.y),
      level,
      mode: 'auto',
      // Cursor-follow while zoomed (cameraplan FOLLOWING), not a parked point.
      behavior: 'hold',
      region: { x: clamp01(e.x), y: clamp01(e.y), w: 0.28, h: 0.28 },
    }));

  return mergeRegions(regions);
}

/**
 * Dwell detection: sliding window over the cursor path; whenever velocity
 * stays under DWELL_SPEED for at least DWELL_MS, emit one event at the dwell
 * midpoint (then skip ahead so a long pause yields a single zoom).
 */
export function detectDwells(cursorPath) {
  if (!cursorPath || cursorPath.length < 4) return [];
  const events = [];
  let dwellStart = -1;

  for (let i = 1; i < cursorPath.length; i++) {
    const a = cursorPath[i - 1];
    const b = cursorPath[i];
    const dt = Math.max(1, b.t - a.t) / 1000;
    const speed = Math.hypot(b.x - a.x, b.y - a.y) / dt;

    if (speed < DWELL_SPEED) {
      if (dwellStart < 0) dwellStart = i - 1;
      const elapsed = b.t - cursorPath[dwellStart].t;
      if (elapsed >= DWELL_MS) {
        const mid = sampleAt(cursorPath, cursorPath[dwellStart].t + elapsed / 2);
        events.push({ t: cursorPath[dwellStart].t + elapsed / 2, x: mid.x, y: mid.y });
        // Skip forward past this dwell + hold so one pause = one zoom.
        const resumeT = b.t + ZOOM_HOLD_MS;
        while (i < cursorPath.length - 1 && cursorPath[i].t < resumeT) i++;
        dwellStart = -1;
      }
    } else {
      dwellStart = -1;
    }
  }
  return events;
}

/** Merge overlapping / near-adjacent regions, averaging their targets. */
export function mergeRegions(regions) {
  if (regions.length === 0) return [];
  const sorted = [...regions].sort((a, b) => a.tStart - b.tStart);
  const out = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = out[out.length - 1];
    const cur = sorted[i];
    if (cur.tStart <= prev.tEnd + MERGE_GAP_MS) {
      prev.tEnd = Math.max(prev.tEnd, cur.tEnd);
      prev.cx = (prev.cx + cur.cx) / 2;
      prev.cy = (prev.cy + cur.cy) / 2;
      prev.level = Math.max(prev.level, cur.level);
      if (!prev.behavior && cur.behavior) prev.behavior = cur.behavior;
      if (cur.region) {
        prev.region = prev.region
          ? {
              x: (prev.region.x + cur.region.x) / 2,
              y: (prev.region.y + cur.region.y) / 2,
              w: Math.max(prev.region.w, cur.region.w),
              h: Math.max(prev.region.h, cur.region.h),
            }
          : { ...cur.region };
      }
    } else {
      out.push(cur);
    }
  }
  return out;
}

/**
 * Evaluate the zoom state at a time. Returns { level, cx, cy } where level is
 * 1 when no zoom is active. Ramps ease in/out over RAMP_MS. `levelOverride`
 * (the editor's zoom-intensity setting) replaces each AUTO region's stored
 * level when provided, so the slider affects generated regions live; manual
 * regions (mode === 'manual') always keep their own per-region level.
 */
export function zoomAt(zooms, timeMs, levelOverride = null) {
  let best = null;
  for (const z of zooms) {
    if (timeMs >= z.tStart && timeMs <= z.tEnd) {
      best = z;
      break;
    }
  }
  if (!best) return { level: 1, cx: 0.5, cy: 0.5 };

  const dur = best.tEnd - best.tStart;
  const ramp = Math.min(RAMP_MS, dur / 2);
  let f = 1;
  if (timeMs < best.tStart + ramp) {
    f = easeInOut((timeMs - best.tStart) / ramp);
  } else if (timeMs > best.tEnd - ramp) {
    f = easeInOut((best.tEnd - timeMs) / ramp);
  }
  const targetLevel =
    levelOverride != null && best.mode !== 'manual' ? levelOverride : best.level;
  return {
    level: 1 + (targetLevel - 1) * f,
    cx: best.cx,
    cy: best.cy,
  };
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}
