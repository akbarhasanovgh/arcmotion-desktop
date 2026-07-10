// editor.js — editor UI wiring: canvas preview playback, timeline (playhead,
// trim handles, segments, zoom blocks), settings sidebar, presets, transport.

import { renderFrame, layoutRect, webcamLayout, camPosToAnchor, nearestCamPos, cameraFor } from './engine/compositor.js';
import {
  WALLPAPER_BACKGROUNDS,
  DEFAULT_BACKGROUND_ID,
  CUSTOM_GRADIENT_ID,
  CUSTOM_COLOR_ID,
  CUSTOM_IMAGE_ID,
  BG_VIDEO_ID,
  bgVideoLoopMs,
  paintCustomGradient,
  preloadWallpapers,
} from './engine/backgrounds.js';
import { processCursorTrajectory } from './engine/CursorTrajectoryProcessor.js';
import { generateDirectorZooms, bakeCameraPath } from './engine/director.js';
import { generateZooms } from './engine/autozoom.js';
import {
  loadRecordingQuality,
  saveRecordingQuality,
  PRESET_IDS,
  PRESET_LABELS,
  FPS_OPTIONS,
  SCALE_OPTIONS,
  CODEC_OPTIONS,
  QUALITY_HINT,
  mbpsFor,
  resolvePresetSettings,
} from './engine/recordingquality.js';
import { openExportDialog, baseDims } from './exporter.js';
import { effectivePreviewScale } from './engine/exportmath.js';
import { notifyEditorBusy, scheduleIdlePrep, cancelIdlePrep } from './engine/exportidle.js';
import {
  ensureSegments,
  syncTrimFromSegments,
  totalKeptMs,
  segmentIndexAt,
  nextSegmentAfter,
  sourceToEditMs,
  splitSegmentsAt,
  trimSegmentEdge,
  MIN_SEGMENT_MS,
} from './engine/segments.js';

const $ = (sel) => document.querySelector(sel);

const PRESETS_STORAGE_KEY = 'motionlite.presets.v1';
const PRESET_KEYS = [
  'backgroundId', 'bgGradient', 'bgColor', 'bgBlur',
  'padding', 'radius', 'shadow',
  'inset', 'insetColor', 'insetOpacity',
  'cursorScale', 'cursorSmoothness', 'hideCursor', 'alwaysPointer', 'rotateOnMove',
  'cursorStyle', 'autoHideStaticCursor', 'loopCursor',
  'zoomEnabled', 'zoomIntensity', 'autoDirector', 'motionIntensity',
  'aspect',
];

// Quick swatches for the Color tab.
const QUICK_COLORS = [
  '#0a0a0a', '#26282e', '#f4f4f5', '#4f46e5',
  '#a855f7', '#ec4899', '#10b981', '#f59e0b',
];

let ed = null; // active editor session

export function initEditor(project, { toast }) {
  disposeEditor();

  ensureSegments(project);
  syncTrimFromSegments(project);
  if (!project.name) project.name = 'Untitled Project';
  // Older projects (or ones built before the director existed) may not have
  // a baked camera path yet; the compositor needs one for smooth motion.
  if (!project.cameraPath?.length) bakeCameraPath(project);

  const canvas = $('#preview-canvas');

  ed = {
    project,
    toast,
    canvas,
    ctx: canvas.getContext('2d'),
    playing: false,
    playbackSpeed: 1,
    rafHandle: 0,
    selectedZoom: -1,
    selectedSegment: -1,
    bgCategory: 'all',
    bgTab: 'wallpaper',
    presetEditIndex: -1,
    syncFns: [],
    cleanups: [],
    previewDirty: true,
  };

  sizePreviewCanvas(canvas, project);

  // Keep the preview backing store matched to its on-screen size × DPR so it
  // stays crisp on hi-dpi displays and window resizes.
  on(window, 'resize', () => sizePreviewCanvas(canvas, ed.project));

  bindProjectName();
  bindToolRail();
  bindBackgroundPanel();
  bindSettings();
  bindCameraPanel();
  bindAspect();
  bindTransport();
  bindTimeline();
  bindZoomPanel();
  bindPresets();
  bindExport();
  bindSaveProject();
  bindRecordingQualityPanel();
  bindKeys();

  project.video.currentTime = project.segments[0].inMs / 1000;
  if (project.webcam && project.webcam.video) {
    project.webcam.video.currentTime = project.segments[0].inMs / 1000;
  }
  buildTimeRuler();
  renderTimeline();
  updateZoomPanel();
  startRenderLoop();

  // Idle export-cache prep: throttle while editing, warm dirty plan when quiet.
  on(window, 'pointerdown', () => notifyEditorBusy(1200));
  on(window, 'keydown', () => notifyEditorBusy(1200));
  scheduleIdlePrep(() => (ed ? ed.project : null), {
    resolution: 'auto', fps: 60, quality: 'high',
  });
}

export function disposeEditor() {
  if (!ed) return;
  cancelIdlePrep();
  cancelAnimationFrame(ed.rafHandle);
  try {
    ed.project.video.pause();
  } catch (_) { /* ignore */ }
  try {
    if (ed.project.webcam && ed.project.webcam.video) ed.project.webcam.video.pause();
  } catch (_) { /* ignore */ }
  try {
    const bv = ed.project.settings.bgVideo;
    if (bv && bv.video) bv.video.pause();
  } catch (_) { /* ignore */ }
  $('#camera-panel').hidden = true;
  const railCam = $('#rail-camera');
  if (railCam) railCam.hidden = true;
  for (const fn of ed.cleanups) fn();
  $('#bg-grid').innerHTML = '';
  $('#color-swatches').innerHTML = '';
  $('#zoom-blocks').innerHTML = '';
  $('#segment-layer').innerHTML = '';
  $('#time-ruler').innerHTML = '';
  $('#presets-menu').hidden = true;
  $('#zoom-edit-panel').hidden = true;
  $('#preview-canvas').classList.remove('zoom-targeting');
  ed = null;
}

// Helper: addEventListener with automatic cleanup on dispose.
function on(target, event, handler, opts) {
  target.addEventListener(event, handler, opts);
  ed.cleanups.push(() => target.removeEventListener(event, handler, opts));
}

// Size the preview canvas backing store to its CSS box × devicePixelRatio,
// divided by the preview render-scale (Phase 5), preserving the output
// aspect ratio. The compositor scales all settings relative to resolution,
// so preview and export compose identically — a downscaled preview is just
// softer, never differently laid out. Export never reads this canvas.
function sizePreviewCanvas(canvas, project) {
  const settings = project.settings;
  const aspect = (settings.outputW || 1920) / (settings.outputH || 1080);
  const wrap = canvas.parentElement;
  const rect = wrap ? wrap.getBoundingClientRect() : canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const div = effectivePreviewScale(settings.previewScale, project.videoW, project.videoH);
  const boxW = Math.max(320, (rect.width || 960) - 40);
  const boxH = Math.max(180, (rect.height || 540) - 40);
  // Fit the aspect box inside the wrap (CSS size stays the same; only the
  // backing store shrinks with the divisor).
  let cssW = boxW;
  let cssH = cssW / aspect;
  if (cssH > boxH) {
    cssH = boxH;
    cssW = cssH * aspect;
  }
  // The element keeps its full on-screen size; only the backing store is
  // divided (the browser upscales it, which is the intended speed trade).
  canvas.style.width = `${Math.round(cssW)}px`;
  canvas.style.height = `${Math.round(cssH)}px`;
  const w = Math.max(64, Math.min(3840, Math.round((cssW * dpr) / div)));
  const h = Math.max(36, Math.round(w / aspect));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  if (ed) ed.previewDirty = true;
}

// ------------------------------ Render loop -------------------------------
function startRenderLoop() {
  const session = ed;
  let lastErrorLog = 0;
  // Reused every frame so we don't allocate a settings object on each rAF.
  const previewSettings = {};
  let lastDrawnT = NaN;
  const loop = () => {
    if (ed !== session) return;

    // Hardening: a single bad frame (a setting flip, a not-yet-ready video,
    // an unexpected compositor input) must NEVER permanently break playback
    // or wedge the layout. Wrap the whole per-frame body so we always
    // reschedule the next frame; log at most once per second instead of
    // spamming the global error handler / toast stack.
    try {
      const p = ed.project;
      const t = p.video.currentTime * 1000;

      // Segment-aware playback: skip deleted ranges, stop at the last out.
      if (ed.playing) {
        const segs = p.segments;
        const idx = segmentIndexAt(segs, t);
        const last = segs[segs.length - 1];
        if (idx === -1) {
          const next = nextSegmentAfter(segs, t);
          if (next) p.video.currentTime = next.inMs / 1000;
          else {
            pause();
            p.video.currentTime = last.outMs / 1000;
          }
        } else if (t >= segs[idx].outMs - 10) {
          const next = segs[idx + 1];
          if (next) p.video.currentTime = next.inMs / 1000;
          else {
            pause();
            p.video.currentTime = last.outMs / 1000;
          }
        }
      }

      // Keep the webcam overlay clip from drifting away from the main video.
      if (ed.playing && p.webcam && p.webcam.video) {
        const drift = Math.abs(p.webcam.video.currentTime - p.video.currentTime);
        if (drift > 0.2) p.webcam.video.currentTime = p.video.currentTime;
      }

      // Keep the looping background video pinned to the deterministic looped
      // timestamp for the composition time (same mapping the exporter uses).
      syncBgVideo(p, p.video.currentTime * 1000);

      // Preview stays on HTMLVideoElement → drawImage (never SequentialSourceDecoder).
      // Skip redundant composites when paused on the same timestamp.
      const tNow = p.video.currentTime * 1000;
      if (ed.playing || tNow !== lastDrawnT || ed.previewDirty) {
        Object.assign(previewSettings, p.settings, {
          outputW: ed.canvas.width,
          outputH: ed.canvas.height,
        });
        renderFrame(ed.ctx, p, tNow, previewSettings);
        lastDrawnT = tNow;
        ed.previewDirty = false;
      }
      updatePlayhead();
      updateTimeReadout();
    } catch (err) {
      const now = performance.now();
      if (now - lastErrorLog > 1000) {
        lastErrorLog = now;
        console.error('Preview render frame failed (continuing):', err);
      }
    }

    if (ed === session) ed.rafHandle = requestAnimationFrame(loop);
  };
  ed.rafHandle = requestAnimationFrame(loop);
}

// Sync the hidden looping background <video> with the composition time.
// While playing it free-runs (loop=true) with drift correction; while paused
// or scrubbing it is seeked to the exact looped timestamp — the identical
// pure mapping (bgVideoLoopMs) the frame-by-frame exporter uses per frame.
function syncBgVideo(p, tMs) {
  const s = p.settings;
  const bv = s.bgVideo;
  if (s.backgroundId !== BG_VIDEO_ID || !bv || !bv.video) return;
  const v = bv.video;
  const dur = bv.durationMs
    || (isFinite(v.duration) && v.duration > 0 ? v.duration * 1000 : 0);
  if (!(dur > 0)) return;
  const target = bgVideoLoopMs(dur, tMs);
  if (ed.playing) {
    v.playbackRate = ed.playbackSpeed;
    if (v.paused) v.play().catch(() => {});
    if (Math.abs(v.currentTime * 1000 - target) > 250) v.currentTime = target / 1000;
  } else {
    if (!v.paused) v.pause();
    if (Math.abs(v.currentTime * 1000 - target) > 30) v.currentTime = target / 1000;
  }
}

// ------------------------------ Transport ---------------------------------
function bindTransport() {
  on($('#play-pause'), 'click', togglePlay);
  on($('#go-start'), 'click', () => {
    seekMs(ed.project.segments[0].inMs);
  });
  on($('#go-end'), 'click', () => {
    const segs = ed.project.segments;
    pause();
    seekMs(segs[segs.length - 1].outMs);
  });

  const group = $('#speed-group');
  on(group, 'click', (e) => {
    const btn = e.target.closest('.speed-btn');
    if (!btn) return;
    ed.playbackSpeed = Number(btn.dataset.speed) || 1;
    ed.project.video.playbackRate = ed.playbackSpeed;
    if (ed.project.webcam && ed.project.webcam.video) {
      ed.project.webcam.video.playbackRate = ed.playbackSpeed;
    }
    for (const b of group.querySelectorAll('.speed-btn')) {
      b.classList.toggle('active', b === btn);
    }
    renderTimeline(); // clip label shows the live speed
  });

  on($('#split-clip'), 'click', () => {
    const p = ed.project;
    const t = p.video.currentTime * 1000;
    const under = segmentIndexAt(p.segments, t);
    if (under < 0) {
      ed.toast(`Cannot split here — the playhead must be inside a clip, at least ${MIN_SEGMENT_MS}ms from its edges.`, 'error');
      return;
    }
    if (splitSegmentsAt(p.segments, t)) {
      syncTrimFromSegments(p);
      ed.selectedSegment = under; // left half stays selected; both get trim handles
      renderTimeline();
    } else {
      ed.toast(`Cannot split here — the playhead must be inside a clip, at least ${MIN_SEGMENT_MS}ms from its edges.`, 'error');
    }
  });
}

function togglePlay() {
  if (!ed) return;
  if (ed.playing) pause();
  else play();
}

function play() {
  const p = ed.project;
  const segs = p.segments;
  const t = p.video.currentTime * 1000;
  const last = segs[segs.length - 1];
  if (segmentIndexAt(segs, t) === -1 || t >= last.outMs - 20) {
    const next = nextSegmentAfter(segs, t);
    p.video.currentTime = ((next && t < last.outMs - 20) ? next.inMs : segs[0].inMs) / 1000;
  }
  p.video.playbackRate = ed.playbackSpeed;
  p.video.play().catch(() => {});
  if (p.webcam && p.webcam.video) {
    p.webcam.video.currentTime = p.video.currentTime;
    p.webcam.video.playbackRate = ed.playbackSpeed;
    p.webcam.video.play().catch(() => {});
  }
  ed.playing = true;
  $('#icon-play').style.display = 'none';
  $('#icon-pause').style.display = '';
}

function pause() {
  ed.project.video.pause();
  const cam = ed.project.webcam;
  if (cam && cam.video) cam.video.pause();
  ed.playing = false;
  $('#icon-play').style.display = '';
  $('#icon-pause').style.display = 'none';
}

function seekMs(t) {
  const p = ed.project;
  p.video.currentTime = Math.min(Math.max(t, 0), p.durationMs) / 1000;
  if (p.webcam && p.webcam.video) {
    p.webcam.video.currentTime = p.video.currentTime;
  }
  ed.previewDirty = true;
  updatePlayhead();
  updateTimeReadout();
}

// mm:ss.cc timecode for the transport readout (tabular nums).
function fmtTimecode(ms) {
  ms = Math.max(0, ms);
  const totalCs = Math.floor(ms / 10);
  const cs = totalCs % 100;
  const totalS = Math.floor(totalCs / 100);
  const s = totalS % 60;
  const m = Math.floor(totalS / 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

// Short m:ss.d used for ruler labels.
function fmtShort(ms) {
  const s = ms / 1000;
  const m = Math.floor(s / 60);
  const rest = (s - m * 60).toFixed(1).padStart(4, '0');
  return `${m}:${rest}`;
}

function updateTimeReadout() {
  const p = ed.project;
  const src = p.video.currentTime * 1000;
  const cur = fmtTimecode(sourceToEditMs(p.segments, src));
  const tot = fmtTimecode(totalKeptMs(p.segments));
  const curEl = $('#time-current');
  const totEl = $('#time-total');
  // Avoid layout-forcing text writes when nothing changed.
  if (curEl && curEl.textContent !== cur) curEl.textContent = cur;
  if (totEl && totEl.textContent !== tot) totEl.textContent = tot;
}

// ------------------------------ Timeline ----------------------------------
/** Shared time-axis rect (clip track content — same width as zoom track / ruler). */
function trackRect() {
  const track = $('#timeline-track');
  if (track) return track.getBoundingClientRect();
  return $('#zoom-track').getBoundingClientRect();
}

function timeToPct(t) {
  return (t / ed.project.durationMs) * 100;
}

function xToTime(clientX) {
  const r = trackRect();
  const f = Math.min(1, Math.max(0, (clientX - r.left) / Math.max(1, r.width)));
  return f * ed.project.durationMs;
}

function buildTimeRuler() {
  const ruler = $('#time-ruler');
  ruler.innerHTML = '';
  const dur = ed.project.durationMs;
  if (!isFinite(dur) || dur <= 0) return;

  // Pick a tick step that yields roughly 6–12 major ticks.
  const steps = [100, 250, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000];
  const step = steps.find((s) => dur / s <= 12) || 60000;

  for (let t = 0; t <= dur; t += step) {
    const tick = document.createElement('div');
    tick.className = 'ruler-tick';
    tick.style.left = `${(t / dur) * 100}%`;
    const label = document.createElement('span');
    label.className = 'ruler-label';
    label.textContent = step < 1000 ? `${t}ms` : fmtShort(t);
    tick.appendChild(label);
    ruler.appendChild(tick);

    // Minor ticks between majors.
    for (let k = 1; k < 4; k++) {
      const mt = t + (step * k) / 4;
      if (mt >= dur) break;
      const minor = document.createElement('div');
      minor.className = 'ruler-tick minor';
      minor.style.left = `${(mt / dur) * 100}%`;
      ruler.appendChild(minor);
    }
  }
}

function updatePlayhead() {
  const t = ed.project.video.currentTime * 1000;
  const ph = $('#playhead');
  if (!ph) return;
  const pct = Math.min(1, Math.max(0, t / Math.max(1, ed.project.durationMs)));
  // Track sits after the 36px label + 8px gap (= 44px). Use calc so we never
  // call getBoundingClientRect in the rAF loop (that forced layout every frame).
  const left = `calc(44px + ${pct} * (100% - 44px))`;
  if (ph.style.left !== left) ph.style.left = left;
}

function renderTimeline() {
  const p = ed.project;
  const segs = p.segments;

  // Hide legacy outer-only trim chrome (per-clip handles replace it).
  const shadeL = $('#trim-shade-left');
  const shadeR = $('#trim-shade-right');
  const trimL = $('#trim-left');
  const trimR = $('#trim-right');
  if (shadeL) shadeL.style.width = '0';
  if (shadeR) shadeR.style.width = '0';
  if (trimL) trimL.style.display = 'none';
  if (trimR) trimR.style.display = 'none';

  // Each kept range is a full-height green clip with real left/right trim handles.
  const segLayer = $('#segment-layer');
  segLayer.innerHTML = '';
  for (let i = 1; i < segs.length; i++) {
    const gapStart = segs[i - 1].outMs;
    const gapEnd = segs[i].inMs;
    if (gapEnd - gapStart < 1) continue;
    const gap = document.createElement('div');
    gap.className = 'seg-gap';
    gap.style.left = `${timeToPct(gapStart)}%`;
    gap.style.width = `${timeToPct(gapEnd - gapStart)}%`;
    segLayer.appendChild(gap);
  }
  segs.forEach((s, i) => {
    const clip = document.createElement('div');
    clip.className = 'seg-clip' + (i === ed.selectedSegment ? ' selected' : '');
    clip.style.left = `${timeToPct(s.inMs)}%`;
    clip.style.width = `${Math.max(0.35, timeToPct(s.outMs - s.inMs))}%`;
    clip.title = `Clip ${i + 1} (${fmtTimecode(s.outMs - s.inMs)}) — drag edges to trim, Delete to remove`;

    const label = document.createElement('span');
    label.className = 'seg-clip-label';
    const secs = Math.max(1, Math.round((s.outMs - s.inMs) / 1000));
    label.textContent = segs.length === 1
      ? `Clip ${secs}s · ${ed.playbackSpeed}×`
      : `Clip ${i + 1} · ${secs}s`;
    clip.appendChild(label);

    const edgeL = document.createElement('div');
    edgeL.className = 'seg-edge seg-edge-l';
    edgeL.title = 'Trim start (in-point)';
    const edgeR = document.createElement('div');
    edgeR.className = 'seg-edge seg-edge-r';
    edgeR.title = 'Trim end (out-point)';
    clip.append(edgeL, edgeR);

    clip.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      ed.selectedSegment = i;
      ed.selectedZoom = -1;
      const side = e.target === edgeL ? 'left' : e.target === edgeR ? 'right' : null;
      if (side) {
        beginSegTrimDrag(e, i, side);
      } else {
        seekMs(xToTime(e.clientX));
        renderTimeline();
        updateZoomPanel();
      }
    });
    segLayer.appendChild(clip);
  });

  // Quiet global label only when the dedicated element exists and we have clips.
  const clipLabel = $('#clip-label');
  if (clipLabel) {
    clipLabel.style.display = 'none';
  }

  // Zoom blocks with "🔍 level × · Auto|Manual" labels.
  const wrap = $('#zoom-blocks');
  wrap.innerHTML = '';
  p.zooms.forEach((z, i) => {
    const el = document.createElement('div');
    el.className = 'zoom-block' + (i === ed.selectedZoom ? ' selected' : '');
    el.style.left = `${timeToPct(z.tStart)}%`;
    el.style.width = `${Math.max(0.5, timeToPct(z.tEnd - z.tStart))}%`;
    el.dataset.index = i;

    const label = document.createElement('span');
    label.className = 'zb-label';
    label.textContent = `Zoom ${effectiveZoomLevel(z).toFixed(1)}× · ${
      z.mode === 'manual' ? 'Manual' : BEHAVIOR_LABELS[z.behavior] || 'Auto'
    }`;
    el.appendChild(label);

    const edgeL = document.createElement('div');
    edgeL.className = 'zb-edge zb-edge-l';
    const edgeR = document.createElement('div');
    edgeR.className = 'zb-edge zb-edge-r';
    el.append(edgeL, edgeR);

    el.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      selectZoom(i);
      // Premiere-style: click on a zoom block also scrubs the playhead.
      seekMs(xToTime(e.clientX));
      const mode = e.target === edgeL ? 'left' : e.target === edgeR ? 'right' : 'move';
      beginZoomDrag(e, i, mode);
    });

    wrap.appendChild(el);
  });
}

// The level a zoom actually renders with: manual zooms use their own level,
// auto zooms follow the global intensity slider, capped by the planner's
// adaptive level for the block's region (mirrors the camera baker).
function effectiveZoomLevel(z) {
  if (z.mode === 'manual') return z.level;
  const cap = z.levelCap != null ? z.levelCap : Infinity;
  return Math.max(1, Math.min(ed.project.settings.zoomIntensity, cap));
}

// Human-readable behavior tag for a block's timeline label.
const BEHAVIOR_LABELS = {
  static: 'Auto',
  hold: 'Follow',
  lock: 'Lock',
  drag: 'Drag',
};

function selectZoom(i) {
  ed.selectedZoom = i;
  ed.selectedSegment = -1;
  renderTimeline();
  updateZoomPanel();
}

// Editing a zoom (drag/level/position) makes it Manual per the spec.
function markZoomManual(z) {
  if (z.mode !== 'manual') {
    z.level = effectiveZoomLevel(z); // freeze the level it was rendering at
    z.mode = 'manual';
  }
}

function beginZoomDrag(downEvt, index, mode) {
  const p = ed.project;
  const z = p.zooms[index];
  const startT = xToTime(downEvt.clientX);
  const orig = { tStart: z.tStart, tEnd: z.tEnd };
  const MIN_LEN = 250;
  let moved = false;

  const onMove = (e) => {
    const dt = xToTime(e.clientX) - startT;
    if (Math.abs(dt) > 20) moved = true;
    if (mode === 'move') {
      const len = orig.tEnd - orig.tStart;
      let ns = Math.min(Math.max(0, orig.tStart + dt), p.durationMs - len);
      z.tStart = ns;
      z.tEnd = ns + len;
    } else if (mode === 'left') {
      z.tStart = Math.min(Math.max(0, orig.tStart + dt), z.tEnd - MIN_LEN);
    } else {
      z.tEnd = Math.max(Math.min(p.durationMs, orig.tEnd + dt), z.tStart + MIN_LEN);
    }
    renderTimeline();
  };
  const onUp = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    if (moved) markZoomManual(z);
    p.zooms.sort((a, b) => a.tStart - b.tStart);
    ed.selectedZoom = p.zooms.indexOf(z);
    rebakeCamera(true);
    renderTimeline();
    updateZoomPanel();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

// Per-clip edge handles adjust that segment's source in/out points.
function beginSegTrimDrag(downEvt, index, side) {
  downEvt.stopPropagation();
  downEvt.preventDefault();
  const p = ed.project;

  const onMove = (e) => {
    const t = xToTime(e.clientX);
    trimSegmentEdge(p.segments, index, side, t, p.durationMs);
    syncTrimFromSegments(p);
    renderTimeline();
    updateTimeReadout();
  };
  const onUp = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    // Keep playhead inside some kept range after a trim.
    const segs = p.segments;
    const t = p.video.currentTime * 1000;
    if (segmentIndexAt(segs, t) === -1) {
      const next = nextSegmentAfter(segs, t);
      if (next) seekMs(next.inMs);
      else if (t < segs[0].inMs) seekMs(segs[0].inMs);
      else seekMs(segs[segs.length - 1].outMs);
    }
    syncTrimFromSegments(p);
    renderTimeline();
    updateTimeReadout();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

function bindTimeline() {
  // Premiere-style scrub: click/drag anywhere on the ruler or either track
  // moves the playhead and seeks the preview to that time.
  const scrubFromEvent = (e) => {
    // Don't steal edge-trim / zoom-edge interactions.
    if (e.target.closest('.seg-edge, .zb-edge, .trim-handle')) return false;
    seekMs(xToTime(e.clientX));
    return true;
  };

  const beginScrub = (e) => {
    if (!scrubFromEvent(e)) return;
    // Empty track / ruler click: clear selection.
    if (!e.target.closest('.seg-clip, .zoom-block')) {
      ed.selectedZoom = -1;
      ed.selectedSegment = -1;
      renderTimeline();
      updateZoomPanel();
    }
    const onMove = (ev) => scrubFromEvent(ev);
    const onUp = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
    };
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
  };

  on($('#time-ruler'), 'pointerdown', beginScrub);
  on($('#timeline-track'), 'pointerdown', beginScrub);
  on($('#zoom-track'), 'pointerdown', beginScrub);

  on($('#add-zoom'), 'click', () => {
    const p = ed.project;
    const t = p.video.currentTime * 1000;
    const half = 1250;
    p.zooms.push({
      tStart: Math.max(0, t - half),
      tEnd: Math.min(p.durationMs, t + half),
      cx: 0.5,
      cy: 0.5,
      level: p.settings.zoomIntensity,
      mode: 'manual',
    });
    p.zooms.sort((a, b) => a.tStart - b.tStart);
    ed.selectedZoom = p.zooms.findIndex((z) => t >= z.tStart && t <= z.tEnd);
    rebakeCamera(true);
    renderTimeline();
    updateZoomPanel();
  });
}

function deleteSelectedSegment() {
  const p = ed.project;
  if (ed.selectedSegment < 0) return;
  if (p.segments.length <= 1) {
    ed.toast('Cannot delete the last remaining segment.', 'error');
    return;
  }
  p.segments.splice(ed.selectedSegment, 1);
  ed.selectedSegment = -1;
  syncTrimFromSegments(p);
  renderTimeline();
}

// --------------------------- Selected-zoom panel ---------------------------
function bindZoomPanel() {
  const slider = $('#ctl-zoom-level');
  on(slider, 'input', () => {
    if (ed.selectedZoom < 0) return;
    const z = ed.project.zooms[ed.selectedZoom];
    z.level = parseFloat(slider.value);
    z.mode = 'manual';
    $('#val-zoom-level').textContent = `${z.level.toFixed(2)}×`;
    setSliderFill(slider);
    updateZoomBadge(z);
    rebakeCamera();
    renderTimeline();
  });

  on($('#zoom-delete'), 'click', () => {
    if (ed.selectedZoom < 0) return;
    ed.project.zooms.splice(ed.selectedZoom, 1);
    ed.selectedZoom = -1;
    rebakeCamera(true);
    renderTimeline();
    updateZoomPanel();
  });

  // Clicking the preview while a zoom is selected repositions its target.
  // Dragging the webcam bubble repositions the camera PIP (when present).
  on(ed.canvas, 'pointerdown', (e) => {
    if (tryBeginCamDrag(e)) return;
    if (ed.selectedZoom < 0) return;
    const z = ed.project.zooms[ed.selectedZoom];
    const rect = ed.canvas.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * ed.canvas.width;
    const py = ((e.clientY - rect.top) / rect.height) * ed.canvas.height;
    const s = { ...ed.project.settings, outputW: ed.canvas.width, outputH: ed.canvas.height };
    const r = layoutRect(ed.project, s);
    z.cx = clamp01((px - r.x) / r.w);
    z.cy = clamp01((py - r.y) / r.h);
    markZoomManual(z);
    rebakeCamera(true);
    updateZoomPanel();
    renderTimeline();
    ed.toast('Zoom focus point updated.', 'info', 1600);
  });
}

function updateZoomBadge(z) {
  const badge = $('#zoom-mode-badge');
  badge.textContent = z.mode === 'manual' ? 'Manual' : 'Auto';
  badge.classList.toggle('manual', z.mode === 'manual');
}

function updateZoomPanel() {
  const panel = $('#zoom-edit-panel');
  const has = ed.selectedZoom >= 0 && ed.project.zooms[ed.selectedZoom];
  panel.hidden = !has;
  ed.canvas.classList.toggle('zoom-targeting', !!has);
  if (!has) return;
  const z = ed.project.zooms[ed.selectedZoom];
  const slider = $('#ctl-zoom-level');
  const lvl = effectiveZoomLevel(z);
  slider.value = lvl;
  $('#val-zoom-level').textContent = `${lvl.toFixed(2)}×`;
  setSliderFill(slider);
  updateZoomBadge(z);
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

// --------------------------- Camera path rebake ----------------------------
// The compositor renders the baked camera path (director), so every edit of
// the zoom blocks or of a camera-affecting setting must re-bake it. Baking a
// few-minute recording takes single-digit milliseconds; a small debounce
// keeps slider scrubbing smooth.
let rebakeTimer = 0;
function rebakeCamera(immediate = false) {
  if (!ed) return;
  clearTimeout(rebakeTimer);
  if (immediate) {
    bakeCameraPath(ed.project);
    ed.previewDirty = true;
    return;
  }
  const session = ed;
  rebakeTimer = setTimeout(() => {
    if (ed === session) {
      bakeCameraPath(ed.project);
      ed.previewDirty = true;
    }
  }, 90);
}

// Re-run the auto-director (or the legacy generator) from the recorded
// signals, preserving every manual block — user edits are hard constraints.
function regenerateAutoZooms() {
  const p = ed.project;
  const manual = p.zooms.filter((z) => z.mode === 'manual');
  const signals = {
    cursor: p.cursorRaw || [],
    clicks: p.clicks || [],
    mouseups: p.mouseups || [],
    wheels: p.wheels || [],
    keys: p.keys || [],
  };
  const auto = p.settings.autoDirector
    ? generateDirectorZooms(signals, p.durationMs, {
        zoomIntensity: p.settings.zoomIntensity,
        cursorSmooth: p.cursorSmooth,
      })
    : generateZooms(p.clicks || [], p.cursorSmooth || [], p.durationMs, p.settings.zoomIntensity);
  // Manual blocks win: drop auto blocks that overlap any manual one.
  const kept = auto.filter(
    (a) => !manual.some((m) => a.tStart < m.tEnd && a.tEnd > m.tStart)
  );
  p.zooms = [...manual, ...kept].sort((a, b) => a.tStart - b.tStart);
  ed.selectedZoom = -1;
  rebakeCamera(true);
  renderTimeline();
  updateZoomPanel();
}

// ------------------------------ Keyboard ----------------------------------
function bindKeys() {
  const handler = (e) => {
    if (!ed) return;
    const tag = e.target.tagName;
    if ((tag === 'INPUT' && e.target.type !== 'range') || tag === 'TEXTAREA') return;
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlay();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (ed.selectedZoom >= 0) {
        ed.project.zooms.splice(ed.selectedZoom, 1);
        ed.selectedZoom = -1;
        rebakeCamera(true);
        renderTimeline();
        updateZoomPanel();
      } else if (ed.selectedSegment >= 0) {
        deleteSelectedSegment();
      }
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const step = (e.shiftKey ? 1000 : 100) * (e.key === 'ArrowLeft' ? -1 : 1);
      seekMs(ed.project.video.currentTime * 1000 + step);
    } else if (e.key === 's' || e.key === 'S') {
      $('#split-clip').click();
    }
  };
  on(document, 'keydown', handler);
}

// ------------------------------ Tool rail ----------------------------------
// Left icon rail: each button opens (and scrolls to) its sidebar panel.
function bindToolRail() {
  const rail = $('#tool-rail');
  if (!rail) return;
  on(rail, 'click', (e) => {
    const btn = e.target.closest('.rail-btn');
    if (!btn) return;
    for (const b of rail.querySelectorAll('.rail-btn')) {
      b.classList.toggle('active', b === btn);
    }
    const panel = document.getElementById(btn.dataset.panel);
    if (!panel) return;
    panel.open = true;
    panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

// ------------------------------ Project name -------------------------------
function bindProjectName() {
  const input = $('#project-name');
  input.value = ed.project.name;
  on(input, 'input', () => {
    ed.project.name = input.value.trim() || 'Untitled Project';
  });
  on(input, 'keydown', (e) => {
    if (e.key === 'Enter') input.blur();
  });
}

// --------------------------- Background panel ------------------------------
function bindBackgroundPanel() {
  const p = ed.project;
  preloadWallpapers();

  // Type tabs (Wallpaper | Gradient | Color).
  const tabs = $('#bg-tabs');
  on(tabs, 'click', (e) => {
    const btn = e.target.closest('.seg-tab');
    if (!btn) return;
    ed.bgTab = btn.dataset.tab;
    for (const b of tabs.querySelectorAll('.seg-tab')) {
      b.classList.toggle('active', b === btn);
    }
    for (const page of ['wallpaper', 'gradient', 'color']) {
      $(`#bg-page-${page}`).hidden = page !== ed.bgTab;
    }
    if (ed.bgTab === 'gradient') {
      p.settings.backgroundId = CUSTOM_GRADIENT_ID;
    } else if (ed.bgTab === 'color') {
      p.settings.backgroundId = CUSTOM_COLOR_ID;
    }
    refreshSwatchSelection();
  });

  // Wallpaper category chips.
  const chips = $('#bg-cat-chips');
  on(chips, 'click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    ed.bgCategory = chip.dataset.cat;
    for (const c of chips.querySelectorAll('.chip')) {
      c.classList.toggle('active', c === chip);
    }
    buildBackgroundGrid();
  });

  buildBackgroundGrid();
  buildColorSwatches();

  // Gradient builder: live preview + settings.
  const c1 = $('#ctl-grad-c1');
  const c2 = $('#ctl-grad-c2');
  const angle = $('#ctl-grad-angle');
  const g = p.settings.bgGradient || { c1: '#6366f1', c2: '#a855f7', angle: 135 };
  p.settings.bgGradient = g;
  c1.value = g.c1;
  c2.value = g.c2;
  angle.value = g.angle;
  setSliderFill(angle);
  const applyGradient = () => {
    g.c1 = c1.value;
    g.c2 = c2.value;
    g.angle = parseFloat(angle.value);
    $('#val-grad-angle').textContent = `${Math.round(g.angle)}°`;
    setSliderFill(angle);
    p.settings.backgroundId = CUSTOM_GRADIENT_ID;
    paintGradientPreview();
  };
  on(c1, 'input', applyGradient);
  on(c2, 'input', applyGradient);
  on(angle, 'input', applyGradient);
  $('#val-grad-angle').textContent = `${Math.round(g.angle)}°`;
  paintGradientPreview();

  // Solid color picker.
  const colorInput = $('#ctl-bg-color');
  colorInput.value = p.settings.bgColor || '#26282e';
  on(colorInput, 'input', () => {
    p.settings.bgColor = colorInput.value;
    p.settings.backgroundId = CUSTOM_COLOR_ID;
    refreshSwatchSelection();
  });
}

function paintGradientPreview() {
  const c = $('#grad-preview-canvas');
  paintCustomGradient(c.getContext('2d'), c.width, c.height, ed.project.settings.bgGradient);
}

function buildBackgroundGrid() {
  const grid = $('#bg-grid');
  grid.innerHTML = '';
  const p = ed.project;
  const cat = ed.bgCategory || 'all';

  for (const bg of WALLPAPER_BACKGROUNDS) {
    if (cat !== 'all' && bg.category !== cat) continue;
    const btn = document.createElement('button');
    btn.className = 'bg-swatch' + (p.settings.backgroundId === bg.id ? ' selected' : '');
    btn.title = bg.name;
    btn.dataset.id = bg.id;
    btn.style.backgroundImage = `url("${bg.src}")`;
    btn.addEventListener('click', () => {
      p.settings.backgroundId = bg.id;
      ed.previewDirty = true;
      refreshSwatchSelection();
    });
    grid.appendChild(btn);
  }
}

// Quick solid-color swatches for the Color tab.
function buildColorSwatches() {
  const wrap = $('#color-swatches');
  wrap.innerHTML = '';
  const p = ed.project;
  for (const color of QUICK_COLORS) {
    const btn = document.createElement('button');
    btn.className = 'bg-swatch';
    btn.title = color;
    btn.dataset.color = color;
    btn.style.background = color;
    btn.addEventListener('click', () => {
      p.settings.bgColor = color;
      p.settings.backgroundId = CUSTOM_COLOR_ID;
      ed.previewDirty = true;
      $('#ctl-bg-color').value = color;
      refreshSwatchSelection();
    });
    wrap.appendChild(btn);
  }
}

function refreshSwatchSelection() {
  const id = ed.project.settings.backgroundId;
  for (const sw of document.querySelectorAll('#bg-grid .bg-swatch')) {
    sw.classList.toggle('selected', sw.dataset.id === id);
  }
  for (const sw of document.querySelectorAll('#color-swatches .bg-swatch')) {
    sw.classList.toggle(
      'selected',
      id === CUSTOM_COLOR_ID && sw.dataset.color === ed.project.settings.bgColor
    );
  }
}

// Keep the gradient fill of the slider track in sync with its value.
function setSliderFill(input) {
  const min = parseFloat(input.min) || 0;
  const max = parseFloat(input.max) || 100;
  const pct = ((parseFloat(input.value) - min) / (max - min)) * 100;
  input.style.setProperty('--fill', `${pct}%`);
}

function bindSlider(id, valId, key, { format = (v) => v, onChange } = {}) {
  const input = $(id);
  const val = $(valId);
  const sync = () => {
    input.value = ed.project.settings[key];
    val.textContent = format(ed.project.settings[key]);
    setSliderFill(input);
  };
  sync();
  ed.syncFns.push(sync);
  on(input, 'input', () => {
    const v = parseFloat(input.value);
    ed.project.settings[key] = v;
    val.textContent = format(v);
    setSliderFill(input);
    ed.previewDirty = true;
    if (onChange) onChange(v);
  });
}

function bindToggle(id, key, { onChange } = {}) {
  const input = $(id);
  const sync = () => {
    input.checked = !!ed.project.settings[key];
  };
  sync();
  ed.syncFns.push(sync);
  on(input, 'change', () => {
    ed.project.settings[key] = input.checked;
    ed.previewDirty = true;
    if (onChange) onChange(input.checked);
  });
}

function bindColor(id, key) {
  const input = $(id);
  const sync = () => {
    input.value = ed.project.settings[key] || '#ffffff';
  };
  sync();
  ed.syncFns.push(sync);
  on(input, 'input', () => {
    ed.project.settings[key] = input.value;
  });
}

function bindSettings() {
  const p = ed.project;

  bindSlider('#ctl-padding', '#val-padding', 'padding');
  bindSlider('#ctl-radius', '#val-radius', 'radius');
  bindSlider('#ctl-shadow', '#val-shadow', 'shadow');
  bindSlider('#ctl-inset', '#val-inset', 'inset');
  bindColor('#ctl-inset-color', 'insetColor');
  bindSlider('#ctl-inset-opacity', '#val-inset-opacity', 'insetOpacity', {
    format: (v) => Number(v).toFixed(2),
  });
  bindPreviewScale();

  bindSlider('#ctl-zoom-intensity', '#val-zoom-intensity', 'zoomIntensity', {
    format: (v) => `${Number(v).toFixed(2)}×`,
    onChange: () => {
      rebakeCamera(); // auto blocks follow the intensity slider live
      renderTimeline(); // auto-zoom labels show the live level
    },
  });
  bindToggle('#ctl-zoom-enabled', 'zoomEnabled');

  // Auto-director controls (Phase 7).
  bindToggle('#ctl-auto-director', 'autoDirector', {
    onChange: () => {
      regenerateAutoZooms();
      ed.toast(
        ed.project.settings.autoDirector
          ? 'Auto-director on — camera planned from interaction intent.'
          : 'Auto-director off — classic per-click zoom pulses.',
        'info', 2400
      );
    },
  });
  bindSlider('#ctl-motion-intensity', '#val-motion-intensity', 'motionIntensity', {
    format: (v) => Number(v).toFixed(2),
    onChange: () => rebakeCamera(),
  });
  on($('#regen-zooms'), 'click', () => {
    regenerateAutoZooms();
    ed.toast('Auto camera regenerated (manual zooms kept).', 'success', 2200);
  });
}

// Preview render-scale select. Only the on-screen preview canvas is affected;
// export always renders the true chosen resolution.
function bindPreviewScale() {
  const select = $('#ctl-preview-scale');
  const sync = () => {
    select.value = String(ed.project.settings.previewScale || 'auto');
  };
  sync();
  ed.syncFns.push(sync);
  on(select, 'change', () => {
    const v = select.value;
    ed.project.settings.previewScale = v === 'auto' ? 'auto' : Number(v);
    sizePreviewCanvas(ed.canvas, ed.project);
    const div = effectivePreviewScale(
      ed.project.settings.previewScale, ed.project.videoW, ed.project.videoH
    );
    ed.toast(
      v === 'auto'
        ? `Preview quality: Auto (1/${div} for this device). Export is always full quality.`
        : `Preview quality: 1/${div}. Export is always full quality.`,
      'info', 2200
    );
  });
}

// ------------------------------ Camera panel -------------------------------
// Webcam overlay controls (position grid / size / roundness / mirror / hide /
// size-during-zoom). Panel + rail button only appear when a webcam clip exists.
function bindCameraPanel() {
  const panel = $('#camera-panel');
  const hasCam = !!(ed.project.webcam && ed.project.webcam.video);
  panel.hidden = !hasCam;
  const railCam = $('#rail-camera');
  if (railCam) railCam.hidden = !hasCam;
  if (!hasCam) return;

  ensureCamAnchor(ed.project.settings);

  const grid = $('#cam-pos-grid');
  const syncGrid = () => {
    const pos = ed.project.settings.camPos || 'br';
    for (const c of grid.querySelectorAll('.cam-pos-cell')) {
      c.classList.toggle('active', c.dataset.pos === pos);
    }
  };
  syncGrid();
  ed.syncFns.push(syncGrid);
  on(grid, 'click', (e) => {
    const cell = e.target.closest('.cam-pos-cell');
    if (!cell) return;
    applyCamPos(cell.dataset.pos);
    syncGrid();
  });

  bindSlider('#ctl-cam-size', '#val-cam-size', 'camSize', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
  });
  bindSlider('#ctl-cam-round', '#val-cam-round', 'camRound', {
    format: (v) => `${Math.round((Number(v) / 50) * 100)}%`,
  });
  bindSlider('#ctl-cam-zoom-size', '#val-cam-zoom-size', 'camZoomSize', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
  });
  bindToggle('#ctl-cam-mirror', 'camMirror');
  bindToggle('#ctl-cam-hide', 'camHide');
}

function ensureCamAnchor(settings) {
  if (typeof settings.camX !== 'number' || typeof settings.camY !== 'number') {
    const a = camPosToAnchor(settings.camPos || 'br');
    settings.camX = a.ax;
    settings.camY = a.ay;
  }
  if (settings.camZoomSize == null) settings.camZoomSize = Math.min(0.7, (settings.camSize || 0.28) + 0.12);
}

function applyCamPos(pos) {
  const a = camPosToAnchor(pos);
  ed.project.settings.camPos = pos;
  ed.project.settings.camX = a.ax;
  ed.project.settings.camY = a.ay;
}

/** Hit-test + drag the webcam PIP on the preview canvas. */
function tryBeginCamDrag(e) {
  const p = ed.project;
  if (!p.webcam || !p.webcam.video || p.settings.camHide) return false;
  ensureCamAnchor(p.settings);
  const rect = ed.canvas.getBoundingClientRect();
  const px = ((e.clientX - rect.left) / rect.width) * ed.canvas.width;
  const py = ((e.clientY - rect.top) / rect.height) * ed.canvas.height;
  const s = { ...p.settings, outputW: ed.canvas.width, outputH: ed.canvas.height };
  const tMs = p.video.currentTime * 1000;
  const zoom = cameraFor(p, tMs, s);
  const layout = webcamLayout(s, zoom.level);
  if (
    px < layout.x ||
    py < layout.y ||
    px > layout.x + layout.size ||
    py > layout.y + layout.size
  ) {
    return false;
  }

  e.preventDefault();
  ed.canvas.setPointerCapture(e.pointerId);
  ed.canvas.classList.add('cam-dragging');
  const grabOffX = px - (layout.x + layout.size / 2);
  const grabOffY = py - (layout.y + layout.size / 2);

  const syncGrid = () => {
    const grid = $('#cam-pos-grid');
    if (!grid) return;
    for (const c of grid.querySelectorAll('.cam-pos-cell')) {
      c.classList.toggle('active', c.dataset.pos === p.settings.camPos);
    }
  };

  const onMove = (ev) => {
    const mx = ((ev.clientX - rect.left) / rect.width) * ed.canvas.width;
    const my = ((ev.clientY - rect.top) / rect.height) * ed.canvas.height;
    const cur = webcamLayout(
      { ...p.settings, outputW: ed.canvas.width, outputH: ed.canvas.height },
      cameraFor(p, p.video.currentTime * 1000, s).level
    );
    const maxX = Math.max(1, ed.canvas.width - 2 * cur.margin - cur.size);
    const maxY = Math.max(1, ed.canvas.height - 2 * cur.margin - cur.size);
    const centerX = mx - grabOffX;
    const centerY = my - grabOffY;
    // layout.x = margin + maxX * ax  ⇒  ax from bubble top-left
    p.settings.camX = clamp01((centerX - cur.size / 2 - cur.margin) / maxX);
    p.settings.camY = clamp01((centerY - cur.size / 2 - cur.margin) / maxY);
    p.settings.camPos = nearestCamPos(p.settings.camX, p.settings.camY, 0.1);
    syncGrid();
  };
  const onUp = (ev) => {
    try {
      ed.canvas.releasePointerCapture(ev.pointerId);
    } catch (_) { /* already released */ }
    ed.canvas.classList.remove('cam-dragging');
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
  return true;
}

// ------------------------------ Save project -------------------------------
// Minimal project persistence: a .motionlite JSON document plus the source
// webm (and webcam webm) written alongside it. The toolbar's "Open Project"
// restores it straight into the editor.
function bindSaveProject() {
  on($('#save-project'), 'click', async () => {
    const p = ed.project;
    if (!p.videoBlob || p.videoBlob.size === 0) {
      ed.toast('This project has no source video blob to save.', 'error');
      return;
    }
    const btn = $('#save-project');
    btn.disabled = true;
    try {
      // Image/video elements are not serializable; drop them from the doc.
      const settings = { ...p.settings, bgImage: null, bgVideo: null };
      if (settings.backgroundId === BG_VIDEO_ID) settings.backgroundId = DEFAULT_BACKGROUND_ID;
      const doc = {
        version: 1,
        app: 'ArcMotion',
        name: p.name,
        durationMs: p.durationMs,
        bounds: p.bounds,
        crop: p.crop || null,
        cursorRaw: p.cursorRaw,
        clicks: p.clicks,
        mouseups: p.mouseups || [],
        wheels: p.wheels || [],
        keys: p.keys || [],
        segments: p.segments,
        trim: p.trim,
        zooms: p.zooms,
        settings,
        hasAudio: !!p.hasAudio,
        cursorExcluded: p.cursorExcluded !== false,
      };
      const res = await window.motion.saveProject({
        json: JSON.stringify(doc),
        videoData: await p.videoBlob.arrayBuffer(),
        webcamData:
          p.webcam && p.webcam.blob ? await p.webcam.blob.arrayBuffer() : null,
        defaultName: (p.name || 'ArcMotion-project').replace(/[\\/:*?"<>|]+/g, '').trim()
          || 'ArcMotion-project',
      });
      if (res && res.saved) {
        p.hasExported = true; // saved to disk — safe to leave without nagging
        ed.toast(`Project saved to ${res.filePath}`, 'success');
      } else if (res && res.reason) {
        ed.toast(`Save failed: ${res.reason}`, 'error');
      }
    } catch (err) {
      console.error('Project save failed', err);
      ed.toast(`Save failed: ${err.message || err}`, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

// ------------------------ Recording-quality panel --------------------------
// Mirrors the toolbar's gear popover, but lives in the editor sidebar. It
// reads/writes the SAME localStorage config (engine/recordingquality.js), so
// it configures the NEXT recording (which is started from the floating
// toolbar). Uses the existing sidebar control classes (chip / control-row).
function bindRecordingQualityPanel() {
  const panel = $('#panel-recording-quality');
  if (!panel) return;
  let cfg = loadRecordingQuality();

  const hint = $('#erq-hint');
  if (hint) hint.textContent = QUALITY_HINT;

  const persist = () => { cfg = saveRecordingQuality(cfg); };

  const mkChips = (rowSel, values, isOn, onPick, fmt = (v) => v) => {
    const row = $(rowSel);
    if (!row) return;
    row.innerHTML = '';
    for (const v of values) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip' + (isOn(v) ? ' active' : '');
      btn.textContent = fmt(v);
      btn.addEventListener('click', () => onPick(v));
      row.appendChild(btn);
    }
  };

  const render = () => {
    mkChips('#erq-preset-row', PRESET_IDS,
      (id) => cfg.preset === id,
      (id) => { cfg.preset = id; persist(); render(); },
      (id) => PRESET_LABELS[id]);
    // Codec / fps / scale edits switch the preset to Custom (matching the
    // toolbar), so an explicit choice is never silently ignored.
    mkChips('#erq-codec-row', CODEC_OPTIONS,
      (v) => cfg.codec === v,
      (v) => { cfg.codec = v; cfg.preset = 'custom'; persist(); render(); },
      (v) => v.toUpperCase());
    mkChips('#erq-fps-row', FPS_OPTIONS,
      (v) => Number(cfg.fps) === v,
      (v) => { cfg.fps = v; cfg.preset = 'custom'; persist(); render(); },
      (v) => `${v} fps`);
    mkChips('#erq-scale-row', SCALE_OPTIONS,
      (v) => Number(cfg.scale) === v,
      (v) => { cfg.scale = v; cfg.preset = 'custom'; persist(); render(); },
      (v) => `${Math.round(v * 100)}%`);

    const slider = $('#erq-bitrate');
    const label = $('#erq-bitrate-label');
    if (slider) {
      slider.value = String(cfg.bitrateMbps);
      setSliderFill(slider);
    }
    if (label) {
      if (cfg.preset === 'custom') {
        label.textContent = `${cfg.bitrateMbps}`;
      } else {
        const r = resolvePresetSettings(cfg);
        label.textContent = `≈${Math.round(mbpsFor(1920, 1080, r.fps, r.bpp))}`;
      }
    }
  };

  const slider = $('#erq-bitrate');
  if (slider) {
    on(slider, 'input', () => {
      cfg.bitrateMbps = Number(slider.value);
      cfg.preset = 'custom';
      persist();
      render();
    });
  }

  render();
}

// ------------------------------ Aspect ratio -------------------------------
function bindAspect() {
  const chips = $('#aspect-chips');
  const sync = () => {
    for (const c of chips.querySelectorAll('.chip')) {
      c.classList.toggle('active', c.dataset.aspect === (ed.project.settings.aspect || 'auto'));
    }
  };
  sync();
  ed.syncFns.push(sync);
  ed.syncFns.push(() => applyAspect(false));

  on(chips, 'click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    ed.project.settings.aspect = chip.dataset.aspect;
    sync();
    applyAspect(true);
  });

  applyAspect(false);
}

function applyAspect(announce) {
  const s = ed.project.settings;
  const dims = baseDims(ed.project, s.aspect);
  s.outputW = dims.w;
  s.outputH = dims.h;
  sizePreviewCanvas(ed.canvas, ed.project);
  if (announce) ed.toast(`Aspect set to ${s.aspect === 'auto' ? 'Auto (source)' : s.aspect}.`, 'info', 1600);
}

// -------------------------------- Presets ----------------------------------
function loadPresets() {
  try {
    const raw = localStorage.getItem(PRESETS_STORAGE_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((p) => p && p.name && p.settings) : [];
  } catch (_) {
    return [];
  }
}

function storePresets(list) {
  try {
    localStorage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(list));
  } catch (err) {
    ed.toast('Could not persist presets to localStorage.', 'error');
  }
}

function snapshotSettings() {
  const out = {};
  for (const k of PRESET_KEYS) {
    const v = ed.project.settings[k];
    out[k] = v && typeof v === 'object' ? { ...v } : v;
  }
  // Custom-image / video backgrounds cannot be serialized; fall back to default.
  if (out.backgroundId === CUSTOM_IMAGE_ID || out.backgroundId === BG_VIDEO_ID) {
    out.backgroundId = DEFAULT_BACKGROUND_ID;
  }
  return out;
}

function applyPreset(preset) {
  const s = ed.project.settings;
  for (const k of PRESET_KEYS) {
    if (!(k in preset.settings)) continue;
    const v = preset.settings[k];
    s[k] = v && typeof v === 'object' ? { ...v } : v;
  }
  // Re-sync every bound control, the swatch grids and the preview geometry.
  for (const fn of ed.syncFns) fn();
  buildBackgroundGrid();
  refreshSwatchSelection();
  $('#ctl-grad-c1').value = (s.bgGradient && s.bgGradient.c1) || '#6366f1';
  $('#ctl-grad-c2').value = (s.bgGradient && s.bgGradient.c2) || '#a855f7';
  $('#ctl-grad-angle').value = (s.bgGradient && s.bgGradient.angle) || 135;
  setSliderFill($('#ctl-grad-angle'));
  $('#val-grad-angle').textContent = `${Math.round((s.bgGradient && s.bgGradient.angle) || 135)}°`;
  $('#ctl-bg-color').value = s.bgColor || '#26282e';
  paintGradientPreview();
  // Re-process the cursor trajectory if smoothness changed.
  ed.project.cursorSmooth = processCursorTrajectory(ed.project.cursorRaw, {
    clicks: ed.project.clicks,
    mouseups: ed.project.mouseups,
    smoothness: s.cursorSmoothness,
    durationMs: ed.project.durationMs,
  });
  rebakeCamera(true);
  renderTimeline();
  ed.toast(`Preset "${preset.name}" applied.`, 'success');
}

function bindPresets() {
  const btn = $('#presets-btn');
  const menu = $('#presets-menu');

  on(btn, 'click', (e) => {
    e.stopPropagation();
    if (menu.hidden) {
      ed.presetEditIndex = -1;
      renderPresetsMenu();
      menu.hidden = false;
    } else {
      menu.hidden = true;
    }
  });
  on(document, 'pointerdown', (e) => {
    if (!menu.hidden && !e.target.closest('#presets-dropdown')) menu.hidden = true;
  });

  on($('#preset-import-input'), 'change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const incoming = (Array.isArray(parsed) ? parsed : [parsed])
        .filter((p) => p && typeof p.name === 'string' && p.settings && typeof p.settings === 'object');
      if (incoming.length === 0) throw new Error('no presets found in file');
      const list = loadPresets();
      for (const p of incoming) {
        const i = list.findIndex((x) => x.name === p.name);
        if (i >= 0) list[i] = p;
        else list.push(p);
      }
      storePresets(list);
      renderPresetsMenu();
      ed.toast(`Imported ${incoming.length} preset${incoming.length > 1 ? 's' : ''}.`, 'success');
    } catch (err) {
      ed.toast(`Preset import failed: ${err.message || err}`, 'error');
    }
  });
}

function renderPresetsMenu() {
  const menu = $('#presets-menu');
  menu.innerHTML = '';
  const list = loadPresets();

  // Save-current row (inline input — window.prompt is unavailable in Electron).
  const saveRow = document.createElement('div');
  saveRow.className = 'menu-input-row';
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.placeholder = 'New preset name…';
  nameInput.maxLength = 48;
  const saveBtn = document.createElement('button');
  saveBtn.className = 'btn btn-secondary btn-sm';
  saveBtn.textContent = 'Save';
  const doSave = () => {
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.focus();
      return;
    }
    const fresh = loadPresets();
    const preset = { name, settings: snapshotSettings() };
    const i = fresh.findIndex((p) => p.name === name);
    if (i >= 0) fresh[i] = preset;
    else fresh.push(preset);
    storePresets(fresh);
    renderPresetsMenu();
    ed.toast(`Preset "${name}" saved.`, 'success');
  };
  saveBtn.addEventListener('click', doSave);
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doSave();
    e.stopPropagation();
  });
  saveRow.append(nameInput, saveBtn);
  menu.appendChild(saveRow);
  menu.appendChild(sep());

  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'menu-empty';
    empty.textContent = 'No presets yet — save the current look above.';
    menu.appendChild(empty);
  }

  list.forEach((preset, i) => {
    const row = document.createElement('div');
    row.className = 'menu-item';

    if (ed.presetEditIndex === i) {
      // Inline rename.
      row.classList.add('menu-input-row');
      const input = document.createElement('input');
      input.type = 'text';
      input.value = preset.name;
      input.maxLength = 48;
      const ok = document.createElement('button');
      ok.className = 'btn btn-secondary btn-sm';
      ok.textContent = 'OK';
      const doRename = () => {
        const name = input.value.trim();
        if (name) {
          const fresh = loadPresets();
          if (fresh[i]) fresh[i].name = name;
          storePresets(fresh);
        }
        ed.presetEditIndex = -1;
        renderPresetsMenu();
      };
      ok.addEventListener('click', doRename);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') doRename();
        if (e.key === 'Escape') {
          ed.presetEditIndex = -1;
          renderPresetsMenu();
        }
        e.stopPropagation();
      });
      row.append(input, ok);
      menu.appendChild(row);
      setTimeout(() => input.focus(), 0);
      return;
    }

    const name = document.createElement('span');
    name.className = 'mi-name';
    name.textContent = preset.name;
    name.addEventListener('click', () => {
      applyPreset(preset);
      menu.hidden = true;
    });

    const rename = document.createElement('button');
    rename.className = 'mi-action';
    rename.title = 'Rename';
    rename.innerHTML =
      '<svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true"><path d="M7.2 1.6 L9.4 3.8 L3.8 9.4 L1.3 9.7 L1.6 7.2 Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';
    rename.addEventListener('click', (e) => {
      e.stopPropagation();
      ed.presetEditIndex = i;
      renderPresetsMenu();
    });

    const del = document.createElement('button');
    del.className = 'mi-action danger';
    del.title = 'Delete';
    del.textContent = '×';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      const fresh = loadPresets();
      fresh.splice(i, 1);
      storePresets(fresh);
      renderPresetsMenu();
    });

    row.append(name, rename, del);
    menu.appendChild(row);
  });

  menu.appendChild(sep());

  const exportBtn = document.createElement('button');
  exportBtn.className = 'menu-item';
  exportBtn.textContent = 'Export presets (.json)';
  exportBtn.addEventListener('click', async () => {
    const fresh = loadPresets();
    if (fresh.length === 0) {
      ed.toast('No presets to export.', 'error');
      return;
    }
    try {
      const json = JSON.stringify(fresh, null, 2);
      const data = new TextEncoder().encode(json).buffer;
      const res = await window.motion.saveFile({
        data,
        defaultName: 'motionlite-presets.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (res && res.saved) ed.toast(`Presets exported to ${res.filePath}`, 'success');
    } catch (err) {
      ed.toast(`Preset export failed: ${err.message || err}`, 'error');
    }
  });
  menu.appendChild(exportBtn);

  const importBtn = document.createElement('button');
  importBtn.className = 'menu-item';
  importBtn.textContent = 'Import presets…';
  importBtn.addEventListener('click', () => $('#preset-import-input').click());
  menu.appendChild(importBtn);

  function sep() {
    const el = document.createElement('div');
    el.className = 'menu-sep';
    return el;
  }
}

// ------------------------------- Export ------------------------------------
// The gradient "Export video" button opens the export settings dialog
// (resolution / fps / quality), then Export MP4 → Save As → encode.
function bindExport() {
  on($('#export-video'), 'click', () => {
    pause();
    openExportDialog(ed.project, ed.toast);
  });
}
