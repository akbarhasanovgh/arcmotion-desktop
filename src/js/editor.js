// editor.js — editor UI wiring: canvas preview playback, timeline (playhead,
// trim handles, segments, zoom blocks), settings sidebar, presets, transport.

import {
  renderFrame,
  layoutRect,
  videoContentRect,
  webcamLayout,
  webcamRectAt,
  camPosToAnchor,
  nearestCamPos,
  cameraFor,
} from './engine/compositor.js';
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
import { openExportDialog, exportSnapshotPng, baseDims } from './exporter.js';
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
  segmentSpeed,
  setSegmentSpeed,
  isFreezeSegment,
  insertFreezeFrameAt,
  updateFreezeSegment,
  removeFreezeSegment,
  segmentEditDurationMs,
  MIN_SEGMENT_MS,
} from './engine/segments.js';
import {
  createHistoryStack,
  snapshotProject,
  applySnapshot,
} from './engine/history.js';
import {
  createRedaction,
  clampRedactionRect,
  MIN_REDACTION_MS,
} from './engine/redactions.js';
import { defaultAudioSettings } from './engine/audiomaster.js';
import { defaultMotionAndVisualSettings } from './engine/motionfx.js';
import { defaultBrandingSettings } from './engine/branding.js';
import { BUILTIN_TEMPLATES, cloneTemplateSettings } from './engine/templates.js';
import { createAnnotation, MIN_ANNOTATION_MS } from './engine/annotations.js';
import { buildYouTubeChaptersText, buildSubtitlesSrt } from './engine/chapters.js';
import { createAudioPreviewEngine } from './engine/audiopreview.js';
import {
  mixToMono,
  computeWaveformEnvelope,
  sliceWaveformPeaks,
  detectSilencesFromRms,
  applyCutSilences,
  drawSegmentWaveform,
} from './engine/waveform.js';

const $ = (sel) => document.querySelector(sel);

const PRESETS_STORAGE_KEY = 'motionlite.presets.v1';
const PRESET_KEYS = [
  'backgroundId', 'bgGradient', 'bgColor', 'bgBlur',
  'padding', 'radius', 'shadow',
  'inset', 'insetColor', 'insetOpacity',
  'cursorScale', 'cursorSmoothness', 'hideCursor', 'alwaysPointer', 'rotateOnMove',
  'cursorStyle', 'autoHideStaticCursor', 'loopCursor',
  'zoomEnabled', 'zoomIntensity', 'autoDirector', 'motionIntensity',
  'aspect', 'verticalTrack', 'muteFastSegments',
  'keystrokeEnabled', 'keystrokeMode', 'keystrokePos', 'keystrokeScale',
  'voiceEnhance', 'voiceEnhancePreset',
  'micVolume', 'micMute', 'sysAudioVolume', 'sysAudioMute',
  'autoDuck', 'autoDuckAmount',
  'musicVolume', 'musicMute', 'musicFadeInSec', 'musicFadeOutSec', 'musicDuck',
  'clickSfxEnabled', 'clickSfxStyle', 'clickSfxVolume',
  'silenceThresholdDb', 'silenceMinMs',
  'motionBlurEnabled', 'motionBlurStrength',
  'tiltMode', 'tiltIntensity',
  'vectorCursor', 'hideCursorAll', 'clickRipple',
  'camAspect', 'camFullIntro', 'camFullOutro',
  'camBgBlur', 'camWarmth', 'camBorderStyle', 'camZoom',
  'windowChrome', 'windowChromeTitle',
  'watermarkEnabled', 'watermarkText', 'watermarkImageDataUrl',
  'watermarkPos', 'watermarkStyle', 'watermarkOpacity', 'watermarkScale',
  'introCardEnabled', 'introCardTitle', 'introCardSubtitle', 'introCardDurationMs',
  'outroCardEnabled', 'outroCardTitle', 'outroCardCta', 'outroCardDurationMs',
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

  if (!Array.isArray(project.redactions)) project.redactions = [];
  if (!Array.isArray(project.annotations)) project.annotations = [];
  if (!Array.isArray(project.chapters)) project.chapters = [];
  if (!Array.isArray(project.keys)) project.keys = [];
  project.settings = {
    ...defaultAudioSettings(),
    ...defaultMotionAndVisualSettings(),
    ...defaultBrandingSettings(),
    ...(project.settings || {}),
  };

  ed = {
    project,
    toast,
    canvas,
    ctx: canvas.getContext('2d'),
    audioEngine: createAudioPreviewEngine(project),
    playing: false,
    playbackSpeed: 1,
    rafHandle: 0,
    selectedZoom: -1,
    selectedSegment: -1,
    selectedBlur: -1,
    selectedAnn: -1,
    freezePlayback: null,        // { segIndex, elapsedMs, lastWallMs } while holding during playback
    lastCompletedFreezeIdx: -1,  // avoids immediately re-triggering the same freeze on exit
    history: createHistoryStack(),
    bgCategory: 'all',
    bgTab: 'wallpaper',
    presetEditIndex: -1,
    syncFns: [],
    cleanups: [],
    previewDirty: true,
    waveformDecoding: false,
  };

  sizePreviewCanvas(canvas, project);

  // Keep the preview backing store matched to its on-screen size × DPR so it
  // stays crisp on hi-dpi displays and window resizes.
  on(window, 'resize', () => {
    sizePreviewCanvas(canvas, ed.project);
    renderTimeline();
  });

  bindProjectName();
  bindHistory();
  bindToolRail();
  bindBackgroundPanel();
  bindSettings();
  bindCursorPanel();
  bindCameraPanel();
  bindAspect();
  bindTransport();
  bindTimeline();
  bindZoomPanel();
  bindClipPanel();
  bindFreezePanel();
  bindBlurPanel();
  bindAnnPanel();
  bindOverlaysPanel();
  bindAudioPanel();
  bindBrandPanel();
  bindPresets();
  bindExport();
  bindSaveProject();
  bindRecordingQualityPanel();
  bindKeys();

  // Decode real audio waveform peaks + 20ms RMS envelope asynchronously for
  // the Clip track waveform & One-Click "Cut Silences".
  decodeProjectWaveform(project, ed);

  project.video.currentTime = project.segments[0].inMs / 1000;
  if (project.webcam && project.webcam.video) {
    project.webcam.video.currentTime = project.segments[0].inMs / 1000;
  }
  // Repaint automatically as soon as video/webcam finishes any seek or load.
  const markDirty = () => { if (ed) ed.previewDirty = true; };
  on(project.video, 'seeked', markDirty);
  on(project.video, 'loadeddata', markDirty);
  on(project.video, 'canplay', markDirty);
  if (project.webcam && project.webcam.video) {
    on(project.webcam.video, 'seeked', markDirty);
    on(project.webcam.video, 'loadeddata', markDirty);
  }
  buildTimeRuler();
  renderTimeline();
  updateZoomPanel();
  updateClipPanel();
  updateBlurPanel();
  updateAnnPanel();
  updateChaptersPreview();
  updateHistoryButtons();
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
  if (ed.audioEngine) {
    try { ed.audioEngine.dispose(); } catch (_) { /* ignore */ }
  }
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
  const blurBlocks = $('#blur-blocks');
  if (blurBlocks) blurBlocks.innerHTML = '';
  $('#segment-layer').innerHTML = '';
  $('#time-ruler').innerHTML = '';
  $('#presets-menu').hidden = true;
  $('#zoom-edit-panel').hidden = true;
  const clipPanel = $('#clip-edit-panel');
  if (clipPanel) clipPanel.hidden = true;
  const freezePanel = $('#freeze-edit-panel');
  if (freezePanel) freezePanel.hidden = true;
  const blurPanel = $('#blur-edit-panel');
  if (blurPanel) blurPanel.hidden = true;
  $('#preview-canvas').classList.remove('zoom-targeting');
  $('#preview-canvas').classList.remove('blur-editing');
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

      // Segment-aware playback: skip deleted ranges, hold on Smart Freeze-Frames,
      // apply per-segment speed ramps and clip muting live, and stop at the end.
      if (ed.playing) {
        const segs = p.segments;
        const last = segs[segs.length - 1];

        if (ed.freezePlayback) {
          const fp = ed.freezePlayback;
          const fSeg = segs[fp.segIndex];
          if (!isFreezeSegment(fSeg)) {
            ed.freezePlayback = null;
          } else {
            const nowWall = performance.now();
            const dtWall = Math.min(100, Math.max(0, nowWall - fp.lastWallMs));
            fp.lastWallMs = nowWall;
            fp.elapsedMs += dtWall * ed.playbackSpeed;
            if (!p.video.paused) p.video.pause();
            if (p.webcam && p.webcam.video && !p.webcam.video.paused) p.webcam.video.pause();
            const holdDur = segmentEditDurationMs(fSeg);
            if (fp.elapsedMs >= holdDur) {
              const doneIdx = fp.segIndex;
              ed.freezePlayback = null;
              ed.lastCompletedFreezeIdx = doneIdx;
              const after = segs[doneIdx + 1];
              if (after) {
                if (isFreezeSegment(after)) {
                  ed.freezePlayback = { segIndex: doneIdx + 1, elapsedMs: 0, lastWallMs: nowWall };
                  p.video.currentTime = after.inMs / 1000;
                } else {
                  const nudge = Math.abs(after.inMs - fSeg.inMs) < 2 ? 16 : 0;
                  const resumeMs = Math.min(after.outMs, after.inMs + nudge);
                  p.video.currentTime = resumeMs / 1000;
                  p.video.play().catch(() => {});
                  if (p.webcam && p.webcam.video) {
                    p.webcam.video.currentTime = p.video.currentTime;
                    p.webcam.video.play().catch(() => {});
                  }
                }
              } else {
                pause();
              }
            }
          }
        } else {
          const idx = segmentIndexAt(segs, t);
          if (idx === -1) {
            const next = nextSegmentAfter(segs, t);
            if (next) p.video.currentTime = next.inMs / 1000;
            else {
              pause();
              p.video.currentTime = last.outMs / 1000;
            }
          } else if (isFreezeSegment(segs[idx])) {
            if (ed.lastCompletedFreezeIdx !== idx) {
              ed.freezePlayback = { segIndex: idx, elapsedMs: 0, lastWallMs: performance.now() };
              p.video.pause();
              if (p.webcam && p.webcam.video) p.webcam.video.pause();
            } else {
              const after = segs[idx + 1];
              if (after) p.video.currentTime = after.inMs / 1000;
              else pause();
            }
          } else if (t >= segs[idx].outMs - 10) {
            const next = segs[idx + 1];
            if (next && isFreezeSegment(next)) {
              if (ed.lastCompletedFreezeIdx !== idx + 1) {
                p.video.currentTime = next.inMs / 1000;
                p.video.pause();
                if (p.webcam && p.webcam.video) {
                  p.webcam.video.currentTime = next.inMs / 1000;
                  p.webcam.video.pause();
                }
                ed.freezePlayback = { segIndex: idx + 1, elapsedMs: 0, lastWallMs: performance.now() };
              } else {
                const afterFz = segs[idx + 2];
                if (afterFz) {
                  if (t < afterFz.inMs - 2) {
                    p.video.currentTime = afterFz.inMs / 1000;
                  } else if (p.video.paused) {
                    p.video.play().catch(() => {});
                  }
                } else {
                  pause();
                }
              }
            } else if (next) {
              p.video.currentTime = next.inMs / 1000;
            } else {
              pause();
              p.video.currentTime = last.outMs / 1000;
            }
          } else {
            const seg = segs[idx];
            const segSpd = segmentSpeed(seg);
            const targetRate = Math.min(16, Math.max(0.0625, ed.playbackSpeed * segSpd));
            if (Math.abs(p.video.playbackRate - targetRate) > 0.01) {
              p.video.playbackRate = targetRate;
            }
            const wantMute = !!p.settings.micMute || !!seg.muteAudio || (!!p.settings.muteFastSegments && segSpd > 1.01);
            if (p.video.muted !== wantMute) p.video.muted = wantMute;
            if (p.webcam && p.webcam.video && Math.abs(p.webcam.video.playbackRate - targetRate) > 0.01) {
              p.webcam.video.playbackRate = targetRate;
            }
          }
        }
      }

      // Live Web Audio mixer: sync system audio + background music + auto-ducking + click SFX.
      if (ed.audioEngine) {
        ed.audioEngine.tick(p.video.currentTime * 1000, ed.playing, ed.playbackSpeed, {
          freezeOffsetMs: ed.freezePlayback ? ed.freezePlayback.elapsedMs : null,
        });
      }

      // Keep the webcam overlay clip from drifting away from the main video.
      if (ed.playing && !ed.freezePlayback && p.webcam && p.webcam.video) {
        const drift = Math.abs(p.webcam.video.currentTime - p.video.currentTime);
        if (drift > 0.2) p.webcam.video.currentTime = p.video.currentTime;
      }

      // Keep the looping background video pinned to the deterministic looped
      // timestamp for the composition time (same mapping the exporter uses).
      syncBgVideo(p, p.video.currentTime * 1000);

      // Resolve active Smart Freeze-Frame callout (during live hold OR while selected & paused).
      let activeFreeze = null;
      if (ed.freezePlayback) {
        const fSeg = p.segments[ed.freezePlayback.segIndex];
        if (isFreezeSegment(fSeg)) {
          activeFreeze = {
            label: fSeg.label || '',
            elapsedMs: ed.freezePlayback.elapsedMs,
            durationMs: segmentEditDurationMs(fSeg),
          };
        }
      } else if (!ed.playing && ed.selectedSegment >= 0) {
        const sel = p.segments[ed.selectedSegment];
        if (isFreezeSegment(sel) && Math.abs(p.video.currentTime * 1000 - sel.inMs) < 80) {
          const d = segmentEditDurationMs(sel);
          activeFreeze = { label: sel.label || '', elapsedMs: d * 0.5, durationMs: d };
        }
      }

      // Preview stays on HTMLVideoElement → drawImage (never SequentialSourceDecoder).
      // Skip redundant composites when paused on the same timestamp.
      const tNow = p.video.currentTime * 1000;
      if (ed.playing || tNow !== lastDrawnT || ed.previewDirty) {
        Object.assign(previewSettings, p.settings, {
          outputW: ed.canvas.width,
          outputH: ed.canvas.height,
          __activeFreeze: activeFreeze,
        });
        renderFrame(ed.ctx, p, tNow, previewSettings);
        // Editor-only selection handles for the active privacy blur box or callout.
        drawSelectedBlurOverlay(ed.ctx, p, tNow, previewSettings);
        drawSelectedAnnOverlay(ed.ctx, p, tNow, previewSettings);
        lastDrawnT = tNow;
        // Keep previewDirty true while the video is still decoding a seek so
        // the decoded frame is painted immediately once readyState >= 2
        // (prevents solid-black preview stuck after timeline clicks!).
        ed.previewDirty = !!(p.video && (p.video.seeking || p.video.readyState < 2));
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
    const before = currentHistorySnap();
    if (splitSegmentsAt(p.segments, t)) {
      pushHistorySnap(before, 'Split clip');
      syncTrimFromSegments(p);
      ed.selectedSegment = under; // left half stays selected; both get trim handles
      ed.selectedZoom = -1;
      ed.selectedBlur = -1;
      renderTimeline();
      updateZoomPanel();
      updateClipPanel();
      updateBlurPanel();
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
  ed.freezePlayback = null;
  ed.lastCompletedFreezeIdx = -1;
  if (segmentIndexAt(segs, t) === -1 || t >= last.outMs - 20) {
    const next = nextSegmentAfter(segs, t);
    p.video.currentTime = ((next && t < last.outMs - 20) ? next.inMs : segs[0].inMs) / 1000;
  }
  const startT = p.video.currentTime * 1000;
  const selSeg = ed.selectedSegment >= 0 ? segs[ed.selectedSegment] : null;
  const startIdx = (isFreezeSegment(selSeg) && Math.abs(startT - selSeg.inMs) < 20)
    ? ed.selectedSegment
    : segmentIndexAt(segs, startT);
  if (startIdx >= 0 && isFreezeSegment(segs[startIdx])) {
    ed.freezePlayback = { segIndex: startIdx, elapsedMs: 0, lastWallMs: performance.now() };
    p.video.pause();
  } else {
    p.video.playbackRate = ed.playbackSpeed;
    p.video.play().catch(() => {});
    if (p.webcam && p.webcam.video) {
      p.webcam.video.currentTime = p.video.currentTime;
      p.webcam.video.playbackRate = ed.playbackSpeed;
      p.webcam.video.play().catch(() => {});
    }
  }
  if (ed.audioEngine) {
    ed.audioEngine.onPlay(p.video.currentTime * 1000, ed.playbackSpeed);
  }
  ed.playing = true;
  $('#icon-play').style.display = 'none';
  $('#icon-pause').style.display = '';
}

function pause() {
  ed.freezePlayback = null;
  ed.project.video.pause();
  const cam = ed.project.webcam;
  if (cam && cam.video) cam.video.pause();
  if (ed.audioEngine) ed.audioEngine.onPause();
  ed.playing = false;
  $('#icon-play').style.display = '';
  $('#icon-pause').style.display = 'none';
}

function seekMs(t) {
  const p = ed.project;
  ed.freezePlayback = null;
  ed.lastCompletedFreezeIdx = -1;
  const clamped = Math.min(Math.max(t, 0), p.durationMs);
  p.video.currentTime = clamped / 1000;
  if (p.webcam && p.webcam.video) {
    p.webcam.video.currentTime = p.video.currentTime;
  }
  if (ed.audioEngine) ed.audioEngine.onSeek(clamped);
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
  let curEditMs = sourceToEditMs(p.segments, src);
  if (ed.freezePlayback) {
    curEditMs += ed.freezePlayback.elapsedMs;
  }
  const cur = fmtTimecode(curEditMs);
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
  const trackW = Math.max(120, trackRect().width || 600);
  const wf = p.waveform && p.waveform.peaks && p.waveform.maxPeak > 1e-4 ? p.waveform : null;
  const hasAnyAudioSrc = !!(p.hasAudio || (p.systemAudio && p.systemAudio.blob));

  const normalClipCount = segs.filter((x) => !isFreezeSegment(x)).length;
  let clipOrdinal = 0;
  segs.forEach((s, i) => {
    if (isFreezeSegment(s)) {
      const fz = document.createElement('div');
      fz.className = 'seg-freeze' + (i === ed.selectedSegment ? ' selected' : '');
      fz.style.left = `${timeToPct(s.inMs)}%`;
      const secs = (segmentEditDurationMs(s) / 1000).toFixed(1).replace(/\.0$/, '');
      fz.textContent = `⏸ ${secs}s`;
      fz.title = `Freeze-frame (${secs}s)${s.label ? ` · "${s.label}"` : ''} — click to edit, Delete to remove`;
      fz.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        ed.selectedSegment = i;
        ed.selectedZoom = -1;
        ed.selectedBlur = -1;
        ed.selectedAnn = -1;
        seekMs(s.inMs);
        renderTimeline();
        updateZoomPanel();
        updateClipPanel();
        updateBlurPanel();
        updateAnnPanel();
      });
      segLayer.appendChild(fz);
      return;
    }

    clipOrdinal += 1;
    const prevIsFreeze = i > 0 && isFreezeSegment(segs[i - 1]);
    const segSpd = segmentSpeed(s);
    const isRamped = Math.abs(segSpd - 1) >= 1e-4;
    const widthPct = Math.max(0.35, timeToPct(s.outMs - s.inMs));
    const clip = document.createElement('div');
    clip.className = 'seg-clip'
      + (isRamped ? ' ramped' : '')
      + (prevIsFreeze ? ' after-freeze' : '')
      + (wf ? ' has-waveform' : (!hasAnyAudioSrc ? ' no-audio' : ''))
      + (i === ed.selectedSegment ? ' selected' : '');
    clip.style.left = `${timeToPct(s.inMs)}%`;
    clip.style.width = `${widthPct}%`;
    const effDur = (s.outMs - s.inMs) / segSpd;
    clip.title = `Clip ${clipOrdinal} (${fmtTimecode(effDur)} @ ${segSpd}×) — drag edges to trim, click for speed, Delete to remove`;

    if (wf) {
      const segPx = Math.max(24, Math.round((widthPct / 100) * trackW));
      const barStep = 4;
      const barCount = Math.max(6, Math.floor(segPx / barStep));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const wfCanvas = document.createElement('canvas');
      wfCanvas.className = 'seg-waveform';
      wfCanvas.width = Math.round(segPx * dpr);
      wfCanvas.height = Math.round(44 * dpr);
      const wCtx = wfCanvas.getContext('2d');
      if (wCtx) {
        wCtx.scale(dpr, dpr);
        const segPeaks = sliceWaveformPeaks(wf.peaks, p.durationMs, s.inMs, s.outMs, barCount);
        drawSegmentWaveform(wCtx, segPeaks, segPx, 44, {
          barStep,
          muted: !!s.muteAudio || !!p.settings.micMute,
        });
      }
      clip.appendChild(wfCanvas);
    }

    const label = document.createElement('span');
    label.className = 'seg-clip-label';
    const secs = Math.max(1, Math.round(effDur / 1000));
    const spdTag = isRamped ? `${segSpd}×` : (normalClipCount === 1 ? `${ed.playbackSpeed}×` : '1×');
    const muteTag = s.muteAudio ? ' · Muted' : '';
    label.textContent = normalClipCount === 1
      ? `Clip ${secs}s · ${spdTag}${muteTag}`
      : `Clip ${clipOrdinal} · ${secs}s · ${spdTag}${muteTag}`;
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
      ed.selectedBlur = -1;
      ed.selectedAnn = -1;
      const side = e.target === edgeL ? 'left' : e.target === edgeR ? 'right' : null;
      if (side) {
        beginSegTrimDrag(e, i, side);
      } else {
        seekMs(xToTime(e.clientX));
        renderTimeline();
        updateZoomPanel();
        updateClipPanel();
        updateBlurPanel();
        updateAnnPanel();
      }
    });
    segLayer.appendChild(clip);
  });

  // Quiet global label only when the dedicated element exists and we have clips.
  const clipLabel = $('#clip-label');
  if (clipLabel) {
    clipLabel.style.display = 'none';
  }

  // Zoom blocks with "Zoom level× · Auto|Manual" labels.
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

  // Privacy redaction / blur blocks on the dedicated Blur track.
  const blurWrap = $('#blur-blocks');
  if (blurWrap) {
    blurWrap.innerHTML = '';
    (p.redactions || []).forEach((b, i) => {
      const el = document.createElement('div');
      el.className = 'blur-block' + (i === ed.selectedBlur ? ' selected' : '');
      el.style.left = `${timeToPct(b.tStart)}%`;
      el.style.width = `${Math.max(0.5, timeToPct(b.tEnd - b.tStart))}%`;

      const label = document.createElement('span');
      label.className = 'zb-label';
      label.textContent = b.style === 'pixelate' ? 'Pixelate' : 'Blur';
      el.appendChild(label);

      const edgeL = document.createElement('div');
      edgeL.className = 'bb-edge bb-edge-l';
      const edgeR = document.createElement('div');
      edgeR.className = 'bb-edge bb-edge-r';
      el.append(edgeL, edgeR);

      el.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        selectBlur(i);
        seekMs(xToTime(e.clientX));
        const mode = e.target === edgeL ? 'left' : e.target === edgeR ? 'right' : 'move';
        beginBlurTimelineDrag(e, i, mode);
      });

      blurWrap.appendChild(el);
    });
  }

  // Timed interactive callout annotations on the Notes track.
  const annWrap = $('#ann-blocks');
  if (annWrap) {
    annWrap.innerHTML = '';
    (p.annotations || []).forEach((a, i) => {
      const el = document.createElement('div');
      el.className = 'ann-block' + (i === ed.selectedAnn ? ' selected' : '');
      el.style.left = `${timeToPct(a.tStart)}%`;
      el.style.width = `${Math.max(0.5, timeToPct(a.tEnd - a.tStart))}%`;

      const label = document.createElement('span');
      label.className = 'zb-label';
      const prefix = a.stepNum ? `#${a.stepNum} ` : '';
      label.textContent = `${prefix}${a.text || (a.kind === 'spotlight' ? 'Spotlight' : 'Callout')}`;
      el.appendChild(label);

      const edgeL = document.createElement('div');
      edgeL.className = 'ab-edge ab-edge-l';
      const edgeR = document.createElement('div');
      edgeR.className = 'ab-edge ab-edge-r';
      el.append(edgeL, edgeR);

      el.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        selectAnn(i);
        seekMs(xToTime(e.clientX));
        const mode = e.target === edgeL ? 'left' : e.target === edgeR ? 'right' : 'move';
        beginAnnTimelineDrag(e, i, mode);
      });

      annWrap.appendChild(el);
    });
  }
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
  ed.selectedBlur = -1;
  ed.selectedAnn = -1;
  renderTimeline();
  updateZoomPanel();
  updateClipPanel();
  updateBlurPanel();
  updateAnnPanel();
}

function selectBlur(i) {
  ed.selectedBlur = i;
  ed.selectedZoom = -1;
  ed.selectedSegment = -1;
  ed.selectedAnn = -1;
  ed.previewDirty = true;
  renderTimeline();
  updateZoomPanel();
  updateClipPanel();
  updateBlurPanel();
  updateAnnPanel();
}

function selectAnn(i) {
  ed.selectedAnn = i;
  ed.selectedBlur = -1;
  ed.selectedZoom = -1;
  ed.selectedSegment = -1;
  ed.previewDirty = true;
  renderTimeline();
  updateZoomPanel();
  updateClipPanel();
  updateBlurPanel();
  updateAnnPanel();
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
  const beforeSnap = currentHistorySnap();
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
    if (moved) {
      pushHistorySnap(beforeSnap, 'Adjust zoom');
      markZoomManual(z);
    }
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
  const beforeSnap = currentHistorySnap();
  let changed = false;

  const onMove = (e) => {
    const t = xToTime(e.clientX);
    if (trimSegmentEdge(p.segments, index, side, t, p.durationMs) != null) changed = true;
    syncTrimFromSegments(p);
    renderTimeline();
    updateTimeReadout();
  };
  const onUp = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    if (changed) pushHistorySnap(beforeSnap, 'Trim clip');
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
    updateClipPanel();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

function beginBlurTimelineDrag(downEvt, index, mode) {
  const p = ed.project;
  const b = p.redactions[index];
  if (!b) return;
  const beforeSnap = currentHistorySnap();
  const startT = xToTime(downEvt.clientX);
  const orig = { tStart: b.tStart, tEnd: b.tEnd };
  let moved = false;

  const onMove = (e) => {
    const dt = xToTime(e.clientX) - startT;
    if (Math.abs(dt) > 20) moved = true;
    if (mode === 'move') {
      const len = orig.tEnd - orig.tStart;
      const ns = Math.min(Math.max(0, orig.tStart + dt), p.durationMs - len);
      b.tStart = ns;
      b.tEnd = ns + len;
    } else if (mode === 'left') {
      b.tStart = Math.min(Math.max(0, orig.tStart + dt), b.tEnd - MIN_REDACTION_MS);
    } else {
      b.tEnd = Math.max(Math.min(p.durationMs, orig.tEnd + dt), b.tStart + MIN_REDACTION_MS);
    }
    ed.previewDirty = true;
    renderTimeline();
  };
  const onUp = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    if (moved) pushHistorySnap(beforeSnap, 'Adjust blur timing');
    p.redactions.sort((a, c) => a.tStart - c.tStart);
    ed.selectedBlur = p.redactions.indexOf(b);
    ed.previewDirty = true;
    renderTimeline();
    updateBlurPanel();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

function beginAnnTimelineDrag(downEvt, index, mode) {
  const p = ed.project;
  const a = p.annotations && p.annotations[index];
  if (!a) return;
  const beforeSnap = currentHistorySnap();
  const startT = xToTime(downEvt.clientX);
  const orig = { tStart: a.tStart, tEnd: a.tEnd };
  let moved = false;

  const onMove = (e) => {
    const dt = xToTime(e.clientX) - startT;
    if (Math.abs(dt) > 20) moved = true;
    if (mode === 'move') {
      const len = orig.tEnd - orig.tStart;
      const ns = Math.min(Math.max(0, orig.tStart + dt), p.durationMs - len);
      a.tStart = ns;
      a.tEnd = ns + len;
    } else if (mode === 'left') {
      a.tStart = Math.min(Math.max(0, orig.tStart + dt), a.tEnd - MIN_ANNOTATION_MS);
    } else {
      a.tEnd = Math.max(Math.min(p.durationMs, orig.tEnd + dt), a.tStart + MIN_ANNOTATION_MS);
    }
    ed.previewDirty = true;
    renderTimeline();
  };
  const onUp = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    if (moved) pushHistorySnap(beforeSnap, 'Adjust callout timing');
    p.annotations.sort((x, y) => x.tStart - y.tStart);
    ed.selectedAnn = p.annotations.indexOf(a);
    ed.previewDirty = true;
    renderTimeline();
    updateAnnPanel();
    updateChaptersPreview();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

function bindTimeline() {
  // Premiere-style scrub: click/drag anywhere on the ruler or any track
  // moves the playhead and seeks the preview to that time.
  const scrubFromEvent = (e) => {
    // Don't steal edge-trim / zoom-edge / blur-edge / callout-edge interactions.
    if (e.target.closest('.seg-edge, .zb-edge, .bb-edge, .ab-edge, .trim-handle')) return false;
    seekMs(xToTime(e.clientX));
    return true;
  };

  const beginScrub = (e) => {
    if (!scrubFromEvent(e)) return;
    // Empty track / ruler click: clear selection.
    if (!e.target.closest('.seg-clip, .seg-freeze, .zoom-block, .blur-block, .ann-block')) {
      ed.selectedZoom = -1;
      ed.selectedSegment = -1;
      ed.selectedBlur = -1;
      ed.selectedAnn = -1;
      ed.previewDirty = true;
      renderTimeline();
      updateZoomPanel();
      updateClipPanel();
      updateBlurPanel();
      updateAnnPanel();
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
  const blurTrack = $('#blur-track');
  if (blurTrack) on(blurTrack, 'pointerdown', beginScrub);
  const annTrack = $('#ann-track');
  if (annTrack) on(annTrack, 'pointerdown', beginScrub);

  on($('#add-zoom'), 'click', () => {
    const p = ed.project;
    pushHistorySnap(currentHistorySnap(), 'Add zoom');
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
    ed.selectedSegment = -1;
    ed.selectedBlur = -1;
    rebakeCamera(true);
    renderTimeline();
    updateZoomPanel();
    updateClipPanel();
    updateBlurPanel();
  });

  const addFreezeBtn = $('#add-freeze');
  if (addFreezeBtn) {
    on(addFreezeBtn, 'click', () => {
      const p = ed.project;
      const t = Math.round(p.video.currentTime * 1000);
      const before = currentHistorySnap();
      const fzIdx = insertFreezeFrameAt(p.segments, t, { durationMs: 3000 });
      if (fzIdx < 0) {
        ed.toast('Move the playhead inside a clip to insert a freeze-frame.', 'error');
        return;
      }
      pushHistorySnap(before, 'Insert freeze-frame');
      syncTrimFromSegments(p);
      ed.selectedSegment = fzIdx;
      ed.selectedZoom = -1;
      ed.selectedBlur = -1;
      ed.selectedAnn = -1;
      ed.previewDirty = true;
      renderTimeline();
      updateZoomPanel();
      updateClipPanel();
      updateBlurPanel();
      updateAnnPanel();
      updateTimeReadout();
      const fzPanel = $('#freeze-edit-panel');
      if (fzPanel && !fzPanel.hidden) fzPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      ed.toast('Inserted 3s Freeze-Frame ("Pause to Explain") — customize duration or add a note.', 'success', 2600);
    });
  }

  const addBlurBtn = $('#add-blur');
  if (addBlurBtn) on(addBlurBtn, 'click', () => addBlurAtPlayhead());

  const addCalloutBtn = $('#add-callout');
  if (addCalloutBtn) on(addCalloutBtn, 'click', () => addAnnotationAtPlayhead());
}

function deleteSelectedSegment() {
  const p = ed.project;
  if (ed.selectedSegment < 0) return;
  const target = p.segments[ed.selectedSegment];
  if (isFreezeSegment(target)) {
    pushHistorySnap(currentHistorySnap(), 'Remove freeze-frame');
    removeFreezeSegment(p.segments, ed.selectedSegment);
    ed.selectedSegment = -1;
    ed.previewDirty = true;
    syncTrimFromSegments(p);
    renderTimeline();
    updateClipPanel();
    updateChaptersPreview();
    updateTimeReadout();
    ed.toast('Freeze-frame removed.', 'info', 1800);
    return;
  }
  const normalCount = p.segments.filter((s) => !isFreezeSegment(s)).length;
  if (normalCount <= 1) {
    ed.toast('Cannot delete the last remaining segment.', 'error');
    return;
  }
  pushHistorySnap(currentHistorySnap(), 'Delete clip');
  p.segments.splice(ed.selectedSegment, 1);
  ed.selectedSegment = -1;
  syncTrimFromSegments(p);
  renderTimeline();
  updateClipPanel();
  updateTimeReadout();
}

function deleteSelectedBlur() {
  const p = ed.project;
  if (ed.selectedBlur < 0 || !p.redactions[ed.selectedBlur]) return;
  pushHistorySnap(currentHistorySnap(), 'Delete blur');
  p.redactions.splice(ed.selectedBlur, 1);
  ed.selectedBlur = -1;
  ed.previewDirty = true;
  renderTimeline();
  updateBlurPanel();
}

function addBlurAtPlayhead() {
  const p = ed.project;
  pushHistorySnap(currentHistorySnap(), 'Add blur box');
  const t = p.video.currentTime * 1000;
  const half = Math.min(2000, p.durationMs / 4);
  const b = createRedaction(
    Math.max(0, t - half),
    Math.min(p.durationMs, t + half),
    { x: 0.36, y: 0.42, w: 0.28, h: 0.12, style: 'blur', strength: 65 }
  );
  if (!Array.isArray(p.redactions)) p.redactions = [];
  p.redactions.push(b);
  p.redactions.sort((a, c) => a.tStart - c.tStart);
  ed.selectedBlur = p.redactions.indexOf(b);
  ed.selectedZoom = -1;
  ed.selectedSegment = -1;
  ed.previewDirty = true;
  renderTimeline();
  updateZoomPanel();
  updateClipPanel();
  updateBlurPanel();
  updateAnnPanel();
  const bPanel = $('#blur-edit-panel');
  if (bPanel && !bPanel.hidden) bPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  ed.toast('Blur box added — drag or resize it on the preview.', 'info', 2200);
}

function deleteSelectedAnnotation() {
  const p = ed.project;
  if (ed.selectedAnn < 0 || !p.annotations || !p.annotations[ed.selectedAnn]) return;
  pushHistorySnap(currentHistorySnap(), 'Delete callout');
  p.annotations.splice(ed.selectedAnn, 1);
  ed.selectedAnn = -1;
  ed.previewDirty = true;
  renderTimeline();
  updateAnnPanel();
  updateChaptersPreview();
}

function addAnnotationAtPlayhead() {
  const p = ed.project;
  pushHistorySnap(currentHistorySnap(), 'Add callout');
  const t = p.video.currentTime * 1000;
  const half = Math.min(1800, p.durationMs / 4);
  if (!Array.isArray(p.annotations)) p.annotations = [];
  const ann = createAnnotation(
    Math.max(0, t - half * 0.4),
    Math.min(p.durationMs, t + half * 1.1),
    {
      kind: 'arrow',
      x: 0.34,
      y: 0.28,
      tx: 0.52,
      ty: 0.46,
      text: 'Highlight this step',
      color: '#0a84ff',
    }
  );
  p.annotations.push(ann);
  p.annotations.sort((a, b) => a.tStart - b.tStart);
  ed.selectedAnn = p.annotations.indexOf(ann);
  ed.selectedBlur = -1;
  ed.selectedZoom = -1;
  ed.selectedSegment = -1;
  ed.previewDirty = true;
  renderTimeline();
  updateZoomPanel();
  updateClipPanel();
  updateBlurPanel();
  updateAnnPanel();
  updateChaptersPreview();
  const aPanel = $('#ann-edit-panel');
  if (aPanel && !aPanel.hidden) aPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  ed.toast('Callout added — drag the pill or arrow tip directly on the preview.', 'info', 2400);
}

// --------------------------- Selected-zoom panel ---------------------------
function bindZoomPanel() {
  const slider = $('#ctl-zoom-level');
  on(slider, 'input', () => {
    if (ed.selectedZoom < 0) return;
    pushHistorySnap(currentHistorySnap(), 'Change zoom level', { coalesceKey: 'zoom-level' });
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
    pushHistorySnap(currentHistorySnap(), 'Delete zoom');
    ed.project.zooms.splice(ed.selectedZoom, 1);
    ed.selectedZoom = -1;
    rebakeCamera(true);
    renderTimeline();
    updateZoomPanel();
  });

  // Preview canvas pointer priority:
  //   1) Selected callout annotation drag (pill or arrow tip)
  //   2) Selected privacy blur box drag / corner resize
  //   3) Webcam bubble drag
  //   4) Selected zoom focus point click
  on(ed.canvas, 'pointerdown', (e) => {
    if (tryBeginAnnDrag(e)) return;
    if (tryBeginBlurDrag(e)) return;
    if (tryBeginCamDrag(e)) return;
    if (ed.selectedZoom < 0) return;
    pushHistorySnap(currentHistorySnap(), 'Set zoom focus');
    const z = ed.project.zooms[ed.selectedZoom];
    const rect = ed.canvas.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * ed.canvas.width;
    const py = ((e.clientY - rect.top) / rect.height) * ed.canvas.height;
    const s = { ...ed.project.settings, outputW: ed.canvas.width, outputH: ed.canvas.height };
    const r = videoContentRect(ed.project, s);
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

    // Undo / Redo: Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y (Cmd on macOS)
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'z') {
        e.preventDefault();
        if (e.shiftKey) performRedo();
        else performUndo();
        return;
      }
      if (k === 'y') {
        e.preventDefault();
        performRedo();
        return;
      }
    }

    if (e.code === 'Space') {
      e.preventDefault();
      togglePlay();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (ed.selectedAnn >= 0) {
        deleteSelectedAnnotation();
      } else if (ed.selectedBlur >= 0) {
        deleteSelectedBlur();
      } else if (ed.selectedZoom >= 0) {
        pushHistorySnap(currentHistorySnap(), 'Delete zoom');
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
    } else if (e.key === 'f' || e.key === 'F') {
      const fzBtn = $('#add-freeze');
      if (fzBtn) fzBtn.click();
    } else if (e.key === 'a' || e.key === 'A') {
      const annBtn = $('#add-callout');
      if (annBtn) annBtn.click();
    }
  };
  on(document, 'keydown', handler);
}

// --------------------------- Undo / Redo History ---------------------------
function currentHistorySnap() {
  return snapshotProject(ed.project, {
    selectedZoomIdx: ed.selectedZoom,
    selectedSegIdx: ed.selectedSegment,
    selectedBlurIdx: ed.selectedBlur,
    selectedAnnIdx: ed.selectedAnn,
  });
}

function pushHistorySnap(beforeSnap, label, opts) {
  if (!ed || !ed.history) return;
  ed.history.push(beforeSnap, label, opts);
  updateHistoryButtons();
}

function updateHistoryButtons() {
  if (!ed) return;
  const u = $('#btn-undo');
  const r = $('#btn-redo');
  if (u) u.disabled = !ed.history.canUndo();
  if (r) r.disabled = !ed.history.canRedo();
}

function restoreFromHistory(result, prefix) {
  if (!result || !ed) return;
  applySnapshot(ed.project, result.snap);
  ed.selectedZoom = Math.min(result.snap.selectedZoomIdx ?? -1, ed.project.zooms.length - 1);
  ed.selectedSegment = Math.min(result.snap.selectedSegIdx ?? -1, ed.project.segments.length - 1);
  ed.selectedBlur = Math.min(result.snap.selectedBlurIdx ?? -1, (ed.project.redactions || []).length - 1);
  ed.selectedAnn = Math.min(result.snap.selectedAnnIdx ?? -1, (ed.project.annotations || []).length - 1);
  syncWatermarkImageElement();
  syncTrimFromSegments(ed.project);
  for (const fn of ed.syncFns) fn();
  buildBackgroundGrid();
  refreshSwatchSelection();
  paintGradientPreview();
  rebakeCamera(true);
  renderTimeline();
  updateZoomPanel();
  updateClipPanel();
  updateBlurPanel();
  updateAnnPanel();
  updateChaptersPreview();
  updateTimeReadout();
  if (ed.project && ed.project.video) {
    ed.project.video.muted = !!ed.project.settings.micMute;
  }
  if (ed.audioEngine) ed.audioEngine.syncSettings();
  updateWaveformStatus();
  updateHistoryButtons();
  ed.previewDirty = true;
  ed.toast(`${prefix}: ${result.label}`, 'info', 1600);
}

function performUndo() {
  if (!ed || !ed.history.canUndo()) return;
  restoreFromHistory(ed.history.undo(currentHistorySnap()), 'Undid');
}

function performRedo() {
  if (!ed || !ed.history.canRedo()) return;
  restoreFromHistory(ed.history.redo(currentHistorySnap()), 'Redid');
}

function bindHistory() {
  const u = $('#btn-undo');
  const r = $('#btn-redo');
  if (u) on(u, 'click', performUndo);
  if (r) on(r, 'click', performRedo);
}

// ------------------------- Selected-clip (speed ramp) ----------------------
function bindClipPanel() {
  const chips = $('#clip-speed-chips');
  if (chips) {
    on(chips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip || ed.selectedSegment < 0) return;
      const spd = Number(chip.dataset.segspeed) || 1;
      pushHistorySnap(currentHistorySnap(), `Set clip speed ${spd}×`);
      setSegmentSpeed(ed.project.segments, ed.selectedSegment, spd);
      renderTimeline();
      updateClipPanel();
      updateTimeReadout();
      ed.toast(`Clip ${ed.selectedSegment + 1} export speed set to ${spd}×.`, 'info', 1800);
    });
  }

  const clipMute = $('#ctl-clip-mute');
  if (clipMute) {
    on(clipMute, 'change', () => {
      if (ed.selectedSegment < 0) return;
      const seg = ed.project.segments[ed.selectedSegment];
      if (!seg) return;
      pushHistorySnap(currentHistorySnap(), 'Toggle clip mute');
      if (clipMute.checked) seg.muteAudio = true;
      else delete seg.muteAudio;
      renderTimeline();
      updateClipPanel();
    });
  }

  const muteFast = $('#ctl-mute-fast');
  if (muteFast) {
    bindToggle('#ctl-mute-fast', 'muteFastSegments');
  }

  const delBtn = $('#clip-delete');
  if (delBtn) on(delBtn, 'click', deleteSelectedSegment);
}

function updateClipPanel() {
  const panel = $('#clip-edit-panel');
  const freezePanel = $('#freeze-edit-panel');
  const seg = ed.selectedSegment >= 0 && ed.project.segments[ed.selectedSegment];
  const isFz = isFreezeSegment(seg);
  if (panel) panel.hidden = !seg || isFz;
  if (freezePanel) freezePanel.hidden = !isFz;
  if (isFz) {
    updateFreezePanel(seg);
    return;
  }
  if (!seg || !panel) return;
  const title = $('#clip-panel-title');
  if (title) {
    let ord = 0;
    for (let k = 0; k <= ed.selectedSegment; k++) {
      if (!isFreezeSegment(ed.project.segments[k])) ord++;
    }
    title.textContent = `Clip ${ord}`;
  }
  const spd = segmentSpeed(seg);
  const chips = $('#clip-speed-chips');
  if (chips) {
    for (const c of chips.querySelectorAll('.chip')) {
      c.classList.toggle('active', Math.abs(Number(c.dataset.segspeed) - spd) < 0.01);
    }
  }
  const clipMute = $('#ctl-clip-mute');
  if (clipMute) clipMute.checked = !!seg.muteAudio;
}

// ------------------------ Selected Freeze-Frame panel ----------------------
function bindFreezePanel() {
  const chips = $('#freeze-dur-chips');
  if (chips) {
    on(chips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip || ed.selectedSegment < 0) return;
      const ms = Number(chip.dataset.fdur) || 3000;
      pushHistorySnap(currentHistorySnap(), `Set freeze ${(ms / 1000).toFixed(1)}s`);
      updateFreezeSegment(ed.project.segments, ed.selectedSegment, { durationMs: ms });
      renderTimeline();
      updateClipPanel();
      updateTimeReadout();
      ed.previewDirty = true;
    });
  }

  const durSlider = $('#ctl-freeze-dur');
  if (durSlider) {
    on(durSlider, 'input', () => {
      if (ed.selectedSegment < 0) return;
      const sec = parseFloat(durSlider.value) || 3;
      pushHistorySnap(currentHistorySnap(), 'Adjust freeze duration', { coalesceKey: 'freeze-dur' });
      updateFreezeSegment(ed.project.segments, ed.selectedSegment, { durationMs: Math.round(sec * 1000) });
      $('#val-freeze-dur').textContent = `${sec.toFixed(1)}s`;
      setSliderFill(durSlider);
      renderTimeline();
      updateFreezePanel(ed.project.segments[ed.selectedSegment]);
      updateTimeReadout();
      ed.previewDirty = true;
    });
  }

  const labelInput = $('#ctl-freeze-label');
  if (labelInput) {
    on(labelInput, 'input', () => {
      if (ed.selectedSegment < 0) return;
      pushHistorySnap(currentHistorySnap(), 'Edit freeze callout', { coalesceKey: 'freeze-label' });
      updateFreezeSegment(ed.project.segments, ed.selectedSegment, { label: labelInput.value });
      renderTimeline();
      updateChaptersPreview();
      ed.previewDirty = true;
    });
    on(labelInput, 'keydown', (e) => e.stopPropagation());
  }

  const delBtn = $('#freeze-delete');
  if (delBtn) on(delBtn, 'click', deleteSelectedSegment);
}

function updateFreezePanel(seg) {
  if (!isFreezeSegment(seg)) return;
  const durMs = segmentEditDurationMs(seg);
  const chips = $('#freeze-dur-chips');
  if (chips) {
    for (const c of chips.querySelectorAll('.chip')) {
      c.classList.toggle('active', Math.abs(Number(c.dataset.fdur) - durMs) < 50);
    }
  }
  const durSlider = $('#ctl-freeze-dur');
  if (durSlider) {
    const sec = durMs / 1000;
    durSlider.value = String(sec);
    $('#val-freeze-dur').textContent = `${sec.toFixed(1)}s`;
    setSliderFill(durSlider);
  }
  const labelInput = $('#ctl-freeze-label');
  if (labelInput && document.activeElement !== labelInput) {
    labelInput.value = seg.label || '';
  }
}

// ---------------------- Selected privacy blur panel ------------------------
function bindBlurPanel() {
  const tabs = $('#blur-style-tabs');
  if (tabs) {
    on(tabs, 'click', (e) => {
      const btn = e.target.closest('.seg-tab');
      if (!btn || ed.selectedBlur < 0) return;
      const b = ed.project.redactions[ed.selectedBlur];
      if (!b) return;
      pushHistorySnap(currentHistorySnap(), 'Change blur style');
      b.style = btn.dataset.bstyle === 'pixelate' ? 'pixelate' : 'blur';
      ed.previewDirty = true;
      renderTimeline();
      updateBlurPanel();
    });
  }

  const strength = $('#ctl-blur-strength');
  if (strength) {
    on(strength, 'input', () => {
      if (ed.selectedBlur < 0) return;
      const b = ed.project.redactions[ed.selectedBlur];
      if (!b) return;
      pushHistorySnap(currentHistorySnap(), 'Adjust blur strength', { coalesceKey: 'blur-strength' });
      b.strength = Math.round(parseFloat(strength.value)) || 65;
      $('#val-blur-strength').textContent = String(b.strength);
      setSliderFill(strength);
      ed.previewDirty = true;
    });
  }

  const fullBtn = $('#blur-full-clip');
  if (fullBtn) {
    on(fullBtn, 'click', () => {
      if (ed.selectedBlur < 0) return;
      const b = ed.project.redactions[ed.selectedBlur];
      if (!b) return;
      pushHistorySnap(currentHistorySnap(), 'Span blur full recording');
      b.tStart = 0;
      b.tEnd = ed.project.durationMs;
      ed.previewDirty = true;
      renderTimeline();
      ed.toast('Blur box extended across full recording.', 'info', 1800);
    });
  }

  const delBtn = $('#blur-delete');
  if (delBtn) on(delBtn, 'click', deleteSelectedBlur);
}

function updateBlurPanel() {
  const panel = $('#blur-edit-panel');
  if (!panel) return;
  const b = ed.selectedBlur >= 0 && ed.project.redactions && ed.project.redactions[ed.selectedBlur];
  panel.hidden = !b;
  ed.canvas.classList.toggle('blur-editing', !!b);
  if (!b) return;
  const tabs = $('#blur-style-tabs');
  if (tabs) {
    for (const t of tabs.querySelectorAll('.seg-tab')) {
      t.classList.toggle('active', t.dataset.bstyle === b.style);
    }
  }
  const strength = $('#ctl-blur-strength');
  if (strength) {
    strength.value = String(b.strength || 65);
    $('#val-blur-strength').textContent = String(b.strength || 65);
    setSliderFill(strength);
  }
}

function blurRectInCanvas(b, project, settings) {
  const r = videoContentRect(project, settings);
  return {
    x: r.x + b.x * r.w,
    y: r.y + b.y * r.h,
    w: b.w * r.w,
    h: b.h * r.h,
    card: r,
  };
}

/** Preview-only interactive handles for the selected privacy blur box. */
function drawSelectedBlurOverlay(ctx, project, timeMs, settings) {
  if (!ed || ed.selectedBlur < 0) return;
  const b = project.redactions && project.redactions[ed.selectedBlur];
  if (!b || timeMs < b.tStart || timeMs > b.tEnd) return;
  const box = blurRectInCanvas(b, project, settings);
  const zoom = cameraFor(project, timeMs, settings);

  ctx.save();
  if (zoom.level > 1.001) {
    const tx = Math.round(box.card.x + zoom.cx * box.card.w);
    const ty = Math.round(box.card.y + zoom.cy * box.card.h);
    ctx.translate(tx, ty);
    ctx.scale(zoom.level, zoom.level);
    ctx.translate(-tx, -ty);
  }
  const lw = Math.max(1.5, (2 / Math.max(1, zoom.level)));
  ctx.strokeStyle = '#0a84ff';
  ctx.lineWidth = lw;
  ctx.setLineDash([6 / zoom.level, 4 / zoom.level]);
  ctx.strokeRect(box.x, box.y, box.w, box.h);
  ctx.setLineDash([]);

  const hs = Math.max(6, 9 / zoom.level);
  const corners = [
    [box.x, box.y],
    [box.x + box.w, box.y],
    [box.x, box.y + box.h],
    [box.x + box.w, box.y + box.h],
  ];
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#0a84ff';
  ctx.lineWidth = lw;
  for (const [cx, cy] of corners) {
    ctx.fillRect(cx - hs / 2, cy - hs / 2, hs, hs);
    ctx.strokeRect(cx - hs / 2, cy - hs / 2, hs, hs);
  }
  ctx.restore();
}

/** Interactive preview drag / corner resize for the selected blur box. */
function tryBeginBlurDrag(downEvt) {
  if (!ed || ed.selectedBlur < 0) return false;
  const p = ed.project;
  const b = p.redactions && p.redactions[ed.selectedBlur];
  const t = p.video.currentTime * 1000;
  if (!b || t < b.tStart || t > b.tEnd) return false;

  const rect = ed.canvas.getBoundingClientRect();
  const s = { ...p.settings, outputW: ed.canvas.width, outputH: ed.canvas.height };
  const zoom = cameraFor(p, t, s);
  const card = videoContentRect(p, s);

  const clientToCardNorm = (clientX, clientY) => {
    let px = ((clientX - rect.left) / Math.max(1, rect.width)) * ed.canvas.width;
    let py = ((clientY - rect.top) / Math.max(1, rect.height)) * ed.canvas.height;
    if (zoom.level > 1.001) {
      const tx = Math.round(card.x + zoom.cx * card.w);
      const ty = Math.round(card.y + zoom.cy * card.h);
      px = tx + (px - tx) / zoom.level;
      py = ty + (py - ty) / zoom.level;
    }
    return {
      nx: (px - card.x) / Math.max(1, card.w),
      ny: (py - card.y) / Math.max(1, card.h),
    };
  };

  const start = clientToCardNorm(downEvt.clientX, downEvt.clientY);
  const tolX = 16 / Math.max(1, card.w);
  const tolY = 16 / Math.max(1, card.h);

  let mode = null;
  if (Math.hypot(start.nx - b.x, start.ny - b.y) <= Math.max(tolX, tolY)) mode = 'tl';
  else if (Math.hypot(start.nx - (b.x + b.w), start.ny - b.y) <= Math.max(tolX, tolY)) mode = 'tr';
  else if (Math.hypot(start.nx - b.x, start.ny - (b.y + b.h)) <= Math.max(tolX, tolY)) mode = 'bl';
  else if (Math.hypot(start.nx - (b.x + b.w), start.ny - (b.y + b.h)) <= Math.max(tolX, tolY)) mode = 'br';
  else if (start.nx >= b.x && start.nx <= b.x + b.w && start.ny >= b.y && start.ny <= b.y + b.h) mode = 'move';

  if (!mode) return false;

  downEvt.preventDefault();
  const beforeSnap = currentHistorySnap();
  const orig = { x: b.x, y: b.y, w: b.w, h: b.h };
  let moved = false;

  const onMove = (ev) => {
    const cur = clientToCardNorm(ev.clientX, ev.clientY);
    const dx = cur.nx - start.nx;
    const dy = cur.ny - start.ny;
    if (Math.abs(dx) > 0.002 || Math.abs(dy) > 0.002) moved = true;
    let next = { ...orig };
    if (mode === 'move') {
      next.x = orig.x + dx;
      next.y = orig.y + dy;
    } else {
      if (mode.includes('l')) {
        const right = orig.x + orig.w;
        next.x = Math.min(right - 0.03, Math.max(0, orig.x + dx));
        next.w = right - next.x;
      } else {
        next.w = Math.max(0.03, Math.min(1 - orig.x, orig.w + dx));
      }
      if (mode.includes('t')) {
        const bottom = orig.y + orig.h;
        next.y = Math.min(bottom - 0.03, Math.max(0, orig.y + dy));
        next.h = bottom - next.y;
      } else {
        next.h = Math.max(0.03, Math.min(1 - orig.y, orig.h + dy));
      }
    }
    Object.assign(b, clampRedactionRect(next));
    ed.previewDirty = true;
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    if (moved) pushHistorySnap(beforeSnap, 'Move/resize blur box');
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  return true;
}

// -------------------- Selected Callout Annotation panel --------------------
function bindAnnPanel() {
  const kindTabs = $('#ann-kind-tabs');
  if (kindTabs) {
    on(kindTabs, 'click', (e) => {
      const btn = e.target.closest('.seg-tab');
      if (!btn || ed.selectedAnn < 0) return;
      const a = ed.project.annotations && ed.project.annotations[ed.selectedAnn];
      if (!a) return;
      pushHistorySnap(currentHistorySnap(), 'Change callout style');
      a.kind = btn.dataset.akind || 'arrow';
      ed.previewDirty = true;
      renderTimeline();
      updateAnnPanel();
    });
  }

  const textInp = $('#ctl-ann-text');
  if (textInp) {
    on(textInp, 'input', () => {
      if (ed.selectedAnn < 0) return;
      const a = ed.project.annotations && ed.project.annotations[ed.selectedAnn];
      if (!a) return;
      pushHistorySnap(currentHistorySnap(), 'Edit callout label', { coalesceKey: 'ann-text' });
      a.text = textInp.value.slice(0, 120);
      ed.previewDirty = true;
      renderTimeline();
      updateChaptersPreview();
    });
    on(textInp, 'keydown', (e) => e.stopPropagation());
  }

  const stepChips = $('#ann-step-chips');
  if (stepChips) {
    on(stepChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip || ed.selectedAnn < 0) return;
      const a = ed.project.annotations && ed.project.annotations[ed.selectedAnn];
      if (!a) return;
      pushHistorySnap(currentHistorySnap(), 'Change step number');
      const n = Number(chip.dataset.astep) || 0;
      if (n > 0) a.stepNum = n;
      else delete a.stepNum;
      ed.previewDirty = true;
      renderTimeline();
      updateAnnPanel();
    });
  }

  const colorChips = $('#ann-color-chips');
  if (colorChips) {
    on(colorChips, 'click', (e) => {
      const sw = e.target.closest('.ann-swatch');
      if (!sw || ed.selectedAnn < 0) return;
      const a = ed.project.annotations && ed.project.annotations[ed.selectedAnn];
      if (!a) return;
      pushHistorySnap(currentHistorySnap(), 'Change callout color');
      a.color = sw.dataset.acolor || '#0a84ff';
      ed.previewDirty = true;
      updateAnnPanel();
    });
  }

  const delBtn = $('#ann-delete');
  if (delBtn) on(delBtn, 'click', deleteSelectedAnnotation);
}

function updateAnnPanel() {
  const panel = $('#ann-edit-panel');
  if (!panel) return;
  const a = ed.selectedAnn >= 0 && ed.project.annotations && ed.project.annotations[ed.selectedAnn];
  panel.hidden = !a;
  ed.canvas.classList.toggle('ann-editing', !!a);
  if (!a) return;

  const tabs = $('#ann-kind-tabs');
  if (tabs) {
    for (const t of tabs.querySelectorAll('.seg-tab')) {
      t.classList.toggle('active', t.dataset.akind === (a.kind || 'arrow'));
    }
  }
  const textInp = $('#ctl-ann-text');
  if (textInp && document.activeElement !== textInp) {
    textInp.value = a.text || '';
  }
  const stepChips = $('#ann-step-chips');
  if (stepChips) {
    const curStep = String(a.stepNum || 0);
    for (const c of stepChips.querySelectorAll('.chip')) {
      c.classList.toggle('active', c.dataset.astep === curStep);
    }
  }
  const colorChips = $('#ann-color-chips');
  if (colorChips) {
    const curCol = (a.color || '#0a84ff').toLowerCase();
    for (const sw of colorChips.querySelectorAll('.ann-swatch')) {
      sw.classList.toggle('active', (sw.dataset.acolor || '').toLowerCase() === curCol);
    }
  }
}

/** Preview-only interactive drag handles for the selected callout annotation. */
function drawSelectedAnnOverlay(ctx, project, timeMs, settings) {
  if (!ed || ed.selectedAnn < 0) return;
  const a = project.annotations && project.annotations[ed.selectedAnn];
  if (!a || timeMs < a.tStart || timeMs > a.tEnd) return;

  const card = videoContentRect(project, settings);
  const zoom = cameraFor(project, timeMs, settings);
  const bx = card.x + a.x * card.w;
  const by = card.y + a.y * card.h;
  const tx = card.x + a.tx * card.w;
  const ty = card.y + a.ty * card.h;

  ctx.save();
  if (zoom.level > 1.001) {
    const zx = Math.round(card.x + zoom.cx * card.w);
    const zy = Math.round(card.y + zoom.cy * card.h);
    ctx.translate(zx, zy);
    ctx.scale(zoom.level, zoom.level);
    ctx.translate(-zx, -zy);
  }
  const r = Math.max(6, 8 / Math.max(1, zoom.level));
  const drawKnob = (cx, cy, stroke) => {
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = Math.max(1.5, 2.2 / Math.max(1, zoom.level));
    ctx.strokeStyle = stroke;
    ctx.stroke();
  };
  if (a.kind === 'arrow') {
    drawKnob(bx, by, '#0a84ff');
    drawKnob(tx, ty, a.color || '#bf5af2');
  } else if (a.kind === 'spotlight') {
    drawKnob(tx, ty, a.color || '#0a84ff');
  } else {
    drawKnob(bx, by, '#0a84ff');
  }
  ctx.restore();
}

/** Interactive preview drag for the selected callout badge OR arrow target tip. */
function tryBeginAnnDrag(downEvt) {
  if (!ed || ed.selectedAnn < 0) return false;
  const p = ed.project;
  const a = p.annotations && p.annotations[ed.selectedAnn];
  const t = p.video.currentTime * 1000;
  if (!a || t < a.tStart || t > a.tEnd) return false;

  const rect = ed.canvas.getBoundingClientRect();
  const s = { ...p.settings, outputW: ed.canvas.width, outputH: ed.canvas.height };
  const zoom = cameraFor(p, t, s);
  const card = videoContentRect(p, s);

  const clientToCardNorm = (clientX, clientY) => {
    let px = ((clientX - rect.left) / Math.max(1, rect.width)) * ed.canvas.width;
    let py = ((clientY - rect.top) / Math.max(1, rect.height)) * ed.canvas.height;
    if (zoom.level > 1.001) {
      const zx = Math.round(card.x + zoom.cx * card.w);
      const zy = Math.round(card.y + zoom.cy * card.h);
      px = zx + (px - zx) / zoom.level;
      py = zy + (py - zy) / zoom.level;
    }
    return {
      nx: (px - card.x) / Math.max(1, card.w),
      ny: (py - card.y) / Math.max(1, card.h),
    };
  };

  const start = clientToCardNorm(downEvt.clientX, downEvt.clientY);
  const tol = 36 / Math.max(1, Math.min(card.w, card.h));
  const dBadge = Math.hypot(start.nx - a.x, start.ny - a.y);
  const dTip = Math.hypot(start.nx - a.tx, start.ny - a.ty);

  let mode = null;
  if (a.kind === 'arrow') {
    if (dTip <= tol && dTip <= dBadge) mode = 'tip';
    else if (dBadge <= tol * 1.6) mode = 'badge';
  } else if (a.kind === 'spotlight') {
    if (dTip <= Math.max(tol * 1.4, (a.radius || 0.055) + 0.03)) mode = 'tip';
  } else {
    if (dBadge <= tol * 1.8) mode = 'badge';
  }
  if (!mode) return false;

  downEvt.preventDefault();
  const beforeSnap = currentHistorySnap();
  const orig = { x: a.x, y: a.y, tx: a.tx, ty: a.ty };
  let moved = false;

  const onMove = (ev) => {
    const cur = clientToCardNorm(ev.clientX, ev.clientY);
    const dx = cur.nx - start.nx;
    const dy = cur.ny - start.ny;
    if (Math.abs(dx) > 0.002 || Math.abs(dy) > 0.002) moved = true;
    if (mode === 'tip') {
      a.tx = clamp01(orig.tx + dx);
      a.ty = clamp01(orig.ty + dy);
    } else {
      a.x = clamp01(orig.x + dx);
      a.y = clamp01(orig.y + dy);
    }
    ed.previewDirty = true;
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    if (moved) pushHistorySnap(beforeSnap, 'Reposition callout');
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  return true;
}

// --------------------- Keystroke & Blur Overlays panel ---------------------
function bindOverlaysPanel() {
  bindToggle('#ctl-keystroke-enabled', 'keystrokeEnabled');
  bindSlider('#ctl-keystroke-scale', '#val-keystroke-scale', 'keystrokeScale', {
    format: (v) => `${Number(v).toFixed(2)}×`,
  });

  const modeChips = $('#keystroke-mode-chips');
  if (modeChips) {
    const syncMode = () => {
      const m = ed.project.settings.keystrokeMode || 'shortcuts';
      for (const c of modeChips.querySelectorAll('.chip')) {
        c.classList.toggle('active', c.dataset.kmode === m);
      }
    };
    syncMode();
    ed.syncFns.push(syncMode);
    on(modeChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pushHistorySnap(currentHistorySnap(), 'Change keystroke filter');
      ed.project.settings.keystrokeMode = chip.dataset.kmode === 'all' ? 'all' : 'shortcuts';
      syncMode();
      ed.previewDirty = true;
    });
  }

  const posChips = $('#keystroke-pos-chips');
  if (posChips) {
    const syncPos = () => {
      const pos = ed.project.settings.keystrokePos || 'bc';
      for (const c of posChips.querySelectorAll('.chip')) {
        c.classList.toggle('active', c.dataset.kpos === pos);
      }
    };
    syncPos();
    ed.syncFns.push(syncPos);
    on(posChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pushHistorySnap(currentHistorySnap(), 'Move keystroke HUD');
      ed.project.settings.keystrokePos = chip.dataset.kpos || 'bc';
      syncPos();
      ed.previewDirty = true;
    });
  }

  const input = $('#ctl-keystroke-input');
  const addBtn = $('#btn-add-keystroke');
  const addKeystroke = () => {
    if (!input) return;
    const raw = input.value.trim();
    if (!raw) {
      input.focus();
      return;
    }
    pushHistorySnap(currentHistorySnap(), `Add shortcut "${raw}"`);
    const t = Math.round(ed.project.video.currentTime * 1000);
    if (!Array.isArray(ed.project.keys)) ed.project.keys = [];
    ed.project.keys.push({ t, label: raw, manual: true });
    ed.project.keys.sort((a, b) => a.t - b.t);
    if (!ed.project.settings.keystrokeEnabled) {
      ed.project.settings.keystrokeEnabled = true;
      const tog = $('#ctl-keystroke-enabled');
      if (tog) tog.checked = true;
    }
    input.value = '';
    ed.previewDirty = true;
    ed.toast(`Added shortcut "${raw}" at ${fmtTimecode(sourceToEditMs(ed.project.segments, t))}.`, 'success', 2000);
  };
  if (addBtn) on(addBtn, 'click', addKeystroke);
  if (input) {
    on(input, 'keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addKeystroke();
      }
      e.stopPropagation();
    });
  }

  const panelAddBlur = $('#btn-panel-add-blur');
  if (panelAddBlur) on(panelAddBlur, 'click', () => addBlurAtPlayhead());
}

// ------------------------- Real Audio Waveform Decode ----------------------
async function decodeProjectWaveform(project, session) {
  const statusEl = $('#waveform-status');
  const blob =
    (project.hasAudio && project.videoBlob)
      ? project.videoBlob
      : (project.systemAudio && project.systemAudio.blob ? project.systemAudio.blob : null);
  if (!blob) {
    if (statusEl) statusEl.textContent = 'No audio track in this recording.';
    renderTimeline();
    return;
  }
  if (project.waveform && project.waveform.rmsFrames && project.waveform.rmsFrames.length > 0) {
    updateWaveformStatus();
    renderTimeline();
    return;
  }
  if (ed !== session) return;
  ed.waveformDecoding = true;
  if (statusEl) statusEl.textContent = 'Analyzing audio waveform…';

  let decodeCtx = null;
  try {
    const Ctor = typeof AudioContext !== 'undefined' ? AudioContext : webkitAudioContext;
    if (!Ctor) throw new Error('Web Audio unavailable');
    decodeCtx = new Ctor();
    const arrBuf = await blob.arrayBuffer();
    const audioBuf = await decodeCtx.decodeAudioData(arrBuf.slice(0));
    const mono = mixToMono(audioBuf);
    const env = computeWaveformEnvelope(mono, audioBuf.sampleRate, {
      buckets: 1400,
      frameMs: 20,
    });
    if (ed !== session) return;
    project.waveform = env;
    renderTimeline();
    updateWaveformStatus();
  } catch (err) {
    console.warn('Audio waveform decode skipped:', err);
    if (ed === session && statusEl) {
      statusEl.textContent = 'Audio waveform unavailable for this source.';
    }
  } finally {
    if (ed === session) ed.waveformDecoding = false;
    if (decodeCtx) {
      try { await decodeCtx.close(); } catch (_) { /* ignore */ }
    }
  }
}

function updateWaveformStatus() {
  if (!ed) return;
  const statusEl = $('#waveform-status');
  if (!statusEl) return;
  const p = ed.project;
  const wf = p.waveform;
  if (!wf || !wf.rmsFrames || wf.rmsFrames.length === 0) {
    statusEl.textContent = p.hasAudio || (p.systemAudio && p.systemAudio.blob)
      ? 'Waveform ready once audio finishes analyzing.'
      : 'No audio track in this recording.';
    return;
  }
  const s = p.settings;
  const det = detectSilencesFromRms(wf.rmsFrames, wf.frameMs, {
    thresholdDb: Number(s.silenceThresholdDb ?? -36),
    minSilenceMs: Math.round((Number(s.silenceMinMs ?? 650))),
    paddingMs: 120,
    durationMs: p.durationMs,
  });
  if (det.silences.length === 0) {
    statusEl.textContent = 'Waveform analyzed — no long silences detected at current settings.';
  } else {
    statusEl.textContent =
      `Detected ${det.silences.length} pause${det.silences.length === 1 ? '' : 's'} `
      + `(${(det.totalSilenceMs / 1000).toFixed(1)}s removable).`;
  }
}

// --------------------------- Audio Studio panel ----------------------------
function bindAudioPanel() {
  const syncAudio = () => {
    if (ed && ed.audioEngine) ed.audioEngine.syncSettings();
  };

  // Voice Mastering ("Enhance Voice")
  bindToggle('#ctl-voice-enhance', 'voiceEnhance', {
    onChange: (onVal) => {
      syncAudio();
      ed.toast(
        onVal
          ? 'Enhance Voice enabled — studio noise cut, vocal compression & −14 LUFS.'
          : 'Enhance Voice disabled (raw microphone).',
        'info',
        2000
      );
    },
  });

  const voiceChips = $('#voice-preset-chips');
  if (voiceChips) {
    const syncVoicePreset = () => {
      const vp = ed.project.settings.voiceEnhancePreset || 'broadcast';
      for (const c of voiceChips.querySelectorAll('.chip')) {
        c.classList.toggle('active', c.dataset.vpreset === vp);
      }
    };
    syncVoicePreset();
    ed.syncFns.push(syncVoicePreset);
    on(voiceChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pushHistorySnap(currentHistorySnap(), 'Change voice profile');
      ed.project.settings.voiceEnhancePreset = chip.dataset.vpreset || 'broadcast';
      if (!ed.project.settings.voiceEnhance) {
        ed.project.settings.voiceEnhance = true;
        const tog = $('#ctl-voice-enhance');
        if (tog) tog.checked = true;
      }
      syncVoicePreset();
      syncAudio();
    });
  }

  // Dual-Track Mixer (Mic + System Audio + Auto-Ducking)
  bindSlider('#ctl-mic-vol', '#val-mic-vol', 'micVolume', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
    onChange: syncAudio,
  });
  bindToggle('#ctl-mic-mute', 'micMute', {
    onChange: (muted) => {
      if (ed && ed.project && ed.project.video) ed.project.video.muted = !!muted;
      syncAudio();
      renderTimeline();
    },
  });

  bindSlider('#ctl-sys-vol', '#val-sys-vol', 'sysAudioVolume', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
    onChange: syncAudio,
  });
  bindToggle('#ctl-sys-mute', 'sysAudioMute', {
    onChange: syncAudio,
  });

  const sysStatus = $('#sys-audio-status');
  const syncSysStatus = () => {
    if (!sysStatus) return;
    const hasSys = !!(ed.project.systemAudio && ed.project.systemAudio.blob);
    sysStatus.textContent = hasSys
      ? 'System audio track captured — mix & auto-duck independently.'
      : 'No system audio captured in this take. Enable "Sys audio" on the recorder toolbar next time.';
  };
  syncSysStatus();
  ed.syncFns.push(syncSysStatus);

  bindToggle('#ctl-auto-duck', 'autoDuck', { onChange: syncAudio });
  bindSlider('#ctl-duck-amount', '#val-duck-amount', 'autoDuckAmount', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
    onChange: syncAudio,
  });

  // Background Music Track
  const musicRow = $('#music-track-row');
  const musicName = $('#music-track-name');
  const syncMusicRow = () => {
    const m = ed.project.music;
    if (musicRow) musicRow.hidden = !(m && m.blob);
    if (musicName) musicName.textContent = (m && m.name) || 'No track';
  };
  syncMusicRow();
  ed.syncFns.push(syncMusicRow);

  const pickMusicBtn = $('#btn-pick-music');
  if (pickMusicBtn) {
    on(pickMusicBtn, 'click', async () => {
      if (!(window.motion && window.motion.pickMusicFile)) {
        ed.toast('Music picker unavailable in this environment.', 'error');
        return;
      }
      pickMusicBtn.disabled = true;
      try {
        const res = await window.motion.pickMusicFile();
        if (!res || res.canceled) return;
        if (!res.ok || !res.data) {
          ed.toast(`Could not load music: ${(res && res.reason) || 'unknown error'}`, 'error');
          return;
        }
        // Clean up any previous music track
        if (ed.project.music && ed.project.music.audio) {
          try { ed.project.music.audio.pause(); } catch (_) {}
        }
        if (ed.project.music && ed.project.music.url) {
          URL.revokeObjectURL(ed.project.music.url);
        }
        const blob = new Blob([res.data], { type: res.mimeType || 'audio/mpeg' });
        const url = URL.createObjectURL(blob);
        const audio = document.createElement('audio');
        audio.preload = 'auto';
        audio.loop = true;
        audio.src = url;
        ed.project.music = {
          audio,
          url,
          blob,
          name: res.name || 'Background music',
          ext: res.ext || 'mp3',
          mimeType: res.mimeType || 'audio/mpeg',
        };
        if (ed.audioEngine) ed.audioEngine.refreshMusic();
        syncMusicRow();
        ed.toast(`Loaded background music: ${ed.project.music.name}`, 'success', 2400);
      } catch (err) {
        ed.toast(`Could not load music: ${err.message || err}`, 'error');
      } finally {
        pickMusicBtn.disabled = false;
      }
    });
  }

  const removeMusicBtn = $('#btn-remove-music');
  if (removeMusicBtn) {
    on(removeMusicBtn, 'click', () => {
      if (ed.project.music) {
        try { if (ed.project.music.audio) ed.project.music.audio.pause(); } catch (_) {}
        if (ed.project.music.url) URL.revokeObjectURL(ed.project.music.url);
        ed.project.music = null;
        if (ed.audioEngine) ed.audioEngine.refreshMusic();
        syncMusicRow();
        ed.toast('Background music removed.', 'info', 1600);
      }
    });
  }

  bindSlider('#ctl-music-vol', '#val-music-vol', 'musicVolume', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
    onChange: syncAudio,
  });
  bindSlider('#ctl-music-fade-in', '#val-music-fade-in', 'musicFadeInSec', {
    format: (v) => `${Number(v).toFixed(1)}s`,
    onChange: syncAudio,
  });
  bindSlider('#ctl-music-fade-out', '#val-music-fade-out', 'musicFadeOutSec', {
    format: (v) => `${Number(v).toFixed(1)}s`,
    onChange: syncAudio,
  });
  bindToggle('#ctl-music-duck', 'musicDuck', { onChange: syncAudio });

  // Tactile UI Click Sounds
  bindToggle('#ctl-click-sfx', 'clickSfxEnabled', { onChange: syncAudio });
  const clickStyleChips = $('#click-style-chips');
  if (clickStyleChips) {
    const syncClickStyle = () => {
      const st = ed.project.settings.clickSfxStyle || 'crisp';
      for (const c of clickStyleChips.querySelectorAll('.chip')) {
        c.classList.toggle('active', c.dataset.cstyle === st);
      }
    };
    syncClickStyle();
    ed.syncFns.push(syncClickStyle);
    on(clickStyleChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pushHistorySnap(currentHistorySnap(), 'Change click sound style');
      const style = chip.dataset.cstyle || 'crisp';
      ed.project.settings.clickSfxStyle = style;
      if (!ed.project.settings.clickSfxEnabled) {
        ed.project.settings.clickSfxEnabled = true;
        const tog = $('#ctl-click-sfx');
        if (tog) tog.checked = true;
      }
      syncClickStyle();
      syncAudio();
      if (ed.audioEngine) ed.audioEngine.testClick(style, ed.project.settings.clickSfxVolume);
    });
  }

  bindSlider('#ctl-click-vol', '#val-click-vol', 'clickSfxVolume', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
    onChange: syncAudio,
  });

  const testClickBtn = $('#btn-test-click');
  if (testClickBtn) {
    on(testClickBtn, 'click', () => {
      if (ed.audioEngine) {
        ed.audioEngine.testClick(
          ed.project.settings.clickSfxStyle || 'crisp',
          ed.project.settings.clickSfxVolume ?? 0.45
        );
      }
    });
  }

  // Silence Removal ("Cut Silences")
  bindSlider('#ctl-silence-thresh', '#val-silence-thresh', 'silenceThresholdDb', {
    format: (v) => `−${Math.abs(Math.round(Number(v)))} dB`,
    onChange: updateWaveformStatus,
  });
  const minPauseInput = $('#ctl-silence-min');
  const minPauseVal = $('#val-silence-min');
  if (minPauseInput && minPauseVal) {
    const syncMinPause = () => {
      const sec = Math.max(0.3, Math.min(2, (Number(ed.project.settings.silenceMinMs ?? 650)) / 1000));
      minPauseInput.value = String(sec);
      minPauseVal.textContent = `${sec.toFixed(2)}s`;
      setSliderFill(minPauseInput);
    };
    syncMinPause();
    ed.syncFns.push(syncMinPause);
    on(minPauseInput, 'input', () => {
      const sec = parseFloat(minPauseInput.value) || 0.65;
      ed.project.settings.silenceMinMs = Math.round(sec * 1000);
      minPauseVal.textContent = `${sec.toFixed(2)}s`;
      setSliderFill(minPauseInput);
      updateWaveformStatus();
    });
  }

  const cutBtn = $('#btn-cut-silences');
  if (cutBtn) {
    on(cutBtn, 'click', () => {
      const p = ed.project;
      const wf = p.waveform;
      if (!wf || !wf.rmsFrames || wf.rmsFrames.length === 0) {
        ed.toast(
          ed.waveformDecoding
            ? 'Still analyzing audio waveform — try again in a moment.'
            : 'No audio waveform available to detect silences.',
          'info',
          2400
        );
        return;
      }
      const thresh = Number(p.settings.silenceThresholdDb ?? -36);
      const minMs = Number(p.settings.silenceMinMs ?? 650);
      const det = detectSilencesFromRms(wf.rmsFrames, wf.frameMs, {
        thresholdDb: thresh,
        minSilenceMs: minMs,
        paddingMs: 120,
        durationMs: p.durationMs,
      });
      if (det.silences.length === 0) {
        ed.toast(`No pauses longer than ${(minMs / 1000).toFixed(2)}s below ${thresh} dB.`, 'info', 2400);
        return;
      }
      const before = currentHistorySnap();
      const res = applyCutSilences(p.segments, det.silences);
      if (res.removedCount === 0 || res.removedMs < 50) {
        ed.toast('No removable silences left inside the active clips.', 'info', 2200);
        return;
      }
      pushHistorySnap(before, 'Cut silences');
      p.segments = res.segments;
      ed.selectedSegment = -1;
      syncTrimFromSegments(p);
      // Keep playhead inside a kept segment.
      const t = p.video.currentTime * 1000;
      if (segmentIndexAt(p.segments, t) === -1) {
        const next = nextSegmentAfter(p.segments, t) || p.segments[0];
        if (next) seekMs(next.inMs);
      }
      renderTimeline();
      updateClipPanel();
      updateTimeReadout();
      updateWaveformStatus();
      ed.toast(
        `Cut ${res.removedCount} silence${res.removedCount === 1 ? '' : 's'} `
        + `(${(res.removedMs / 1000).toFixed(1)}s removed) — press Ctrl+Z to undo.`,
        'success',
        3400
      );
      updateChaptersPreview();
    });
  }
}

// --------------------- Brand & Publish Studio panel ------------------------
function syncWatermarkImageElement() {
  if (!ed || !ed.project) return;
  const s = ed.project.settings;
  const dataUrl = typeof s.watermarkImageDataUrl === 'string' ? s.watermarkImageDataUrl : '';
  const clearBtn = $('#btn-wm-clear-logo');
  if (clearBtn) clearBtn.hidden = !dataUrl;
  if (!dataUrl) {
    s.watermarkImage = null;
    return;
  }
  if (s.watermarkImage && s.watermarkImage.src === dataUrl) return;
  const img = new Image();
  img.onload = () => { if (ed) ed.previewDirty = true; };
  img.src = dataUrl;
  s.watermarkImage = img;
}

function updateChaptersPreview() {
  if (!ed || !ed.project) return;
  const el = $('#chapters-preview');
  if (!el) return;
  el.textContent = buildYouTubeChaptersText(ed.project);
}

function bindBrandPanel() {
  // 1) Corner Brand Watermark
  bindToggle('#ctl-wm-enabled', 'watermarkEnabled');

  const wmText = $('#ctl-wm-text');
  if (wmText) {
    const syncWmText = () => {
      if (document.activeElement !== wmText) wmText.value = ed.project.settings.watermarkText || '';
    };
    syncWmText();
    ed.syncFns.push(syncWmText);
    on(wmText, 'input', () => {
      pushHistorySnap(currentHistorySnap(), 'Edit watermark text', { coalesceKey: 'wm-text' });
      ed.project.settings.watermarkText = wmText.value.slice(0, 48);
      if (wmText.value.trim() && !ed.project.settings.watermarkEnabled) {
        ed.project.settings.watermarkEnabled = true;
        const t = $('#ctl-wm-enabled');
        if (t) t.checked = true;
      }
      ed.previewDirty = true;
    });
    on(wmText, 'keydown', (e) => e.stopPropagation());
  }

  const wmLogoBtn = $('#btn-wm-logo');
  const wmLogoInp = $('#wm-logo-input');
  const wmClearBtn = $('#btn-wm-clear-logo');
  syncWatermarkImageElement();
  ed.syncFns.push(syncWatermarkImageElement);

  if (wmLogoBtn && wmLogoInp) {
    on(wmLogoBtn, 'click', () => wmLogoInp.click());
    on(wmLogoInp, 'change', (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!dataUrl.startsWith('data:image/')) {
          ed.toast('Unsupported image file for logo.', 'error');
          return;
        }
        pushHistorySnap(currentHistorySnap(), 'Set watermark logo');
        ed.project.settings.watermarkImageDataUrl = dataUrl;
        ed.project.settings.watermarkEnabled = true;
        const tog = $('#ctl-wm-enabled');
        if (tog) tog.checked = true;
        syncWatermarkImageElement();
        ed.previewDirty = true;
        ed.toast(`Brand logo loaded (${file.name}).`, 'success', 2000);
      };
      reader.readAsDataURL(file);
    });
  }
  if (wmClearBtn) {
    on(wmClearBtn, 'click', () => {
      pushHistorySnap(currentHistorySnap(), 'Clear watermark logo');
      ed.project.settings.watermarkImageDataUrl = '';
      ed.project.settings.watermarkImage = null;
      syncWatermarkImageElement();
      ed.previewDirty = true;
      ed.toast('Brand logo cleared.', 'info', 1600);
    });
  }

  const wmPosChips = $('#wm-pos-chips');
  if (wmPosChips) {
    const syncPos = () => {
      const pos = ed.project.settings.watermarkPos || 'br';
      for (const c of wmPosChips.querySelectorAll('.chip')) {
        c.classList.toggle('active', c.dataset.wpos === pos);
      }
    };
    syncPos();
    ed.syncFns.push(syncPos);
    on(wmPosChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pushHistorySnap(currentHistorySnap(), 'Move watermark corner');
      ed.project.settings.watermarkPos = chip.dataset.wpos || 'br';
      syncPos();
      ed.previewDirty = true;
    });
  }

  const wmStyleChips = $('#wm-style-chips');
  if (wmStyleChips) {
    const syncStyle = () => {
      const st = ed.project.settings.watermarkStyle || 'glass';
      for (const c of wmStyleChips.querySelectorAll('.chip')) {
        c.classList.toggle('active', c.dataset.wstyle === st);
      }
    };
    syncStyle();
    ed.syncFns.push(syncStyle);
    on(wmStyleChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pushHistorySnap(currentHistorySnap(), 'Change watermark style');
      ed.project.settings.watermarkStyle = chip.dataset.wstyle || 'glass';
      syncStyle();
      ed.previewDirty = true;
    });
  }

  bindSlider('#ctl-wm-opacity', '#val-wm-opacity', 'watermarkOpacity', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
  });
  bindSlider('#ctl-wm-scale', '#val-wm-scale', 'watermarkScale', {
    format: (v) => `${Number(v).toFixed(2)}×`,
  });

  // 2) Intro Title Card & Outro CTA Card
  bindToggle('#ctl-intro-enabled', 'introCardEnabled', { onChange: updateChaptersPreview });
  bindToggle('#ctl-outro-enabled', 'outroCardEnabled');

  const bindTextSetting = (sel, key, { autoEnableKey, onEdit } = {}) => {
    const el = $(sel);
    if (!el) return;
    const sync = () => {
      if (document.activeElement !== el) el.value = ed.project.settings[key] || '';
    };
    sync();
    ed.syncFns.push(sync);
    on(el, 'input', () => {
      pushHistorySnap(currentHistorySnap(), `Edit ${key}`, { coalesceKey: `txt:${key}` });
      ed.project.settings[key] = el.value;
      if (autoEnableKey && el.value.trim() && !ed.project.settings[autoEnableKey]) {
        ed.project.settings[autoEnableKey] = true;
        const togSel = autoEnableKey === 'introCardEnabled' ? '#ctl-intro-enabled' : '#ctl-outro-enabled';
        const tog = $(togSel);
        if (tog) tog.checked = true;
      }
      ed.previewDirty = true;
      if (onEdit) onEdit();
    });
    on(el, 'keydown', (e) => e.stopPropagation());
  };
  bindTextSetting('#ctl-intro-title', 'introCardTitle', { autoEnableKey: 'introCardEnabled', onEdit: updateChaptersPreview });
  bindTextSetting('#ctl-intro-sub', 'introCardSubtitle', { autoEnableKey: 'introCardEnabled' });
  bindTextSetting('#ctl-outro-title', 'outroCardTitle', { autoEnableKey: 'outroCardEnabled' });
  bindTextSetting('#ctl-outro-cta', 'outroCardCta', { autoEnableKey: 'outroCardEnabled' });

  const bindMsSecondsSlider = (inputSel, valSel, key) => {
    const inp = $(inputSel);
    const val = $(valSel);
    if (!inp || !val) return;
    const sync = () => {
      const sec = Math.max(1, Math.min(6, (Number(ed.project.settings[key] ?? 2500)) / 1000));
      inp.value = String(sec);
      val.textContent = `${sec.toFixed(1)}s`;
      setSliderFill(inp);
    };
    sync();
    ed.syncFns.push(sync);
    on(inp, 'input', () => {
      pushHistorySnap(currentHistorySnap(), `Adjust ${key}`, { coalesceKey: `ms:${key}` });
      const sec = parseFloat(inp.value) || 2.5;
      ed.project.settings[key] = Math.round(sec * 1000);
      val.textContent = `${sec.toFixed(1)}s`;
      setSliderFill(inp);
      ed.previewDirty = true;
    });
  };
  bindMsSecondsSlider('#ctl-intro-dur', '#val-intro-dur', 'introCardDurationMs');
  bindMsSecondsSlider('#ctl-outro-dur', '#val-outro-dur', 'outroCardDurationMs');

  // 3) Auto-Chapters, SRT Export & Thumbnail PNG Snapshot
  const chInput = $('#ctl-chapter-input');
  const chAddBtn = $('#btn-add-chapter');
  const addChapter = () => {
    if (!chInput) return;
    const title = chInput.value.trim();
    if (!title) {
      chInput.focus();
      return;
    }
    pushHistorySnap(currentHistorySnap(), `Add chapter "${title}"`);
    const t = Math.round(ed.project.video.currentTime * 1000);
    if (!Array.isArray(ed.project.chapters)) ed.project.chapters = [];
    ed.project.chapters.push({ t, title: title.slice(0, 80) });
    ed.project.chapters.sort((a, b) => a.t - b.t);
    chInput.value = '';
    updateChaptersPreview();
    ed.toast(`Chapter "${title}" added at ${fmtTimecode(sourceToEditMs(ed.project.segments, t))}.`, 'success', 2000);
  };
  if (chAddBtn) on(chAddBtn, 'click', addChapter);
  if (chInput) {
    on(chInput, 'keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addChapter();
      }
      e.stopPropagation();
    });
  }

  const copyChBtn = $('#btn-copy-chapters');
  if (copyChBtn) {
    on(copyChBtn, 'click', async () => {
      const txt = buildYouTubeChaptersText(ed.project);
      try {
        await navigator.clipboard.writeText(txt);
        ed.toast('YouTube chapters copied to clipboard.', 'success', 2200);
      } catch (err) {
        ed.toast(`Could not copy chapters: ${err.message || err}`, 'error');
      }
    });
  }

  const srtBtn = $('#btn-export-srt');
  if (srtBtn) {
    on(srtBtn, 'click', async () => {
      const srt = buildSubtitlesSrt(ed.project);
      if (!srt.trim()) {
        ed.toast('Add at least one freeze-frame note, callout, or title card to export .srt captions.', 'info', 2800);
        return;
      }
      const data = new TextEncoder().encode(srt).buffer;
      const base = (ed.project.name || 'ArcMotion').replace(/[\\/:*?"<>|]+/g, '').trim() || 'ArcMotion';
      const res = await window.motion.saveFile({
        data,
        defaultName: `${base}.srt`,
        filters: [{ name: 'SubRip Subtitles', extensions: ['srt'] }],
      });
      if (res && res.saved) ed.toast(`Saved captions to ${res.filePath}`, 'success');
    });
  }

  const snapBtn = $('#btn-snapshot-png');
  if (snapBtn) {
    on(snapBtn, 'click', async () => {
      const p = ed.project;
      let activeFreeze = null;
      if (ed.selectedSegment >= 0 && isFreezeSegment(p.segments[ed.selectedSegment])) {
        const fz = p.segments[ed.selectedSegment];
        if (Math.abs(p.video.currentTime * 1000 - fz.inMs) < 80) {
          const d = segmentEditDurationMs(fz);
          activeFreeze = { label: fz.label || '', elapsedMs: d * 0.5, durationMs: d };
        }
      }
      await exportSnapshotPng(p, ed.toast, { activeFreeze });
    });
  }
}

// ------------------------------ Tool rail & panels -------------------------
// Left icon rail: each button opens (and scrolls to) its sidebar panel.
// Sidebar collapsible headers use plain <button class="panel-summary"> (no
// native <details> shadow DOM) to avoid Chromium 130's UA <style> leak bug.
function bindToolRail() {
  const sidebar = $('#sidebar');
  if (sidebar) {
    on(sidebar, 'click', (e) => {
      const hdr = e.target.closest('.panel-summary');
      if (!hdr) return;
      const panel = hdr.closest('.panel');
      if (!panel) return;
      const isOpen = panel.classList.toggle('open');
      hdr.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });
  }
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
    panel.classList.add('open');
    const hdr = panel.querySelector('.panel-summary');
    if (hdr) hdr.setAttribute('aria-expanded', 'true');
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
function syncBgTabToSettings() {
  if (!ed || !ed.project) return;
  const id = ed.project.settings.backgroundId;
  ed.bgTab = id === CUSTOM_GRADIENT_ID ? 'gradient' : id === CUSTOM_COLOR_ID ? 'color' : 'wallpaper';
  const tabs = $('#bg-tabs');
  if (tabs) {
    for (const b of tabs.querySelectorAll('.seg-tab')) {
      b.classList.toggle('active', b.dataset.tab === ed.bgTab);
    }
  }
  for (const page of ['wallpaper', 'gradient', 'color']) {
    const el = $(`#bg-page-${page}`);
    if (el) el.hidden = page !== ed.bgTab;
  }
}

function bindBackgroundPanel() {
  const p = ed.project;
  preloadWallpapers();

  // Type tabs (Wallpaper | Gradient | Color).
  const tabs = $('#bg-tabs');
  on(tabs, 'click', (e) => {
    const btn = e.target.closest('.seg-tab');
    if (!btn) return;
    pushHistorySnap(currentHistorySnap(), 'Switch background type');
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
    ed.previewDirty = true;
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

  // Gradient builder: live preview + settings (reads current p.settings.bgGradient so Undo/Templates never stale-alias!).
  const c1 = $('#ctl-grad-c1');
  const c2 = $('#ctl-grad-c2');
  const angle = $('#ctl-grad-angle');
  if (!p.settings.bgGradient) p.settings.bgGradient = { c1: '#6366f1', c2: '#a855f7', angle: 135 };
  const syncGradUi = () => {
    const cur = p.settings.bgGradient || { c1: '#6366f1', c2: '#a855f7', angle: 135 };
    c1.value = cur.c1;
    c2.value = cur.c2;
    angle.value = cur.angle;
    $('#val-grad-angle').textContent = `${Math.round(cur.angle)}°`;
    setSliderFill(angle);
    paintGradientPreview();
  };
  syncGradUi();
  ed.syncFns.push(syncGradUi);
  ed.syncFns.push(syncBgTabToSettings);
  syncBgTabToSettings();

  const applyGradient = () => {
    pushHistorySnap(currentHistorySnap(), 'Adjust gradient', { coalesceKey: 'bg-gradient' });
    if (!p.settings.bgGradient) p.settings.bgGradient = { c1: '#6366f1', c2: '#a855f7', angle: 135 };
    p.settings.bgGradient.c1 = c1.value;
    p.settings.bgGradient.c2 = c2.value;
    p.settings.bgGradient.angle = parseFloat(angle.value);
    $('#val-grad-angle').textContent = `${Math.round(p.settings.bgGradient.angle)}°`;
    setSliderFill(angle);
    p.settings.backgroundId = CUSTOM_GRADIENT_ID;
    ed.previewDirty = true;
    paintGradientPreview();
  };
  on(c1, 'input', applyGradient);
  on(c2, 'input', applyGradient);
  on(angle, 'input', applyGradient);

  // Solid color picker.
  const colorInput = $('#ctl-bg-color');
  const syncColorUi = () => {
    colorInput.value = p.settings.bgColor || '#26282e';
  };
  syncColorUi();
  ed.syncFns.push(syncColorUi);
  on(colorInput, 'input', () => {
    pushHistorySnap(currentHistorySnap(), 'Pick background color', { coalesceKey: 'bg-color' });
    p.settings.bgColor = colorInput.value;
    p.settings.backgroundId = CUSTOM_COLOR_ID;
    ed.previewDirty = true;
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
      pushHistorySnap(currentHistorySnap(), `Choose wallpaper "${bg.name}"`);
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
      pushHistorySnap(currentHistorySnap(), 'Pick solid background');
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
    pushHistorySnap(currentHistorySnap(), `Adjust ${key}`, { coalesceKey: `slider:${key}` });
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
    pushHistorySnap(currentHistorySnap(), `Toggle ${key}`);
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
  bindToggle('#ctl-vertical-track', 'verticalTrack');

  // Optional macOS Window Chrome header bar
  const chromeChips = $('#window-chrome-chips');
  if (chromeChips) {
    const syncChrome = () => {
      const m = ed.project.settings.windowChrome || 'none';
      for (const c of chromeChips.querySelectorAll('.chip')) {
        c.classList.toggle('active', c.dataset.chrome === m);
      }
    };
    syncChrome();
    ed.syncFns.push(syncChrome);
    on(chromeChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pushHistorySnap(currentHistorySnap(), 'Change window chrome');
      ed.project.settings.windowChrome = chip.dataset.chrome || 'none';
      syncChrome();
      ed.previewDirty = true;
    });
  }
  const chromeTitle = $('#ctl-chrome-title');
  if (chromeTitle) {
    const syncTitle = () => {
      if (document.activeElement !== chromeTitle) chromeTitle.value = ed.project.settings.windowChromeTitle || '';
    };
    syncTitle();
    ed.syncFns.push(syncTitle);
    on(chromeTitle, 'input', () => {
      pushHistorySnap(currentHistorySnap(), 'Edit window title', { coalesceKey: 'chrome-title' });
      ed.project.settings.windowChromeTitle = chromeTitle.value.slice(0, 64);
      if (chromeTitle.value.trim() && (ed.project.settings.windowChrome || 'none') === 'none') {
        ed.project.settings.windowChrome = 'dark';
        if (chromeChips) {
          for (const c of chromeChips.querySelectorAll('.chip')) {
            c.classList.toggle('active', c.dataset.chrome === 'dark');
          }
        }
      }
      ed.previewDirty = true;
    });
    on(chromeTitle, 'keydown', (e) => e.stopPropagation());
  }

  bindToggle('#ctl-motion-blur', 'motionBlurEnabled');
  bindSlider('#ctl-motion-blur-strength', '#val-motion-blur-strength', 'motionBlurStrength', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
  });

  const tiltChips = $('#tilt-mode-chips');
  if (tiltChips) {
    const syncTilt = () => {
      const m = ed.project.settings.tiltMode || 'off';
      for (const c of tiltChips.querySelectorAll('.chip')) {
        c.classList.toggle('active', c.dataset.tmode === m);
      }
    };
    syncTilt();
    ed.syncFns.push(syncTilt);
    on(tiltChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pushHistorySnap(currentHistorySnap(), 'Change 2.5D tilt mode');
      ed.project.settings.tiltMode = chip.dataset.tmode || 'off';
      syncTilt();
      ed.previewDirty = true;
    });
  }
  bindSlider('#ctl-tilt-intensity', '#val-tilt-intensity', 'tiltIntensity', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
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
    pushHistorySnap(currentHistorySnap(), 'Regenerate auto camera');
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

// ------------------------------ Cursor panel -------------------------------
function bindCursorPanel() {
  bindToggle('#ctl-vector-cursor', 'vectorCursor', {
    onChange: (onVal) => {
      ed.toast(
        onVal
          ? 'Crisp vector cursor enabled — sharp at any zoom level.'
          : 'Native OS cursor restored.',
        'info',
        1800
      );
    },
  });

  const styleChips = $('#cursor-style-chips');
  if (styleChips) {
    const syncStyle = () => {
      const st = ed.project.settings.cursorStyle || 'mac';
      for (const c of styleChips.querySelectorAll('.chip')) {
        c.classList.toggle('active', c.dataset.cstyle === st);
      }
    };
    syncStyle();
    ed.syncFns.push(syncStyle);
    on(styleChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pushHistorySnap(currentHistorySnap(), 'Change cursor style');
      ed.project.settings.cursorStyle = chip.dataset.cstyle || 'mac';
      if (!ed.project.settings.vectorCursor) {
        ed.project.settings.vectorCursor = true;
        const tog = $('#ctl-vector-cursor');
        if (tog) tog.checked = true;
      }
      syncStyle();
      ed.previewDirty = true;
    });
  }

  bindSlider('#ctl-cursor-scale', '#val-cursor-scale', 'cursorScale', {
    format: (v) => `${Number(v).toFixed(2)}×`,
  });
  bindSlider('#ctl-cursor-smooth', '#val-cursor-smooth', 'cursorSmoothness', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
    onChange: (v) => {
      ed.project.cursorSmooth = processCursorTrajectory(ed.project.cursorRaw || [], {
        clicks: ed.project.clicks,
        mouseups: ed.project.mouseups,
        smoothness: v,
        durationMs: ed.project.durationMs,
      });
      ed.previewDirty = true;
    },
  });
  bindSlider('#ctl-cursor-rotate', '#val-cursor-rotate', 'rotateOnMove', {
    format: (v) => `${Math.round(Number(v) * 100)}%`,
  });
  bindToggle('#ctl-cursor-autohide', 'autoHideStaticCursor');
  bindToggle('#ctl-cursor-loop', 'loopCursor');
  bindToggle('#ctl-click-ripple', 'clickRipple');
  bindToggle('#ctl-cursor-hide-all', 'hideCursorAll', {
    onChange: (hide) => {
      if (hide && !ed.project.settings.vectorCursor) {
        ed.project.settings.vectorCursor = true;
        const tog = $('#ctl-vector-cursor');
        if (tog) tog.checked = true;
      }
    },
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

  const aspectChips = $('#cam-aspect-chips');
  if (aspectChips) {
    const syncCamAspect = () => {
      const a = ed.project.settings.camAspect || 'circle';
      for (const c of aspectChips.querySelectorAll('.chip')) {
        c.classList.toggle('active', c.dataset.camaspect === a);
      }
    };
    syncCamAspect();
    ed.syncFns.push(syncCamAspect);
    on(aspectChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pushHistorySnap(currentHistorySnap(), 'Change camera shape');
      ed.project.settings.camAspect = chip.dataset.camaspect || 'circle';
      syncCamAspect();
      ed.previewDirty = true;
    });
  }

  bindToggle('#ctl-cam-full-intro', 'camFullIntro');
  bindToggle('#ctl-cam-full-outro', 'camFullOutro');
  bindSlider('#ctl-cam-bg-blur', '#val-cam-bg-blur', 'camBgBlur', {
    format: (v) => `${Math.round(Number(v))}%`,
  });
  bindSlider('#ctl-cam-warmth', '#val-cam-warmth', 'camWarmth', {
    format: (v) => {
      const n = Math.round(Number(v));
      return n > 0 ? `+${n}` : String(n);
    },
  });
  bindSlider('#ctl-cam-zoom', '#val-cam-zoom', 'camZoom', {
    format: (v) => `${Number(v).toFixed(2)}×`,
  });

  const borderChips = $('#cam-border-chips');
  if (borderChips) {
    const syncBorder = () => {
      const b = ed.project.settings.camBorderStyle || 'subtle';
      for (const c of borderChips.querySelectorAll('.chip')) {
        c.classList.toggle('active', c.dataset.camborder === b);
      }
    };
    syncBorder();
    ed.syncFns.push(syncBorder);
    on(borderChips, 'click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      pushHistorySnap(currentHistorySnap(), 'Change camera border');
      ed.project.settings.camBorderStyle = chip.dataset.camborder || 'subtle';
      syncBorder();
      ed.previewDirty = true;
    });
  }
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
  const layout = webcamRectAt(p, tMs, s, zoom.level);
  if (layout.fullBlend > 0.5) return false;
  if (
    px < layout.x ||
    py < layout.y ||
    px > layout.x + layout.w ||
    py > layout.y + layout.h
  ) {
    return false;
  }

  e.preventDefault();
  ed.canvas.setPointerCapture(e.pointerId);
  ed.canvas.classList.add('cam-dragging');
  const grabOffX = px - (layout.x + layout.w / 2);
  const grabOffY = py - (layout.y + layout.h / 2);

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
    const nowMs = p.video.currentTime * 1000;
    const cur = webcamRectAt(
      p,
      nowMs,
      { ...p.settings, outputW: ed.canvas.width, outputH: ed.canvas.height },
      cameraFor(p, nowMs, s).level
    );
    const maxX = Math.max(1, ed.canvas.width - 2 * cur.margin - cur.w);
    const maxY = Math.max(1, ed.canvas.height - 2 * cur.margin - cur.h);
    const centerX = mx - grabOffX;
    const centerY = my - grabOffY;
    p.settings.camX = clamp01((centerX - cur.w / 2 - cur.margin) / maxX);
    p.settings.camY = clamp01((centerY - cur.h / 2 - cur.margin) / maxY);
    p.settings.camPos = nearestCamPos(p.settings.camX, p.settings.camY, 0.1);
    ed.previewDirty = true;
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
      // Image/video elements and transient runtime keys (__*) are not serializable.
      const settings = { ...p.settings, bgImage: null, bgVideo: null, watermarkImage: null };
      for (const k of Object.keys(settings)) {
        if (k.startsWith('__')) delete settings[k];
      }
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
        redactions: p.redactions || [],
        annotations: p.annotations || [],
        chapters: p.chapters || [],
        settings,
        hasAudio: !!p.hasAudio,
        cursorExcluded: p.cursorExcluded !== false,
      };
      const res = await window.motion.saveProject({
        json: JSON.stringify(doc),
        videoData: await p.videoBlob.arrayBuffer(),
        webcamData:
          p.webcam && p.webcam.blob ? await p.webcam.blob.arrayBuffer() : null,
        systemAudioData:
          p.systemAudio && p.systemAudio.blob ? await p.systemAudio.blob.arrayBuffer() : null,
        musicData:
          p.music && p.music.blob ? await p.music.blob.arrayBuffer() : null,
        musicExt: p.music ? p.music.ext : null,
        musicName: p.music ? p.music.name : null,
        musicMimeType: p.music ? p.music.mimeType : null,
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
  pushHistorySnap(currentHistorySnap(), `Apply preset "${preset.name}"`);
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
  if (ed.audioEngine) ed.audioEngine.syncSettings();
  syncWatermarkImageElement();
  updateChaptersPreview();
  renderTimeline();
  ed.previewDirty = true;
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

  // Built-in One-Click Studio Style Templates
  const tplHead = document.createElement('div');
  tplHead.className = 'menu-section-label';
  tplHead.textContent = 'Studio templates';
  menu.appendChild(tplHead);

  for (const tpl of BUILTIN_TEMPLATES) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'menu-tpl-item';
    item.dataset.templateId = tpl.id;

    const sw = document.createElement('span');
    sw.className = 'menu-tpl-swatch';
    sw.style.background = tpl.swatch;

    const meta = document.createElement('span');
    meta.className = 'menu-tpl-meta';
    const nm = document.createElement('span');
    nm.className = 'menu-tpl-name';
    nm.textContent = tpl.name;
    const sub = document.createElement('span');
    sub.className = 'menu-tpl-sub';
    sub.textContent = tpl.subtitle;
    meta.append(nm, sub);
    item.append(sw, meta);

    item.addEventListener('click', () => {
      const settings = cloneTemplateSettings(tpl);
      if (settings) applyPreset({ name: tpl.name, settings });
      menu.hidden = true;
    });
    menu.appendChild(item);
  }

  menu.appendChild(sep());
  const customHead = document.createElement('div');
  customHead.className = 'menu-section-label';
  customHead.textContent = 'Your presets';
  menu.appendChild(customHead);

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
