// CursorEvaluator.js — deterministic cursor position at video time (no chase).

import { sampleAt } from './springs.js';
import { rawPositionAt } from './CursorTrajectoryProcessor.js';

/**
 * Cursor position at video time. Interpolates the precomputed path, or raw
 * samples when no processed path exists. No spring/chase — position is exact
 * at sample/anchor times.
 *
 * @param {Array<{t:number,x:number,y:number}>} path
 * @param {number} videoTimeMs
 */
export function getCursorPositionAt(path, videoTimeMs) {
  if (!path || path.length === 0) return null;
  return sampleAt(path, videoTimeMs);
}

/**
 * Build an evaluator closure for preview + export.
 * @param {object} project
 * @param {object} [settings]
 */
export function buildCursorEvaluator(project, settings = {}) {
  const path =
    project.cursorSmooth && project.cursorSmooth.length > 0
      ? project.cursorSmooth
      : project.cursorRaw || [];
  const useRaw = settings.cursorSmoothness != null && settings.cursorSmoothness < 0.005;

  return function evaluateCursorAt(videoTimeMs) {
    if (useRaw && project.cursorRaw?.length) {
      return rawPositionAt(project.cursorRaw, videoTimeMs);
    }
    return getCursorPositionAt(path, videoTimeMs);
  };
}

/**
 * Debug diagnostics for cursor alignment (dev flag).
 * @param {object} project
 * @param {number} videoTimeMs
 */
export function cursorDebugInfo(project, videoTimeMs) {
  const raw = rawPositionAt(project.cursorRaw || [], videoTimeMs);
  const processed = getCursorPositionAt(project.cursorSmooth || [], videoTimeMs);
  return {
    videoTimeMs,
    raw,
    processed,
    delta:
      raw && processed
        ? { x: processed.x - raw.x, y: processed.y - raw.y }
        : null,
  };
}
