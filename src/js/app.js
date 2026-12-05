// app.js — view router + app state machine (home → recording → editor).

import { startCapture, normalizeSamples } from './recorder.js';
import {
  loadRecordingQuality,
  saveRecordingQuality,
  PRESET_IDS,
} from './engine/recordingquality.js';
import { processCursorTrajectory } from './engine/CursorTrajectoryProcessor.js';
import { remapCropSpace } from './engine/CoordinateTransform.js';
import { generateZooms } from './engine/autozoom.js';
import { generateDirectorZooms, bakeCameraPath } from './engine/director.js';
import { initEditor, disposeEditor } from './editor.js';
import {
  BG_VIDEO_ID,
  DEFAULT_BACKGROUND_ID,
  CUSTOM_COLOR_ID,
  CUSTOM_GRADIENT_ID,
  CUSTOM_IMAGE_ID,
  WALLPAPER_ASSETS,
} from './engine/backgrounds.js';
import { coerceCursorExcluded } from './engine/CursorEraser.js';
import { autoPreviewScale } from './engine/exportmath.js';
import { normalizeRedactions } from './engine/redactions.js';
import { defaultAudioSettings } from './engine/audiomaster.js';
import { defaultMotionAndVisualSettings } from './engine/motionfx.js';
import { defaultBrandingSettings } from './engine/branding.js';
import { normalizeAnnotations } from './engine/annotations.js';
import { normalizeChapters } from './engine/chapters.js';

const WALLPAPER_IDS = new Set(WALLPAPER_ASSETS.map((w) => w.id));

const $ = (sel) => document.querySelector(sel);

// ------------------------------ Toasts ------------------------------------
const TOAST_ICONS = {
  success:
    '<svg width="15" height="15" viewBox="0 0 15 15" aria-hidden="true"><circle cx="7.5" cy="7.5" r="6.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M4.6 7.7 L6.7 9.8 L10.5 5.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  error:
    '<svg width="15" height="15" viewBox="0 0 15 15" aria-hidden="true"><circle cx="7.5" cy="7.5" r="6.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.3 5.3 L9.7 9.7 M9.7 5.3 L5.3 9.7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  info:
    '<svg width="15" height="15" viewBox="0 0 15 15" aria-hidden="true"><circle cx="7.5" cy="7.5" r="6.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M7.5 7 V10.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="7.5" cy="4.6" r="0.9" fill="currentColor"/></svg>',
};

export function toast(message, kind = 'info', ms = 3800) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  const icon = document.createElement('span');
  icon.className = 'toast-icon';
  icon.innerHTML = TOAST_ICONS[kind] || TOAST_ICONS.info;
  const text = document.createElement('span');
  text.className = 'toast-msg';
  text.textContent = message;
  el.append(icon, text);
  $('#toast-stack').appendChild(el);
  setTimeout(() => {
    el.classList.add('toast-out');
    setTimeout(() => el.remove(), 300);
  }, ms);
}

// ------------------------------ Router ------------------------------------
const state = {
  view: 'home',
  sources: [],
  selectedSourceId: null,
  activeRecorder: null,
  timerHandle: null,
  project: null,
  quality: loadRecordingQuality(),
};

function showView(name) {
  state.view = name;
  for (const v of document.querySelectorAll('.view')) v.classList.remove('active');
  $(`#view-${name}`).classList.add('active');
}

// ------------------------------ Home view ---------------------------------
const EMPTY_STATE_ICON =
  '<svg class="empty-icon" width="40" height="40" viewBox="0 0 40 40" aria-hidden="true"><rect x="4" y="7" width="32" height="22" rx="4" fill="none" stroke="currentColor" stroke-width="2"/><path d="M14 34 H26" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M20 29 V34" stroke="currentColor" stroke-width="2"/></svg>';

function emptyState(title, hint) {
  return `<div class="source-empty">${EMPTY_STATE_ICON}<div class="empty-title">${title}</div><div class="empty-hint">${hint}</div></div>`;
}

function skeletonCards(n = 6) {
  const card =
    '<div class="source-skeleton"><div class="sk-thumb shimmer"></div><div class="sk-meta"><span class="sk-pill shimmer"></span><span class="sk-line shimmer"></span></div></div>';
  return card.repeat(n);
}

async function loadSources() {
  const grid = $('#source-grid');
  grid.innerHTML = skeletonCards();
  try {
    state.sources = await window.motion.listSources();
  } catch (err) {
    console.error('Failed to list sources', err);
    grid.innerHTML = emptyState('Could not load sources', 'Something went wrong while listing screens. Try Refresh.');
    return;
  }

  grid.innerHTML = '';
  if (state.sources.length === 0) {
    grid.innerHTML = emptyState('No capturable sources found', 'Open a window or connect a display, then hit Refresh.');
    return;
  }

  for (const src of state.sources) {
    const card = document.createElement('button');
    card.className = 'source-card';
    card.dataset.id = src.id;

    const img = document.createElement('img');
    img.className = 'source-thumb';
    img.src = src.thumbnail;
    img.alt = src.name;

    const meta = document.createElement('div');
    meta.className = 'source-meta';
    const kind = document.createElement('span');
    kind.className = 'source-kind' + (src.isScreen ? '' : ' window');
    kind.textContent = src.isScreen ? 'Screen' : 'Window';
    const name = document.createElement('span');
    name.className = 'source-name';
    name.textContent = src.name;
    name.title = src.name;
    meta.append(kind, name);
    card.append(img, meta);

    card.addEventListener('click', () => selectSource(src.id));
    grid.appendChild(card);
  }

  // Keep previous selection when still available, else preselect first screen.
  const keep = state.sources.find((s) => s.id === state.selectedSourceId);
  const first = keep || state.sources.find((s) => s.isScreen) || state.sources[0];
  if (first) selectSource(first.id);
}

function selectSource(id) {
  state.selectedSourceId = id;
  for (const card of document.querySelectorAll('.source-card')) {
    card.classList.toggle('selected', card.dataset.id === id);
  }
  $('#start-recording').disabled = !id;
}

// --------------------------- Recording flow --------------------------------
async function startRecording() {
  const source = state.sources.find((s) => s.id === state.selectedSourceId);
  if (!source) {
    toast('Pick a source first.', 'error');
    return;
  }
  const withMic = $('#mic-toggle').checked;
  const withSysAudio = !!($('#sysaudio-toggle') && $('#sysaudio-toggle').checked);

  const btn = $('#start-recording');
  btn.disabled = true;
  try {
    state.activeRecorder = await startCapture(source, withMic, {
      systemAudio: withSysAudio,
      quality: state.quality,
      onToast: (msg) => toast(msg, 'info'),
    });
  } catch (err) {
    console.error('Capture failed', err);
    toast(`Could not start capture: ${err.message || err}`, 'error');
    btn.disabled = false;
    return;
  }
  btn.disabled = false;

  if (withMic && !state.activeRecorder.micUsed) {
    toast('Microphone unavailable — recording without audio.', 'error');
  }

  $('#rec-source-name').textContent = source.name;
  showView('recording');
  startTimer();
}

function startTimer() {
  const started = Date.now();
  const el = $('#rec-timer');
  el.textContent = '00:00';
  state.timerHandle = setInterval(() => {
    const s = Math.floor((Date.now() - started) / 1000);
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    el.textContent = `${mm}:${ss}`;
  }, 250);
}

function stopTimer() {
  if (state.timerHandle) clearInterval(state.timerHandle);
  state.timerHandle = null;
}

async function stopRecording() {
  if (!state.activeRecorder) return;
  const btn = $('#stop-recording');
  btn.disabled = true;
  stopTimer();

  let raw;
  try {
    raw = await state.activeRecorder.stop();
  } catch (err) {
    console.error('Stop failed', err);
    toast(`Recording failed: ${err.message || err}`, 'error');
    state.activeRecorder = null;
    btn.disabled = false;
    showView('home');
    return;
  }
  state.activeRecorder = null;
  btn.disabled = false;

  try {
    state.project = await buildProject(raw);
  } catch (err) {
    console.error('Failed to build project', err);
    toast(`Could not open the recording: ${err.message || err}`, 'error');
    showView('home');
    return;
  }

  showView('editor');
  initEditor(state.project, { toast });
}

// ------------------------ Project construction -----------------------------
// Hard ceiling for any duration we ever trust (2 hours). A bogus duration fed
// into the 120Hz cursor-resampling pass would allocate unbounded memory and
// kill the renderer, so everything downstream is clamped to this.
const MAX_DURATION_MS = 2 * 60 * 60 * 1000;
const FAR_SEEK_S = 1e7;

// Load a recorded blob into a <video> element with a trustworthy duration.
// MediaRecorder webm blobs often report Infinity duration; seeking far past
// the end forces the real duration to be computed. Chromium may fire an
// intermediate durationchange where duration equals the seek target itself,
// so wait for the seek to actually finish (`seeked`) rather than trusting
// the first finite durationchange, with a timeout as a safety net.
async function loadVideoBlob(blob, { muted = true } = {}) {
  const videoUrl = URL.createObjectURL(blob);
  const video = document.createElement('video');
  // The MAIN preview video is loaded UNMUTED so the editor plays the captured
  // microphone/audio during preview (issue: preview was silent). Webcam and
  // background-video elements stay muted to avoid double audio.
  video.muted = muted;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = videoUrl;

  await new Promise((resolve, reject) => {
    video.onloadedmetadata = resolve;
    video.onerror = () => reject(new Error('Video failed to load'));
  });

  if (!isFinite(video.duration)) {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        video.onseeked = null;
        video.ondurationchange = null;
        video.currentTime = 0;
        resolve();
      };
      video.onseeked = done;
      video.currentTime = FAR_SEEK_S;
      setTimeout(done, 1500); // safety net
    });
  }
  return { video, videoUrl };
}

async function loadAudioBlob(blob, { loop = false } = {}) {
  const url = URL.createObjectURL(blob);
  const audio = document.createElement('audio');
  audio.preload = 'auto';
  audio.loop = !!loop;
  audio.src = url;
  await new Promise((resolve) => {
    let done = false;
    const settle = () => {
      if (done) return;
      done = true;
      audio.onloadedmetadata = null;
      audio.onerror = null;
      resolve();
    };
    audio.onloadedmetadata = settle;
    audio.onerror = settle;
    setTimeout(settle, 2000);
  });
  return { audio, url };
}

// Default settings for a fresh project (shared by recorded + restored paths).
function defaultSettings() {
  return {
    backgroundId: DEFAULT_BACKGROUND_ID,
    bgImage: null,
    bgVideo: null, // { video, url, durationMs, name } when the user picks one
    bgBlur: 0,
    bgGradient: { c1: '#6366f1', c2: '#a855f7', angle: 135 },
    bgColor: '#26282e',
    padding: 72,
    radius: 14,
    shadow: 55,
    inset: 0,
    insetColor: '#ffffff',
    insetOpacity: 0.9,
    cursorScale: 1.4,
    cursorSmoothness: 0.55,
    hideCursor: true, // native OS cursor in capture — no synthetic overlay
    alwaysPointer: true,
    rotateOnMove: 0,
    zoomEnabled: true,
    zoomIntensity: 1.8,
    // Auto-director (Phase 7): intent-aware camera. When on, zoom blocks are
    // planned from interaction intent and rendered through the baked camera
    // path; when off, the legacy click/dwell pulses are used.
    autoDirector: true,
    motionIntensity: 0.5, // 0 = calm/floaty camera, 1 = snappy
    aspect: 'auto',
    // Preview render-scale: concrete divisor set on project open from device.
    previewScale: 1,
    cursorStyle: 'mac',
    autoHideStaticCursor: false,
    loopCursor: false,
    outputW: 1920,
    outputH: 1080,
    // Webcam overlay (used when project.webcam exists).
    camPos: 'br',
    camX: 1, // 0..1 anchor within padded frame (1,1 = bottom-right)
    camY: 1,
    camSize: 0.28,
    camZoomSize: 0.4, // absolute size (fraction of H) while screen is zoomed
    camRound: 50, // 0..50 → displayed as 0..100% roundness
    camMirror: false,
    camHide: false,
    // Vertical smart framing (9:16 Reels/Shorts auto-tracking).
    verticalTrack: true,
    // Audio handling on speed-ramped segments (false = pitch-preserved atempo).
    muteFastSegments: false,
    // Keystroke & Shortcut HUD overlay.
    keystrokeEnabled: false,
    keystrokeMode: 'shortcuts',
    keystrokePos: 'bc',
    keystrokeScale: 1,
    // Studio Audio Mastering, Dual-Track Mixer, Background Music & Click SFX.
    ...defaultAudioSettings(),
    // Phase 2: Zoom Motion Blur, 2.5D Perspective Tilt, Crisp Vector Cursor & Webcam Studio.
    ...defaultMotionAndVisualSettings(),
    // Phase 3: macOS Window Chrome, Corner Watermark, Intro/Outro Title Cards.
    ...defaultBrandingSettings(),
    watermarkImage: null,
  };
}

async function buildProject(raw) {
  if (!raw.videoBlob || raw.videoBlob.size === 0) {
    throw new Error('The recording contained no video data. Please try again.');
  }

  // Unmuted so the preview plays the recording's audio track.
  const { video, videoUrl } = await loadVideoBlob(raw.videoBlob, { muted: false });

  // Duration selection: prefer the media's own duration, but reject values
  // that are non-finite, non-positive, or wildly beyond the wall-clock
  // duration measured by the main process (e.g. the far-seek target leaking
  // through as a "finite" duration). Always clamp to a hard ceiling.
  const wallMs = isFinite(raw.duration) && raw.duration > 0 ? raw.duration : 0;
  let mediaMs =
    isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : 0;
  if (mediaMs && wallMs && mediaMs > wallMs + 60_000) mediaMs = 0;
  let durationMs = Math.min(mediaMs || wallMs, MAX_DURATION_MS);
  if (!isFinite(durationMs) || durationMs <= 0) {
    throw new Error('Could not determine the recording duration.');
  }

  const bounds = raw.bounds;
  let cursorRaw = normalizeSamples(raw.cursorData, bounds);
  let clicks = normalizeSamples(raw.clicks, bounds).map((c, i) => ({
    ...c,
    t: raw.clicks[i].t,
  }));
  // Auto-director signals (all optional; empty arrays without the hook).
  let mouseups = normalizeSamples(raw.mouseups, bounds).map((c, i) => ({
    ...c,
    t: raw.mouseups[i].t,
  }));
  let wheels = normalizeSamples(raw.wheels, bounds).map((c, i) => ({
    ...c,
    t: raw.wheels[i].t,
  }));
  const keys = (raw.keys || []).map((k) => {
    const out = { t: k.t };
    if (typeof k.keycode === 'number') out.keycode = k.keycode;
    if (k.ctrlKey) out.ctrlKey = true;
    if (k.shiftKey) out.shiftKey = true;
    if (k.altKey) out.altKey = true;
    if (k.metaKey) out.metaKey = true;
    if (typeof k.label === 'string' && k.label) out.label = k.label;
    if (k.manual) out.manual = true;
    return out;
  });

  // Area recording: samples are normalized to the FULL display frame; remap
  // them into the crop's own 0..1 space so the compositor (which shows only
  // the cropped region) places cursor/clicks/zooms correctly.
  const crop =
    raw.crop && raw.crop.w > 0.005 && raw.crop.h > 0.005 ? { ...raw.crop } : null;
  if (crop) {
    cursorRaw = remapCropSpace(cursorRaw, crop);
    clicks = remapCropSpace(clicks, crop);
    mouseups = remapCropSpace(mouseups, crop);
    wheels = remapCropSpace(wheels, crop);
  }

  const settings = defaultSettings();
  // Native OS cursor stays in the capture — compositor does not erase/redraw.
  settings.previewScale = autoPreviewScale(video.videoWidth, video.videoHeight);

  const cursorSmooth = processCursorTrajectory(cursorRaw, {
    clicks,
    mouseups,
    smoothness: settings.cursorSmoothness,
    durationMs,
  });

  // Intent-aware auto-director (with legacy click/dwell fallback inside).
  const signals = { cursor: cursorRaw, clicks, mouseups, wheels, keys };
  const zooms = settings.autoDirector
    ? generateDirectorZooms(signals, durationMs, {
        zoomIntensity: settings.zoomIntensity,
        cursorSmooth,
      })
    : generateZooms(clicks, cursorSmooth, durationMs, settings.zoomIntensity);

  const project = {
    name: 'Untitled Project',
    video,
    videoUrl,
    videoBlob: raw.videoBlob,
    videoW: video.videoWidth,
    videoH: video.videoHeight,
    durationMs,
    bounds,
    crop,
    webcam: null,
    systemAudio: null,
    music: null,
    waveform: null,
    cursorRaw,
    cursorSmooth,
    clicks,
    // Raw auto-director signals, kept so zooms can be regenerated later.
    mouseups,
    wheels,
    keys,
    // Segments (kept ranges) supersede trim; trim is kept in sync for
    // backward compatibility with older code paths.
    trim: { inMs: 0, outMs: durationMs },
    segments: [{ inMs: 0, outMs: durationMs }],
    zooms,
    redactions: [],
    annotations: [],
    chapters: [],
    settings,
    // Capture may still report cursor exclusion; compositor leaves native cursor as-is.
    cursorExcluded: coerceCursorExcluded(raw.cursorExcluded),
    // Whether the source has a mic/audio track — drives export audio muxing.
    hasAudio: !!raw.micUsed,
    hasExported: false,
  };
  // Attach captured system audio track if recorded in classic mode.
  if (raw.systemAudioBlob && raw.systemAudioBlob.size > 0) {
    try {
      const { audio, url } = await loadAudioBlob(raw.systemAudioBlob);
      project.systemAudio = {
        audio,
        url,
        blob: raw.systemAudioBlob,
        mimeType: raw.systemAudioMimeType || 'audio/webm',
      };
    } catch (err) {
      console.warn('System audio clip failed to load:', err);
    }
  }
  // Bake the continuous camera path the compositor samples (preview+export).
  bakeCameraPath(project);
  return project;
}

// Rebuild a project from a saved .motionlite document (settings, zooms,
// segments, cursor data are already normalized/prepared — no remapping).
async function buildProjectFromSaved(blob, saved) {
  const { video, videoUrl } = await loadVideoBlob(blob, { muted: false });

  let durationMs = Number(saved.durationMs);
  if (!isFinite(durationMs) || durationMs <= 0) {
    durationMs =
      isFinite(video.duration) && video.duration > 0 ? video.duration * 1000 : 0;
  }
  durationMs = Math.min(durationMs, MAX_DURATION_MS);
  if (!isFinite(durationMs) || durationMs <= 0) {
    throw new Error('Saved project has no usable duration.');
  }

  const settings = { ...defaultSettings(), ...(saved.settings || {}) };
  settings.bgImage = null; // custom images are not serialized
  settings.bgVideo = null; // video backgrounds are not serialized either
  settings.watermarkImage = null;
  if (typeof settings.watermarkImageDataUrl === 'string' && settings.watermarkImageDataUrl.startsWith('data:image/')) {
    const img = new Image();
    img.src = settings.watermarkImageDataUrl;
    settings.watermarkImage = img;
  }
  if (settings.backgroundId === BG_VIDEO_ID) settings.backgroundId = DEFAULT_BACKGROUND_ID;
  // Migrate removed procedural wallpaper ids to the new photographic default.
  if (!settings.backgroundId ||
      (typeof settings.backgroundId === 'string' &&
        !settings.backgroundId.startsWith('custom') &&
        settings.backgroundId !== BG_VIDEO_ID &&
        settings.backgroundId !== CUSTOM_COLOR_ID &&
        settings.backgroundId !== CUSTOM_GRADIENT_ID &&
        settings.backgroundId !== CUSTOM_IMAGE_ID &&
        !WALLPAPER_IDS.has(settings.backgroundId) &&
        !settings.backgroundId.startsWith('solid-'))) {
    settings.backgroundId = DEFAULT_BACKGROUND_ID;
  }
  // Auto-pick a concrete preview divisor for this device + source (UI shows it).
  if (settings.previewScale === 'auto' || settings.previewScale == null) {
    settings.previewScale = autoPreviewScale(video.videoWidth, video.videoHeight);
  }

  const cursorRaw = Array.isArray(saved.cursorRaw) ? saved.cursorRaw : [];
  const clicks = Array.isArray(saved.clicks) ? saved.clicks : [];
  const mouseups = Array.isArray(saved.mouseups) ? saved.mouseups : [];
  const wheels = Array.isArray(saved.wheels) ? saved.wheels : [];
  const keys = Array.isArray(saved.keys) ? saved.keys : [];
  const cursorSmooth = processCursorTrajectory(cursorRaw, {
    clicks,
    mouseups,
    smoothness: settings.cursorSmoothness,
    durationMs,
  });

  const segments =
    Array.isArray(saved.segments) && saved.segments.length > 0
      ? saved.segments.map((s) => {
          if (s && s.type === 'freeze' && Number(s.durationMs) > 0) {
            const fz = {
              type: 'freeze',
              inMs: Number(s.inMs) || 0,
              outMs: Number(s.inMs) || 0,
              freezeMs: Number(s.freezeMs ?? s.inMs) || 0,
              durationMs: Number(s.durationMs),
            };
            if (typeof s.label === 'string' && s.label.trim()) fz.label = s.label.trim();
            return fz;
          }
          const seg = { inMs: s.inMs, outMs: s.outMs };
          if (s.speed != null && Number.isFinite(Number(s.speed)) && Math.abs(Number(s.speed) - 1) >= 1e-4) {
            seg.speed = Number(s.speed);
          }
          if (s.muteAudio) seg.muteAudio = true;
          return seg;
        })
      : [{ inMs: 0, outMs: durationMs }];

  const project = {
    name: saved.name || 'Untitled Project',
    video,
    videoUrl,
    videoBlob: blob,
    videoW: video.videoWidth,
    videoH: video.videoHeight,
    durationMs,
    bounds: saved.bounds || null,
    crop: saved.crop || null,
    webcam: null,
    systemAudio: null,
    music: null,
    waveform: null,
    cursorRaw,
    cursorSmooth,
    clicks,
    mouseups,
    wheels,
    keys,
    trim: { inMs: segments[0].inMs, outMs: segments[segments.length - 1].outMs },
    segments,
    zooms: Array.isArray(saved.zooms) ? saved.zooms.map((z) => ({ ...z })) : [],
    redactions: normalizeRedactions(saved.redactions, durationMs),
    annotations: normalizeAnnotations(saved.annotations, durationMs),
    chapters: normalizeChapters(saved.chapters, durationMs),
    settings,
    cursorExcluded: coerceCursorExcluded(saved.cursorExcluded),
    hasAudio: !!saved.hasAudio,
    hasExported: true, // opening a saved project shouldn't nag about discarding
  };
  bakeCameraPath(project);
  return project;
}

// ----------------------- Phase 4: handoff boot path -------------------------
// The toolbar records, main stores the blob in a temp file, and this window
// opens straight into the editor with that project.
async function openHandoffProject(meta) {
  const data = await window.motion.loadTemp('video');
  if (!data || data.byteLength === 0) {
    throw new Error('The handed-off recording could not be loaded.');
  }
  const blob = new Blob([data], { type: meta.mimeType || 'video/webm' });

  let project;
  if (meta.saved) {
    project = await buildProjectFromSaved(blob, meta.saved);
  } else {
    project = await buildProject({
      videoBlob: blob,
      cursorData: meta.cursor || [],
      clicks: meta.clicks || [],
      mouseups: meta.mouseups || [],
      wheels: meta.wheels || [],
      keys: meta.keys || [],
      bounds: meta.bounds || null,
      duration: meta.duration || 0,
      crop: meta.crop || null,
      cursorExcluded: meta.cursorExcluded,
      micUsed: meta.micUsed,
    });
  }

  if (meta.hasWebcam) {
    try {
      const camData = await window.motion.loadTemp('webcam');
      if (camData && camData.byteLength > 0) {
        const camBlob = new Blob([camData], { type: meta.webcamMimeType || 'video/webm' });
        const { video: camVideo, videoUrl: camUrl } = await loadVideoBlob(camBlob);
        camVideo.loop = false;
        project.webcam = { video: camVideo, url: camUrl, blob: camBlob };
      }
    } catch (err) {
      console.warn('Webcam clip failed to load; continuing without it.', err);
      toast('Webcam clip could not be loaded — continuing without it.', 'error');
    }
  }

  if (meta.hasSystemAudio) {
    try {
      const sysData = await window.motion.loadTemp('systemAudio');
      if (sysData && sysData.byteLength > 0) {
        const sysBlob = new Blob([sysData], { type: meta.systemAudioMimeType || 'audio/webm' });
        const { audio: sysAudioEl, url: sysUrl } = await loadAudioBlob(sysBlob);
        project.systemAudio = {
          audio: sysAudioEl,
          url: sysUrl,
          blob: sysBlob,
          mimeType: meta.systemAudioMimeType || 'audio/webm',
        };
      }
    } catch (err) {
      console.warn('System audio track failed to load; continuing without it.', err);
    }
  }

  if (meta.hasMusic) {
    try {
      const musData = await window.motion.loadTemp('music');
      if (musData && musData.byteLength > 0) {
        const musBlob = new Blob([musData], { type: meta.musicMimeType || 'audio/mpeg' });
        const { audio: musEl, url: musUrl } = await loadAudioBlob(musBlob, { loop: true });
        project.music = {
          audio: musEl,
          url: musUrl,
          blob: musBlob,
          name: meta.musicName || 'Background music',
          ext: meta.musicExt || 'mp3',
          mimeType: meta.musicMimeType || 'audio/mpeg',
        };
      }
    } catch (err) {
      console.warn('Background music track failed to load; continuing without it.', err);
    }
  }

  state.project = project;
  showView('editor');
  initEditor(state.project, { toast });
}

// ------------------------------ Wire up ------------------------------------
function goHome() {
  // Confirm before discarding a recording that was never exported.
  if (state.project && !state.project.hasExported) {
    const ok = window.confirm(
      'This recording has not been exported yet. Discard it and start a new recording?'
    );
    if (!ok) return;
  }
  disposeEditor();
  if (state.project) {
    URL.revokeObjectURL(state.project.videoUrl);
    if (state.project.webcam && state.project.webcam.url) {
      URL.revokeObjectURL(state.project.webcam.url);
    }
    if (state.project.systemAudio && state.project.systemAudio.url) {
      URL.revokeObjectURL(state.project.systemAudio.url);
    }
    if (state.project.music && state.project.music.url) {
      URL.revokeObjectURL(state.project.music.url);
    }
    state.project = null;
  }
  showView('home');
  loadSources();
}

// Last-resort safety net: surface unexpected errors as a toast instead of
// letting the renderer die silently.
window.addEventListener('error', (e) => {
  console.error('Uncaught error', e.error || e.message);
  try {
    toast(`Unexpected error: ${e.message || 'unknown'}`, 'error');
  } catch (_) { /* toast stack unavailable */ }
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('Unhandled rejection', e.reason);
  try {
    const msg = (e.reason && (e.reason.message || e.reason)) || 'unknown';
    toast(`Unexpected error: ${msg}`, 'error');
  } catch (_) { /* toast stack unavailable */ }
});

document.addEventListener('DOMContentLoaded', async () => {
  $('#refresh-sources').addEventListener('click', loadSources);
  $('#start-recording').addEventListener('click', startRecording);
  $('#stop-recording').addEventListener('click', stopRecording);
  $('#back-home').addEventListener('click', goHome);

  const homeQuality = $('#home-quality-preset');
  if (homeQuality) {
    homeQuality.value = PRESET_IDS.includes(state.quality.preset)
      ? state.quality.preset
      : 'balanced';
    homeQuality.addEventListener('change', () => {
      state.quality = saveRecordingQuality({
        ...state.quality,
        preset: homeQuality.value,
      });
    });
  }

  // Boot mode: when a recording (or saved project) was handed off by the
  // toolbar, skip the home view and open the editor directly. Classic
  // launches (`--editor`, or "New recording" later) use the home flow.
  let boot = null;
  try {
    boot = await window.motion.getBoot();
  } catch (_) { /* older preload / classic flow */ }

  if (boot && boot.pending) {
    try {
      await openHandoffProject(boot.pending);
      return;
    } catch (err) {
      console.error('Failed to open handed-off recording', err);
      toast(`Could not open the recording: ${err.message || err}`, 'error');
    }
  }
  showView('home');
  loadSources();
});
