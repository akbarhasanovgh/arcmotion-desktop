// segments.js — kept-range ("segment") helpers. Segments generalize the old
// trim: `project.segments = [{inMs, outMs}]` is an ordered, non-overlapping
// list of KEPT source-time ranges. Anything between/outside them is skipped
// during preview playback AND export. Neighbors never auto-merge.

export const MIN_SEGMENT_MS = 100;

/** Derive segments from a legacy trim object (backward compatibility). */
export function segmentsFromTrim(trim, durationMs) {
  const inMs = Math.max(0, (trim && trim.inMs) || 0);
  const outMs = Math.min(durationMs, (trim && trim.outMs) || durationMs);
  return [{ inMs, outMs: Math.max(inMs + MIN_SEGMENT_MS, outMs) }];
}

/** Ensure a project has valid segments (migrates from trim when missing). */
export function ensureSegments(project) {
  if (!Array.isArray(project.segments) || project.segments.length === 0) {
    project.segments = segmentsFromTrim(project.trim, project.durationMs);
  }
  return project.segments;
}

/** Keep the legacy trim object mirroring the outer segment bounds. */
export function syncTrimFromSegments(project) {
  const segs = project.segments;
  if (!segs || segs.length === 0) return;
  project.trim = { inMs: segs[0].inMs, outMs: segs[segs.length - 1].outMs };
}

/** Sum of kept durations = total preview/export duration. */
export function totalKeptMs(segments) {
  let sum = 0;
  for (const s of segments) sum += Math.max(0, s.outMs - s.inMs);
  return sum;
}

/** Index of the segment containing source-time t, or -1. */
export function segmentIndexAt(segments, t) {
  for (let i = 0; i < segments.length; i++) {
    if (t >= segments[i].inMs && t <= segments[i].outMs) return i;
  }
  return -1;
}

/** First segment starting after source-time t, or null. */
export function nextSegmentAfter(segments, t) {
  for (const s of segments) {
    if (s.inMs > t) return s;
  }
  return null;
}

/** Map a source time to edit time (kept milliseconds elapsed before it). */
export function sourceToEditMs(segments, t) {
  let acc = 0;
  for (const s of segments) {
    if (t <= s.inMs) return acc;
    if (t <= s.outMs) return acc + (t - s.inMs);
    acc += s.outMs - s.inMs;
  }
  return acc;
}

/** Map an edit time (kept ms elapsed) back to source time. */
export function editToSourceMs(segments, editMs) {
  let acc = 0;
  for (const s of segments) {
    const len = Math.max(0, s.outMs - s.inMs);
    if (editMs <= acc + len) return s.inMs + Math.max(0, editMs - acc);
    acc += len;
  }
  return segments[segments.length - 1].outMs;
}

/**
 * Split the segment containing source-time t into two at t.
 * Returns true when a split happened (both halves >= MIN_SEGMENT_MS).
 * Left keeps [in, t]; right keeps [t, out]. Neighbors abut (no gap).
 */
export function splitSegmentsAt(segments, t) {
  const i = segmentIndexAt(segments, t);
  if (i < 0) return false;
  const s = segments[i];
  if (t - s.inMs < MIN_SEGMENT_MS || s.outMs - t < MIN_SEGMENT_MS) return false;
  segments.splice(i, 1, { inMs: s.inMs, outMs: t }, { inMs: t, outMs: s.outMs });
  return true;
}

/**
 * Clamp bounds for trimming segment `index` without overlapping neighbors.
 * Left edge may move in [prev.outMs | 0, outMs - MIN]; right in
 * [inMs + MIN, next.inMs | durationMs].
 */
export function segmentTrimBounds(segments, index, durationMs) {
  const s = segments[index];
  if (!s) return null;
  const minIn = index > 0 ? segments[index - 1].outMs : 0;
  const maxOut = index < segments.length - 1
    ? segments[index + 1].inMs
    : Math.max(0, durationMs);
  return {
    minIn,
    maxIn: s.outMs - MIN_SEGMENT_MS,
    minOut: s.inMs + MIN_SEGMENT_MS,
    maxOut,
  };
}

/**
 * Trim one edge of a segment. `side` is `'left'` (in-point) or `'right'`
 * (out-point). Mutates the segment; returns the applied edge time, or null
 * if the index/side is invalid.
 */
export function trimSegmentEdge(segments, index, side, timeMs, durationMs) {
  const s = segments[index];
  const bounds = segmentTrimBounds(segments, index, durationMs);
  if (!s || !bounds) return null;
  if (side === 'left') {
    s.inMs = Math.min(Math.max(bounds.minIn, timeMs), bounds.maxIn);
    return s.inMs;
  }
  if (side === 'right') {
    s.outMs = Math.max(Math.min(bounds.maxOut, timeMs), bounds.minOut);
    return s.outMs;
  }
  return null;
}
