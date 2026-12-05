// segments.js — kept-range ("segment") & Smart Freeze-Frame helpers.
// `project.segments` is an ordered, non-overlapping list of KEPT timeline items:
//   - Normal clip segment: `{ inMs, outMs, speed?, muteAudio? }`
//   - Smart Freeze-Frame:  `{ type: 'freeze', inMs, outMs, freezeMs, durationMs, label? }`
// Anything between/outside normal segments is skipped during preview & export.
// Freeze segments hold a single video frame (`inMs`) for `durationMs` edit ms!

export const MIN_SEGMENT_MS = 100;
export const SEGMENT_SPEEDS = [0.5, 1, 1.5, 2, 4, 8];
export const MIN_SEGMENT_SPEED = 0.25;
export const MAX_SEGMENT_SPEED = 16;

export const MIN_FREEZE_MS = 500;
export const MAX_FREEZE_MS = 15000;
export const DEFAULT_FREEZE_MS = 3000;

/** True when a segment is a Smart Freeze-Frame hold. */
export function isFreezeSegment(seg) {
  return !!(seg && seg.type === 'freeze' && Number(seg.durationMs) > 0);
}

/** Sanitized playback speed for a segment (defaults to 1). */
export function segmentSpeed(seg) {
  if (isFreezeSegment(seg)) return 1;
  const s = seg && Number(seg.speed);
  if (!Number.isFinite(s) || s <= 0) return 1;
  return Math.min(MAX_SEGMENT_SPEED, Math.max(MIN_SEGMENT_SPEED, s));
}

/** Output (edit-space) duration in ms of one segment (normal or freeze). */
export function segmentEditDurationMs(seg) {
  if (!seg) return 0;
  if (isFreezeSegment(seg)) {
    return Math.min(MAX_FREEZE_MS, Math.max(MIN_FREEZE_MS, Number(seg.durationMs) || DEFAULT_FREEZE_MS));
  }
  return Math.max(0, seg.outMs - seg.inMs) / segmentSpeed(seg);
}

/**
 * Set a segment's speed (and optional muteAudio flag).
 * Omits `speed` when === 1 so plain 1× segments stay clean `{ inMs, outMs }`.
 */
export function setSegmentSpeed(segments, index, speed, opts) {
  const s = segments && segments[index];
  if (!s || isFreezeSegment(s)) return null;
  const clamped = Math.min(MAX_SEGMENT_SPEED, Math.max(MIN_SEGMENT_SPEED, Number(speed) || 1));
  if (Math.abs(clamped - 1) < 1e-4) {
    delete s.speed;
  } else {
    s.speed = clamped;
  }
  if (opts && typeof opts.muteAudio === 'boolean') {
    if (opts.muteAudio) s.muteAudio = true;
    else delete s.muteAudio;
  }
  return segmentSpeed(s);
}

/**
 * Insert a Smart Freeze-Frame ("Pause to Explain") at source timestamp `t`,
 * holding that frame for `durationMs` (500..15000ms). Splits an enclosing normal
 * segment cleanly when `t` is strictly inside it, or inserts at the segment edge.
 * Returns the index of the new freeze segment, or -1 if `t` is not in any clip.
 */
export function insertFreezeFrameAt(segments, t, opts = {}) {
  if (!Array.isArray(segments) || segments.length === 0 || !Number.isFinite(t)) return -1;
  const i = segmentIndexAt(segments, t);
  if (i < 0) return -1;
  const s = segments[i];
  if (isFreezeSegment(s)) return -1;

  const durationMs = Math.round(
    Math.min(MAX_FREEZE_MS, Math.max(MIN_FREEZE_MS, Number(opts.durationMs) || DEFAULT_FREEZE_MS))
  );
  const label = typeof opts.label === 'string' ? opts.label.trim().slice(0, 120) : '';
  const mkFreeze = (atMs) => {
    const f = {
      type: 'freeze',
      inMs: atMs,
      outMs: atMs,
      freezeMs: atMs,
      durationMs,
    };
    if (label) f.label = label;
    return f;
  };

  if (t - s.inMs >= MIN_SEGMENT_MS && s.outMs - t >= MIN_SEGMENT_MS) {
    const left = { inMs: s.inMs, outMs: t };
    const right = { inMs: t, outMs: s.outMs };
    if (s.speed != null && Math.abs(Number(s.speed) - 1) >= 1e-4) {
      left.speed = s.speed;
      right.speed = s.speed;
    }
    if (s.muteAudio) {
      left.muteAudio = true;
      right.muteAudio = true;
    }
    segments.splice(i, 1, left, mkFreeze(t), right);
    return i + 1;
  }

  // Near left edge → insert right before segment.
  if (t - s.inMs < MIN_SEGMENT_MS) {
    segments.splice(i, 0, mkFreeze(s.inMs));
    return i;
  }
  // Near right edge → insert right after segment.
  segments.splice(i + 1, 0, mkFreeze(s.outMs));
  return i + 1;
}

/** Update a Freeze-Frame segment's durationMs and/or optional callout label. */
export function updateFreezeSegment(segments, index, patch = {}) {
  const s = segments && segments[index];
  if (!isFreezeSegment(s)) return null;
  if (patch.durationMs != null && Number.isFinite(Number(patch.durationMs))) {
    s.durationMs = Math.round(
      Math.min(MAX_FREEZE_MS, Math.max(MIN_FREEZE_MS, Number(patch.durationMs)))
    );
  }
  if (typeof patch.label === 'string') {
    const clean = patch.label.trim().slice(0, 120);
    if (clean) s.label = clean;
    else delete s.label;
  }
  return s;
}

/**
 * Remove a Freeze-Frame segment and automatically heal the abutting split seam
 * if the left & right normal segments meet cleanly with identical speed & mute.
 */
export function removeFreezeSegment(segments, index) {
  if (!Array.isArray(segments) || !isFreezeSegment(segments[index])) return false;
  segments.splice(index, 1);
  const left = segments[index - 1];
  const right = segments[index];
  if (
    left &&
    right &&
    !isFreezeSegment(left) &&
    !isFreezeSegment(right) &&
    Math.abs(left.outMs - right.inMs) < 1 &&
    Math.abs(segmentSpeed(left) - segmentSpeed(right)) < 1e-4 &&
    !!left.muteAudio === !!right.muteAudio
  ) {
    left.outMs = right.outMs;
    segments.splice(index, 1);
  }
  return true;
}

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

/** Sum of kept edit-space durations (accounts for speed ramps & freeze-frames). */
export function totalKeptMs(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return 0;
  let sum = 0;
  for (const s of segments) sum += segmentEditDurationMs(s);
  return sum;
}

/** Index of the normal segment containing source-time t (or freeze fallback), or -1. */
export function segmentIndexAt(segments, t) {
  if (!Array.isArray(segments) || segments.length === 0 || !Number.isFinite(t)) return -1;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (isFreezeSegment(s)) continue;
    if (t >= s.inMs && t <= s.outMs) return i;
  }
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (isFreezeSegment(s) && Math.abs(t - s.inMs) < 1) return i;
  }
  return -1;
}

/** First normal segment starting after source-time t, or null. */
export function nextSegmentAfter(segments, t) {
  if (!Array.isArray(segments) || segments.length === 0 || !Number.isFinite(t)) return null;
  for (const s of segments) {
    if (isFreezeSegment(s)) continue;
    if (s.inMs > t) return s;
  }
  return null;
}

/** Map a source time to edit time (kept milliseconds elapsed before it). */
export function sourceToEditMs(segments, t) {
  if (!Array.isArray(segments) || segments.length === 0 || !Number.isFinite(t)) return 0;
  let acc = 0;
  for (const s of segments) {
    if (isFreezeSegment(s)) {
      if (t <= s.inMs) return acc;
      acc += segmentEditDurationMs(s);
      continue;
    }
    const spd = segmentSpeed(s);
    if (t <= s.inMs) return acc;
    if (t <= s.outMs) return acc + (t - s.inMs) / spd;
    acc += Math.max(0, s.outMs - s.inMs) / spd;
  }
  return acc;
}

/** Map an edit time (kept ms elapsed) back to source time (honors speeds & freezes). */
export function editToSourceMs(segments, editMs) {
  if (!Array.isArray(segments) || segments.length === 0) return 0;
  const clampedEdit = Number.isFinite(editMs) ? Math.max(0, editMs) : 0;
  let acc = 0;
  for (const s of segments) {
    if (isFreezeSegment(s)) {
      const editLen = segmentEditDurationMs(s);
      if (clampedEdit <= acc + editLen) return s.inMs;
      acc += editLen;
      continue;
    }
    const spd = segmentSpeed(s);
    const editLen = Math.max(0, s.outMs - s.inMs) / spd;
    if (clampedEdit <= acc + editLen) {
      return Math.min(s.outMs, s.inMs + Math.max(0, clampedEdit - acc) * spd);
    }
    acc += editLen;
  }
  return segments[segments.length - 1].outMs;
}

/** Resolve the active segment + source timestamp (+ freeze metadata) at an edit timestamp. */
export function segmentAtEditMs(segments, editMs) {
  if (!segments || segments.length === 0) return null;
  let acc = 0;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const editLen = segmentEditDurationMs(s);
    if (editMs <= acc + editLen || i === segments.length - 1) {
      const localEdit = Math.max(0, Math.min(editLen, editMs - acc));
      if (isFreezeSegment(s)) {
        return {
          index: i,
          segment: s,
          speed: 1,
          sourceMs: s.inMs,
          editOffsetMs: localEdit,
          isFreeze: true,
          freezeProgress: editLen > 0 ? localEdit / editLen : 0,
          freezeDurationMs: editLen,
          freezeLabel: s.label || '',
        };
      }
      const spd = segmentSpeed(s);
      return {
        index: i,
        segment: s,
        speed: spd,
        sourceMs: Math.min(s.outMs, s.inMs + localEdit * spd),
        editOffsetMs: localEdit,
        isFreeze: false,
      };
    }
    acc += editLen;
  }
  return null;
}

/**
 * Split the segment containing source-time t into two at t.
 * Returns true when a split happened (both halves >= MIN_SEGMENT_MS).
 * Left keeps [in, t]; right keeps [t, out]. Neighbors abut (no gap) and
 * inherit non-default speed/mute properties.
 */
export function splitSegmentsAt(segments, t) {
  const i = segmentIndexAt(segments, t);
  if (i < 0) return false;
  const s = segments[i];
  if (isFreezeSegment(s)) return false;
  if (t - s.inMs < MIN_SEGMENT_MS || s.outMs - t < MIN_SEGMENT_MS) return false;
  const left = { inMs: s.inMs, outMs: t };
  const right = { inMs: t, outMs: s.outMs };
  if (s.speed != null && Math.abs(Number(s.speed) - 1) >= 1e-4) {
    left.speed = s.speed;
    right.speed = s.speed;
  }
  if (s.muteAudio) {
    left.muteAudio = true;
    right.muteAudio = true;
  }
  segments.splice(i, 1, left, right);
  return true;
}

/**
 * Clamp bounds for trimming segment `index` without overlapping neighbors.
 * Left edge may move in [prev.outMs | 0, outMs - MIN]; right in
 * [inMs + MIN, next.inMs | durationMs].
 */
export function segmentTrimBounds(segments, index, durationMs) {
  const s = segments[index];
  if (!s || isFreezeSegment(s)) return null;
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
