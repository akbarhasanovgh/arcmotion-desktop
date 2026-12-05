// history.js — lightweight bounded Undo / Redo snapshot stack for the editor.
// Pure logic (no DOM) so it is unit-testable under plain Node.

export const MAX_HISTORY = 80;
export const COALESCE_WINDOW_MS = 650;

/** Deep-clone plain JSON-compatible project editor state. */
export function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

/**
 * Extract a serializable snapshot of editable project state (excludes heavy
 * media blobs and DOM elements like bgImage/bgVideo.video).
 */
export function snapshotProject(project, ui = {}) {
  const rawSettings = project.settings || {};
  const settings = {};
  for (const [k, v] of Object.entries(rawSettings)) {
    if (k === 'bgImage' || k === 'bgVideo' || k === 'watermarkImage' || k.startsWith('__')) continue;
    settings[k] = v && typeof v === 'object' ? cloneState(v) : v;
  }
  return {
    segments: cloneState(project.segments || []),
    zooms: cloneState(project.zooms || []),
    redactions: cloneState(project.redactions || []),
    annotations: cloneState(project.annotations || []),
    chapters: cloneState(project.chapters || []),
    keys: cloneState(project.keys || []),
    settings,
    selectedZoomIdx: ui.selectedZoomIdx != null ? ui.selectedZoomIdx : -1,
    selectedSegIdx: ui.selectedSegIdx != null ? ui.selectedSegIdx : -1,
    selectedBlurIdx: ui.selectedBlurIdx != null ? ui.selectedBlurIdx : -1,
    selectedAnnIdx: ui.selectedAnnIdx != null ? ui.selectedAnnIdx : -1,
  };
}

/**
 * Restore a snapshot onto the live project in-place, preserving non-serialized
 * fields (bgImage, bgVideo, video, webcam, cursorRaw, etc.).
 */
export function applySnapshot(project, snap) {
  if (!snap) return;
  project.segments = cloneState(snap.segments || []);
  project.zooms = cloneState(snap.zooms || []);
  project.redactions = cloneState(snap.redactions || []);
  project.annotations = cloneState(snap.annotations || []);
  project.chapters = cloneState(snap.chapters || []);
  project.keys = cloneState(snap.keys || []);
  const bgImage = project.settings && project.settings.bgImage;
  const bgVideo = project.settings && project.settings.bgVideo;
  const watermarkImage = project.settings && project.settings.watermarkImage;
  project.settings = {
    ...project.settings,
    ...cloneState(snap.settings || {}),
    bgImage,
    bgVideo,
    watermarkImage,
  };
}

/**
 * Create a bounded undo/redo stack with optional coalescing for continuous
 * slider drags so a single drag produces one undo step.
 */
export function createHistoryStack(maxDepth = MAX_HISTORY) {
  const past = [];
  const future = [];
  let lastCoalesceKey = null;
  let lastPushTime = 0;

  return {
    /**
     * Record the state BEFORE a mutation takes place.
     * When `coalesceKey` matches the previous push within `COALESCE_WINDOW_MS`,
     * the earlier "before" state is kept so continuous drags coalesce into 1 step.
     */
    push(beforeSnapshot, label = 'Edit', opts = {}) {
      const now = typeof opts.now === 'number' ? opts.now : Date.now();
      const key = opts.coalesceKey || null;
      if (key && key === lastCoalesceKey && now - lastPushTime <= COALESCE_WINDOW_MS && past.length > 0) {
        lastPushTime = now;
        future.length = 0;
        return false;
      }
      past.push({ snap: cloneState(beforeSnapshot), label });
      if (past.length > maxDepth) past.shift();
      future.length = 0;
      lastCoalesceKey = key;
      lastPushTime = now;
      return true;
    },

    undo(currentSnapshot) {
      if (past.length === 0) return null;
      const entry = past.pop();
      future.push({ snap: cloneState(currentSnapshot), label: entry.label });
      if (future.length > maxDepth) future.shift();
      lastCoalesceKey = null;
      return { snap: cloneState(entry.snap), label: entry.label };
    },

    redo(currentSnapshot) {
      if (future.length === 0) return null;
      const entry = future.pop();
      past.push({ snap: cloneState(currentSnapshot), label: entry.label });
      if (past.length > maxDepth) past.shift();
      lastCoalesceKey = null;
      return { snap: cloneState(entry.snap), label: entry.label };
    },

    canUndo() { return past.length > 0; },
    canRedo() { return future.length > 0; },
    undoCount() { return past.length; },
    redoCount() { return future.length; },
    clear() {
      past.length = 0;
      future.length = 0;
      lastCoalesceKey = null;
      lastPushTime = 0;
    },
  };
}
