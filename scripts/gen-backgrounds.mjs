import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const entries = JSON.parse(
  fs.readFileSync(path.join(root, 'src/assets/backgrounds/manifest.json'), 'utf8')
);

const wallpapers = entries.map((e) => ({
  id: e.id,
  name: e.name,
  category: e.category,
  src: `./assets/backgrounds/${e.file}`,
}));

const wallpaperLiteral = wallpapers
  .map((w) => `  ${JSON.stringify(w)}`)
  .join(',\n');

const content = `// backgrounds.js — background painters for ArcMotion.
// Built-in wallpapers are photographic assets under src/assets/backgrounds/.
// Custom gradient / solid color / uploaded image / video remain supported.
//
// DETERMINISM: wallpaper images are static. Painters are pure functions of
// (w, h[, tMs]) so preview and export agree for the same settings.

/** Asset-backed wallpaper presets (photographic). */
export const WALLPAPER_ASSETS = [
${wallpaperLiteral}
];

function linear(stops, angleDeg = 135) {
  return (ctx, w, h) => {
    const a = (angleDeg * Math.PI) / 180;
    const cx = w / 2;
    const cy = h / 2;
    const r = Math.sqrt(w * w + h * h) / 2;
    const g = ctx.createLinearGradient(
      cx - Math.cos(a) * r, cy - Math.sin(a) * r,
      cx + Math.cos(a) * r, cy + Math.sin(a) * r
    );
    for (const [pos, color] of stops) g.addColorStop(pos, color);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  };
}

function solid(color) {
  return (ctx, w, h) => {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, w, h);
  };
}

const imageCache = new Map();

/** Resolve (and cache) an HTMLImageElement for a wallpaper src. Browser-only. */
export function loadWallpaperImage(src) {
  if (!src) return null;
  if (imageCache.has(src)) return imageCache.get(src);
  if (typeof Image === 'undefined') {
    imageCache.set(src, null);
    return null;
  }
  const img = new Image();
  img.decoding = 'async';
  img.src = src;
  imageCache.set(src, img);
  return img;
}

/** Preload every built-in wallpaper (fire-and-forget). */
export function preloadWallpapers() {
  for (const bg of WALLPAPER_ASSETS) loadWallpaperImage(bg.src);
}

function paintAsset(src) {
  return (ctx, w, h) => {
    const img = loadWallpaperImage(src);
    if (img && img.complete && (img.naturalWidth || img.width)) {
      drawImageCover(ctx, img, w, h, 0);
      return;
    }
    ctx.fillStyle = '#141418';
    ctx.fillRect(0, 0, w, h);
  };
}

/** Solid quick-picks kept for Color-tab fallbacks (not wallpaper chips). */
const SOLID_BACKGROUNDS = [
  { id: 'solid-black', name: 'Black', category: 'solid', paint: solid('#0a0a0a') },
  { id: 'solid-graphite', name: 'Graphite', category: 'solid', paint: solid('#26282e') },
  { id: 'solid-white', name: 'White', category: 'solid', paint: solid('#f4f4f5') },
  { id: 'solid-indigo', name: 'Indigo', category: 'solid', paint: solid('#4f46e5') },
];

export const BACKGROUNDS = [
  ...WALLPAPER_ASSETS.map((w) => ({
    id: w.id,
    name: w.name,
    category: w.category,
    src: w.src,
    paint: paintAsset(w.src),
  })),
  ...SOLID_BACKGROUNDS,
];

/** Wallpaper categories shown in the picker (excludes solid). */
export const WALLPAPER_CATEGORIES = [
  { id: 'all', label: 'All' },
  { id: 'nature', label: 'Nature' },
  { id: 'space', label: 'Space' },
  { id: 'art', label: 'Art' },
];

/** Photographic wallpapers only (for the Wallpaper tab). */
export const WALLPAPER_BACKGROUNDS = BACKGROUNDS.filter((b) => b.src);

/** @deprecated animated procedural presets removed — empty for import safety. */
export const ANIMATED_BACKGROUNDS = [];

/** Default wallpaper id for new projects. */
export const DEFAULT_BACKGROUND_ID = WALLPAPER_ASSETS[0]?.id || 'solid-graphite';

export const CUSTOM_IMAGE_ID = 'custom-image';
export const BG_VIDEO_ID = 'bg-video';
export const CUSTOM_GRADIENT_ID = 'custom-gradient';
export const CUSTOM_COLOR_ID = 'custom-color';

export function paintCustomGradient(ctx, w, h, grad) {
  const g = grad || {};
  linear(
    [[0, g.c1 || '#6366f1'], [1, g.c2 || '#a855f7']],
    Number.isFinite(g.angle) ? g.angle : 135
  )(ctx, w, h);
}

export function paintBackground(ctx, w, h, settings, tMs = 0) {
  if (settings.backgroundId === BG_VIDEO_ID && settings.bgVideo && settings.bgVideo.video) {
    const v = settings.bgVideo.video;
    if (v.readyState >= 2) {
      drawImageCover(ctx, v, w, h, settings.bgBlur || 0);
    } else {
      ctx.fillStyle = '#111';
      ctx.fillRect(0, 0, w, h);
    }
    return;
  }
  if (settings.backgroundId === CUSTOM_IMAGE_ID && settings.bgImage) {
    drawImageCover(ctx, settings.bgImage, w, h, settings.bgBlur || 0);
    return;
  }
  if (settings.backgroundId === CUSTOM_GRADIENT_ID) {
    paintCustomGradient(ctx, w, h, settings.bgGradient);
    return;
  }
  if (settings.backgroundId === CUSTOM_COLOR_ID) {
    ctx.fillStyle = settings.bgColor || '#26282e';
    ctx.fillRect(0, 0, w, h);
    return;
  }
  const preset =
    BACKGROUNDS.find((b) => b.id === settings.backgroundId) || BACKGROUNDS[0];
  preset.paint(ctx, w, h, tMs);
}

export function bgVideoLoopMs(bgDurationMs, tMs) {
  if (!(bgDurationMs > 0) || !isFinite(bgDurationMs)) return 0;
  let m = tMs % bgDurationMs;
  if (m < 0) m += bgDurationMs;
  return Math.min(m, Math.max(0, bgDurationMs - 1));
}

function drawImageCover(ctx, img, w, h, blur = 0) {
  const iw = img.naturalWidth || img.videoWidth || img.width;
  const ih = img.naturalHeight || img.videoHeight || img.height;
  if (!iw || !ih) {
    ctx.fillStyle = '#111';
    ctx.fillRect(0, 0, w, h);
    return;
  }
  const px = blur > 0 ? (blur * h) / 1080 : 0;
  const over = px * 2;
  const scale = Math.max((w + over * 2) / iw, (h + over * 2) / ih);
  const dw = iw * scale;
  const dh = ih * scale;
  ctx.save();
  if (px > 0) ctx.filter = \`blur(\${px.toFixed(2)}px)\`;
  ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
  ctx.restore();
}
`;

fs.writeFileSync(path.join(root, 'src/js/engine/backgrounds.js'), content);
console.log('Wrote backgrounds.js with', wallpapers.length, 'wallpapers');
