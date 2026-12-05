const { app, BrowserWindow, ipcMain, desktopCapturer, screen, dialog, session, globalShortcut, Tray, Menu, Notification, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');
const {
  createAvcMp4Job,
  setDescription,
  writeSample,
  finalizeAvcMp4,
  abortAvcMp4,
} = require('./avcMp4');

// --- Launch modes ------------------------------------------------------------
// Default launch: floating recorder toolbar (Phase 4). The full editor window
// opens only after a recording is handed off. `--editor` restores the classic
// single-window flow (home/source-picker) for debugging.
// ArcMotion is 100% free and local-first — no activation or license gate.
const CLASSIC_MODE = process.argv.includes('--editor');

let editorWin = null;
let toolbarWin = null;
let areaWin = null;
let countdownWin = null;

// --- Cursor tracking state ---------------------------------------------------
// We can only read the global cursor position from the main process, so we poll
// it here at a high rate while a recording is active and hand the samples back
// to the renderer when it stops. This drives the smooth-cursor overlay and the
// auto-zoom engine in the editor.
let cursorTimer = null;
let cursorSamples = [];
let recordStartTime = 0;
let captureBounds = null;

// Optional global mouse-click detection via uiohook-napi (native module).
// It is NOT a hard dependency: if it isn't installed we fall back to
// dwell-based auto-zoom which needs no native code.
let uiohook = null;
let clickSamples = [];
// Auto-director signals (Phase 7): mouse-ups (drags), wheel ticks (scrolls)
// and key timings (typing lock). All optional — empty without uiohook.
let mouseupSamples = [];
let wheelSamples = [];
let keySamples = [];
try {
  // eslint-disable-next-line global-require
  uiohook = require('uiohook-napi');
} catch (_) {
  uiohook = null;
}

// --- Recording handoff state --------------------------------------------------
// The toolbar renderer records the video; on stop it hands the blob (as an
// ArrayBuffer) to main, which writes it to a temp file. The editor renderer
// then pulls the file back through `project:load-temp`. Temp files are more
// robust than shuttling multi-GB buffers through a second IPC hop, and they
// are cleaned up on quit.
let pendingProject = null; // { meta, videoPath, webcamPath, sysAudioPath, musicPath }
const tempFiles = new Set();

function writeTemp(prefix, buffer, ext = 'webm') {
  const safeExt = String(ext || 'webm').replace(/[^a-z0-9]/gi, '') || 'webm';
  const p = path.join(os.tmpdir(), `motionlite-${prefix}-${Date.now()}-${Math.round(Math.random() * 1e6)}.${safeExt}`);
  fs.writeFileSync(p, Buffer.from(new Uint8Array(buffer)));
  tempFiles.add(p);
  return p;
}

function cleanTempFiles() {
  for (const p of tempFiles) {
    try { fs.unlinkSync(p); } catch (_) { /* already gone */ }
  }
  tempFiles.clear();
}

// --- Windows ------------------------------------------------------------------
// Default/starting width. The pill (close · display · area · camera · mic ·
// open · gear · record) is WIDER than the old 680px, which clipped both ends.
// The renderer measures the pill after layout and asks main to fit the window
// to it via `toolbar:fit` (width-only, re-centered, bottom-anchored). This
// generous default avoids an initial clip flash before the first measurement.
const TOOLBAR_W = 940;
const TOOLBAR_MIN_W = 460;
// The toolbar window is created at a FIXED height tall enough to hold the pill
// AND any popover above it. Its HEIGHT never changes — resizing the height of a
// transparent, frameless window on Windows corrupts the compositor. Its WIDTH
// is adjusted (re-centered on the work area) only to fit the pill so nothing is
// clipped; width-only, centered changes are safe. The pill stays
// bottom-anchored inside #stage (align-items:flex-end); empty area is
// click-through.
const TOOLBAR_H = 520;
// Current window width — updated by `toolbar:fit`. Kept module-level so
// (re)creating the window and re-centering use the last fitted width.
let toolbarWidth = TOOLBAR_W;

function toolbarBounds(height, width = toolbarWidth) {
  const wa = screen.getPrimaryDisplay().workArea;
  const w = Math.round(Math.min(Math.max(Number(width) || TOOLBAR_W, TOOLBAR_MIN_W), wa.width));
  return {
    x: Math.round(wa.x + (wa.width - w) / 2),
    y: Math.round(wa.y + wa.height - height - 14),
    width: w,
    height,
  };
}

function createToolbarWindow() {
  if (toolbarWin && !toolbarWin.isDestroyed()) {
    toolbarWin.show();
    return toolbarWin;
  }
  const b = toolbarBounds(TOOLBAR_H);
  toolbarWin = new BrowserWindow({
    ...b,
    frame: false,
    thickFrame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    title: 'ArcMotion Recorder',
    icon: appIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The toolbar window is HIDDEN during active recording (see
      // toolbar:set-visible) so the pill/chip can never be captured on
      // machines where content-protection isn't honored (DXGI fallback).
      // The MediaRecorder keeps running in this hidden renderer, so we must
      // NOT throttle it while backgrounded/occluded.
      backgroundThrottling: false,
    },
  });
  toolbarWin.setAlwaysOnTop(true, 'screen-saver');
  // Exclude the toolbar from screen capture where the OS supports it
  // (Windows: WDA_EXCLUDEFROMCAPTURE) so the pill/chip never shows up in
  // the recording.
  try { toolbarWin.setContentProtection(true); } catch (_) { /* unsupported */ }
  // The window is tall but mostly transparent. Ignore mouse events by default
  // so clicks on the empty area pass through to the desktop; `forward: true`
  // keeps delivering move events to the renderer so it can re-enable
  // interaction (via toolbar:set-interactive) when the pointer is over the
  // pill/chip/popover. See toolbar.js.
  try { toolbarWin.setIgnoreMouseEvents(true, { forward: true }); } catch (_) { /* unsupported */ }
  toolbarWin.loadFile(path.join(__dirname, '..', 'src', 'toolbar.html'));
  toolbarWin.on('closed', () => { toolbarWin = null; });
  attachCaptureConsoleWatch(toolbarWin);
  if (process.argv.includes('--dev')) {
    toolbarWin.webContents.openDevTools({ mode: 'detach' });
  }
  return toolbarWin;
}

function openMainWindows() {
  if (CLASSIC_MODE) createEditorWindow();
  else createToolbarWindow();
}

// ArcMotion is 100% free — always allow all features with no activation gate.
function requireLicensed() {
  return true;
}

function bootApp() {
  openMainWindows();
}

function createEditorWindow() {
  if (editorWin && !editorWin.isDestroyed()) {
    editorWin.show();
    editorWin.focus();
    return editorWin;
  }
  editorWin = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#1c1c1e',
    title: 'ArcMotion',
    autoHideMenuBar: true,
    icon: appIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  editorWin.loadFile(path.join(__dirname, '..', 'src', 'index.html'));
  editorWin.on('closed', () => {
    editorWin = null;
    // In toolbar mode, closing the editor returns the user to the (hidden)
    // toolbar instead of leaving an invisible zombie process behind.
    if (!CLASSIC_MODE && toolbarWin && !toolbarWin.isDestroyed()) {
      toolbarWin.show();
    }
  });
  attachCaptureConsoleWatch(editorWin);
  if (process.argv.includes('--dev')) {
    editorWin.webContents.openDevTools({ mode: 'detach' });
  }
  return editorWin;
}

function findDisplay(displayId) {
  const displays = screen.getAllDisplays();
  return displays.find((d) => String(d.id) === String(displayId)) || screen.getPrimaryDisplay();
}

app.whenReady().then(() => {
  // Phase 5: route getDisplayMedia() to the armed desktop source. This lets
  // renderers request { cursor: 'never' }. On platforms that honor it, the OS
  // cursor is omitted from the stream. On Windows, Chromium often still bakes
  // the cursor in — the renderer reports cursorExcluded:false and the
  // compositor's CursorEraser removes it before drawing the synthetic cursor.
  // Recording is never blocked when exclusion is unverified.
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 0, height: 0 },
      });
      const src =
        sources.find((s) => s.id === armedCaptureSourceId) ||
        sources.find((s) => s.id.startsWith('screen')) ||
        sources[0];
      if (src) {
        if (armedSystemAudio && request && request.audioRequested && process.platform === 'win32') {
          callback({ video: src, audio: 'loopback' });
        } else {
          callback({ video: src });
        }
      } else {
        callback(null);
      }
    } catch (err) {
      console.error('display-media handler failed:', err);
      try { callback(null); } catch (_) { /* already settled */ }
    }
  });

  bootApp();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      bootApp();
    }
  });
});

app.on('window-all-closed', () => {
  stopCursorTracking();
  destroyRecorderTray();
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  stopCursorTracking();
  cleanTempFiles();
  destroyRecorderTray();
  try { globalShortcut.unregisterAll(); } catch (_) { /* nothing registered */ }
});

// --- IPC: app/boot -----------------------------------------------------------
ipcMain.handle('app:get-boot', () => ({
  classic: CLASSIC_MODE,
  pending: pendingProject ? pendingProject.meta : null,
}));

ipcMain.handle('app:quit', () => {
  app.quit();
});

// Deprecated no-op: the toolbar window HEIGHT is fixed and never resizes
// (resizing the height of a transparent frameless window on Windows corrupts
// rendering). Kept as a harmless no-op for backward compatibility.
ipcMain.handle('toolbar:resize', () => {});

// Fit the toolbar window WIDTH to the measured pill/chip so neither end is
// clipped. Width-only, re-centered on the work area and bottom-anchored — this
// does NOT trigger the transparent-resize corruption (that was height +
// popover). Clamped to a sane range ≤ the display work area. Skips redundant
// resizes so we never thrash setBounds during interaction.
ipcMain.handle('toolbar:fit', (_evt, { width } = {}) => {
  if (!requireLicensed()) return;
  if (!toolbarWin || toolbarWin.isDestroyed()) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const w = Math.round(Math.min(Math.max(Number(width) || TOOLBAR_W, TOOLBAR_MIN_W), wa.width));
  if (w === toolbarWidth) {
    const cur = toolbarWin.getBounds();
    if (cur.width === w) return; // already the right size
  }
  toolbarWidth = w;
  try { toolbarWin.setBounds(toolbarBounds(TOOLBAR_H, w)); } catch (_) { /* unsupported */ }
});

// Toggle whether the toolbar window captures mouse events. The renderer calls
// this on pointer enter/leave of interactive UI: when the pointer is over the
// pill/chip/popover we capture (so drags + clicks work), otherwise we ignore
// (so clicks pass through to the desktop behind the transparent window).
ipcMain.handle('toolbar:set-interactive', (_evt, { interactive } = {}) => {
  if (!requireLicensed()) return;
  if (!toolbarWin || toolbarWin.isDestroyed()) return;
  try {
    toolbarWin.setIgnoreMouseEvents(!interactive, { forward: true });
  } catch (_) { /* unsupported */ }
});

// --- IPC: hide/show the recorder window during capture -----------------------
// content-protection (WDA_EXCLUDEFROMCAPTURE) is only honored by Windows
// Graphics Capture; on machines that fall back to DXGI Desktop Duplication the
// "excluded" pill/chip is still recorded. The reliable fix is to HIDE the
// toolbar window while recording: hiding keeps the renderer (and its
// MediaRecorder) alive but removes the window from the screen and from EVERY
// capture path. Because the visible Stop/Restart/Cancel chip disappears while
// hidden, we register global shortcuts (below) so the user can still control
// the recording.
const RECORDER_SHORTCUTS = {
  'CommandOrControl+Shift+S': 'stop',
  'CommandOrControl+Shift+R': 'restart',
  'CommandOrControl+Shift+X': 'cancel',
};
let recorderShortcutsActive = false;

function sendRecorderCommand(action) {
  if (toolbarWin && !toolbarWin.isDestroyed()) {
    toolbarWin.webContents.send('recorder:command', { action });
  }
}

// --- System tray while recording ---------------------------------------------
// During capture the toolbar window is HIDDEN (so the pill/chip can never be
// recorded), leaving only global hotkeys. That made stopping feel invisible
// ("does it run forever?"). A system Tray icon — which is NEVER part of the
// captured surface — gives an always-findable Stop/Restart/Cancel control that
// mirrors the hotkeys and the chip. It is created when recording starts and
// destroyed on every end path (stop/cancel/restart-collapse/error/quit) so it
// can never leak.
let tray = null;

// Embedded 32px PNG: exact ArcMotion mark on dark tile. Used when packaged
// builds omit build/ and as a last-resort tray fallback.
const TRAY_ICON_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAGEElEQVR42sVXXUyUVxp+zjkzw1+WYWBmGBm+4Wd+xBWoYIkLipIqN8aKNLvdXkK8oZrVjdkm3RiTtV3rhYn10nqxbFI06SZKabSb+gvjJsYFRBdRGFlghIEh7MwynXaG75vvnLMXStIQdCFafC5PvpznOc973vN+D8EyKCx0SfwMmJp6SpaukbUgfpkQutbkS7noWpMvFUHxhkFWe3rGGAcAzjlbXLPb7aGNG385pSjKgsFgkNPT02l37tzxxWLf51FKhRDihQc1rJSYUsqllHSR2GKxzO7atTPQ2Lgry+PxeLxe7xZd12EwPNsyFArNfv75Gf9XX/1tO2OM/1TwqhyglAopJZFSEgCorq7+V1PT3vi77+4pt9ls5uHhYXg8HjDG5MjIiLDb7cjJySGUUgoAH3/8x57z5y/seJEI+v/sFkJQKSWpq6vrPX/+y/tdXZ2V+/Y1bbXZbObr169zo9HIGWOSEEKmpqaYyWRiUkoqhBDBYJB/+GHb1uLi4uCLykBfRs45Zxs2bHjU0fHlvRMnPq3ZtGnTpoWFBRmNRvmDBw9kOBxmbrebEUII5xzDw8MwGAxgjMHv99MbN27IoqIiwwcf/HZi0cEVCVgkb21t6fnmm699O3ZsryaEiHPnznFd18nY2Bi7du0aaW5uht/vx5MnT6BpGgYGBpCeno6zZ8/i9OnTaGlpoVJKWVv7K4VSmlrVHTh06HfdH330hwYppRRCCMYYa2trg8vlwvj4OI4dOwaXywVN03Dw4EGMjo4iGAyisrISXV1duHjxIgoLC2VaWhopKChIvffer59OTEy4V+RARUXF4OHDhxpisRiPRCKYmZlhY2NjKCsrw9GjR+HxeGC32zE0NIRbt25hdHQU3d3dGB8fR1dXF4xGI06dOgVVVYnX65VWq9WgKEpkxW1YU/N2ZG5uTs7OzspYLEbm5uagqira29uRkZGBxsZGCCFgtVoxNDSEaDT6bLPn9VdVFSMjI+jr60NaWprweDw8N9eirVjAwMB9i9PpJA6HgxBCBKWU+v1+rF+//vkzWgghBILBIJxOJ/Ly8mA2mxGLxaDrOrxeL0KhEPLz87F582YwxkwOh0Nf9r5lZ5v/tHQxHA47EolEd0PDjlJCCOnt7dUDgQDZv38/SSQSUFUVZWVlyM3Nhd/vh8/nw5EjR5CRkQGbzYb6+np0dHTg6tWr0HWdFxUV0d7evuDdu/8sXnEXfPHFuYbDh39/e3JyMupwOAwtLS2Ec67v3r1bJJNJMMZw7949bNu2DQcOHEBmZiba2tpw5coVaJomGWP8+PHj8Hq9xvn5eZJMJrHiNuScM8YYv3Sps37Pnr3qd99d7Zmdnf3e7XYbamtrqclkEslkUq+rqxM+nw+cc5hMJjgcDsk55ydPniQzMzOMcw7OxdjExEQgFArRFZcAAKSUlDHGE4lEdk9PT/GlS52RSCTSn59v5+vWrctzOp2UMUZSqZQAIFVVlQUFBZQ+mz4Lg4MP71+4cCHw6NGjmMulpA8OPtQCgSeuVc8CQoiklIrFd5xSmqqqqhpsatr7486d77hdLlcBAOi6jkQiEe/s/PrBt9/+3cS5TsvLy3/w+bzGwkIl+8yZM3pvb1/VqqehlJJwzhkhRDLGuK7rxv7+/ur+/n589tnJH8vK1g+2trYmNE0Tn3zyaWk8Ht+qKMq/S0pKIoQQEEJht9t/EY//kHylcSylJLquGxYdIYQITdPSrVZroqSk2JKVlWU+ceLPE5cvXx4NhULZ77//G7l9e32VxWIxJ5NJNRKJ/PeVBPxUyHNXjIqijLW3/2VLIBAI+3y+/JycnIzm5n3Zk5OT/1EUxQoAqVSKRyLR+Xg8nvVaBACAEIJSSsX09HRRe/tf/W53aS4hRI3FYqrZbE6XElJKCc55ymg0GsPhcHRhYcH2Wn7JlkN5+caHmpZiFRXlc5mZWfKttypNpaWlOTU1b28QQqC1df/dmzdvbvlZBBBC5NJZbzAYkhaLZb65eV/g8ePHmbdv/6Nmue9emwOvArpcXForTE09JW88F9AXhca1yof0Zcl1LcIpedPx/H8KOfi/VdztTAAAAABJRU5ErkJggg==';

function appIconPath() {
  const candidates = [
    path.join(__dirname, '..', 'src', 'assets', 'icon.ico'),
    path.join(__dirname, '..', 'build', 'icon.ico'),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (_) { /* continue */ }
  }
  return undefined;
}

function trayIconImage() {
  // Prefer packaged/dev ICO; then transparent logo PNG; then embedded mark.
  for (const p of [
    path.join(__dirname, '..', 'src', 'assets', 'icon.ico'),
    path.join(__dirname, '..', 'build', 'icon.ico'),
    path.join(__dirname, '..', 'src', 'assets', 'logo.png'),
  ]) {
    try {
      const img = nativeImage.createFromPath(p);
      if (img && !img.isEmpty()) return img;
    } catch (_) { /* try next */ }
  }
  try {
    return nativeImage.createFromBuffer(Buffer.from(TRAY_ICON_PNG, 'base64'));
  } catch (_) {
    return nativeImage.createEmpty();
  }
}

function createRecorderTray() {
  if (tray) return;
  try {
    tray = new Tray(trayIconImage());
    tray.setToolTip('ArcMotion — recording');
    const menu = Menu.buildFromTemplate([
      { label: 'Stop (Ctrl+Shift+S)', click: () => sendRecorderCommand('stop') },
      { label: 'Restart (Ctrl+Shift+R)', click: () => sendRecorderCommand('restart') },
      { label: 'Cancel (Ctrl+Shift+X)', click: () => sendRecorderCommand('cancel') },
    ]);
    tray.setContextMenu(menu);
    // Left-click = Stop (the primary action). On Windows a plain click also
    // opens the context menu when one is set, but the click handler still fires
    // first so a single click stops.
    tray.on('click', () => sendRecorderCommand('stop'));
  } catch (err) {
    console.warn('Could not create recorder tray:', err);
    tray = null;
  }
}

function destroyRecorderTray() {
  if (!tray) return;
  try { tray.destroy(); } catch (_) { /* already gone */ }
  tray = null;
}

function notifyRecordingStarted() {
  try {
    if (Notification.isSupported && Notification.isSupported()) {
      new Notification({
        title: 'Recording started',
        body: 'Press Ctrl+Shift+S to stop · or use the ArcMotion tray icon',
        silent: false,
      }).show();
    }
  } catch (_) { /* notifications unavailable — ignore */ }
}

function registerRecorderShortcuts() {
  if (recorderShortcutsActive) return; // guard against double-registration
  recorderShortcutsActive = true;
  for (const [accel, action] of Object.entries(RECORDER_SHORTCUTS)) {
    try {
      const ok = globalShortcut.register(accel, () => sendRecorderCommand(action));
      if (!ok) console.warn(`Could not register recorder shortcut ${accel}`);
    } catch (err) {
      console.warn(`Failed to register recorder shortcut ${accel}:`, err);
    }
  }
  // Recording is now live (this fires AFTER the countdown, when the window is
  // hidden). Surface the always-findable tray control + a start notification.
  createRecorderTray();
  notifyRecordingStarted();
}

function unregisterRecorderShortcuts() {
  if (!recorderShortcutsActive) return;
  recorderShortcutsActive = false;
  for (const accel of Object.keys(RECORDER_SHORTCUTS)) {
    try { globalShortcut.unregister(accel); } catch (_) { /* already gone */ }
  }
  // Every end path (stop/handoff, cancel, error) routes through here — tear the
  // tray down so nothing lingers after recording ends.
  destroyRecorderTray();
}

// Toggle recorder-window visibility. Hiding also arms the global recording
// shortcuts; showing disarms them. This is the primary guarantee that the
// recorder UI stays out of the capture.
ipcMain.handle('toolbar:set-visible', (_evt, { visible } = {}) => {
  if (!requireLicensed()) return;
  if (!toolbarWin || toolbarWin.isDestroyed()) return;
  if (visible) {
    unregisterRecorderShortcuts();
    try { toolbarWin.show(); } catch (_) { /* unsupported */ }
  } else {
    try { toolbarWin.hide(); } catch (_) { /* unsupported */ }
    registerRecorderShortcuts();
  }
});

// --- IPC: arm a capture source for getDisplayMedia ---------------------------
// The renderer "arms" the source it wants, then calls getDisplayMedia(); the
// display-media request handler above resolves to the armed source without
// showing any picker UI.
let armedCaptureSourceId = null;
let armedSystemAudio = false;
/** True while a MediaRecorder capture session is active (toolbar/classic). */
let captureActive = false;
/** Count of Chromium MF "Failed to reserve output capture buffer" observations. */
let mfReserveFailureCount = 0;
let mfReserveFailureLastAt = 0;

const MF_RESERVE_RE = /Failed to reserve output capture buffer/i;

function noteMfReserveFailure(source = 'main') {
  mfReserveFailureCount += 1;
  mfReserveFailureLastAt = Date.now();
  // Rate-limited main-process breadcrumb (full summary is renderer-side).
  if (mfReserveFailureCount === 1 || mfReserveFailureCount % 25 === 0) {
    console.warn(
      `[ARCMOTION CAPTURE] MF reserve failure #${mfReserveFailureCount} (${source})`
    );
  }
  if (toolbarWin && !toolbarWin.isDestroyed()) {
    try {
      toolbarWin.webContents.send('capture:mf-reserve-failure', {
        count: mfReserveFailureCount,
        source,
      });
    } catch (_) { /* ignore */ }
  }
}

function attachCaptureConsoleWatch(win) {
  if (!win || win.isDestroyed()) return;
  win.webContents.on('console-message', (_e, _level, message) => {
    if (typeof message === 'string' && MF_RESERVE_RE.test(message)) {
      noteMfReserveFailure('console-message');
    }
  });
}

ipcMain.handle('capture:arm', (_evt, { sourceId, systemAudio } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  armedCaptureSourceId = sourceId || null;
  armedSystemAudio = !!systemAudio;
  return { ok: true, systemAudio: armedSystemAudio };
});

ipcMain.handle('capture:set-active', (_evt, { active } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  captureActive = !!active;
  if (!captureActive) {
    // End-of-take: surface a compact main-process tally when failures were seen.
    if (mfReserveFailureCount > 0) {
      console.info(
        `ARCMOTION CAPTURE HEALTH (main)\n` +
          `  mf_reserve_failures: ${mfReserveFailureCount}` +
          (mfReserveFailureLastAt
            ? ` (last ${Date.now() - mfReserveFailureLastAt}ms ago)`
            : '')
      );
    }
  }
  return { ok: true, active: captureActive };
});

ipcMain.handle('capture:get-health', () => {
  if (!requireLicensed()) {
    return { active: false, mfReserveFailures: 0, mfReserveLastAt: null, reason: 'not_licensed' };
  }
  return {
    active: captureActive,
    mfReserveFailures: mfReserveFailureCount,
    mfReserveLastAt: mfReserveFailureLastAt,
  };
});

// --- IPC: list capturable sources -------------------------------------------
ipcMain.handle('sources:list', async (_evt, opts = {}) => {
  if (!requireLicensed()) return [];
  const sources = await desktopCapturer.getSources({
    types: opts.types || ['screen', 'window'],
    thumbnailSize: { width: 320, height: 200 },
    fetchWindowIcons: false,
  });
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    display_id: s.display_id,
    thumbnail: s.thumbnail.toDataURL(),
    isScreen: s.id.startsWith('screen'),
  }));
});

// --- IPC: display metrics (pre-capture, no side effects) ---------------------
// Lets the renderer size its getUserMedia constraints to the display's full
// physical pixel resolution before capture starts.
ipcMain.handle('display:bounds', (_evt, { displayId } = {}) => {
  if (!requireLicensed()) return null;
  const display = findDisplay(displayId);
  const b = display.bounds;
  const scale = display.scaleFactor || 1;
  return {
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    scale,
    pxWidth: Math.round(b.width * scale),
    pxHeight: Math.round(b.height * scale),
  };
});

// --- IPC: recording lifecycle -----------------------------------------------
ipcMain.handle('recording:start', async (_evt, { displayId, recordingStartTime } = {}) => {
  // Cursor polling is local — don't require a live license revalidation here.
  // A flaky network at record-start used to return null bounds, which wiped
  // every interaction sample and left the auto-director with nothing to plan.
  if (!requireLicensed()) return null;
  cursorSamples = [];
  clickSamples = [];
  mouseupSamples = [];
  wheelSamples = [];
  keySamples = [];
  // Single monotonic origin shared with MediaRecorder (passed from renderer).
  recordStartTime =
    Number.isFinite(recordingStartTime) && recordingStartTime > 0
      ? recordingStartTime
      : Date.now();

  // Figure out which display we are capturing so we can map global cursor
  // coordinates into the recorded frame's pixel space.
  const display = findDisplay(displayId);
  const b = display.bounds;
  const scale = display.scaleFactor || 1;
  captureBounds = {
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    scale,
    // pixel dimensions of the actual captured video
    pxWidth: Math.round(b.width * scale),
    pxHeight: Math.round(b.height * scale),
    // Wall-clock moment polling began, so the renderer can align the cursor
    // samples with the MediaRecorder's t=0 (see startCapture in recorder.js).
    startTime: recordStartTime,
  };

  startCursorTracking();
  return captureBounds;
});

ipcMain.handle('recording:stop', () => {
  if (!requireLicensed()) return null;
  if (!requireLicensed()) return null;
  stopCursorTracking();
  return {
    bounds: captureBounds,
    cursor: cursorSamples,
    clicks: clickSamples,
    // Extra interaction signals for the auto-director (empty when the
    // optional uiohook hook is unavailable — everything degrades gracefully).
    mouseups: mouseupSamples,
    wheels: wheelSamples,
    keys: keySamples,
    duration: Date.now() - recordStartTime,
  };
});

function pushCursorSample(x, y, buttons = 0) {
  cursorSamples.push({
    t: Date.now() - recordStartTime,
    x,
    y,
    buttons,
  });
}

function startCursorTracking() {
  stopCursorTracking();
  let lastButtons = 0;
  let hookMoves = false;

  if (uiohook && uiohook.uIOhook) {
    try {
      const hook = uiohook.uIOhook;
      // Remove stale listeners from a previous session before re-registering,
      // otherwise every restart would double-report events.
      for (const ev of ['mousemove', 'mousedown', 'mouseup', 'wheel', 'keydown']) {
        try { hook.removeAllListeners(ev); } catch (_) { /* older versions */ }
      }
      // High-frequency native mouse events (preferred over polling).
      hook.on('mousemove', (e) => {
        hookMoves = true;
        lastButtons = e.buttons || 0;
        pushCursorSample(e.x, e.y, lastButtons);
      });
      hook.on('mousedown', (e) => {
        lastButtons = e.buttons || 0;
        pushCursorSample(e.x, e.y, lastButtons);
        clickSamples.push({
          t: Date.now() - recordStartTime,
          x: e.x,
          y: e.y,
          button: e.button,
          buttons: lastButtons,
        });
      });
      // Auto-director signals: mouse-ups (drag detection), wheel ticks
      // (scroll suppression) and key TIMINGS ONLY (typing lock). Keycodes are
      // deliberately never stored — the editor needs rhythm, not content.
      hook.on('mouseup', (e) => {
        lastButtons = e.buttons || 0;
        pushCursorSample(e.x, e.y, lastButtons);
        mouseupSamples.push({
          t: Date.now() - recordStartTime,
          x: e.x,
          y: e.y,
          button: e.button,
          buttons: lastButtons,
        });
      });
      hook.on('wheel', (e) => {
        wheelSamples.push({
          t: Date.now() - recordStartTime,
          x: e.x,
          y: e.y,
        });
      });
      hook.on('keydown', (e) => {
        const sample = { t: Date.now() - recordStartTime };
        if (e && typeof e.keycode === 'number') {
          sample.keycode = e.keycode;
          if (e.ctrlKey) sample.ctrlKey = true;
          if (e.shiftKey) sample.shiftKey = true;
          if (e.altKey) sample.altKey = true;
          if (e.metaKey) sample.metaKey = true;
        }
        keySamples.push(sample);
      });
      hook.start();
    } catch (_) {
      /* ignore hook failures */
    }
  }

  // Fallback poll when uiohook is absent (~120Hz).
  cursorTimer = setInterval(() => {
    if (hookMoves) return;
    const p = screen.getCursorScreenPoint();
    pushCursorSample(p.x, p.y, lastButtons);
  }, 8);
}

function stopCursorTracking() {
  if (cursorTimer) {
    clearInterval(cursorTimer);
    cursorTimer = null;
  }
  if (uiohook && uiohook.uIOhook) {
    try {
      uiohook.uIOhook.stop();
    } catch (_) {
      /* ignore */
    }
  }
}

// --- IPC: recording handoff (toolbar → main → editor) -------------------------
// Payload: { video: ArrayBuffer, webcam?: ArrayBuffer, systemAudio?: ArrayBuffer, meta: {...} }.
// Writes the blobs to temp files, remembers them as the pending project, then
// opens the editor window (which pulls the data back via app:get-boot +
// project:load-temp) and hides the toolbar.
ipcMain.handle('recording:handoff', (_evt, { video, webcam, systemAudio, meta } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  if (!video || video.byteLength === 0) {
    return { ok: false, reason: 'empty recording' };
  }
  // Replace any previous pending temp files (never unlink user's saved project files).
  if (pendingProject) {
    for (const p of [
      pendingProject.videoPath,
      pendingProject.webcamPath,
      pendingProject.sysAudioPath,
      pendingProject.musicPath,
    ]) {
      if (!p || !tempFiles.has(p)) continue;
      try { fs.unlinkSync(p); } catch (_) {}
      tempFiles.delete(p);
    }
  }
  const videoPath = writeTemp('video', video);
  let webcamPath = null;
  if (webcam && webcam.byteLength > 0) {
    webcamPath = writeTemp('webcam', webcam);
  }
  let sysAudioPath = null;
  if (systemAudio && systemAudio.byteLength > 0) {
    sysAudioPath = writeTemp('sysaudio', systemAudio);
  }
  pendingProject = {
    meta: {
      ...(meta || {}),
      hasWebcam: !!webcamPath,
      hasSystemAudio: !!sysAudioPath,
    },
    videoPath,
    webcamPath,
    sysAudioPath,
    musicPath: null,
  };
  // Recording is over: drop the global shortcuts and keep the toolbar hidden
  // while the editor takes over.
  unregisterRecorderShortcuts();
  createEditorWindow();
  if (toolbarWin && !toolbarWin.isDestroyed()) toolbarWin.hide();
  return { ok: true };
});

// Editor pulls the temp file(s) back as a Buffer (arrives in the renderer as a
// Uint8Array, which goes straight into a Blob).
ipcMain.handle('project:load-temp', (_evt, { which } = {}) => {
  if (!requireLicensed()) return null;
  if (!pendingProject) return null;
  const p =
    which === 'webcam' ? pendingProject.webcamPath
    : which === 'systemAudio' ? pendingProject.sysAudioPath
    : which === 'music' ? pendingProject.musicPath
    : pendingProject.videoPath;
  if (!p || !fs.existsSync(p)) return null;
  return fs.readFileSync(p);
});

// Pick a local audio file for the Background Music track.
ipcMain.handle('audio:pick-music', async (evt) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const parent = BrowserWindow.fromWebContents(evt.sender);
  const { canceled, filePaths } = await dialog.showOpenDialog(parent || undefined, {
    title: 'Choose background music',
    properties: ['openFile'],
    filters: [
      { name: 'Audio files', extensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'webm'] },
      { name: 'All files', extensions: ['*'] },
    ],
  });
  if (canceled || !filePaths || !filePaths[0]) return { ok: false, canceled: true };
  try {
    const filePath = filePaths[0];
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return { ok: false, reason: 'Audio file is empty' };
    if (stat.size > 150 * 1024 * 1024) {
      return { ok: false, reason: 'Music file exceeds 150 MB limit' };
    }
    const ext = path.extname(filePath).replace(/^\./, '').toLowerCase() || 'mp3';
    const mimeMap = {
      mp3: 'audio/mpeg',
      wav: 'audio/wav',
      m4a: 'audio/mp4',
      aac: 'audio/aac',
      ogg: 'audio/ogg',
      flac: 'audio/flac',
      webm: 'audio/webm',
    };
    const data = fs.readFileSync(filePath);
    return {
      ok: true,
      name: path.basename(filePath),
      ext,
      mimeType: mimeMap[ext] || 'audio/mpeg',
      data,
    };
  } catch (err) {
    return { ok: false, reason: err.message || String(err) };
  }
});

// --- IPC: area selection overlay ----------------------------------------------
let areaResolve = null;
let areaDisplay = null;

function settleArea(result) {
  if (areaResolve) {
    areaResolve(result);
    areaResolve = null;
  }
  if (areaWin && !areaWin.isDestroyed()) {
    const w = areaWin;
    areaWin = null;
    w.close();
  }
  areaDisplay = null;
}

ipcMain.handle('area:select', (_evt, { displayId, initial } = {}) => {
  if (!requireLicensed()) return null;
  settleArea(null); // close any stale overlay first
  const display = findDisplay(displayId);
  areaDisplay = display;
  const b = display.bounds;

  return new Promise((resolve) => {
    areaResolve = resolve;
    areaWin = new BrowserWindow({
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      frame: false,
      thickFrame: false,
      transparent: true,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      enableLargerThanScreen: true,
      title: 'Select area',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        additionalArguments: [
          `--motion-area-initial=${encodeURIComponent(JSON.stringify(initial || null))}`,
        ],
      },
    });
    areaWin.setAlwaysOnTop(true, 'screen-saver');
    try { areaWin.setContentProtection(true); } catch (_) {}
    areaWin.loadFile(path.join(__dirname, '..', 'src', 'area-select.html'));
    areaWin.once('ready-to-show', () => { try { areaWin.focus(); } catch (_) {} });
    areaWin.on('closed', () => {
      areaWin = null;
      if (areaResolve) {
        areaResolve(null);
        areaResolve = null;
      }
    });
  });
});

// rect arrives in window-local CSS pixels (== DIP within the display).
ipcMain.on('area:confirm', (_evt, rect) => {
  if (!areaDisplay || !rect || rect.w < 8 || rect.h < 8) {
    settleArea(null);
    return;
  }
  const b = areaDisplay.bounds;
  const scale = areaDisplay.scaleFactor || 1;
  settleArea({
    // DIP rect relative to the display origin
    dip: { x: rect.x, y: rect.y, w: rect.w, h: rect.h },
    // physical pixels
    px: {
      x: Math.round(rect.x * scale),
      y: Math.round(rect.y * scale),
      w: Math.round(rect.w * scale),
      h: Math.round(rect.h * scale),
    },
    // normalized 0..1 within the captured display frame — what the
    // compositor's crop consumes.
    norm: {
      x: Math.min(1, Math.max(0, rect.x / b.width)),
      y: Math.min(1, Math.max(0, rect.y / b.height)),
      w: Math.min(1, Math.max(0.01, rect.w / b.width)),
      h: Math.min(1, Math.max(0.01, rect.h / b.height)),
    },
    displayId: String(areaDisplay.id),
  });
});

ipcMain.on('area:cancel', () => settleArea(null));

// --- IPC: 3-2-1 countdown overlay ----------------------------------------------
let countdownResolve = null;

function settleCountdown() {
  if (countdownResolve) {
    countdownResolve();
    countdownResolve = null;
  }
  if (countdownWin && !countdownWin.isDestroyed()) {
    const w = countdownWin;
    countdownWin = null;
    w.close();
  }
}

ipcMain.handle('countdown:run', (_evt, { displayId, seconds } = {}) => {
  if (!requireLicensed()) return null;
  settleCountdown();
  const display = findDisplay(displayId);
  const b = display.bounds;
  const secs = Math.max(1, Math.min(10, Number(seconds) || 3));

  return new Promise((resolve) => {
    countdownResolve = resolve;
    countdownWin = new BrowserWindow({
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      frame: false,
      thickFrame: false,
      transparent: true,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      hasShadow: false,
      focusable: false,
      alwaysOnTop: true,
      title: 'Countdown',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        additionalArguments: [`--motion-countdown=${secs}`],
      },
    });
    countdownWin.setAlwaysOnTop(true, 'screen-saver');
    countdownWin.setIgnoreMouseEvents(true);
    try { countdownWin.setContentProtection(true); } catch (_) {}
    countdownWin.loadFile(path.join(__dirname, '..', 'src', 'countdown.html'));
    countdownWin.on('closed', () => {
      countdownWin = null;
      if (countdownResolve) {
        countdownResolve();
        countdownResolve = null;
      }
    });
    // Safety net: never let a wedged overlay block recording forever.
    setTimeout(settleCountdown, secs * 1000 + 3000);
  });
});

ipcMain.on('countdown:done', () => settleCountdown());

// --- IPC: minimal project save/open (.motionlite JSON + webm alongside) --------
ipcMain.handle('project:save', async (evt, {
  json,
  videoData,
  webcamData,
  systemAudioData,
  musicData,
  musicExt,
  musicName,
  musicMimeType,
  defaultName,
} = {}) => {
  if (!requireLicensed()) return { saved: false, reason: 'not_licensed' };
  const parent = BrowserWindow.fromWebContents(evt.sender);
  const { canceled, filePath } = await dialog.showSaveDialog(parent || undefined, {
    defaultPath: (defaultName || 'ArcMotion-project') + '.motionlite',
    filters: [{ name: 'ArcMotion project', extensions: ['motionlite'] }],
  });
  if (canceled || !filePath) return { saved: false };

  try {
    const base = filePath.replace(/\.motionlite$/i, '');
    const videoFile = path.basename(base) + '.webm';
    const webcamFile = path.basename(base) + '.cam.webm';
    const sysAudioFile = path.basename(base) + '.sys.webm';
    const safeMusicExt = String(musicExt || 'mp3').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp3';
    const musicFile = path.basename(base) + `.music.${safeMusicExt}`;

    const doc = JSON.parse(json);
    doc.videoFile = videoFile;
    doc.webcamFile = webcamData ? webcamFile : null;
    doc.systemAudioFile = systemAudioData ? sysAudioFile : null;
    doc.musicFile = musicData ? musicFile : null;
    doc.musicName = musicData ? (musicName || musicFile) : null;
    doc.musicExt = musicData ? safeMusicExt : null;
    doc.musicMimeType = musicData ? (musicMimeType || 'audio/mpeg') : null;

    fs.writeFileSync(filePath, JSON.stringify(doc, null, 2));
    fs.writeFileSync(path.join(path.dirname(filePath), videoFile), Buffer.from(new Uint8Array(videoData)));
    if (webcamData) {
      fs.writeFileSync(path.join(path.dirname(filePath), webcamFile), Buffer.from(new Uint8Array(webcamData)));
    }
    if (systemAudioData) {
      fs.writeFileSync(path.join(path.dirname(filePath), sysAudioFile), Buffer.from(new Uint8Array(systemAudioData)));
    }
    if (musicData) {
      fs.writeFileSync(path.join(path.dirname(filePath), musicFile), Buffer.from(new Uint8Array(musicData)));
    }
    return { saved: true, filePath };
  } catch (err) {
    return { saved: false, reason: err.message || String(err) };
  }
});

ipcMain.handle('project:open', async (evt) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const parent = BrowserWindow.fromWebContents(evt.sender);
  const { canceled, filePaths } = await dialog.showOpenDialog(parent || undefined, {
    properties: ['openFile'],
    filters: [{ name: 'ArcMotion project', extensions: ['motionlite'] }],
  });
  if (canceled || !filePaths || !filePaths[0]) return { ok: false };

  try {
    const projPath = filePaths[0];
    const dir = path.dirname(projPath);
    const saved = JSON.parse(fs.readFileSync(projPath, 'utf8'));

    const videoFile = saved.videoFile || path.basename(projPath).replace(/\.motionlite$/i, '') + '.webm';
    const videoPath = path.join(dir, videoFile);
    if (!fs.existsSync(videoPath)) {
      return { ok: false, reason: `Video file not found next to the project: ${videoFile}` };
    }
    let webcamPath = null;
    if (saved.webcamFile) {
      const p = path.join(dir, saved.webcamFile);
      if (fs.existsSync(p)) webcamPath = p;
    }
    let sysAudioPath = null;
    if (saved.systemAudioFile) {
      const p = path.join(dir, saved.systemAudioFile);
      if (fs.existsSync(p)) sysAudioPath = p;
    }
    let musicPath = null;
    if (saved.musicFile) {
      const p = path.join(dir, saved.musicFile);
      if (fs.existsSync(p)) musicPath = p;
    }

    pendingProject = {
      meta: {
        saved,
        mimeType: 'video/webm',
        webcamMimeType: 'video/webm',
        systemAudioMimeType: 'audio/webm',
        hasWebcam: !!webcamPath,
        hasSystemAudio: !!sysAudioPath,
        hasMusic: !!musicPath,
        musicName: saved.musicName || saved.musicFile || null,
        musicExt: saved.musicExt || 'mp3',
        musicMimeType: saved.musicMimeType || 'audio/mpeg',
        crop: saved.crop || null,
      },
      // Loaded straight from the user's files — do NOT register them as temp
      // files, they must survive quit.
      videoPath,
      webcamPath,
      sysAudioPath,
      musicPath,
    };
    createEditorWindow();
    if (toolbarWin && !toolbarWin.isDestroyed()) toolbarWin.hide();
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message || String(err) };
  }
});

// --- IPC: save a rendered blob to disk --------------------------------------
ipcMain.handle('file:save', async (evt, { data, defaultName, filters }) => {
  if (!requireLicensed()) return { saved: false, reason: 'not_licensed' };
  const parent = BrowserWindow.fromWebContents(evt.sender);
  const { canceled, filePath } = await dialog.showSaveDialog(parent || undefined, {
    defaultPath: defaultName || 'ArcMotion-export.webm',
    filters: filters || [
      { name: 'Video', extensions: ['webm', 'mp4'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  if (canceled || !filePath) return { saved: false };
  const buf = Buffer.from(new Uint8Array(data));
  fs.writeFileSync(filePath, buf);
  return { saved: true, filePath };
});

// --- ffmpeg helpers ----------------------------------------------------------
function resolveFfmpeg() {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [];

  // 1) Bundled extraResources (always outside app.asar — works in Setup,
  //    Portable, and win-unpacked builds without relying on require()).
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'ffmpeg', exe));
    candidates.push(
      path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'ffmpeg-static', exe)
    );
  }

  // 2) Standard ffmpeg-static resolution (dev + unpacked). Never double-replace
  //    `app.asar.unpacked` into `app.asar.unpacked.unpacked`.
  try {
    // eslint-disable-next-line global-require
    const p = require('ffmpeg-static');
    if (typeof p === 'string' && p) {
      const unpacked = p.replace(/app\.asar(?!\.unpacked)/, 'app.asar.unpacked');
      candidates.push(unpacked);
      if (unpacked !== p) candidates.push(p);
    }
  } catch (_) { /* fall through to direct path checks */ }

  // 3) Relative to electron/ directory (works in dev and local runs).
  const rel = path.join(__dirname, '..', 'node_modules', 'ffmpeg-static', exe)
    .replace(/app\.asar(?!\.unpacked)/, 'app.asar.unpacked');
  candidates.push(rel);

  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return { path: c, reason: null };
    } catch (_) { /* try next */ }
  }
  return {
    path: null,
    reason: `ffmpeg binary missing (checked: ${candidates.slice(0, 3).join(', ') || 'none'})`,
  };
}

ipcMain.handle('ffmpeg:check', () => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const { path: p, reason } = resolveFfmpeg();
  return { ok: !!p, path: p, reason };
});

ipcMain.handle('app:is-dev', () => process.argv.includes('--dev'));

// Remux a source recording (WebM/MP4) to IVF via stream-copy for sequential
// WebCodecs VideoDecoder. Returns the IVF bytes (compressed packets, not RGBA).
ipcMain.handle('export:demux-source', async (_evt, { data } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const { path: ffmpegPath, reason } = resolveFfmpeg();
  if (!ffmpegPath) return { ok: false, reason };
  if (!data || data.byteLength === 0) return { ok: false, reason: 'no source data' };

  const id = Date.now();
  const inPath = path.join(os.tmpdir(), `motionlite-demux-in-${id}.webm`);
  const outPath = path.join(os.tmpdir(), `motionlite-demux-out-${id}.ivf`);
  try {
    fs.writeFileSync(inPath, Buffer.from(new Uint8Array(data)));
  } catch (err) {
    return { ok: false, reason: `could not stage source: ${err.message}` };
  }

  const args = [
    '-y', '-i', inPath,
    '-map', '0:v:0', '-c:v', 'copy', '-an',
    '-f', 'ivf', outPath,
  ];
  let stderr = '';
  const result = await new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(ffmpegPath, args, { windowsHide: true });
    } catch (err) {
      resolve({ code: -1, err: err.message });
      return;
    }
    proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-4000); });
    proc.on('error', (err) => resolve({ code: -1, err: err.message }));
    proc.on('close', (code) => resolve({ code }));
  });

  try { fs.unlinkSync(inPath); } catch (_) { /* ignore */ }

  if (result.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    try { fs.unlinkSync(outPath); } catch (_) { /* ignore */ }
    return {
      ok: false,
      reason: result.err || stderr.slice(-600) || 'ivf remux failed',
    };
  }

  try {
    const ivf = fs.readFileSync(outPath);
    try { fs.unlinkSync(outPath); } catch (_) { /* ignore */ }
    return { ok: true, ivf };
  } catch (err) {
    try { fs.unlinkSync(outPath); } catch (_) { /* ignore */ }
    return { ok: false, reason: err.message || String(err) };
  }
});

// --- Encoded segment cache (Phases 3–5) --------------------------------------
function exportCacheDir() {
  const dir = path.join(app.getPath('userData'), 'export-segment-cache');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* ignore */ }
  return dir;
}

function exportCacheManifestPath() {
  return path.join(exportCacheDir(), 'manifest.json');
}

function readExportCacheManifest() {
  try {
    const raw = fs.readFileSync(exportCacheManifestPath(), 'utf8');
    const j = JSON.parse(raw);
    return j && typeof j === 'object' ? j : { hashes: {} };
  } catch (_) {
    return { hashes: {} };
  }
}

function writeExportCacheManifest(manifest) {
  fs.writeFileSync(exportCacheManifestPath(), JSON.stringify(manifest));
}

ipcMain.handle('export:cache-list', () => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed', hashes: {} };
  const m = readExportCacheManifest();
  return { ok: true, hashes: m.hashes || {} };
});

ipcMain.handle('export:cache-get', (_evt, { hash } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  if (!hash || typeof hash !== 'string') return { ok: false, reason: 'missing hash' };
  const m = readExportCacheManifest();
  const meta = m.hashes && m.hashes[hash];
  if (!meta || !meta.file) return { ok: false, reason: 'miss' };
  const filePath = path.join(exportCacheDir(), meta.file);
  if (!fs.existsSync(filePath)) {
    delete m.hashes[hash];
    writeExportCacheManifest(m);
    return { ok: false, reason: 'miss' };
  }
  try {
    const data = fs.readFileSync(filePath);
    return { ok: true, data, meta };
  } catch (err) {
    return { ok: false, reason: err.message || String(err) };
  }
});

ipcMain.handle('export:cache-put', (_evt, { hash, data, meta } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  if (!hash || typeof hash !== 'string') return { ok: false, reason: 'missing hash' };
  if (!data || data.byteLength === 0) return { ok: false, reason: 'empty data' };
  const file = `${hash}.h264`;
  const filePath = path.join(exportCacheDir(), file);
  try {
    fs.writeFileSync(filePath, Buffer.from(new Uint8Array(data)));
  } catch (err) {
    return { ok: false, reason: err.message || String(err) };
  }
  const m = readExportCacheManifest();
  if (!m.hashes) m.hashes = {};
  m.hashes[hash] = {
    file,
    bytes: data.byteLength,
    index: meta && meta.index,
    editInMs: meta && meta.editInMs,
    editOutMs: meta && meta.editOutMs,
    savedAt: Date.now(),
  };
  writeExportCacheManifest(m);
  return { ok: true };
});

ipcMain.handle('export:cache-invalidate', (_evt, { keepHashes } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const m = readExportCacheManifest();
  const keep = new Set(Array.isArray(keepHashes) ? keepHashes : []);
  const next = { hashes: {} };
  for (const [hash, meta] of Object.entries(m.hashes || {})) {
    if (keep.has(hash)) {
      next.hashes[hash] = meta;
    } else if (meta && meta.file) {
      try { fs.unlinkSync(path.join(exportCacheDir(), meta.file)); } catch (_) { /* ignore */ }
    }
  }
  writeExportCacheManifest(next);
  return { ok: true, kept: Object.keys(next.hashes).length };
});

// Video encoder args for the frame pipe / transcode paths.
// Quality maps to x264 CRF (max=14, ultra=16, high=19, standard=22) and
// equivalent VP9 CRF values. Preset is always `medium`: with CRF, preset only
// trades encode time vs file size — visual quality target is the CRF value.
// (Previously max/ultra used `slow`, which made exports much slower for no
// meaningful quality gain at these CRFs.)
// Cached hardware 8K HEVC encoder probe (runs once per app session when
// exporting >4K where H.264 hardware silicon hits its 4096px ceiling).
let cachedHwHevc = undefined; // null = none, or 'hevc_nvenc' | 'hevc_qsv' | 'hevc_amf'

function probeHwHevcEncoder(ffmpegPath) {
  if (cachedHwHevc !== undefined) return cachedHwHevc;
  const { spawnSync } = require('child_process');
  const candidates = ['hevc_nvenc', 'hevc_qsv', 'hevc_amf'];
  for (const enc of candidates) {
    try {
      const res = spawnSync(
        ffmpegPath,
        [
          '-y', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.05',
          '-c:v', enc, '-pix_fmt', enc === 'hevc_qsv' ? 'nv12' : 'yuv420p',
          '-f', 'null', '-',
        ],
        { windowsHide: true, timeout: 4000, stdio: 'ignore' }
      );
      if (res && res.status === 0) {
        cachedHwHevc = enc;
        console.log(`[export] Detected hardware HEVC encoder for >4K: ${enc}`);
        return enc;
      }
    } catch (_) { /* try next */ }
  }
  cachedHwHevc = null;
  return null;
}

function encoderArgs(format, quality, dims = null, ffmpegPath = null) {
  const q = String(quality || 'high').toLowerCase();
  if (format === 'gif') {
    const colors = q === 'standard' ? 128 : 256;
    const dither = q === 'standard' ? 'bayer:bayer_scale=3' : 'sierra2_4a';
    return [
      '-filter_complex',
      `split[s0][s1];[s0]palettegen=stats_mode=diff:max_colors=${colors}[p];[s1][p]paletteuse=dither=${dither}:diff_mode=rectangle`,
      '-loop', '0',
    ];
  }
  if (format === 'webp') {
    const qv = q === 'max' ? '92' : q === 'ultra' ? '88' : q === 'standard' ? '72' : '82';
    return [
      '-c:v', 'libwebp', '-lossless', '0', '-compression_level', '4',
      '-q:v', qv, '-loop', '0',
    ];
  }
  if (format === 'webm') {
    const crf =
      q === 'max' ? '18' : q === 'ultra' ? '24' : q === 'standard' ? '36' : '30';
    return [
      '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', crf,
      '-row-mt', '1', '-cpu-used', q === 'max' || q === 'ultra' ? '2' : '4',
      '-pix_fmt', 'yuv420p',
    ];
  }
  // >4K (e.g. 8K 6912×4320 / 7680×4320): H.264 GPU hardware caps at 4096px,
  // whereas GPU HEVC (NVENC / QSV / AMF) encodes full 8K in hardware at 5–15×
  // CPU speed with universal hvc1 MP4 compatibility.
  const isOver4k = dims && (dims.w > 4096 || dims.h > 4096);
  if (isOver4k && ffmpegPath) {
    const hw = probeHwHevcEncoder(ffmpegPath);
    if (hw === 'hevc_nvenc') {
      const cq = q === 'max' ? '15' : q === 'ultra' ? '17' : q === 'standard' ? '23' : '19';
      return [
        '-c:v', 'hevc_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', cq, '-b:v', '0',
        '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-movflags', '+faststart',
      ];
    }
    if (hw === 'hevc_qsv') {
      const gq = q === 'max' ? '17' : q === 'ultra' ? '19' : q === 'standard' ? '25' : '21';
      return [
        '-c:v', 'hevc_qsv', '-preset', 'fast', '-global_quality', gq,
        '-pix_fmt', 'nv12', '-tag:v', 'hvc1', '-movflags', '+faststart',
      ];
    }
    if (hw === 'hevc_amf') {
      const qp = q === 'max' ? '17' : q === 'ultra' ? '19' : q === 'standard' ? '25' : '21';
      return [
        '-c:v', 'hevc_amf', '-quality', 'balanced', '-rc', 'cqp',
        '-qp_i', qp, '-qp_p', qp,
        '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-movflags', '+faststart',
      ];
    }
  }
  const crf =
    q === 'max' ? '14' : q === 'ultra' ? '16' : q === 'standard' ? '21' : '18';
  return [
    '-c:v', 'libx264', '-preset', isOver4k ? 'veryfast' : 'fast', '-crf', crf,
    '-threads', '0',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
  ];
}

// --- IPC: frame-by-frame export pipeline (Phase 5) ----------------------------
// The renderer steps the source video frame by frame through the compositor
// and streams either raw RGBA (legacy) or WebCodecs annex-B H.264 chunks here.
//
//   export:pick-save-path { defaultName, filters }              → { ok, filePath } | { canceled }
//   export:begin-frames { width, height, fps, format, quality, destPath? } → { ok, id }
//   export:write-frame  { id, data }                            → { ok }
//   export:write-frames { id, frames[] }                        → { ok }
//   export:end-frames   { id }                                  → { ok, reason? }
//   export:begin-encoded { width, height, fps, quality, destPath } → { ok, id }
//   export:write-encoded { id, chunks[] }                       → { ok }
//   export:end-encoded  { id }                                  → { ok }  (ffmpeg -c:v copy wrap)
//   export:save-result  { id, defaultName }                     → { ok, filePath?, canceled? }
//   export:abort        { id }
let frameJobs = new Map();
let frameJobSeq = 0;

function cleanupFrameJob(job) {
  frameJobs.delete(job.id);
  try { if (job.proc && job.proc.exitCode === null) job.proc.kill('SIGKILL'); } catch (_) {}
  try { if (job.fd != null) fs.closeSync(job.fd); } catch (_) {}
  job.fd = null;
  if (job.avcMp4) {
    try { abortAvcMp4(job.avcMp4); } catch (_) { /* ignore */ }
    job.avcMp4 = null;
  }
  try { if (job.outPath) fs.unlinkSync(job.outPath); } catch (_) {}
  try { if (job.h264Path) fs.unlinkSync(job.h264Path); } catch (_) {}
  try { if (job.ivfPath) fs.unlinkSync(job.ivfPath); } catch (_) {}
  try { if (job.mdatPath) fs.unlinkSync(job.mdatPath); } catch (_) {}
  try { if (job.audioPath) fs.unlinkSync(job.audioPath); } catch (_) {}
  try { if (job.audioSrcPath) fs.unlinkSync(job.audioSrcPath); } catch (_) {}
  if (Array.isArray(job.audioTempFiles)) {
    for (const f of job.audioTempFiles) {
      try { if (f) fs.unlinkSync(f); } catch (_) {}
    }
    job.audioTempFiles = [];
  }
}

// Native Save As — called BEFORE export starts so the user picks the path first.
ipcMain.handle('export:pick-save-path', async (evt, { defaultName, filters } = {}) => {
  if (!requireLicensed()) return { canceled: true, reason: 'not_licensed' };
  const parent = BrowserWindow.fromWebContents(evt.sender);
  const { canceled, filePath } = await dialog.showSaveDialog(parent || undefined, {
    defaultPath: defaultName || 'ArcMotion-export.mp4',
    filters: filters || [{ name: 'MP4 Video', extensions: ['mp4'] }],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  return { ok: true, filePath };
});

ipcMain.handle('export:begin-frames', (_evt, { width, height, fps, format, quality, destPath } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const { path: ffmpegPath, reason } = resolveFfmpeg();
  if (!ffmpegPath) return { ok: false, reason };

  const w = Math.max(2, Math.round(Number(width) || 0));
  const h = Math.max(2, Math.round(Number(height) || 0));
  const rate = Math.max(1, Math.min(120, Number(fps) || 30));
  const fmt =
    format === 'webm' || format === 'gif' || format === 'webp' ? format : 'mp4';
  if (w % 2 || h % 2) return { ok: false, reason: `dimensions must be even (got ${w}×${h})` };

  const id = ++frameJobSeq;
  const outPath = path.join(os.tmpdir(), `motionlite-export-${Date.now()}-${id}.${fmt}`);
  const args = [
    '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-r', String(rate),
    '-i', '-',
    '-an',
    ...encoderArgs(fmt, quality, { w, h }, ffmpegPath),
    outPath,
  ];

  let proc;
  try {
    proc = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
  } catch (err) {
    return { ok: false, reason: `could not spawn ffmpeg: ${err.message}` };
  }

  // Larger stdin buffer so batched RGBA writes don't stall on tiny pipes.
  if (proc.stdin && typeof proc.stdin._writableState === 'object') {
    proc.stdin._writableState.highWaterMark = Math.max(
      16 * 1024 * 1024,
      w * h * 4 * 4
    );
  }

  const job = {
    id, proc, outPath, format: fmt,
    destPath: typeof destPath === 'string' && destPath ? destPath : null,
    frameBytes: w * h * 4,
    stderr: '',
    failed: null,
    audioPath: null,
    audioSrcPath: null,
    audioPrep: null,
    mode: 'raw',
    done: new Promise((resolve) => {
      proc.on('error', (err) => { job.failed = `ffmpeg error: ${err.message}`; resolve(-1); });
      proc.on('close', (code) => resolve(code));
    }),
  };
  proc.stderr.on('data', (d) => {
    job.stderr = (job.stderr + d.toString()).slice(-4000);
  });
  proc.stdin.on('error', () => { /* EPIPE when ffmpeg dies mid-write; surfaced via exit code */ });
  frameJobs.set(id, job);
  return { ok: true, id, hwEncoder: (w > 4096 || h > 4096) ? cachedHwHevc : null };
});

// WebCodecs path:
//   H.264 — AVCC samples muxed in-process (one chunk = one CFR sample).
//           Avoids `ffmpeg -f h264` annex-B AU mis-parse at ~1s HW IDR boundaries.
//   VP9   — IVF frames → ffmpeg transcode to H.264 MP4.
ipcMain.handle('export:begin-encoded', (_evt, { width, height, fps, quality, destPath, codec } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const { path: ffmpegPath, reason } = resolveFfmpeg();
  // VP9 still needs ffmpeg; AVC muxer does not — but audio mux later may.
  if (!ffmpegPath && codec === 'vp9') return { ok: false, reason };
  if (!destPath || typeof destPath !== 'string') {
    return { ok: false, reason: 'destPath is required (pick Save As first)' };
  }

  const w = Math.max(2, Math.round(Number(width) || 0));
  const h = Math.max(2, Math.round(Number(height) || 0));
  const rate = Math.max(1, Math.min(120, Number(fps) || 30));
  if (w % 2 || h % 2) return { ok: false, reason: `dimensions must be even (got ${w}×${h})` };

  const codecFamily = codec === 'vp9' ? 'vp9' : 'avc';
  const id = ++frameJobSeq;

  if (codecFamily === 'avc') {
    const mdatPath = path.join(os.tmpdir(), `motionlite-export-${Date.now()}-${id}.mdat`);
    let avcMp4;
    try {
      avcMp4 = createAvcMp4Job({ width: w, height: h, fps: rate, mdatPath });
    } catch (err) {
      return { ok: false, reason: `could not open encode buffer: ${err.message}` };
    }
    const job = {
      id,
      proc: null,
      outPath: null,
      h264Path: null,
      ivfPath: null,
      mdatPath,
      avcMp4,
      fd: null,
      format: 'mp4',
      destPath,
      width: w,
      height: h,
      fps: rate,
      quality: quality || 'max',
      codecFamily,
      frameCount: 0,
      stderr: '',
      failed: null,
      audioPath: null,
      audioSrcPath: null,
      audioPrep: null,
      mode: 'encoded',
      bytesWritten: 0,
      done: Promise.resolve(0),
    };
    frameJobs.set(id, job);
    return { ok: true, id, codec: codecFamily, mux: 'avc-mp4' };
  }

  // VP9: write a placeholder IVF header; rewrite frameCount on end.
  const streamPath = path.join(os.tmpdir(), `motionlite-export-${Date.now()}-${id}.ivf`);
  let fd;
  try {
    fd = fs.openSync(streamPath, 'w');
  } catch (err) {
    return { ok: false, reason: `could not open encode buffer: ${err.message}` };
  }
  const header = Buffer.alloc(32);
  header.write('DKIF', 0);
  header.writeUInt16LE(0, 4);
  header.writeUInt16LE(32, 6);
  header.write('VP90', 8);
  header.writeUInt16LE(w, 12);
  header.writeUInt16LE(h, 14);
  header.writeUInt32LE(1_000_000, 16); // timebase den (µs)
  header.writeUInt32LE(1, 20); // timebase num
  header.writeUInt32LE(0, 24); // frame count (patched later)
  fs.writeSync(fd, header);

  const job = {
    id,
    proc: null,
    outPath: null,
    h264Path: null,
    ivfPath: streamPath,
    avcMp4: null,
    fd,
    format: 'mp4',
    destPath,
    width: w,
    height: h,
    fps: rate,
    quality: quality || 'max',
    codecFamily,
    frameCount: 0,
    stderr: '',
    failed: null,
    audioPath: null,
    audioSrcPath: null,
    audioPrep: null,
    mode: 'encoded',
    bytesWritten: 32,
    done: Promise.resolve(0),
  };
  frameJobs.set(id, job);
  return { ok: true, id, codec: codecFamily };
});

ipcMain.handle('export:write-encoded', async (_evt, { id, chunks, description } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const job = frameJobs.get(id);
  if (!job || job.mode !== 'encoded') return { ok: false, reason: 'no such encoded export job' };
  if (!Array.isArray(chunks) || chunks.length === 0) {
    if (description && job.avcMp4) setDescription(job.avcMp4, description);
    return { ok: true };
  }
  try {
    if (job.codecFamily === 'avc') {
      if (!job.avcMp4) return { ok: false, reason: 'AVC muxer not initialized' };
      if (description) setDescription(job.avcMp4, description);
      for (const c of chunks) {
        if (c && c.description) setDescription(job.avcMp4, c.description);
        writeSample(job.avcMp4, {
          data: c && c.data != null ? c.data : c,
          keyframe: !!(c && (c.keyframe || c.type === 'key')),
        });
        job.frameCount += 1;
      }
      // If description never arrived via decoderConfig, SPS/PPS may still have
      // been pulled from the first keyframe inside writeSample.
      job.bytesWritten = job.avcMp4.bytesWritten;
      return { ok: true, frameCount: job.frameCount };
    }

    if (job.fd == null) return { ok: false, reason: 'encode buffer already closed' };
    for (const c of chunks) {
      const data = c && c.data != null ? c.data : c;
      const buf = frameDataToBuffer(data);
      const ts = Number(c && c.timestamp) || 0;
      const fh = Buffer.alloc(12);
      fh.writeUInt32LE(buf.length, 0);
      fh.writeUInt32LE(ts >>> 0, 4);
      fh.writeUInt32LE(Math.floor(ts / 0x100000000) >>> 0, 8);
      fs.writeSync(job.fd, fh);
      fs.writeSync(job.fd, buf);
      job.bytesWritten += 12 + buf.length;
      job.frameCount += 1;
    }
    return { ok: true, frameCount: job.frameCount };
  } catch (err) {
    job.failed = err.message || String(err);
    cleanupFrameJob(job);
    return { ok: false, reason: job.failed };
  }
});

ipcMain.handle('export:end-encoded', async (_evt, { id, expectedFrames } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const job = frameJobs.get(id);
  if (!job || job.mode !== 'encoded') return { ok: false, reason: 'no such encoded export job' };

  if (job.failed) {
    cleanupFrameJob(job);
    return { ok: false, reason: job.failed };
  }

  const outPath = path.join(os.tmpdir(), `motionlite-export-${Date.now()}-${id}.mp4`);

  // ---- H.264: in-process AVCC → MP4 (no ffmpeg annex-B remux) ----
  if (job.codecFamily === 'avc') {
    if (!job.avcMp4 || job.frameCount === 0) {
      cleanupFrameJob(job);
      return { ok: false, reason: 'no encoded video data' };
    }
    const expect = Number(expectedFrames) || 0;
    if (expect > 0 && job.frameCount !== expect) {
      console.warn(
        `Export frame count mismatch: encoded=${job.frameCount} expected=${expect}`
      );
    }
    // Never fall back to `ffmpeg -f h264` — raw elementary streams often lack
    // SPS/PPS probe data ("dimensions not set" / unspecified size).
    const fin = finalizeAvcMp4(job.avcMp4, outPath);
    job.avcMp4 = null;
    job.mdatPath = null;
    if (!fin.ok || !fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
      try { fs.unlinkSync(outPath); } catch (_) {}
      cleanupFrameJob(job);
      return { ok: false, reason: (fin && fin.reason) || 'AVC MP4 mux failed' };
    }
    job.outPath = outPath;
    console.log(
      `AVC MP4 mux: ${job.frameCount} samples @ ${job.fps}fps `
      + `(${job.width}×${job.height}) → ${fs.statSync(outPath).size} bytes`
    );
    return { ok: true, size: fs.statSync(outPath).size, frameCount: job.frameCount, mux: 'avc-mp4' };
  }

  // ---- VP9: IVF → ffmpeg (explicit size/fps — never rely on probe alone) ----
  try { if (job.fd != null) fs.closeSync(job.fd); } catch (_) {}
  job.fd = null;

  const streamPath = job.ivfPath;
  if (!job.bytesWritten || !streamPath || !fs.existsSync(streamPath) || fs.statSync(streamPath).size === 0) {
    cleanupFrameJob(job);
    return { ok: false, reason: 'no encoded video data' };
  }

  if (job.frameCount > 0) {
    try {
      const fd = fs.openSync(streamPath, 'r+');
      const countBuf = Buffer.alloc(4);
      countBuf.writeUInt32LE(job.frameCount, 0);
      fs.writeSync(fd, countBuf, 0, 4, 24);
      fs.closeSync(fd);
    } catch (_) { /* non-fatal */ }
  }

  const { path: ffmpegPath, reason } = resolveFfmpeg();
  if (!ffmpegPath) {
    cleanupFrameJob(job);
    return { ok: false, reason };
  }

  const args = [
    '-y',
    '-f', 'ivf',
    '-framerate', String(job.fps),
    '-i', streamPath,
    '-an',
    '-s', `${job.width}x${job.height}`,
    '-r', String(job.fps),
    ...encoderArgs('mp4', job.quality),
    outPath,
  ];

  let stderr = '';
  const result = await new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(ffmpegPath, args, { windowsHide: true });
    } catch (err) {
      resolve({ code: -1, err: err.message });
      return;
    }
    job.proc = proc;
    proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-4000); });
    proc.on('error', (err) => resolve({ code: -1, err: err.message }));
    proc.on('close', (code) => resolve({ code }));
  });
  job.proc = null;
  try { if (job.ivfPath) fs.unlinkSync(job.ivfPath); } catch (_) {}
  job.ivfPath = null;

  if (result.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    try { fs.unlinkSync(outPath); } catch (_) {}
    cleanupFrameJob(job);
    const detail = result.err || stderr.slice(-400) || 'could not wrap encoded video into MP4';
    // Keep toast-safe: one short line, not a full ffmpeg dump.
    const short = String(detail).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || detail;
    return {
      ok: false,
      reason: short.length > 240 ? `${short.slice(0, 237)}…` : short,
    };
  }
  job.outPath = outPath;
  return { ok: true, size: fs.statSync(outPath).size, frameCount: job.frameCount, mux: 'vp9-ffmpeg' };
});

// Write one raw RGBA frame buffer into ffmpeg stdin, honoring backpressure.
async function writeStdinBuf(job, buf) {
  const flushed = job.proc.stdin.write(buf);
  if (!flushed) {
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(done, 30000); // safety: never wedge the renderer
      job.proc.stdin.once('drain', done);
      job.proc.once('close', done);
    });
  }
  return { ok: true };
}

function frameDataToBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (data && data.buffer instanceof ArrayBuffer) {
    return Buffer.from(data.buffer, data.byteOffset || 0, data.byteLength || data.buffer.byteLength);
  }
  return Buffer.from(data);
}

async function writeFrameBuf(job, data) {
  if (job.failed || job.proc.exitCode !== null) {
    const reason = job.failed || `ffmpeg exited early (code ${job.proc.exitCode})\n${job.stderr.slice(-800)}`;
    cleanupFrameJob(job);
    return { ok: false, reason };
  }
  const buf = frameDataToBuffer(data);
  if (buf.length !== job.frameBytes) {
    cleanupFrameJob(job);
    return { ok: false, reason: `frame size mismatch (${buf.length} vs ${job.frameBytes} bytes)` };
  }
  return writeStdinBuf(job, buf);
}

ipcMain.handle('export:write-frame', async (_evt, { id, data } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const job = frameJobs.get(id);
  if (!job) return { ok: false, reason: 'no such export job' };
  return writeFrameBuf(job, data);
});

// Batched frame write — one IPC round-trip for N frames (same bytes/order as
// N× write-frame). Coalesces into a single stdin write when possible.
ipcMain.handle('export:write-frames', async (_evt, { id, frames } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const job = frameJobs.get(id);
  if (!job) return { ok: false, reason: 'no such export job' };
  if (!Array.isArray(frames) || frames.length === 0) {
    return { ok: false, reason: 'no frames provided' };
  }
  if (job.failed || job.proc.exitCode !== null) {
    const reason = job.failed || `ffmpeg exited early (code ${job.proc.exitCode})\n${job.stderr.slice(-800)}`;
    cleanupFrameJob(job);
    return { ok: false, reason };
  }

  const n = frames.length;
  if (n === 1) return writeFrameBuf(job, frames[0]);

  const total = job.frameBytes * n;
  const big = Buffer.allocUnsafe(total);
  for (let i = 0; i < n; i++) {
    const buf = frameDataToBuffer(frames[i]);
    if (buf.length !== job.frameBytes) {
      cleanupFrameJob(job);
      return { ok: false, reason: `frame size mismatch (${buf.length} vs ${job.frameBytes} bytes)` };
    }
    buf.copy(big, i * job.frameBytes);
  }
  return writeStdinBuf(job, big);
});

ipcMain.handle('export:end-frames', async (_evt, { id } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const job = frameJobs.get(id);
  if (!job) return { ok: false, reason: 'no such export job' };
  try { job.proc.stdin.end(); } catch (_) {}
  const code = await job.done;
  const exists = fs.existsSync(job.outPath);
  const size = exists ? fs.statSync(job.outPath).size : 0;
  if (code !== 0 || !exists || size === 0) {
    const reason = job.failed || `ffmpeg failed (exit ${code}): ${job.stderr.slice(-800) || 'no stderr output'}`;
    cleanupFrameJob(job);
    return { ok: false, reason };
  }
  return { ok: true, size };
});

let cachedClickSfxMod = null;
async function loadClickSfxModule() {
  if (cachedClickSfxMod) return cachedClickSfxMod;
  const modUrl = pathToFileURL(path.join(__dirname, '..', 'src', 'js', 'engine', 'clicksfx.js')).href;
  cachedClickSfxMod = await import(modUrl);
  return cachedClickSfxMod;
}

/** Fast check (~20ms) whether a staged media file actually contains an audio stream. */
function fileHasAudioStream(ffmpegPath, filePath) {
  try {
    const { spawnSync } = require('child_process');
    const r = spawnSync(ffmpegPath, ['-hide_banner', '-i', filePath], {
      windowsHide: true,
      timeout: 3000,
      encoding: 'utf8',
    });
    const out = `${r.stderr || ''}\n${r.stdout || ''}`;
    return /Stream\s+#\d+:\d+[^:\n]*:\s*Audio:/i.test(out);
  } catch (_) {
    return true; // fail-open if probe errors
  }
}

/**
 * Stage multi-track studio audio inputs (mic, system, looped music, synthesized
 * tactile click WAV) to temp files and return ordered ffmpeg `-i` args.
 */
async function stageStudioAudioInputs(job, studioGraph, tracks, tag, ffmpegPath) {
  const inputArgs = [];
  const staged = [];
  const t = tracks || {};
  const ts = `${Date.now()}-${job.id}-${tag}`;
  const fallbackDur = Math.max(0.5, Number(studioGraph.totalDurationSec) || 1);

  const trackFile = (p) => {
    staged.push(p);
    if (!Array.isArray(job.audioTempFiles)) job.audioTempFiles = [];
    job.audioTempFiles.push(p);
  };

  for (const inp of studioGraph.inputs || []) {
    if (inp.kind === 'mic') {
      if (!t.mic || t.mic.byteLength === 0) throw new Error('missing mic audio track');
      const p = path.join(os.tmpdir(), `motionlite-mic-${ts}.webm`);
      fs.writeFileSync(p, Buffer.from(new Uint8Array(t.mic)));
      trackFile(p);
      if (ffmpegPath && !fileHasAudioStream(ffmpegPath, p)) {
        // Guard: if source webm lacks an audio stream, feed silent 48kHz stereo so
        // system audio / music / click SFX in the same filtergraph never crash.
        inputArgs.push('-f', 'lavfi', '-t', String(fallbackDur + 1), '-i', 'anullsrc=r=48000:cl=stereo');
      } else {
        inputArgs.push('-i', p);
      }
    } else if (inp.kind === 'system') {
      if (!t.system || t.system.byteLength === 0) throw new Error('missing system audio track');
      const p = path.join(os.tmpdir(), `motionlite-sys-${ts}.webm`);
      fs.writeFileSync(p, Buffer.from(new Uint8Array(t.system)));
      trackFile(p);
      if (ffmpegPath && !fileHasAudioStream(ffmpegPath, p)) {
        inputArgs.push('-f', 'lavfi', '-t', String(fallbackDur + 1), '-i', 'anullsrc=r=48000:cl=stereo');
      } else {
        inputArgs.push('-i', p);
      }
    } else if (inp.kind === 'music') {
      if (!t.music || t.music.byteLength === 0) throw new Error('missing music audio track');
      const safeExt = String(t.musicExt || 'mp3').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp3';
      const p = path.join(os.tmpdir(), `motionlite-music-${ts}.${safeExt}`);
      fs.writeFileSync(p, Buffer.from(new Uint8Array(t.music)));
      trackFile(p);
      if (inp.loop) inputArgs.push('-stream_loop', '-1');
      inputArgs.push('-i', p);
    } else if (inp.kind === 'clicks') {
      const clk = t.clicks;
      if (!clk || !Array.isArray(clk.timestampsMs)) throw new Error('missing click SFX metadata');
      const p = path.join(os.tmpdir(), `motionlite-clicks-${ts}.wav`);
      const mod = await loadClickSfxModule();
      mod.writeClickTrackWavFile(
        fs,
        p,
        clk.timestampsMs,
        clk.totalDurationMs,
        clk.style || 'crisp',
        48000
      );
      trackFile(p);
      inputArgs.push('-i', p);
    }
  }
  return { inputArgs, staged };
}

function unlinkStagedFiles(job, files) {
  if (!Array.isArray(files)) return;
  const set = new Set(files);
  for (const f of files) {
    try { fs.unlinkSync(f); } catch (_) { /* ignore */ }
  }
  if (Array.isArray(job.audioTempFiles)) {
    job.audioTempFiles = job.audioTempFiles.filter((f) => !set.has(f));
  }
}

// Extract+encode audio in parallel with the video frame pipe (same codecs/
// bitrates as mux-audio). Supports both legacy single-track and full Studio
// Audio multi-track mastering (Enhance Voice, System Audio, Auto-Ducking,
// Background Music, Tactile Click SFX). When ready, mux-audio only needs `-c copy`.
ipcMain.handle('export:prepare-audio', async (_evt, {
  id,
  data,
  inMs,
  outMs,
  format,
  filterComplex,
  mapLabel,
  totalDurationSec,
  studioGraph,
  tracks,
} = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const job = frameJobs.get(id);
  if (!job) return { ok: false, reason: 'no such export job' };
  const { path: ffmpegPath, reason } = resolveFfmpeg();
  if (!ffmpegPath) return { ok: false, reason };

  const fmt = format === 'webm' ? 'webm' : 'mp4';
  const audioExt = fmt === 'webm' ? 'opus' : 'm4a';
  const audioPath = path.join(os.tmpdir(), `motionlite-audio-${Date.now()}-${id}.${audioExt}`);
  const audioArgs = fmt === 'webm'
    ? ['-c:a', 'libopus', '-b:a', '160k']
    : ['-c:a', 'aac', '-b:a', '192k'];

  let args;
  let stagedToClean = [];

  if (studioGraph && studioGraph.filterComplex && Array.isArray(studioGraph.inputs) && studioGraph.inputs.length > 0) {
    try {
      const { inputArgs, staged } = await stageStudioAudioInputs(job, studioGraph, tracks, 'prep', ffmpegPath);
      stagedToClean = staged;
      const dur = Number(studioGraph.totalDurationSec || totalDurationSec) || 0;
      args = [
        '-y',
        ...inputArgs,
        '-filter_complex', studioGraph.filterComplex,
        '-vn', '-map', studioGraph.mapLabel || '[aout]',
        ...audioArgs,
        ...(dur > 0 ? ['-t', String(dur)] : []),
        audioPath,
      ];
    } catch (err) {
      unlinkStagedFiles(job, stagedToClean);
      return { ok: false, reason: `could not stage studio audio: ${err.message}` };
    }
  } else {
    if (!data || data.byteLength === 0) return { ok: false, reason: 'no audio source provided' };
    const srcPath = path.join(os.tmpdir(), `motionlite-audiosrc-${Date.now()}-${id}.webm`);
    try {
      fs.writeFileSync(srcPath, Buffer.from(new Uint8Array(data)));
    } catch (err) {
      return { ok: false, reason: `could not write audio source: ${err.message}` };
    }
    job.audioSrcPath = srcPath;
    stagedToClean = [srcPath];

    if (typeof filterComplex === 'string' && filterComplex.length > 0 && typeof mapLabel === 'string') {
      args = [
        '-y',
        '-i', srcPath,
        '-filter_complex', filterComplex,
        '-vn', '-map', mapLabel,
        ...audioArgs,
        ...(totalDurationSec > 0 ? ['-t', String(totalDurationSec)] : []),
        audioPath,
      ];
    } else {
      const inSec = Math.max(0, (Number(inMs) || 0) / 1000);
      const durSec = Math.max(0.05, ((Number(outMs) || 0) - (Number(inMs) || 0)) / 1000);
      args = [
        '-y',
        '-ss', String(inSec), '-t', String(durSec), '-i', srcPath,
        '-vn', '-map', '0:a:0?',
        ...audioArgs,
        audioPath,
      ];
    }
  }

  const prepPromise = new Promise((resolve) => {
    let stderr = '';
    let proc;
    try {
      proc = spawn(ffmpegPath, args, { windowsHide: true });
    } catch (err) {
      unlinkStagedFiles(job, stagedToClean);
      job.audioSrcPath = null;
      resolve({ ok: false, reason: err.message });
      return;
    }
    proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-4000); });
    proc.on('error', (err) => {
      unlinkStagedFiles(job, stagedToClean);
      job.audioSrcPath = null;
      resolve({ ok: false, reason: err.message });
    });
    proc.on('close', (code) => {
      unlinkStagedFiles(job, stagedToClean);
      job.audioSrcPath = null;
      if (code !== 0 || !fs.existsSync(audioPath) || fs.statSync(audioPath).size === 0) {
        try { fs.unlinkSync(audioPath); } catch (_) { /* ignore */ }
        resolve({ ok: false, reason: stderr.slice(-400) || 'audio extract failed' });
        return;
      }
      job.audioPath = audioPath;
      resolve({ ok: true });
    });
  });
  job.audioPrep = prepPromise;
  return prepPromise;
});

// Mux prepared audio (or inline multi-track/single-track audio fallback) into
// the just-encoded video-only file. If export:prepare-audio already produced
// job.audioPath, mux is instant `-c:v copy -c:a copy`.
ipcMain.handle('export:mux-audio', async (_evt, {
  id,
  data,
  inMs,
  outMs,
  format,
  filterComplex,
  mapLabel,
  studioGraph,
  tracks,
} = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const job = frameJobs.get(id);
  if (!job || !fs.existsSync(job.outPath)) return { ok: false, reason: 'no encoded video to mux' };
  const { path: ffmpegPath, reason } = resolveFfmpeg();
  if (!ffmpegPath) return { ok: false, reason };

  // Wait for any in-flight parallel audio extract.
  if (job.audioPrep) {
    try { await job.audioPrep; } catch (_) { /* fall through to inline path */ }
  }

  const fmt = format === 'webm' ? 'webm' : 'mp4';
  const muxedPath = job.outPath.replace(/(\.[^.]+)$/, '-muxed$1');

  let args;
  let cleanupFiles = [];
  const videoDurSec =
    job.frameCount > 0 && job.fps > 0 ? job.frameCount / job.fps : 0;

  if (job.audioPath && fs.existsSync(job.audioPath)) {
    args = [
      '-y',
      '-i', job.outPath,
      '-i', job.audioPath,
      '-map', '0:v:0', '-map', '1:a:0?',
      '-c:v', 'copy', '-c:a', 'copy',
      ...(fmt === 'mp4' ? ['-movflags', '+faststart'] : []),
    ];
    if (videoDurSec > 0) args.push('-t', String(videoDurSec));
    args.push(muxedPath);
  } else if (studioGraph && studioGraph.filterComplex && Array.isArray(studioGraph.inputs) && studioGraph.inputs.length > 0) {
    try {
      const { inputArgs, staged } = await stageStudioAudioInputs(job, studioGraph, tracks, 'mux', ffmpegPath);
      cleanupFiles = staged;
      // Shift input pad indices `[N:a]` by +1 because input 0 is job.outPath (video).
      const shifted = studioGraph.filterComplex.replace(
        /\[(\d+):a\]/g,
        (_m, idx) => `[${Number(idx) + 1}:a]`
      );
      const durSec = videoDurSec > 0 ? videoDurSec : (Number(studioGraph.totalDurationSec) || 0);
      const audioArgs = fmt === 'webm'
        ? ['-c:a', 'libopus', '-b:a', '160k']
        : ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'];
      args = [
        '-y',
        '-i', job.outPath,
        ...inputArgs,
        '-filter_complex', shifted,
        '-map', '0:v:0', '-map', studioGraph.mapLabel || '[aout]',
        '-c:v', 'copy', ...audioArgs,
        ...(durSec > 0 ? ['-t', String(durSec)] : []),
        muxedPath,
      ];
    } catch (err) {
      unlinkStagedFiles(job, cleanupFiles);
      return { ok: false, reason: `could not stage studio audio: ${err.message}` };
    }
  } else {
    if (!data || data.byteLength === 0) return { ok: false, reason: 'no audio source provided' };
    const srcPath = path.join(os.tmpdir(), `motionlite-audiosrc-${Date.now()}-${id}.webm`);
    try {
      fs.writeFileSync(srcPath, Buffer.from(new Uint8Array(data)));
    } catch (err) {
      return { ok: false, reason: `could not write audio source: ${err.message}` };
    }
    cleanupFiles = [srcPath];
    const inSec = Math.max(0, (Number(inMs) || 0) / 1000);
    const durSec = videoDurSec > 0
      ? videoDurSec
      : Math.max(0.05, ((Number(outMs) || 0) - (Number(inMs) || 0)) / 1000);
    const audioArgs = fmt === 'webm'
      ? ['-c:a', 'libopus', '-b:a', '160k']
      : ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'];
    if (typeof filterComplex === 'string' && filterComplex.length > 0 && typeof mapLabel === 'string') {
      const shifted = filterComplex.replace(/\[0:a\]/g, '[1:a]');
      args = [
        '-y',
        '-i', job.outPath,
        '-i', srcPath,
        '-filter_complex', shifted,
        '-map', '0:v:0', '-map', mapLabel,
        '-c:v', 'copy', ...audioArgs,
        '-t', String(durSec),
        muxedPath,
      ];
    } else {
      args = [
        '-y',
        '-i', job.outPath,
        '-ss', String(inSec), '-t', String(durSec), '-i', srcPath,
        '-map', '0:v:0', '-map', '1:a:0?',
        '-c:v', 'copy', ...audioArgs,
        '-t', String(durSec),
        muxedPath,
      ];
    }
  }

  let stderr = '';
  const result = await new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(ffmpegPath, args, { windowsHide: true });
    } catch (err) {
      resolve({ code: -1, err: err.message });
      return;
    }
    proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-4000); });
    proc.on('error', (err) => resolve({ code: -1, err: err.message }));
    proc.on('close', (code) => resolve({ code }));
  });
  unlinkStagedFiles(job, cleanupFiles);

  if (result.code !== 0 || !fs.existsSync(muxedPath) || fs.statSync(muxedPath).size === 0) {
    try { fs.unlinkSync(muxedPath); } catch (_) { /* ignore */ }
    return { ok: false, reason: result.err || stderr.slice(-400) || 'audio mux failed' };
  }
  // Swap the encoded output for the muxed one; save-result copies job.outPath.
  try { fs.unlinkSync(job.outPath); } catch (_) { /* ignore */ }
  if (job.audioPath) {
    try { fs.unlinkSync(job.audioPath); } catch (_) { /* ignore */ }
    job.audioPath = null;
  }
  job.outPath = muxedPath;
  return { ok: true };
});

ipcMain.handle('export:save-result', async (evt, { id, defaultName } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const job = frameJobs.get(id);
  if (!job || !job.outPath || !fs.existsSync(job.outPath)) {
    return { ok: false, reason: 'no encoded file to save' };
  }
  const ext = job.format || 'mp4';

  // destPath was chosen via Save As before export started — write there directly.
  let filePath = job.destPath;
  if (!filePath) {
    const parent = BrowserWindow.fromWebContents(evt.sender);
    const filterMap = {
      webm: { name: 'WebM Video', extensions: ['webm'] },
      gif: { name: 'Animated GIF', extensions: ['gif'] },
      webp: { name: 'Animated WebP', extensions: ['webp'] },
      mp4: { name: 'MP4 Video', extensions: ['mp4'] },
    };
    const picked = await dialog.showSaveDialog(parent || undefined, {
      defaultPath: defaultName || `ArcMotion-export.${ext}`,
      filters: [filterMap[ext] || filterMap.mp4],
    });
    if (picked.canceled || !picked.filePath) {
      cleanupFrameJob(job);
      return { ok: false, canceled: true };
    }
    filePath = picked.filePath;
  }

  try {
    fs.copyFileSync(job.outPath, filePath);
    cleanupFrameJob(job);
    return { ok: true, filePath };
  } catch (err) {
    cleanupFrameJob(job);
    return { ok: false, reason: `could not write file: ${err.message}` };
  }
});

ipcMain.handle('export:abort', (_evt, { id } = {}) => {
  const job = frameJobs.get(id);
  if (job) cleanupFrameJob(job);
  return { ok: true };
});

app.on('will-quit', () => {
  for (const job of [...frameJobs.values()]) cleanupFrameJob(job);
});

// --- IPC: transcode a webm buffer to mp4 via ffmpeg-static ------------------
// Legacy/fallback path (the primary MP4 export is the frame pipe above).
// `options` (optional, backward compatible): { quality: 'standard'|'high'|'ultra', fps }
ipcMain.handle('export:mp4', async (evt, { data, options } = {}) => {
  if (!requireLicensed()) return { ok: false, reason: 'not_licensed' };
  const { path: ffmpegPath, reason } = resolveFfmpeg();
  if (!ffmpegPath) return { ok: false, reason };

  const tmpIn = path.join(os.tmpdir(), `motionlite-${Date.now()}.webm`);
  const tmpOut = path.join(os.tmpdir(), `motionlite-${Date.now()}.mp4`);
  fs.writeFileSync(tmpIn, Buffer.from(new Uint8Array(data)));

  const fps = Number(options && options.fps) || 0;
  const args = ['-y', '-i', tmpIn, ...encoderArgs('mp4', options && options.quality)];
  if (fps > 0) args.push('-r', String(fps));
  args.push('-c:a', 'aac', '-b:a', '160k', tmpOut);

  let stderr = '';
  const result = await new Promise((resolve) => {
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-4000); });
    proc.on('error', (err) => resolve({ code: -1, err: err.message }));
    proc.on('close', (code) => resolve({ code }));
  });

  if (result.code !== 0 || !fs.existsSync(tmpOut) || fs.statSync(tmpOut).size === 0) {
    try { fs.unlinkSync(tmpIn); } catch (_) {}
    try { fs.unlinkSync(tmpOut); } catch (_) {}
    const detail = result.err || stderr.slice(-800) || 'unknown ffmpeg failure';
    return { ok: false, reason: `ffmpeg transcode failed: ${detail}` };
  }

  const parent = BrowserWindow.fromWebContents(evt.sender);
  const { canceled, filePath } = await dialog.showSaveDialog(parent || undefined, {
    defaultPath: 'ArcMotion-export.mp4',
    filters: [{ name: 'MP4 Video', extensions: ['mp4'] }],
  });

  let saved = false;
  if (!canceled && filePath) {
    fs.copyFileSync(tmpOut, filePath);
    saved = true;
  }
  try { fs.unlinkSync(tmpIn); } catch (_) {}
  try { fs.unlinkSync(tmpOut); } catch (_) {}
  return { ok: saved, filePath, canceled: canceled || !filePath };
});
