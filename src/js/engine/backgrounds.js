// backgrounds.js — background painters for ArcMotion.
// Built-in wallpapers are photographic assets under src/assets/backgrounds/.
// Custom gradient / solid color / uploaded image / video remain supported.
//
// DETERMINISM: wallpaper images are static. Painters are pure functions of
// (w, h[, tMs]) so preview and export agree for the same settings.

/** Asset-backed wallpaper presets (photographic). */
export const WALLPAPER_ASSETS = [
  {"id":"a-c-rmrzatfpcow-unsplash","name":"A C RMRzaTfpcow","category":"nature","src":"./assets/backgrounds/a-c-RMRzaTfpcow-unsplash.jpg"},
  {"id":"aldebaran-s-qtrf-rxcao0-unsplash","name":"Aldebaran S","category":"space","src":"./assets/backgrounds/aldebaran-s-qtRF_RxCAo0-unsplash.jpg"},
  {"id":"ales-krivec-u31zcvjmda8-unsplash","name":"Ales Krivec","category":"nature","src":"./assets/backgrounds/ales-krivec-U31zCVjmDA8-unsplash.jpg"},
  {"id":"alex-shuper-4z9xd1soo5o-unsplash","name":"Alex Shuper","category":"nature","src":"./assets/backgrounds/alex-shuper-4Z9xd1SoO5o-unsplash.jpg"},
  {"id":"alex-shuper-w72i2oerjma-unsplash","name":"Alex Shuper 2","category":"nature","src":"./assets/backgrounds/alex-shuper-w72i2OERjmA-unsplash.jpg"},
  {"id":"allec-gomes-krb1ecuucye-unsplash","name":"Allec Gomes","category":"nature","src":"./assets/backgrounds/allec-gomes-krB1EcUucyE-unsplash.jpg"},
  {"id":"amc-photo-fmagb-mzumg-unsplash","name":"Amc Photo","category":"nature","src":"./assets/backgrounds/amc-photo-FMAGB_mzumg-unsplash.jpg"},
  {"id":"annie-spratt-107hx7lek9y-unsplash","name":"Annie Spratt","category":"nature","src":"./assets/backgrounds/annie-spratt-107Hx7LEk9Y-unsplash.jpg"},
  {"id":"annie-spratt-ylabtpeewyy-unsplash","name":"Annie Spratt YLabTPEEwyY","category":"nature","src":"./assets/backgrounds/annie-spratt-yLabTPEEwyY-unsplash.jpg"},
  {"id":"art-institute-of-chicago-ox96r3t9fcq-unsplash","name":"Art Institute OF Chicago","category":"art","src":"./assets/backgrounds/art-institute-of-chicago-oX96r3T9fcQ-unsplash.jpg"},
  {"id":"art-institute-of-chicago-olfpwlkbuby-unsplash","name":"Art Institute OF Chicago OlfpwLKbUbY","category":"art","src":"./assets/backgrounds/art-institute-of-chicago-olfpwLKbUbY-unsplash.jpg"},
  {"id":"art-institute-of-chicago-ygxdhwen5x0-unsplash","name":"Art Institute OF Chicago 2","category":"art","src":"./assets/backgrounds/art-institute-of-chicago-ygxDHwEn5X0-unsplash.jpg"},
  {"id":"ashim-d-silva-weyamle9fdm-unsplash","name":"Ashim D Silva","category":"nature","src":"./assets/backgrounds/ashim-d-silva-WeYamle9fDM-unsplash.jpg"},
  {"id":"baehaki-hariri-qzecele11mg-unsplash","name":"Baehaki Hariri","category":"nature","src":"./assets/backgrounds/baehaki-hariri-QzECeLe11Mg-unsplash.jpg"},
  {"id":"ben-ayers-iwa6qc28ohk-unsplash","name":"Ben Ayers","category":"nature","src":"./assets/backgrounds/ben-ayers-IWa6qC28Ohk-unsplash.jpg"},
  {"id":"birmingham-museums-trust-5euh-tq31ea-unsplash","name":"Birmingham Museums Trust","category":"art","src":"./assets/backgrounds/birmingham-museums-trust-5EUh-tq31eA-unsplash.jpg"},
  {"id":"birmingham-museums-trust-8wcoy3wcbl0-unsplash","name":"Birmingham Museums Trust 2","category":"art","src":"./assets/backgrounds/birmingham-museums-trust-8wcoY3wcbL0-unsplash.jpg"},
  {"id":"birmingham-museums-trust-heevyhnzpeo-unsplash","name":"Birmingham Museums Trust HEEvYhNzpEo","category":"art","src":"./assets/backgrounds/birmingham-museums-trust-HEEvYhNzpEo-unsplash.jpg"},
  {"id":"boston-public-library-yrmymlfojfq-unsplash","name":"Boston Public Library YrmyMLfojFQ","category":"art","src":"./assets/backgrounds/boston-public-library-yrmyMLfojFQ-unsplash.jpg"},
  {"id":"brooklyn-mo5qo9xpzha-unsplash","name":"Brooklyn","category":"nature","src":"./assets/backgrounds/brooklyn-MO5qO9xpZhA-unsplash.jpg"},
  {"id":"daniela-cuevas-t7yycgaovsw-unsplash","name":"Daniela Cuevas","category":"nature","src":"./assets/backgrounds/daniela-cuevas-t7YycgAoVSw-unsplash.jpg"},
  {"id":"eugene-golovesov-3i5qdw01xfi-unsplash","name":"Eugene Golovesov","category":"nature","src":"./assets/backgrounds/eugene-golovesov-3i5QdW01XfI-unsplash.jpg"},
  {"id":"eugene-golovesov-ovb7kpihcl8-unsplash","name":"Eugene Golovesov 2","category":"nature","src":"./assets/backgrounds/eugene-golovesov-OvB7KPihcL8-unsplash.jpg"},
  {"id":"eugene-golovesov-zuujz-idfqm-unsplash","name":"Eugene Golovesov 3","category":"nature","src":"./assets/backgrounds/eugene-golovesov-zUuJz_idfqM-unsplash.jpg"},
  {"id":"europeana-d2scg9-vrlg-unsplash","name":"Europeana","category":"art","src":"./assets/backgrounds/europeana-d2sCg9_vRlg-unsplash.jpg"},
  {"id":"freysteinn-g-jonsson-hwhq9hikcty-unsplash","name":"Freysteinn G Jonsson","category":"nature","src":"./assets/backgrounds/freysteinn-g-jonsson-hwHq9hikctY-unsplash.jpg"},
  {"id":"javier-kober-ev5nmlyacpw-unsplash","name":"Javier Kober","category":"nature","src":"./assets/backgrounds/javier-kober-EV5nmlyACPw-unsplash.jpg"},
  {"id":"jean-carlo-emer-0cavtt-arnq-unsplash","name":"Jean Carlo Emer","category":"nature","src":"./assets/backgrounds/jean-carlo-emer-0caVtt_ARNQ-unsplash.jpg"},
  {"id":"jean-carlo-emer-urdsaypi2lc-unsplash","name":"Jean Carlo Emer 2","category":"nature","src":"./assets/backgrounds/jean-carlo-emer-URdsAyPi2lc-unsplash.jpg"},
  {"id":"jr-korpa-rhnek-wws-unsplash","name":"JR Korpa","category":"nature","src":"./assets/backgrounds/jr-korpa-__RHnEK-wWs-unsplash.jpg"},
  {"id":"kseniya-lapteva-drtogw6rrro-unsplash","name":"Kseniya Lapteva","category":"nature","src":"./assets/backgrounds/kseniya-lapteva-DrTOgW6rRRo-unsplash.jpg"},
  {"id":"kseniya-lapteva-esdvrmpdexy-unsplash","name":"Kseniya Lapteva EsdvRMpDeXY","category":"nature","src":"./assets/backgrounds/kseniya-lapteva-esdvRMpDeXY-unsplash.jpg"},
  {"id":"kseniya-lapteva-jr3gaera9ck-unsplash","name":"Kseniya Lapteva 2","category":"nature","src":"./assets/backgrounds/kseniya-lapteva-jR3gaeRa9Ck-unsplash.jpg"},
  {"id":"kseniya-lapteva-knfe8xepvma-unsplash","name":"Kseniya Lapteva 3","category":"nature","src":"./assets/backgrounds/kseniya-lapteva-knFe8xePvmA-unsplash.jpg"},
  {"id":"kseniya-lapteva-obtlz7bxiay-unsplash","name":"Kseniya Lapteva 4","category":"nature","src":"./assets/backgrounds/kseniya-lapteva-oBtlZ7BXiAY-unsplash.jpg"},
  {"id":"kseniya-lapteva-trfvgzhjdqs-unsplash","name":"Kseniya Lapteva TRfvgZHjDqs","category":"nature","src":"./assets/backgrounds/kseniya-lapteva-tRfvgZHjDqs-unsplash.jpg"},
  {"id":"mark-basarab-1otukd-8svc-unsplash","name":"Mark Basarab","category":"nature","src":"./assets/backgrounds/mark-basarab-1OtUkD_8svc-unsplash.jpg"},
  {"id":"mike-yukhtenko-a2kd4b0kk4s-unsplash","name":"Mike Yukhtenko","category":"nature","src":"./assets/backgrounds/mike-yukhtenko-a2kD4b0KK4s-unsplash.jpg"},
  {"id":"miriam-espacio-k4eucv5vnc0-unsplash","name":"Miriam Espacio","category":"space","src":"./assets/backgrounds/miriam-espacio-K4EUCv5vNc0-unsplash.jpg"},
  {"id":"mori-m-vvd6huhthbe-unsplash","name":"Mori M","category":"nature","src":"./assets/backgrounds/mori-m-Vvd6huHtHBE-unsplash.jpg"},
  {"id":"museum-of-new-zealand-te-papa-tongarewa-jvhnxxmggwq-unsplash","name":"Museum OF New Zealand TE Papa Tongarewa JVHNXxMgGwQ","category":"art","src":"./assets/backgrounds/museum-of-new-zealand-te-papa-tongarewa-jVHNXxMgGwQ-unsplash.jpg"},
  {"id":"nasa-hubble-space-telescope-gvfwr7tbv7u-unsplash","name":"Nasa Hubble Space Telescope","category":"space","src":"./assets/backgrounds/nasa-hubble-space-telescope-GVFWR7TBv7U-unsplash.jpg"},
  {"id":"nasa-hubble-space-telescope-kdfcrmd6mfm-unsplash","name":"Nasa Hubble Space Telescope 2","category":"space","src":"./assets/backgrounds/nasa-hubble-space-telescope-kDFcRmd6mFM-unsplash.jpg"},
  {"id":"nasa-hubble-space-telescope-vits9e9oeja-unsplash","name":"Nasa Hubble Space Telescope 3","category":"space","src":"./assets/backgrounds/nasa-hubble-space-telescope-vItS9e9oejA-unsplash.jpg"},
  {"id":"philip-oroni-7e-dfrz3-8-unsplash","name":"Philip Oroni","category":"nature","src":"./assets/backgrounds/philip-oroni-7e-_dFrz3-8-unsplash.jpg"},
  {"id":"philip-oroni-9ydnq35t-fa-unsplash","name":"Philip Oroni 2","category":"nature","src":"./assets/backgrounds/philip-oroni-9yDNQ35T_fA-unsplash.jpg"},
  {"id":"planet-volumes-nwxxqdpdha4-unsplash","name":"Planet Volumes","category":"space","src":"./assets/backgrounds/planet-volumes-NWXXQDpdha4-unsplash.jpg"},
  {"id":"redcharlie-k2zwqv-yfnm-unsplash","name":"Redcharlie","category":"nature","src":"./assets/backgrounds/redcharlie-k2zWqv_yfNM-unsplash.jpg"},
  {"id":"robert-clark-9q20phfmury-unsplash","name":"Robert Clark","category":"nature","src":"./assets/backgrounds/robert-clark-9Q20PHFMurY-unsplash.jpg"},
  {"id":"sara-canonici-c-xjfnm9z4-unsplash","name":"Sara Canonici","category":"nature","src":"./assets/backgrounds/sara-canonici-_C-xJfNm9Z4-unsplash.jpg"},
  {"id":"tanya-barrow-nwgolo0zcuc-unsplash","name":"Tanya Barrow","category":"nature","src":"./assets/backgrounds/tanya-barrow-NWgoLO0zCuc-unsplash.jpg"},
  {"id":"the-cleveland-museum-of-art-ir7apm-zdra-unsplash","name":"The Cleveland Museum OF Art","category":"art","src":"./assets/backgrounds/the-cleveland-museum-of-art-Ir7apM_ZDrA-unsplash.jpg"},
  {"id":"the-metropolitan-museum-of-art-wjecurrxd-c-unsplash","name":"The Metropolitan Museum OF Art","category":"art","src":"./assets/backgrounds/the-metropolitan-museum-of-art-WjECuRrxd_c-unsplash.jpg"},
  {"id":"thomas-chizzali-1l3i83teiy0-unsplash","name":"Thomas Chizzali","category":"nature","src":"./assets/backgrounds/thomas-chizzali-1L3I83TEiY0-unsplash.jpg"},
  {"id":"universtock-oxw6crro0x8-unsplash","name":"Universtock","category":"nature","src":"./assets/backgrounds/universtock-OXW6cRrO0X8-unsplash.jpg"},
  {"id":"vik-jam-xnxyw8iruxq-unsplash","name":"Vik Jam","category":"nature","src":"./assets/backgrounds/vik-jam-xNxYW8IRUXQ-unsplash.jpg"}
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
    // Export may pass a VideoFrame or `__exportVideoFrame` wrapper; preview
    // uses HTMLVideoElement (readyState ≥ 2).
    const drawable = resolveBgDrawable(v);
    if (drawable) {
      drawImageCover(ctx, drawable, w, h, settings.bgBlur || 0);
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

/** Unwrap export VideoFrame wrappers; accept live <video> / ImageBitmap. */
function resolveBgDrawable(v) {
  if (!v) return null;
  if (v.__exportVideoFrame) {
    const f = v.__exportVideoFrame;
    if (f && typeof f.closed === 'boolean' && f.closed) return null;
    return f || null;
  }
  if (typeof VideoFrame !== 'undefined' && v instanceof VideoFrame) {
    if (typeof v.closed === 'boolean' && v.closed) return null;
    return v;
  }
  if (typeof v.readyState === 'number' && v.readyState < 2) return null;
  return v;
}

function drawImageCover(ctx, img, w, h, blur = 0) {
  const iw = img.naturalWidth || img.videoWidth || img.displayWidth
    || img.codedWidth || img.width;
  const ih = img.naturalHeight || img.videoHeight || img.displayHeight
    || img.codedHeight || img.height;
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
  if (px > 0) ctx.filter = `blur(${px.toFixed(2)}px)`;
  ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
  ctx.restore();
}
