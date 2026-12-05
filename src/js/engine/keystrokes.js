// keystrokes.js — pure Keystroke & Shortcut HUD engine + deterministic renderer.
//
// Converts recorded keydown telemetry (`project.keys`: { t, keycode?, label?,
// ctrlKey?, shiftKey?, altKey?, metaKey? }) into sleek, Design-DNA keycap
// pills rendered deterministically in compositor.js (preview === export).
//
// Privacy by default: `keystrokeMode: 'shortcuts'` ONLY renders modifier combos
// (Ctrl+K, Alt+Tab, Win+Shift+S, ...) and navigation/action keys (Enter, Esc,
// Tab, F1–F12) so regular typing/passwords are never leaked unless the user
// explicitly switches to `keystrokeMode: 'all'`.

// UiohookKey standard keycode map (matches uiohook-napi across Windows/macOS/Linux).
export const UIOHOOK_KEY_LABELS = {
  1: 'Esc',
  2: '1', 3: '2', 4: '3', 5: '4', 6: '5', 7: '6', 8: '7', 9: '8', 10: '9', 11: '0',
  12: '-', 13: '=', 14: '⌫', 15: 'Tab',
  16: 'Q', 17: 'W', 18: 'E', 19: 'R', 20: 'T', 21: 'Y', 22: 'U', 23: 'I', 24: 'O', 25: 'P',
  26: '[', 27: ']', 28: 'Enter',
  30: 'A', 31: 'S', 32: 'D', 33: 'F', 34: 'G', 35: 'H', 36: 'J', 37: 'K', 38: 'L',
  39: ';', 40: "'", 41: '`', 43: '\\',
  44: 'Z', 45: 'X', 46: 'C', 47: 'V', 48: 'B', 49: 'N', 50: 'M',
  51: ',', 52: '.', 53: '/',
  55: '*', 57: 'Space', 58: 'Caps',
  59: 'F1', 60: 'F2', 61: 'F3', 62: 'F4', 63: 'F5', 64: 'F6',
  65: 'F7', 66: 'F8', 67: 'F9', 68: 'F10', 87: 'F11', 88: 'F12',
  3639: 'PrtSc', 3655: 'Home', 3657: 'PgUp', 3663: 'End', 3665: 'PgDn',
  3666: 'Ins', 3667: 'Del',
  57416: '↑', 57419: '←', 57421: '→', 57424: '↓',
  61000: '↑', 61003: '←', 61005: '→', 61008: '↓',
};

// Modifier-only keycodes (never displayed as standalone pills unless combo).
const MODIFIER_KEYCODES = new Set([29, 42, 54, 56, 3613, 3640, 3675, 3676]);

// Special non-printable action keys allowed in "shortcuts" mode without modifiers.
const ACTION_LABELS = new Set([
  'Esc', 'Enter', 'Tab', 'Del', 'Home', 'End', 'PgUp', 'PgDn',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);

export const KEYSTROKE_FADE_IN_MS = 90;
export const KEYSTROKE_HOLD_MS = 1350;
export const KEYSTROKE_FADE_OUT_MS = 260;
export const KEYSTROKE_TOTAL_MS = KEYSTROKE_FADE_IN_MS + KEYSTROKE_HOLD_MS + KEYSTROKE_FADE_OUT_MS;

/** Map a uiohook keycode (or explicit label) to a display keycap string. */
export function uiohookKeyLabel(keycode) {
  if (keycode == null) return '';
  if (MODIFIER_KEYCODES.has(Number(keycode))) return '';
  return UIOHOOK_KEY_LABELS[Number(keycode)] || '';
}

/**
 * Format a key event into an ordered array of keycap strings, e.g.
 * `{ ctrlKey: true, shiftKey: true, keycode: 37 }` → `['Ctrl', 'Shift', 'K']`.
 * Also supports manual/explicit `label` (e.g. `'Ctrl+K'` → `['Ctrl', 'K']`).
 */
export function formatKeyCombo(evt, platform = 'win32') {
  if (!evt || typeof evt !== 'object') return [];
  if (typeof evt.label === 'string' && evt.label.trim()) {
    return evt.label
      .split(/\s*\+\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const key = evt.key ? String(evt.key) : uiohookKeyLabel(evt.keycode);
  if (!key) return [];
  const isMac = platform === 'darwin';
  const caps = [];
  if (evt.ctrlKey) caps.push(isMac ? '⌃' : 'Ctrl');
  if (evt.altKey) caps.push(isMac ? '⌥' : 'Alt');
  if (evt.shiftKey) caps.push(isMac ? '⇧' : 'Shift');
  if (evt.metaKey) caps.push(isMac ? '⌘' : 'Win');
  caps.push(key);
  return caps;
}

/** Whether a key event qualifies as a shortcut/action key (safe for privacy). */
export function isShortcutEvent(evt) {
  if (!evt) return false;
  if (evt.manual) return true;
  if (evt.ctrlKey || evt.altKey || evt.metaKey) return true;
  if (typeof evt.label === 'string' && evt.label.includes('+')) return true;
  const key = evt.key ? String(evt.key) : uiohookKeyLabel(evt.keycode);
  return ACTION_LABELS.has(key);
}

/**
 * Deterministically compute the currently visible keystroke pills at `timeMs`.
 * Returns up to `maxVisible` pills ordered oldest → newest with smooth alpha
 * and slide progress.
 */
export function activeKeystrokesAt(keys, timeMs, opts = {}) {
  if (!Array.isArray(keys) || keys.length === 0) return [];
  const mode = opts.mode === 'all' ? 'all' : 'shortcuts';
  const platform = opts.platform || 'win32';
  const maxVisible = Math.max(1, Math.min(4, Number(opts.maxVisible) || 3));
  const holdMs = Number(opts.holdMs) || KEYSTROKE_HOLD_MS;
  const totalMs = KEYSTROKE_FADE_IN_MS + holdMs + KEYSTROKE_FADE_OUT_MS;

  const active = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!k || typeof k.t !== 'number') continue;
    const age = timeMs - k.t;
    if (age < 0 || age > totalMs) continue;
    if (mode === 'shortcuts' && !isShortcutEvent(k)) continue;
    const caps = formatKeyCombo(k, platform);
    if (caps.length === 0) continue;

    // Deduplicate identical consecutive shortcut repeats within 180ms (key hold).
    const sig = caps.join('+');
    const prev = active[active.length - 1];
    if (prev && prev.sig === sig && Math.abs(k.t - prev.t) < 180) {
      prev.t = k.t;
      prev.age = age;
      prev.repeat = (prev.repeat || 1) + 1;
      continue;
    }

    let alpha = 1;
    let slide = 0;
    if (age < KEYSTROKE_FADE_IN_MS) {
      const f = age / KEYSTROKE_FADE_IN_MS;
      alpha = f;
      slide = (1 - f) * 8;
    } else if (age > KEYSTROKE_FADE_IN_MS + holdMs) {
      const f = (age - (KEYSTROKE_FADE_IN_MS + holdMs)) / KEYSTROKE_FADE_OUT_MS;
      alpha = Math.max(0, 1 - f);
      slide = -f * 4;
    }
    active.push({ t: k.t, age, caps, sig, alpha, slide, repeat: 1 });
  }

  return active.slice(-maxVisible);
}

/**
 * Draw keystroke HUD pills onto the output canvas (screen-space, outside zoom).
 * Follows ArcMotion's Design DNA: flat dark surface (#1c1c1e), hairline border,
 * crisp monochrome keycaps, subtle soft shadow, no neon/gradients.
 */
export function drawKeystrokeHud(ctx, project, timeMs, settings) {
  if (!settings || !settings.keystrokeEnabled) return;
  const keys = project && project.keys;
  if (!Array.isArray(keys) || keys.length === 0) return;

  const pills = activeKeystrokesAt(keys, timeMs, {
    mode: settings.keystrokeMode || 'shortcuts',
    maxVisible: 3,
  });
  if (pills.length === 0) return;

  const W = settings.outputW || 1920;
  const H = settings.outputH || 1080;
  const k = Math.min(W / 1920, H / 1080);
  const scale = Math.max(0.6, Math.min(2, Number(settings.keystrokeScale) || 1)) * k;

  const fontSize = Math.round(18 * scale);
  const capPadX = Math.round(11 * scale);
  const capH = Math.round(34 * scale);
  const capGap = Math.round(6 * scale);
  const pillPadX = Math.round(10 * scale);
  const pillPadY = Math.round(7 * scale);
  const pillH = capH + pillPadY * 2;
  const pillGap = Math.round(10 * scale);
  const pillR = Math.round(10 * scale);
  const capR = Math.round(6 * scale);
  const margin = Math.round(36 * k);
  const pos = settings.keystrokePos || 'bc';

  ctx.save();
  ctx.font = `600 ${fontSize}px -apple-system, "SF Pro Text", "Segoe UI", Inter, system-ui, sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';

  // Measure each pill first so we can anchor bottom-center / bottom-left / etc.
  const measured = pills.map((p) => {
    const capWidths = p.caps.map((label) => {
      const tw = ctx.measureText(label).width;
      return Math.max(capH, Math.ceil(tw + capPadX * 2));
    });
    const innerW =
      capWidths.reduce((a, b) => a + b, 0) + Math.max(0, capWidths.length - 1) * capGap;
    return { ...p, capWidths, pillW: innerW + pillPadX * 2 };
  });

  const totalW =
    measured.reduce((a, m) => a + m.pillW, 0) + Math.max(0, measured.length - 1) * pillGap;

  let startX;
  if (pos === 'bl' || pos === 'tl') startX = margin;
  else if (pos === 'br' || pos === 'tr') startX = W - margin - totalW;
  else startX = Math.round((W - totalW) / 2);

  const baseY = pos === 'tc' || pos === 'tl' || pos === 'tr'
    ? margin
    : H - margin - pillH;

  let curX = startX;
  for (const m of measured) {
    const y = Math.round(baseY + m.slide * k);
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, m.alpha));

    // Pill container: calm dark surface + soft shadow + hairline border.
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.42)';
    ctx.shadowBlur = 18 * k;
    ctx.shadowOffsetY = 6 * k;
    ctx.fillStyle = 'rgba(24, 24, 27, 0.92)';
    roundRect(ctx, curX, y, m.pillW, pillH, pillR);
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.13)';
    ctx.lineWidth = Math.max(1, k);
    roundRect(ctx, curX + 0.5, y + 0.5, m.pillW - 1, pillH - 1, pillR);
    ctx.stroke();

    // Individual keycaps inside the pill.
    let cx = curX + pillPadX;
    const cy = y + pillPadY;
    for (let i = 0; i < m.caps.length; i++) {
      const cw = m.capWidths[i];
      ctx.fillStyle = '#2c2c30';
      roundRect(ctx, cx, cy, cw, capH, capR);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = Math.max(1, k);
      roundRect(ctx, cx + 0.5, cy + 0.5, cw - 1, capH - 1, capR);
      ctx.stroke();

      ctx.fillStyle = '#f2f2f5';
      ctx.fillText(m.caps[i], cx + cw / 2, cy + capH / 2 + 0.5 * scale);
      cx += cw + capGap;
    }

    ctx.restore();
    curX += m.pillW + pillGap;
  }

  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}
