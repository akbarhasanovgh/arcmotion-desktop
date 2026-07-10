// exportcache.js — encoded segment cache + dirty-range invalidation.
// Pure helpers (hashing / ranges) are unit-tested; persistence goes through IPC.
//
// SEGMENT CACHE STATUS (Step 7 — intentionally DISABLED for final export):
// Do NOT re-enable until the uncached sequential path is strong AND the old
// stutter root cause is fully understood. Prior failures:
//   1) Mid-stream VideoEncoder.flush + annex-B segment concat → ~1–2s hitch
//   2) ffmpeg `-f h264` remux mis-split AUs at HW IDR boundaries → stutter
// Final export uses one continuous encode → in-process AVCC MP4 (avcMp4.js).
// Cache helpers remain for idle prep / future dirty-range work only.

/** Default segment length for cache tiles (ms of edit/timeline time).
 * NOTE: Final MP4 export does not assemble these tiles (see exporter.js).
 */
export const CACHE_SEGMENT_MS = 2000;

/**
 * Stable JSON for hashing — sorts object keys, drops volatile fields.
 * @param {unknown} value
 */
export function stableStringify(value) {
  return JSON.stringify(sortValue(value));
}

function sortValue(v) {
  if (v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(sortValue);
  const out = {};
  for (const k of Object.keys(v).sort()) out[k] = sortValue(v[k]);
  return out;
}

/** FNV-1a 32-bit → hex (fast, good enough for cache keys). */
export function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * Snapshot of project/settings that affect pixels in [editInMs, editOutMs).
 * @param {object} project
 * @param {object} settings compositor settings (incl. outputW/H)
 * @param {object} exportOpts { resolution, fps, quality }
 * @param {number} editInMs
 * @param {number} editOutMs
 */
export function segmentContentFingerprint(project, settings, exportOpts, editInMs, editOutMs) {
  const segs = project.segments || [];
  const zooms = (project.zooms || []).filter(
    (z) => z.tEnd >= editInMs - 50 && z.tStart <= editOutMs + 50
  );
  const cam = (project.cameraPath || []).filter(
    (p) => p.t >= editInMs - 50 && p.t <= editOutMs + 50
  );
  const clicks = (project.clicks || []).filter(
    (c) => c.t >= editInMs - 600 && c.t <= editOutMs + 50
  );
  return {
    editInMs,
    editOutMs,
    export: {
      resolution: exportOpts.resolution,
      fps: exportOpts.fps,
      quality: exportOpts.quality,
      w: settings.outputW,
      h: settings.outputH,
    },
    segments: segs,
    settings: {
      backgroundId: settings.backgroundId,
      padding: settings.padding,
      radius: settings.radius,
      shadow: settings.shadow,
      inset: settings.inset,
      insetColor: settings.insetColor,
      insetOpacity: settings.insetOpacity,
      zoomEnabled: settings.zoomEnabled,
      zoomIntensity: settings.zoomIntensity,
      cursorScale: settings.cursorScale,
      loopCursor: settings.loopCursor,
      aspect: settings.aspect,
      camHide: settings.camHide,
      camSize: settings.camSize,
      camZoomSize: settings.camZoomSize,
      camPos: settings.camPos,
      camX: settings.camX,
      camY: settings.camY,
      camRound: settings.camRound,
      camMirror: settings.camMirror,
      bgVideoUrl: settings.bgVideo && settings.bgVideo.url,
    },
    crop: project.crop || null,
    videoW: project.videoW,
    videoH: project.videoH,
    zooms,
    cameraPath: cam,
    clicks,
    // Source identity — size + duration; blob bytes are too heavy to hash each time.
    source: {
      durationMs: project.durationMs,
      hasAudio: !!project.hasAudio,
      mimeType: project.mimeType || null,
      blobSize: project.videoBlob && project.videoBlob.size,
    },
  };
}

export function segmentContentHash(project, settings, exportOpts, editInMs, editOutMs) {
  return fnv1aHex(
    stableStringify(
      segmentContentFingerprint(project, settings, exportOpts, editInMs, editOutMs)
    )
  );
}

/**
 * Split [0, keptMs) into fixed tiles.
 * @returns {{ index: number, editInMs: number, editOutMs: number }[]}
 */
export function planCacheSegments(keptMs, segmentMs = CACHE_SEGMENT_MS) {
  const ms = Math.max(100, segmentMs);
  const total = Math.max(100, keptMs);
  const out = [];
  let i = 0;
  for (let t = 0; t < total; t += ms, i++) {
    out.push({
      index: i,
      editInMs: t,
      editOutMs: Math.min(total, t + ms),
    });
  }
  return out;
}

/**
 * Given previous hash map `{ [index]: hash }` and new planned segments with hashes,
 * return indices that must be re-rendered.
 * @param {Record<string, string>} prevHashes
 * @param {{ index: number, hash: string }[]} nextSegments
 */
export function dirtySegmentIndices(prevHashes, nextSegments) {
  const dirty = [];
  const prev = prevHashes || {};
  for (const s of nextSegments) {
    if (prev[String(s.index)] !== s.hash) dirty.push(s.index);
  }
  // Dropped trailing tiles are implicitly dirty/unused — callers delete extras.
  return dirty;
}

/**
 * Expand dirty tile indices into merged [editIn, editOut) ranges.
 */
export function dirtyRangesFromIndices(planned, dirtyIndices) {
  const set = new Set(dirtyIndices);
  const ranges = [];
  for (const s of planned) {
    if (!set.has(s.index)) continue;
    const last = ranges[ranges.length - 1];
    if (last && last.editOutMs === s.editInMs) {
      last.editOutMs = s.editOutMs;
      last.indices.push(s.index);
    } else {
      ranges.push({
        editInMs: s.editInMs,
        editOutMs: s.editOutMs,
        indices: [s.index],
      });
    }
  }
  return ranges;
}
