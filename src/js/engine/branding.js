// branding.js — Phase 3 Brand Polish:
//   - Optional macOS Window Chrome header bar ('none' | 'dark' | 'light')
//   - Corner Brand Watermark (text and/or logo image, 4 corners, 3 visual styles)
//   - Animated Intro Title Card & Outro Call-to-Action Card overlays
// 100% deterministic pure Canvas2D drawing (shared by live preview & offline export).

import { easeInOut } from './springs.js';

export const WINDOW_CHROME_MODES = ['none', 'dark', 'light'];
export const WATERMARK_POSITIONS = ['tl', 'tr', 'bl', 'br'];
export const WATERMARK_STYLES = ['glass', 'minimal', 'badge'];
export const TITLE_CARD_FADE_MS = 380;

/** Canonical default Phase 3 branding, chrome, and title-card settings. */
export function defaultBrandingSettings() {
  return {
    // Device Window Chrome frame bar
    windowChrome: 'none',         // 'none' | 'dark' | 'light'
    windowChromeTitle: '',        // optional title centered in the chrome bar
    // Corner Brand Watermark
    watermarkEnabled: false,
    watermarkText: '',            // e.g. 'arcmotion.app' or '@yourhandle'
    watermarkImageDataUrl: '',    // optional data:image/png|webp|svg+xml base64 logo
    watermarkPos: 'br',           // 'tl' | 'tr' | 'bl' | 'br'
    watermarkStyle: 'glass',      // 'glass' | 'minimal' | 'badge'
    watermarkOpacity: 0.85,       // 0.2..1.0
    watermarkScale: 1.0,          // 0.7..1.5
    // Animated Intro Title Card overlay
    introCardEnabled: false,
    introCardTitle: '',
    introCardSubtitle: '',
    introCardDurationMs: 2500,    // 1000..6000
    // Animated Outro CTA Card overlay
    outroCardEnabled: false,
    outroCardTitle: '',
    outroCardCta: '',
    outroCardDurationMs: 2500,    // 1000..6000
  };
}

/** Pixel height of the optional macOS window chrome titlebar at scale factor `k`. */
export function windowChromeHeight(settings, k = 1) {
  const mode = settings && settings.windowChrome;
  if (mode !== 'dark' && mode !== 'light') return 0;
  return Math.max(18, Math.round(34 * k));
}

/**
 * Draw a crisp macOS-style window title bar across the top of a rounded card.
 * Caller is expected to have already clipped to the rounded card outline.
 */
export function drawWindowChromeBar(ctx, x, y, w, barH, settings, k = 1) {
  const mode = settings && settings.windowChrome;
  if ((mode !== 'dark' && mode !== 'light') || !(barH > 0)) return;
  const isDark = mode === 'dark';

  ctx.save();
  // Subtle top bar fill
  const grad = ctx.createLinearGradient(x, y, x, y + barH);
  if (isDark) {
    grad.addColorStop(0, '#2e2e32');
    grad.addColorStop(1, '#232327');
  } else {
    grad.addColorStop(0, '#f4f4f6');
    grad.addColorStop(1, '#e6e6ea');
  }
  ctx.fillStyle = grad;
  ctx.fillRect(x, y, w, barH);

  // Bottom hairline separator
  ctx.fillStyle = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.10)';
  ctx.fillRect(x, y + barH - Math.max(1, k), w, Math.max(1, k));

  // macOS traffic-light dots
  const dotR = Math.max(3, 5.5 * k);
  const dotGap = dotR * 3.1;
  const dotY = y + barH * 0.5;
  const dotX0 = x + Math.max(10, 16 * k) + dotR;
  const colors = ['#ff5f57', '#febc2e', '#28c840'];
  for (let i = 0; i < 3; i++) {
    ctx.beginPath();
    ctx.arc(dotX0 + i * dotGap, dotY, dotR, 0, Math.PI * 2);
    ctx.fillStyle = colors[i];
    ctx.fill();
    ctx.lineWidth = Math.max(0.6, 0.8 * k);
    ctx.strokeStyle = isDark ? 'rgba(0,0,0,0.28)' : 'rgba(0,0,0,0.14)';
    ctx.stroke();
  }

  // Optional centered window title (e.g., "app.acme.dev" or "ArcMotion")
  const title = (settings.windowChromeTitle || '').trim();
  if (title) {
    const fontPx = Math.max(9, Math.round(12.5 * k));
    ctx.font = `500 ${fontPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = isDark ? 'rgba(242,242,247,0.72)' : 'rgba(28,28,30,0.72)';
    const maxTitleW = Math.max(40, w - dotX0 * 2 + x * 2 - 20 * k);
    ctx.fillText(title, x + w * 0.5, dotY + 0.5 * k, maxTitleW);
  }
  ctx.restore();
}

function roundRectBox(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

/**
 * Compute Intro / Outro title-card visibility envelope `{ alpha, liftPx }` in `[0..1]`.
 * Uses source-timeline trim window so preview & export stay 100% locked.
 */
export function titleCardEnvelopeAt(timeMs, startMs, endMs) {
  if (!Number.isFinite(timeMs) || !(endMs > startMs)) return { active: false, alpha: 0, liftPx: 0 };
  if (timeMs < startMs || timeMs > endMs) return { active: false, alpha: 0, liftPx: 0 };
  const dur = endMs - startMs;
  const fade = Math.min(TITLE_CARD_FADE_MS, dur * 0.35);
  const elapsed = timeMs - startMs;
  const remaining = endMs - timeMs;
  let alpha = 1;
  let lift = 0;
  if (fade > 1 && elapsed < fade) {
    const f = easeInOut(elapsed / fade);
    alpha = f;
    lift = (1 - f) * 18;
  } else if (fade > 1 && remaining < fade) {
    const f = easeInOut(remaining / fade);
    alpha = f;
    lift = -(1 - f) * 12;
  }
  return { active: alpha > 0.01, alpha, liftPx: lift };
}

/**
 * Draw animated Intro Title Card or Outro CTA Card when active at `timeMs`.
 * Renders cleanly above the video canvas (and beneath watermark if both active).
 */
export function drawTitleCards(ctx, project, timeMs, settings) {
  if (!settings) return;
  const W = Number(settings.outputW) || 0;
  const H = Number(settings.outputH) || 0;
  if (!(W > 0) || !(H > 0)) return;
  const k = Math.min(W / 1920, H / 1080);
  const trimIn = (project && project.trim && Number(project.trim.inMs)) || 0;
  const trimOut = (project && project.trim && Number(project.trim.outMs))
    || (project && Number(project.durationMs))
    || 0;

  // Intro Title Card
  if (settings.introCardEnabled) {
    const headline = (settings.introCardTitle || (project && project.name) || '').trim();
    const subtitle = (settings.introCardSubtitle || '').trim();
    const durMs = Math.max(800, Math.min(8000, Number(settings.introCardDurationMs) || 2500));
    const env = titleCardEnvelopeAt(timeMs, trimIn, trimIn + durMs);
    if (env.active && (headline || subtitle)) {
      paintHeroTitleOverlay(ctx, W, H, k, {
        headline,
        subtitle,
        cta: '',
        alpha: env.alpha,
        liftPx: env.liftPx * k,
        kind: 'intro',
      });
    }
  }

  // Outro CTA Card
  if (settings.outroCardEnabled && trimOut > trimIn + 600) {
    const headline = (settings.outroCardTitle || '').trim();
    const cta = (settings.outroCardCta || '').trim();
    const durMs = Math.max(800, Math.min(8000, Number(settings.outroCardDurationMs) || 2500));
    const startMs = Math.max(trimIn, trimOut - durMs);
    const env = titleCardEnvelopeAt(timeMs, startMs, trimOut);
    if (env.active && (headline || cta)) {
      paintHeroTitleOverlay(ctx, W, H, k, {
        headline: headline || 'Thanks for watching',
        subtitle: '',
        cta,
        alpha: env.alpha,
        liftPx: env.liftPx * k,
        kind: 'outro',
      });
    }
  }
}

function paintHeroTitleOverlay(ctx, W, H, k, { headline, subtitle, cta, alpha, liftPx, kind }) {
  ctx.save();
  ctx.globalAlpha *= alpha;

  // Subtle dark cinematic backdrop scrim so text pops crisply over any content
  const scrim = ctx.createRadialGradient(
    W * 0.5, H * 0.5, Math.min(W, H) * 0.1,
    W * 0.5, H * 0.5, Math.max(W, H) * 0.65
  );
  scrim.addColorStop(0, kind === 'outro' ? 'rgba(10,12,18,0.74)' : 'rgba(10,12,18,0.62)');
  scrim.addColorStop(1, kind === 'outro' ? 'rgba(6,8,12,0.88)' : 'rgba(6,8,12,0.78)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, W, H);

  const maxCardW = Math.min(W * 0.78, 920 * k);
  const titlePx = Math.max(22, Math.round(54 * k));
  const subPx = Math.max(13, Math.round(22 * k));
  const ctaPx = Math.max(12, Math.round(18 * k));

  const titleFont = `700 ${titlePx}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif`;
  const subFont = `400 ${subPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif`;
  const ctaFont = `600 ${ctaPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif`;

  ctx.font = titleFont;
  const titleW = headline ? Math.min(maxCardW - 88 * k, ctx.measureText(headline).width) : 0;
  ctx.font = subFont;
  const subW = subtitle ? Math.min(maxCardW - 88 * k, ctx.measureText(subtitle).width) : 0;
  ctx.font = ctaFont;
  const ctaTextW = cta ? Math.min(maxCardW - 120 * k, ctx.measureText(cta).width) : 0;

  const contentW = Math.max(titleW, subW, ctaTextW + 52 * k, 280 * k);
  const padX = 52 * k;
  const padY = 40 * k;
  const cardW = Math.min(maxCardW, contentW + padX * 2);

  let innerH = 0;
  if (headline) innerH += titlePx * 1.18;
  if (subtitle) innerH += (headline ? 14 * k : 0) + subPx * 1.3;
  if (cta) innerH += (headline || subtitle ? 26 * k : 0) + ctaPx * 2.35;
  const cardH = Math.max(110 * k, innerH + padY * 2);

  const cardX = (W - cardW) * 0.5;
  const cardY = (H - cardH) * 0.5 + liftPx;

  // Frosted glass card shell
  ctx.shadowColor = 'rgba(0,0,0,0.48)';
  ctx.shadowBlur = 42 * k;
  ctx.shadowOffsetY = 16 * k;
  roundRectBox(ctx, cardX, cardY, cardW, cardH, 24 * k);
  ctx.fillStyle = 'rgba(22, 24, 30, 0.86)';
  ctx.fill();

  ctx.shadowColor = 'transparent';
  ctx.lineWidth = Math.max(1, 1.3 * k);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.stroke();

  // Top accent shimmer rule
  const barW = Math.min(72 * k, cardW * 0.25);
  roundRectBox(ctx, W * 0.5 - barW * 0.5, cardY + 18 * k, barW, 3.5 * k, 2 * k);
  ctx.fillStyle = '#0a84ff';
  ctx.fill();

  let cursorY = cardY + padY + 6 * k;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';

  if (headline) {
    ctx.font = titleFont;
    ctx.fillStyle = '#f5f5f7';
    ctx.fillText(headline, W * 0.5, cursorY, cardW - padX * 1.6);
    cursorY += titlePx * 1.18;
  }

  if (subtitle) {
    if (headline) cursorY += 14 * k;
    ctx.font = subFont;
    ctx.fillStyle = 'rgba(229, 229, 234, 0.78)';
    ctx.fillText(subtitle, W * 0.5, cursorY, cardW - padX * 1.6);
    cursorY += subPx * 1.3;
  }

  if (cta) {
    if (headline || subtitle) cursorY += 24 * k;
    const pillH = ctaPx * 2.3;
    const pillW = Math.min(cardW - padX * 1.4, ctaTextW + 52 * k);
    const pillX = W * 0.5 - pillW * 0.5;
    roundRectBox(ctx, pillX, cursorY, pillW, pillH, pillH * 0.5);
    ctx.fillStyle = '#0a84ff';
    ctx.fill();
    ctx.font = ctaFont;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(cta, W * 0.5, cursorY + pillH * 0.5 + 0.5 * k, pillW - 24 * k);
  }

  ctx.restore();
}

/**
 * Draw the optional Corner Brand Watermark (text and/or uploaded logo image).
 * Positioned cleanly inside canvas margins with optional glass pill styling.
 */
export function drawWatermark(ctx, project, settings) {
  if (!settings || !settings.watermarkEnabled) return;
  const text = (settings.watermarkText || '').trim();
  const img = settings.watermarkImage || (project && project.watermarkImage) || null;
  const hasImg = !!(img && ((img.naturalWidth > 0 && img.complete !== false) || img.width > 0));
  if (!text && !hasImg) return;

  const W = Number(settings.outputW) || 0;
  const H = Number(settings.outputH) || 0;
  if (!(W > 0) || !(H > 0)) return;
  const k = Math.min(W / 1920, H / 1080);
  const scale = Math.max(0.7, Math.min(1.5, Number(settings.watermarkScale) || 1));
  const opacity = Math.max(0.15, Math.min(1, Number(settings.watermarkOpacity ?? 0.85)));
  const pos = WATERMARK_POSITIONS.includes(settings.watermarkPos) ? settings.watermarkPos : 'br';
  const style = WATERMARK_STYLES.includes(settings.watermarkStyle) ? settings.watermarkStyle : 'glass';

  const s = k * scale;
  const fontPx = Math.max(10, Math.round(17 * s));
  const padX = style === 'minimal' ? 8 * s : 16 * s;
  const padY = style === 'minimal' ? 5 * s : 10 * s;
  const gap = 9 * s;

  ctx.save();
  ctx.globalAlpha *= opacity;
  ctx.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif`;

  const logoH = hasImg ? Math.max(14, Math.round(22 * s)) : 0;
  const imgW = hasImg ? (img.naturalWidth || img.width || 1) : 1;
  const imgH = hasImg ? (img.naturalHeight || img.height || 1) : 1;
  const logoW = hasImg ? Math.min(logoH * 3.5, Math.round((imgW / Math.max(1, imgH)) * logoH)) : 0;
  const dotR = style === 'badge' && !hasImg ? Math.max(3, 4.5 * s) : 0;
  const textW = text ? Math.min(W * 0.42, ctx.measureText(text).width) : 0;

  let innerW = 0;
  if (hasImg) innerW += logoW;
  else if (dotR > 0) innerW += dotR * 2;
  if (text && (hasImg || dotR > 0)) innerW += gap;
  if (text) innerW += textW;

  const boxW = innerW + padX * 2;
  const boxH = Math.max(logoH, fontPx * 1.25) + padY * 2;
  const margin = Math.max(16, Math.round(28 * k));

  const x = pos.endsWith('r') ? W - margin - boxW : margin;
  const y = pos.startsWith('b') ? H - margin - boxH : margin;

  if (style === 'glass' || style === 'badge') {
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = 16 * s;
    ctx.shadowOffsetY = 5 * s;
    roundRectBox(ctx, x, y, boxW, boxH, boxH * 0.5);
    ctx.fillStyle = style === 'badge' ? 'rgba(15, 23, 42, 0.86)' : 'rgba(18, 18, 22, 0.72)';
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = Math.max(0.8, 1 * s);
    ctx.strokeStyle = style === 'badge' ? 'rgba(10, 132, 255, 0.55)' : 'rgba(255, 255, 255, 0.16)';
    ctx.stroke();
  }

  let cx = x + padX;
  const cy = y + boxH * 0.5;

  if (hasImg) {
    ctx.drawImage(img, cx, cy - logoH * 0.5, logoW, logoH);
    cx += logoW + gap;
  } else if (dotR > 0) {
    ctx.beginPath();
    ctx.arc(cx + dotR, cy, dotR, 0, Math.PI * 2);
    ctx.fillStyle = '#0a84ff';
    ctx.fill();
    cx += dotR * 2 + gap;
  }

  if (text) {
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    if (style === 'minimal') {
      ctx.shadowColor = 'rgba(0,0,0,0.65)';
      ctx.shadowBlur = 6 * s;
      ctx.shadowOffsetY = 1.5 * s;
    }
    ctx.fillStyle = '#f5f5f7';
    ctx.fillText(text, cx, cy + 0.5 * s, W * 0.42);
  }

  ctx.restore();
}
