// toolbar.js — the floating recorder toolbar (Phase 4).
//
// Idle pill: close · display picker · area select · camera ▾ · microphone ▾ ·
// open project · record. While recording it collapses to a chip with a timer
// and Stop / Restart / Cancel. On stop, the recording is handed off to the
// main process (temp file) which opens the editor window.

import { startCapture, acquireScreenStreamWithFallback, attachCaptureDrain, waitCaptureSettle } from './recorder.js';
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
import {
  registerCaptureSession,
  unregisterCaptureSession,
  makeBoundedChunkQueue,
  watchTrackHealth,
  stopStreamTracks,
  noteMfReserveFailure,
} from './engine/capturehealth.js';

const $ = (sel) => document.querySelector(sel);

const WEBCAM_MIMES = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
];

const SYSAUDIO_STORAGE_KEY = 'motionlite.sysaudio.v1';
function loadSysAudioPref() {
  try { return localStorage.getItem(SYSAUDIO_STORAGE_KEY) === '1'; } catch (_) { return false; }
}
function saveSysAudioPref(on) {
  try { localStorage.setItem(SYSAUDIO_STORAGE_KEY, on ? '1' : '0'); } catch (_) { /* ignore */ }
}

const state = {
  screens: [],           // screen sources from desktopCapturer
  displaySource: null,   // armed screen source
  crop: null,            // { dip, px, norm, displayId } or null
  camId: null,
  micId: null,
  sysAudio: loadSysAudioPref(),
  recording: null,       // { rec, webcamRec, timer }
  meter: null,           // { stream, ctx, raf }
  busy: false,
  quality: loadRecordingQuality(),
};

// ------------------------- fit the window to the pill -----------------------
// The pill (close · display · area · camera · mic · open · gear · record) is
// wider than the old fixed 680px window, so it was clipped on both ends. After
// layout we MEASURE the visible pill/chip and ask main to size the window's
// WIDTH to fit it (re-centered, bottom-anchored — width-only, so it never
// triggers the transparent-resize corruption). Recomputed whenever the pill
// content changes width (quality label, entering/leaving the recording chip).
let fitScheduled = false;
function fitToolbar() {
  if (fitScheduled) return;
  fitScheduled = true;
  requestAnimationFrame(() => {
    fitScheduled = false;
    if (!(window.motion && window.motion.toolbarFit)) return;
    const pill = document.getElementById('pill-idle');
    const chip = document.getElementById('pill-rec');
    const visible = chip && !chip.classList.contains('hidden') ? chip : pill;
    if (!visible) return;
    // scrollWidth is the content width even when the window currently clips it.
    // + buffer so the drop shadow/border have room on both sides.
    const width = Math.ceil(visible.scrollWidth) + 48;
    window.motion.toolbarFit(width).catch(() => {});
  });
}

// ------------------------------- mini toast ---------------------------------
let toastTimer = 0;
function tbToast(msg, kind = 'error', ms = 3200) {
  const el = $('#tb-toast');
  el.textContent = msg;
  el.classList.toggle('info', kind === 'info');
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// ------------------------------- popovers -----------------------------------
const POPOVERS = ['pop-display', 'pop-camera', 'pop-mic', 'pop-settings'];

async function openPopover(id) {
  const target = document.getElementById(id);
  const willOpen = target.hidden;
  closePopovers();
  if (!willOpen) return;
  // The window is a fixed height tall enough for popovers above the pill — no
  // resize needed (resizing the transparent window corrupts rendering).
  target.hidden = false;
}

function closePopovers() {
  for (const id of POPOVERS) {
    document.getElementById(id).hidden = true;
  }
}

document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.popover') && !e.target.closest('.tb-btn')) closePopovers();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closePopovers();
});

// ------------------------- mouse pass-through -------------------------------
// The toolbar window is a fixed, mostly-transparent height. It ignores mouse
// events by default (clicks fall through to the desktop). Because the window
// was created with `forward: true`, the renderer still receives move events
// while ignoring, so we can flip capture ON whenever the pointer is over
// interactive chrome (pill / recording chip / an open popover) and OFF over
// empty space. This keeps the pill draggable and every button/popover usable
// while never blocking the desktop behind the empty area.
const INTERACTIVE_SEL = '.pill, .chip, .popover';
let toolbarInteractive = null;
function setToolbarInteractive(on) {
  if (toolbarInteractive === on) return;
  toolbarInteractive = on;
  if (window.motion && window.motion.toolbarSetInteractive) {
    window.motion.toolbarSetInteractive(on).catch(() => {});
  }
}
document.addEventListener('mousemove', (e) => {
  setToolbarInteractive(!!(e.target && e.target.closest(INTERACTIVE_SEL)));
});
// Leaving the window entirely → nothing to interact with, let clicks through.
document.addEventListener('mouseleave', () => setToolbarInteractive(false));

// ------------------------------ display picker ------------------------------
function displayIdOf(source) {
  if (!source) return undefined;
  if (source.display_id) return source.display_id;
  return source.isScreen ? source.id.split(':')[1] : undefined;
}

async function loadScreens() {
  try {
    const sources = await window.motion.listSources({ types: ['screen'] });
    state.screens = sources.filter((s) => s.isScreen);
  } catch (err) {
    console.error('Failed to list displays', err);
    tbToast('Could not list displays.');
    return;
  }
  if (!state.displaySource && state.screens.length > 0) {
    state.displaySource = state.screens[0];
  } else if (state.displaySource) {
    // Re-validate the armed display after a refresh.
    const keep = state.screens.find((s) => s.id === state.displaySource.id);
    state.displaySource = keep || state.screens[0] || null;
  }
  renderDisplayGrid();
  syncPillLabels();
}

function renderDisplayGrid() {
  const grid = $('#display-grid');
  grid.innerHTML = '';
  state.screens.forEach((s, i) => {
    const card = document.createElement('button');
    card.className = 'display-card' + (state.displaySource && s.id === state.displaySource.id ? ' selected' : '');
    const img = document.createElement('img');
    img.src = s.thumbnail;
    img.alt = s.name;
    const label = document.createElement('span');
    label.textContent = s.name || `Display ${i + 1}`;
    card.append(img, label);
    card.addEventListener('click', () => {
      const changed = !state.displaySource || state.displaySource.id !== s.id;
      state.displaySource = s;
      if (changed && state.crop) {
        state.crop = null; // crop rect belongs to the previous display
        tbToast('Area selection cleared (display changed).', 'info', 2200);
      }
      renderDisplayGrid();
      syncPillLabels();
      closePopovers();
    });
    grid.appendChild(card);
  });
  if (state.screens.length === 0) {
    grid.innerHTML = '<div style="color:var(--muted);padding:10px;">No displays found.</div>';
  }
}

// ------------------------------ device pickers ------------------------------
async function loadDevices() {
  let devices = [];
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch (err) {
    console.warn('enumerateDevices failed', err);
  }
  const cams = devices.filter((d) => d.kind === 'videoinput');
  const mics = devices.filter((d) => d.kind === 'audioinput');
  renderDeviceList('#camera-list', cams, 'No camera', state.camId, (id) => {
    state.camId = id;
    syncPillLabels();
    closePopovers();
  });
  renderDeviceList('#mic-list', mics, 'No microphone', state.micId, (id) => {
    state.micId = id;
    syncPillLabels();
    closePopovers();
    restartMeter();
  });
}

function renderDeviceList(sel, devices, noneLabel, selectedId, onPick) {
  const wrap = $(sel);
  wrap.innerHTML = '';
  const mk = (label, id) => {
    const btn = document.createElement('button');
    btn.className = 'dev-item' + ((id || null) === (selectedId || null) ? ' selected' : '');
    const check = document.createElement('span');
    check.className = 'check';
    check.textContent = (id || null) === (selectedId || null) ? '✓' : '';
    const name = document.createElement('span');
    name.textContent = label;
    btn.append(check, name);
    btn.addEventListener('click', () => onPick(id));
    wrap.appendChild(btn);
  };
  mk(noneLabel, null);
  devices.forEach((d, i) => {
    mk(d.label || `${noneLabel.includes('camera') ? 'Camera' : 'Microphone'} ${i + 1}`, d.deviceId);
  });
}

function syncPillLabels() {
  $('#tb-display-label').textContent = state.displaySource
    ? (state.displaySource.name || 'Display')
    : 'Display';
  $('#tb-area-label').textContent = state.crop ? 'Area ✓' : 'Area';
  $('#tb-area').classList.toggle('armed', !!state.crop);
  $('#tb-area').title = state.crop
    ? `Recording a ${state.crop.dip.w}×${state.crop.dip.h} area — click to reselect, right-click to clear`
    : 'Record a selected area of the display';

  $('#tb-camera-label').textContent = state.camId ? shortLabel(cachedLabel('cam')) : 'No camera';
  $('#tb-camera').classList.toggle('armed', !!state.camId);
  $('#tb-mic-label').textContent = state.micId ? shortLabel(cachedLabel('mic')) : 'No mic';
  $('#tb-mic').classList.toggle('armed', !!state.micId);

  const sysBtn = $('#tb-sysaudio');
  const sysLbl = $('#tb-sysaudio-label');
  if (sysBtn && sysLbl) {
    sysLbl.textContent = state.sysAudio ? 'System ✓' : 'Sys audio';
    sysBtn.classList.toggle('armed', !!state.sysAudio);
    sysBtn.title = state.sysAudio
      ? 'System audio ON — capturing Windows desktop/app sound as a separate mixer track'
      : 'System audio OFF — click to capture Windows desktop/app sound';
  }

  const qLabel = PRESET_LABELS[state.quality.preset] || 'Balanced';
  $('#tb-quality-label').textContent = state.quality.preset === 'custom' ? 'Custom' : qLabel.slice(0, 4);
  $('#tb-settings').classList.toggle('armed', state.quality.preset !== 'balanced');
  $('#tb-settings').title = `Recording quality: ${qLabel}`;

  // Label widths (display name, quality tag, area ✓) change the pill width;
  // re-fit so the window keeps hugging the pill without clipping.
  fitToolbar();
}

// Cache chosen device labels so the pill can show them without re-querying.
const labelCache = { cam: 'Camera', mic: 'Microphone' };
function cachedLabel(kind) { return labelCache[kind]; }
function shortLabel(s) {
  return (s || '').replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '').trim() || 'On';
}

async function refreshLabelCache() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cam = devices.find((d) => d.deviceId === state.camId && d.kind === 'videoinput');
    const mic = devices.find((d) => d.deviceId === state.micId && d.kind === 'audioinput');
    if (cam) labelCache.cam = cam.label || 'Camera';
    if (mic) labelCache.mic = mic.label || 'Microphone';
  } catch (_) { /* keep cache */ }
}

function persistQuality() {
  state.quality = saveRecordingQuality(state.quality);
  syncPillLabels();
}

function renderQualityUI() {
  $('#rq-hint').textContent = QUALITY_HINT;

  const presetRow = $('#rq-preset-row');
  presetRow.innerHTML = '';
  for (const id of PRESET_IDS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'seg-btn' + (state.quality.preset === id ? ' on' : '');
    btn.textContent = PRESET_LABELS[id];
    btn.addEventListener('click', () => {
      state.quality.preset = id;
      if (id === 'custom') state.quality.advOpen = true;
      persistQuality();
      renderQualityUI();
    });
    presetRow.appendChild(btn);
  }

  const advOn = state.quality.preset === 'custom';
  const advOpen = advOn && state.quality.advOpen !== false;
  const advToggle = $('#rq-adv-toggle');
  const advPanel = $('#rq-adv-panel');
  advToggle.classList.toggle('open', advOpen);
  advToggle.setAttribute('aria-expanded', advOpen ? 'true' : 'false');
  advPanel.hidden = !advOpen;

  const mkSeg = (containerSel, values, key, fmt = (v) => v) => {
    const row = $(containerSel);
    row.innerHTML = '';
    for (const v of values) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const on = Number(state.quality[key]) === v || state.quality[key] === v;
      btn.className = 'seg-btn' + (on ? ' on' : '');
      btn.textContent = fmt(v);
      btn.disabled = !advOn;
      btn.addEventListener('click', () => {
        state.quality[key] = v;
        state.quality.preset = 'custom';
        state.quality.advOpen = true;
        persistQuality();
        renderQualityUI();
      });
      row.appendChild(btn);
    }
  };

  mkSeg('#rq-codec-row', CODEC_OPTIONS, 'codec', (v) => v.toUpperCase());
  mkSeg('#rq-fps-row', FPS_OPTIONS, 'fps', (v) => `${v} fps`);
  mkSeg('#rq-scale-row', SCALE_OPTIONS, 'scale', (v) => `${Math.round(v * 100)}%`);

  const slider = $('#rq-bitrate');
  slider.value = String(state.quality.bitrateMbps);
  slider.disabled = !advOn;
  const resolved = resolvePresetSettings(state.quality);
  const estMbps =
    state.quality.preset === 'custom'
      ? state.quality.bitrateMbps
      : mbpsFor(1920, 1080, resolved.fps, resolved.bpp).toFixed(1);
  $('#rq-bitrate-label').textContent = advOn
    ? `${state.quality.bitrateMbps} Mbps (custom)`
    : `Preset ≈ ${estMbps} Mbps at 1080p`;
}

function onBitrateInput() {
  const slider = $('#rq-bitrate');
  state.quality.bitrateMbps = Number(slider.value);
  state.quality.preset = 'custom';
  state.quality.advOpen = true;
  persistQuality();
  $('#rq-bitrate-label').textContent = `${state.quality.bitrateMbps} Mbps (custom)`;
}

function toggleAdvancedPanel() {
  if (state.quality.preset !== 'custom') {
    state.quality.preset = 'custom';
    state.quality.advOpen = true;
  } else {
    state.quality.advOpen = !state.quality.advOpen;
  }
  persistQuality();
  renderQualityUI();
}

// ------------------------------- mic meter ----------------------------------
async function startMeter() {
  stopMeter();
  if (!state.micId) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: { exact: state.micId } },
      video: false,
    });
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    const bars = document.querySelectorAll('#tb-meter i');
    $('#tb-meter').classList.add('on');

    const meter = { stream, ctx, raf: 0 };
    const tick = () => {
      analyser.getByteFrequencyData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i];
      const level = Math.min(1, (sum / data.length / 140) * 1.6);
      bars.forEach((b, i) => {
        const f = Math.max(0.12, Math.min(1, level * (1.25 - i * 0.12)));
        b.style.height = `${3 + f * 11}px`;
      });
      meter.raf = requestAnimationFrame(tick);
    };
    meter.raf = requestAnimationFrame(tick);
    state.meter = meter;
  } catch (err) {
    console.warn('Mic meter unavailable', err);
    $('#tb-meter').classList.remove('on');
  }
}

function stopMeter() {
  if (!state.meter) {
    $('#tb-meter').classList.remove('on');
    return;
  }
  cancelAnimationFrame(state.meter.raf);
  for (const t of state.meter.stream.getTracks()) t.stop();
  state.meter.ctx.close().catch(() => {});
  state.meter = null;
  $('#tb-meter').classList.remove('on');
}

function restartMeter() {
  if (state.micId) startMeter();
  else stopMeter();
}

// ------------------------------ area selection ------------------------------
async function pickArea() {
  if (!state.displaySource) {
    tbToast('Pick a display first.');
    return;
  }
  closePopovers();
  try {
    const res = await window.motion.selectArea({
      displayId: displayIdOf(state.displaySource),
      initial: state.crop ? state.crop.norm : null,
    });
    if (res) {
      state.crop = res;
      tbToast(`Area set: ${res.dip.w}×${res.dip.h}`, 'info', 2000);
    }
  } catch (err) {
    console.error('Area selection failed', err);
    tbToast('Area selection failed.');
  }
  syncPillLabels();
}

// ------------------------------ webcam capture -------------------------------
function pickWebcamMime() {
  for (const m of WEBCAM_MIMES) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

async function startWebcamCapture(deviceId) {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: {
      deviceId: { exact: deviceId },
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
    },
    audio: false,
  });
  const sessionId = registerCaptureSession('webcam', stream, `webcam:${deviceId}`);
  const mimeType = pickWebcamMime();
  const detachWatchers = stream.getVideoTracks().map((t) => watchTrackHealth(t));
  let rec;
  try {
    rec = new MediaRecorder(stream, {
      mimeType: mimeType || undefined,
      videoBitsPerSecond: 8_000_000,
    });
  } catch (err) {
    for (const d of detachWatchers) d();
    unregisterCaptureSession(sessionId);
    stopStreamTracks(stream);
    throw err;
  }
  const chunks = [];
  const chunkQueue = makeBoundedChunkQueue(chunks, {
    onDrop: (n) => {
      console.warn(`[ARCMOTION CAPTURE] webcam chunk queue overflow, dropped ${n} oldest chunks`);
    },
  });
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunkQueue.push(e.data);
  };
  rec.start(250);
  return {
    async stop() {
      const blob = await new Promise((resolve) => {
        rec.onstop = () => resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
        try {
          if (rec.state !== 'inactive') rec.stop();
          else resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
        } catch (_) {
          resolve(new Blob(chunks, { type: mimeType || 'video/webm' }));
        }
      });
      for (const d of detachWatchers) d();
      stopStreamTracks(stream);
      unregisterCaptureSession(sessionId);
      return blob;
    },
  };
}

// ------------------------------ recording flow -------------------------------
function setRecordingUI(recording) {
  $('#pill-idle').classList.toggle('hidden', recording);
  $('#pill-rec').classList.toggle('hidden', !recording);
  // Idle pill and recording chip differ in width — re-fit on every switch so
  // the pill is never clipped when the toolbar returns after recording.
  fitToolbar();
}

// Hide the recorder window while capturing so the pill/chip can never appear in
// the recording (content-protection alone isn't reliable on DXGI-fallback
// machines). Hiding keeps this renderer — and its MediaRecorder — alive; main
// also arms the global stop/restart/cancel shortcuts. showRecorder() reverses
// it. Both are fail-soft no-ops if the bridge is unavailable.
function hideRecorder() {
  return window.motion && window.motion.setRecorderVisible
    ? window.motion.setRecorderVisible(false).catch(() => {})
    : Promise.resolve();
}
function showRecorder() {
  return window.motion && window.motion.setRecorderVisible
    ? window.motion.setRecorderVisible(true).catch(() => {})
    : Promise.resolve();
}

function startChipTimer() {
  const started = Date.now();
  const el = $('#chip-timer');
  el.textContent = '00:00';
  return setInterval(() => {
    const s = Math.floor((Date.now() - started) / 1000);
    el.textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }, 250);
}

async function beginRecording({ countdown = true } = {}) {
  if (state.busy || state.recording) return;
  if (!state.displaySource) {
    tbToast('Pick a display first.');
    return;
  }
  // Recording quality can also be edited in the editor's sidebar panel, which
  // writes the SAME localStorage config. Re-read it here so this take uses the
  // latest settings even though this (hidden) window wasn't reloaded.
  state.quality = loadRecordingQuality();
  state.busy = true;
  closePopovers();
  stopMeter(); // release the mic so the recorder can grab it cleanly

  let screen = null;
  let screenDrain = null;
  let webcamRec = null;
  try {
    // Acquire the screen stream FIRST, inside the user-gesture window —
    // getDisplayMedia (cursor:'never' path) needs transient activation, which
    // a 3s countdown would burn. Attach a drain sink immediately so MF capture
    // buffers are consumed during countdown (no MediaRecorder yet — early
    // frames are not kept).
    const acquired = await acquireScreenStreamWithFallback(
      state.displaySource,
      state.quality,
      (msg) => tbToast(msg, 'info', 3600),
      { systemAudio: !!state.sysAudio }
    );
    screen = acquired.screen;
    if (acquired.config) state.quality = saveRecordingQuality(acquired.config);
    screenDrain = attachCaptureDrain(screen.stream, 'screen-pre-record');

    if (countdown) {
      await window.motion.runCountdown({
        displayId: displayIdOf(state.displaySource),
        seconds: 3,
      });
    }

    // Webcam is fail-soft: recording proceeds without it on error.
    if (state.camId) {
      try {
        webcamRec = await startWebcamCapture(state.camId);
      } catch (err) {
        console.warn('Webcam capture failed', err);
        tbToast('Camera unavailable — recording without it.', 'info');
        webcamRec = null;
      }
    }

    // Hide the recorder window BEFORE the MediaRecorder starts so neither the
    // idle pill nor the recording chip is ever captured, even for a single
    // frame. This also arms the global stop/restart/cancel shortcuts in main.
    await hideRecorder();

    // Keep the pre-record drain attached until MediaRecorder is live so MF
    // buffers are never orphaned across hide/start. Video drain is
    // non-exclusive and can overlap MediaRecorder briefly.
    const rec = await startCapture(
      state.displaySource,
      state.micId ? { deviceId: state.micId } : false,
      {
        screen,
        systemAudio: !!state.sysAudio,
        quality: state.quality,
        onToast: (msg) => tbToast(msg, 'info', 3600),
      }
    );
    screen = null; // ownership transferred to the recorder
    if (screenDrain) {
      await screenDrain.stop();
      screenDrain = null;
    }
    if (state.micId && !rec.micUsed) {
      tbToast('Microphone unavailable — recording without audio.', 'info');
    }

    state.recording = { rec, webcamRec, timer: startChipTimer() };
    webcamRec = null; // ownership transferred
    setRecordingUI(true);
  } catch (err) {
    console.error('Could not start recording', err);
    tbToast(`Could not start recording: ${err.message || err}`);
    if (screenDrain) {
      try { await screenDrain.stop(); } catch (_) { /* ignore */ }
      screenDrain = null;
    }
    if (screen && screen.stream) {
      stopStreamTracks(screen.stream);
    }
    if (screen && screen.systemAudioStream) {
      stopStreamTracks(screen.systemAudioStream);
    }
    if (webcamRec) {
      try { await webcamRec.stop(); } catch (_) { /* ignore */ }
      webcamRec = null;
    }
    // Bring the toolbar back (and disarm the shortcuts) since capture failed.
    await showRecorder();
    restartMeter();
  } finally {
    state.busy = false;
  }
}

// Stop both recorders. Returns { raw, webcamBlob } or null when discarding.
async function stopRecorders({ discard = false } = {}) {
  const r = state.recording;
  if (!r) return null;
  state.recording = null;
  clearInterval(r.timer);

  let raw = null;
  try {
    raw = await r.rec.stop();
  } catch (err) {
    console.error('Stop failed', err);
    if (!discard) tbToast(`Recording failed: ${err.message || err}`);
  }
  let webcamBlob = null;
  if (r.webcamRec) {
    try {
      webcamBlob = await r.webcamRec.stop();
    } catch (err) {
      console.warn('Webcam stop failed', err);
    }
  }
  if (discard) return null;
  return raw ? { raw, webcamBlob, micUsed: !!(r.rec && r.rec.micUsed) } : null;
}

async function stopAndHandoff() {
  if (state.busy || !state.recording) return;
  state.busy = true;
  $('#chip-stop').disabled = true;

  try {
    const result = await stopRecorders();
    if (!result) {
      setRecordingUI(false);
      await showRecorder();
      restartMeter();
      return;
    }
    const { raw, webcamBlob, micUsed } = result;
    if (!raw.videoBlob || raw.videoBlob.size === 0) {
      tbToast('The recording contained no video data.');
      setRecordingUI(false);
      await showRecorder();
      restartMeter();
      return;
    }

    const meta = {
      mimeType: raw.mimeType,
      webcamMimeType: webcamBlob ? webcamBlob.type || 'video/webm' : null,
      systemAudioMimeType: raw.systemAudioMimeType || 'audio/webm',
      bounds: raw.bounds,
      cursor: raw.cursorData,
      clicks: raw.clicks,
      mouseups: raw.mouseups,
      wheels: raw.wheels,
      keys: raw.keys,
      duration: raw.duration,
      crop: state.crop ? state.crop.norm : null,
      micUsed,
      systemAudioUsed: !!raw.systemAudioUsed,
      cursorExcluded: raw.cursorExcluded !== false,
    };

    const res = await window.motion.handoffRecording({
      video: await raw.videoBlob.arrayBuffer(),
      webcam: webcamBlob ? await webcamBlob.arrayBuffer() : null,
      systemAudio: raw.systemAudioBlob ? await raw.systemAudioBlob.arrayBuffer() : null,
      meta,
    });
    if (!res || !res.ok) {
      tbToast(`Handoff failed: ${(res && res.reason) || 'unknown error'}`);
      // Nothing was handed off — bring the toolbar back so the user isn't
      // stranded with a hidden window.
      await showRecorder();
    }
    // On success main keeps this window hidden and opens the editor (and has
    // unregistered the recording shortcuts). Reset the chip→pill state for the
    // next time the toolbar is shown (after the editor window is closed).
    setRecordingUI(false);
    restartMeter();
  } catch (err) {
    console.error('Handoff failed', err);
    tbToast(`Handoff failed: ${err.message || err}`);
    setRecordingUI(false);
    await showRecorder();
    restartMeter();
  } finally {
    $('#chip-stop').disabled = false;
    state.busy = false;
  }
}

async function restartRecording() {
  if (state.busy || !state.recording) return;
  state.busy = true;
  try {
    await stopRecorders({ discard: true });
    setRecordingUI(false);
    // Let Windows MF / DXGI release capture buffers before re-acquiring.
    await waitCaptureSettle();
  } finally {
    state.busy = false;
  }
  // Fresh take without countdown (per spec: "immediately" after settle).
  await beginRecording({ countdown: false });
}

async function cancelRecording() {
  if (state.busy || !state.recording) return;
  state.busy = true;
  try {
    await stopRecorders({ discard: true });
    setRecordingUI(false);
    // Discarded → return to the visible toolbar (and disarm shortcuts).
    await showRecorder();
    restartMeter();
    tbToast('Recording discarded.', 'info', 1800);
  } finally {
    state.busy = false;
  }
}

// ------------------------------- open project --------------------------------
async function openProject() {
  closePopovers();
  try {
    const res = await window.motion.openProject();
    if (res && !res.ok && res.reason) tbToast(res.reason);
  } catch (err) {
    tbToast(`Could not open project: ${err.message || err}`);
  }
}

// --------------------------------- wire up -----------------------------------
window.addEventListener('error', (e) => {
  console.error('Uncaught error', e.error || e.message);
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('Unhandled rejection', e.reason);
});

document.addEventListener('DOMContentLoaded', () => {
  $('#tb-close').addEventListener('click', () => window.motion.quitApp());
  $('#tb-display').addEventListener('click', async () => {
    await openPopover('pop-display');
    if (!$('#pop-display').hidden) loadScreens();
  });
  $('#tb-area').addEventListener('click', pickArea);
  $('#tb-area').addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (state.crop) {
      state.crop = null;
      syncPillLabels();
      tbToast('Area selection cleared.', 'info', 1600);
    }
  });
  $('#tb-camera').addEventListener('click', async () => {
    await openPopover('pop-camera');
    if (!$('#pop-camera').hidden) loadDevices();
  });
  $('#tb-mic').addEventListener('click', async () => {
    await openPopover('pop-mic');
    if (!$('#pop-mic').hidden) loadDevices();
  });
  $('#tb-sysaudio').addEventListener('click', () => {
    closePopovers();
    state.sysAudio = !state.sysAudio;
    saveSysAudioPref(state.sysAudio);
    syncPillLabels();
    tbToast(
      state.sysAudio
        ? 'System audio capture enabled (separate mixer track).'
        : 'System audio capture disabled.',
      'info',
      1800
    );
  });
  $('#tb-open').addEventListener('click', openProject);
  $('#tb-settings').addEventListener('click', async () => {
    await openPopover('pop-settings');
    if (!$('#pop-settings').hidden) renderQualityUI();
  });
  $('#rq-adv-toggle').addEventListener('click', toggleAdvancedPanel);
  $('#rq-bitrate').addEventListener('input', onBitrateInput);
  $('#tb-record').addEventListener('click', () => beginRecording());

  $('#chip-stop').addEventListener('click', stopAndHandoff);
  $('#chip-restart').addEventListener('click', restartRecording);
  $('#chip-cancel').addEventListener('click', cancelRecording);

  // Global shortcuts (armed in main while the recorder window is hidden) drive
  // the SAME handlers as the chip buttons, so the user can stop/restart/cancel
  // even though the chip is off-screen during recording.
  if (window.motion && window.motion.onRecorderCommand) {
    window.motion.onRecorderCommand(({ action }) => {
      if (action === 'stop') stopAndHandoff();
      else if (action === 'restart') restartRecording();
      else if (action === 'cancel') cancelRecording();
    });
  }

  // Dev/health: fold Chromium MF reserve failures into the capture summary
  // without flooding the console (main already rate-limits its own warn).
  if (window.motion && window.motion.onMfReserveFailure) {
    window.motion.onMfReserveFailure(() => {
      noteMfReserveFailure('ipc');
    });
  }

  // Device hot-plug keeps the pickers fresh next time they open.
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      refreshLabelCache().then(syncPillLabels);
    });
  }

  // When the toolbar regains focus (e.g. after the editor window closes),
  // reload the shared recording-quality config so the pill label + next take
  // reflect any changes made in the editor's sidebar panel.
  window.addEventListener('focus', () => {
    state.quality = loadRecordingQuality();
    syncPillLabels();
    if (!$('#pop-settings').hidden) renderQualityUI();
  });

  loadScreens();
  state.quality = loadRecordingQuality();
  loadDevices().then(refreshLabelCache).then(syncPillLabels);
  // Initial width fit (also runs via syncPillLabels once labels resolve).
  fitToolbar();
});
