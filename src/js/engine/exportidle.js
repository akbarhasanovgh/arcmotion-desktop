// exportidle.js — smart idle preparation scaffold.
// Pre-encodes dirty cache segments when the editor is idle; throttles when busy.

import {
  CACHE_SEGMENT_MS,
  dirtySegmentIndices,
  planCacheSegments,
  segmentContentHash,
} from './exportcache.js';
import { ensureSegments, totalKeptMs } from './segments.js';
import { resolveDims } from './exportmath.js';

let busyUntil = 0;
let idleTimer = null;
let running = false;
let lastPlanKey = '';

/** Call from editor input/playback so idle prep backs off. */
export function notifyEditorBusy(ms = 1500) {
  busyUntil = Date.now() + ms;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

export function cancelIdlePrep() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  running = false;
}

/**
 * Schedule background prep for a project. Safe no-op when IPC/cache unavailable.
 * @param {() => object|null} getProject
 * @param {object} exportPrefs
 * @param {{ toast?: Function }} [hooks]
 */
export function scheduleIdlePrep(getProject, exportPrefs, hooks = {}) {
  notifyEditorBusy(800);
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    maybeRunIdlePrep(getProject, exportPrefs, hooks);
  }, 2200);
}

async function maybeRunIdlePrep(getProject, exportPrefs, hooks) {
  if (running) return;
  if (Date.now() < busyUntil) {
    scheduleIdlePrep(getProject, exportPrefs, hooks);
    return;
  }
  // Pause nonessential idle work while a live capture session is active
  // (toolbar/classic recorder) to avoid GPU/CPU contention with MF capture.
  try {
    if (window.motion && window.motion.getCaptureHealth) {
      const health = await window.motion.getCaptureHealth();
      if (health && health.active) {
        scheduleIdlePrep(getProject, exportPrefs, hooks);
        return;
      }
    }
  } catch (_) { /* ignore */ }
  const project = typeof getProject === 'function' ? getProject() : null;
  if (!project || !project.videoBlob) return;
  if (!window.motion || !window.motion.exportCachePut) return;

  running = true;
  try {
    const segments = ensureSegments(project);
    const keptMs = Math.max(100, totalKeptMs(segments));
    const { w, h } = resolveDims(project, exportPrefs.resolution);
    const settings = { ...project.settings, outputW: w, outputH: h };
    const planned = planCacheSegments(keptMs, CACHE_SEGMENT_MS).map((s) => ({
      ...s,
      hash: segmentContentHash(project, settings, exportPrefs, s.editInMs, s.editOutMs),
    }));

    const planKey = planned.map((s) => s.hash).join('|');
    if (planKey === lastPlanKey) return;
    lastPlanKey = planKey;

    let prev = {};
    try {
      const res = await window.motion.exportCacheList();
      if (res && res.ok && res.hashes) prev = res.hashes;
    } catch (_) { /* ignore */ }

    const dirty = dirtySegmentIndices(prev, planned);
    if (dirty.length === 0) return;

    // Scaffold only: record the dirty plan for the next export to consume.
    // Full background encode needs the same WebCodecs pipeline as export and
    // is kicked from exportMp4; here we just invalidate stale tiles + warm meta.
    try {
      await window.motion.exportCacheInvalidate({
        keepHashes: planned.map((s) => s.hash),
      });
    } catch (_) { /* ignore */ }

    if (hooks && typeof hooks.onIdlePlan === 'function') {
      hooks.onIdlePlan({ dirty: dirty.length, total: planned.length });
    }
  } finally {
    running = false;
  }
}
