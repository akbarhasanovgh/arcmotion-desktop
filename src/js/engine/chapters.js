// chapters.js — Auto-Chapters, YouTube Timestamps, SRT Subtitles, & Platform Export Profiles.
// Maps source-timeline events (manual chapter markers, Smart Freeze-Frames, timed Callout
// Annotations) onto the exact edited output timeline (respecting cuts, speed ramps, & freezes).

import {
  ensureSegments,
  isFreezeSegment,
  segmentEditDurationMs,
  segmentIndexAt,
  sourceToEditMs,
  totalKeptMs,
} from './segments.js';

/** Format milliseconds as YouTube chapter timestamp (`M:SS` or `H:MM:SS`). */
export function formatChapterTime(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** Format milliseconds as SRT subtitle timecode (`HH:MM:SS,mmm`). */
export function formatSrtTime(ms) {
  const clamped = Math.max(0, Math.round(Number(ms) || 0));
  const h = Math.floor(clamped / 3600000);
  const m = Math.floor((clamped % 3600000) / 60000);
  const s = Math.floor((clamped % 60000) / 1000);
  const rem = clamped % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rem).padStart(3, '0')}`;
}

/** Normalize user chapter markers loaded from project JSON. */
export function normalizeChapters(list, durationMs = Infinity) {
  if (!Array.isArray(list)) return [];
  const cap = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : Infinity;
  return list
    .filter((c) => c && typeof c === 'object' && typeof c.title === 'string' && c.title.trim())
    .map((c) => ({
      t: Math.min(cap, Math.max(0, Math.round(Number(c.t) || 0))),
      title: c.title.trim().slice(0, 80),
    }))
    .sort((a, b) => a.t - b.t);
}

/**
 * Collect ordered chapters mapped into EDIT-SPACE timestamps.
 * Sources:
 *   1. Explicit user `project.chapters` (`{ t, title }`)
 *   2. Smart Freeze-Frames with a callout `label`
 *   3. Timed Callout Annotations with `text` (optional, deduplicated within 2s)
 * Always guarantees a `0:00` opening chapter (YouTube requirement!).
 */
export function collectEditChapters(project, { includeAnnotations = true } = {}) {
  const segs = ensureSegments({
    segments: project && project.segments,
    trim: project && project.trim,
    durationMs: (project && project.durationMs) || 0,
  });

  const raw = [];

  // 1) Explicit manual chapter markers inside kept segments
  for (const ch of (project && project.chapters) || []) {
    if (!ch || !ch.title || !ch.title.trim()) continue;
    if (segmentIndexAt(segs, ch.t) < 0) continue;
    raw.push({
      editMs: Math.round(sourceToEditMs(segs, ch.t)),
      sourceMs: ch.t,
      title: ch.title.trim(),
      source: 'chapter',
      priority: 3,
    });
  }

  // 2) Smart Freeze-Frames with callout notes
  let acc = 0;
  for (const s of segs) {
    if (isFreezeSegment(s)) {
      if (s.label && s.label.trim()) {
        raw.push({
          editMs: Math.round(acc),
          sourceMs: s.inMs,
          title: s.label.trim(),
          source: 'freeze',
          priority: 2,
        });
      }
    }
    acc += segmentEditDurationMs(s);
  }

  // 3) Timed Callout Annotations with text
  if (includeAnnotations) {
    for (const a of (project && project.annotations) || []) {
      if (!a || !a.text || !a.text.trim()) continue;
      if (segmentIndexAt(segs, a.tStart) < 0) continue;
      raw.push({
        editMs: Math.round(sourceToEditMs(segs, a.tStart)),
        sourceMs: a.tStart,
        title: a.text.trim(),
        source: 'annotation',
        priority: 1,
      });
    }
  }

  raw.sort((a, b) => a.editMs - b.editMs || b.priority - a.priority);

  // Deduplicate entries within 1.5s of each other (higher priority wins).
  const deduped = [];
  for (const item of raw) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(item.editMs - prev.editMs) < 1500) {
      if (item.priority > prev.priority) deduped[deduped.length - 1] = item;
      continue;
    }
    deduped.push(item);
  }

  // YouTube requires chapters to start at 0:00.
  if (deduped.length === 0 || deduped[0].editMs >= 1000) {
    const openingTitle =
      (project && project.settings && project.settings.introCardEnabled && project.settings.introCardTitle)
        ? project.settings.introCardTitle.trim()
        : 'Intro';
    deduped.unshift({
      editMs: 0,
      sourceMs: segs[0] ? segs[0].inMs : 0,
      title: openingTitle,
      source: 'auto',
      priority: 0,
    });
  } else {
    deduped[0].editMs = 0;
  }

  return deduped;
}

/** Build YouTube-ready timestamp list (`0:00 Intro\n0:14 ...`). */
export function buildYouTubeChaptersText(project, opts) {
  const list = collectEditChapters(project, opts);
  return list.map((c) => `${formatChapterTime(c.editMs)} ${c.title}`).join('\n');
}

/**
 * Build a valid `.srt` subtitle file from timed Freeze-Frame notes, Callout
 * Annotations, and Intro/Outro titles mapped to exact edit-space timecodes.
 */
export function buildSubtitlesSrt(project) {
  const segs = ensureSegments({
    segments: project && project.segments,
    trim: project && project.trim,
    durationMs: (project && project.durationMs) || 0,
  });
  const totalEditMs = totalKeptMs(segs);
  const cues = [];

  // Intro card title cue
  const s = (project && project.settings) || {};
  if (s.introCardEnabled && (s.introCardTitle || s.introCardSubtitle)) {
    const text = [s.introCardTitle, s.introCardSubtitle].filter((x) => x && x.trim()).join('\n');
    const end = Math.min(totalEditMs, Math.max(800, Number(s.introCardDurationMs) || 2500));
    if (text && end > 200) cues.push({ startMs: 0, endMs: end, text });
  }

  // Freeze-frame callout notes
  let acc = 0;
  for (const seg of segs) {
    const len = segmentEditDurationMs(seg);
    if (isFreezeSegment(seg) && seg.label && seg.label.trim()) {
      cues.push({ startMs: acc, endMs: acc + len, text: seg.label.trim() });
    }
    acc += len;
  }

  // Timed callout annotations (skip ones living strictly inside deleted cuts)
  for (const a of (project && project.annotations) || []) {
    if (!a || !a.text || !a.text.trim()) continue;
    const startMs = sourceToEditMs(segs, a.tStart);
    const rawEnd = sourceToEditMs(segs, a.tEnd);
    if (rawEnd - startMs < 50) continue;
    const endMs = Math.min(totalEditMs, Math.max(startMs + 350, rawEnd));
    if (endMs > startMs) {
      cues.push({ startMs, endMs, text: a.text.trim() });
    }
  }

  // Outro CTA cue
  if (s.outroCardEnabled && (s.outroCardTitle || s.outroCardCta) && totalEditMs > 600) {
    const text = [s.outroCardTitle, s.outroCardCta].filter((x) => x && x.trim()).join('\n');
    const dur = Math.min(totalEditMs, Math.max(800, Number(s.outroCardDurationMs) || 2500));
    if (text) cues.push({ startMs: Math.max(0, totalEditMs - dur), endMs: totalEditMs, text });
  }

  cues.sort((a, b) => a.startMs - b.startMs);
  return cues
    .map(
      (c, i) =>
        `${i + 1}\n${formatSrtTime(c.startMs)} --> ${formatSrtTime(c.endMs)}\n${c.text}`
    )
    .join('\n\n')
    + (cues.length > 0 ? '\n' : '');
}

/** One-click Platform Export Profiles for the Export Settings dialog. */
export const PLATFORM_EXPORT_PROFILES = [
  {
    id: 'youtube-4k',
    label: 'YouTube 4K',
    hint: '16:9 · 3840×2160 · 60fps · High quality',
    prefs: { format: 'mp4', resolution: '2160', fps: 60, quality: 'high', mode: 'quality', aspectOverride: '16:9', verticalTrack: false },
  },
  {
    id: 'social-hd',
    label: 'X / LinkedIn',
    hint: '16:9 · 1920×1080 · 60fps · Crisp web share',
    prefs: { format: 'mp4', resolution: '1080', fps: 60, quality: 'standard', mode: 'quality', aspectOverride: '16:9', verticalTrack: false },
  },
  {
    id: 'reels-vertical',
    label: 'TikTok / Reels',
    hint: '9:16 Smart Follow · 1080p · 60fps · High',
    prefs: { format: 'mp4', resolution: '1080', fps: 60, quality: 'high', mode: 'quality', aspectOverride: '9:16', verticalTrack: true },
  },
  {
    id: 'docs-gif',
    label: 'Docs GIF',
    hint: 'Animated GIF · 720p · 15fps · 2-pass palette',
    prefs: { format: 'gif', gifMaxSize: 720, gifFps: 15, quality: 'high', aspectOverride: null, verticalTrack: null },
  },
];

export function getPlatformProfile(id) {
  return PLATFORM_EXPORT_PROFILES.find((p) => p.id === id) || null;
}
