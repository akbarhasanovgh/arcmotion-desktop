// director.js — facade tying the auto-director pipeline together.
//
//   signals → intent.js (attention events) → scenes.js (scene grouping) →
//   shotplanner.js (behavior + composition) → editable timeline zoom blocks →
//   cameraplan.js (state machine + springs → baked camera path)
//
// Two entry points:
//
//   generateDirectorZooms(signals, durationMs, opts)
//     Post-processes the recorded event log into timeline zoom BLOCKS
//     ({tStart,tEnd,cx,cy,level,mode:'auto',behavior,region,...}). These are
//     the same objects the editor already knows how to select/resize/delete,
//     so every auto decision stays fully user-editable. Falls back to the
//     legacy click/dwell generator on any unexpected failure so a recording
//     can never end up without auto-zoom.
//
//   bakeCameraPath(project)
//     (Re)bakes project.cameraPath from the CURRENT zoom blocks + smoothed
//     cursor. Called after recording import and after every user edit of the
//     blocks; the compositor samples this path for preview AND export, so
//     manual edits are hard constraints the auto system never overrides.

import { buildAttentionEvents } from './intent.js';
import { groupScenes } from './scenes.js';
import { planShots } from './shotplanner.js';
import { buildCameraPath } from './cameraplan.js';
import { generateZooms } from './autozoom.js';
import { processCursorTrajectory } from './CursorTrajectoryProcessor.js';

function hasMeaningfulSignals(signals) {
  return (
    (signals.cursor && signals.cursor.length > 0) ||
    (signals.clicks && signals.clicks.length > 0)
  );
}

/** Legacy click/dwell pulses — used when the director plans nothing or throws. */
function legacyAutoZooms(signals, durationMs, intensity, opts = {}) {
  const smooth =
    opts.cursorSmooth ||
    processCursorTrajectory(signals.cursor || [], {
      clicks: signals.clicks,
      mouseups: signals.mouseups,
      smoothness: 0.55,
      durationMs,
    });
  return generateZooms(signals.clicks || [], smooth, durationMs, intensity);
}

/**
 * @param {object} signals { cursor, clicks, mouseups, wheels, keys }
 *   cursor/clicks normalized 0..1; mouseups/wheels {t,x,y}; keys {t}.
 * @param {number} durationMs
 * @param {object} opts { zoomIntensity }
 * @returns {Array} timeline zoom blocks (sorted by tStart)
 */
export function generateDirectorZooms(signals, durationMs, opts = {}) {
  const intensity = opts.zoomIntensity || 1.8;
  try {
    const { events, kin, stats } = buildAttentionEvents(signals, durationMs);
    const scenes = groupScenes(events);
    const shots = planShots(scenes, stats, kin, durationMs, {
      zoomIntensity: intensity,
    });
    const blocks = shots.map(shotToBlock).sort((a, b) => a.tStart - b.tStart);
    const hasClicks = (signals.clicks || []).length > 0;
    const hasNonScrollAttention = events.some((e) => e.type !== 'scroll');
    if (
      blocks.length === 0 &&
      hasMeaningfulSignals(signals) &&
      (hasClicks || hasNonScrollAttention)
    ) {
      return legacyAutoZooms(signals, durationMs, intensity, opts);
    }
    return blocks;
  } catch (err) {
    // Cursor-only / degraded fallback: the legacy generator is battle-tested.
    console.warn('Auto-director failed, falling back to legacy auto-zoom:', err);
    return legacyAutoZooms(signals, durationMs, intensity, opts);
  }
}

/** A planned shot becomes an editable timeline block. */
function shotToBlock(shot) {
  return {
    tStart: shot.t0,
    tEnd: shot.t1,
    cx: shot.region.x,
    cy: shot.region.y,
    level: shot.level,
    // The planner's adaptive level is also the cap for the intensity slider:
    // a wide region must not be over-zoomed just because the slider is high.
    levelCap: shot.level,
    mode: 'auto',
    behavior: shot.behavior, // 'static' | 'hold' | 'lock' | 'drag'
    region: { ...shot.region },
    from: shot.from ? { ...shot.from } : undefined,
    to: shot.to ? { ...shot.to } : undefined,
  };
}

/**
 * (Re)bake the deterministic camera path for the project's current blocks.
 * Reads: project.zooms, cursor samples, project.durationMs,
 * settings.zoomIntensity, settings.motionIntensity.
 *
 * Prefer cursorRaw for follow targets so the camera tracks the same cursor
 * baked into the video frames (cursorSmooth is for synthetic overlays only
 * and must not add a second lag layer on top of camera springs).
 */
export function bakeCameraPath(project) {
  const s = project.settings || {};
  const cursor =
    project.cursorRaw?.length > 0
      ? project.cursorRaw
      : project.cursorSmooth || [];
  project.cameraPath = buildCameraPath(
    project.zooms || [],
    cursor,
    project.durationMs,
    {
      zoomIntensity: s.zoomIntensity,
      motionIntensity: s.motionIntensity != null ? s.motionIntensity : 0.5,
    }
  );
  return project.cameraPath;
}
