// audiopreview.js — real-time Web Audio studio mixer for live editor preview.
// Mirrors the FFmpeg export mastering graph so what you hear in preview
// matches what you export:
//   - Live "Enhance Voice" EQ + Compressor + Makeup chain (Clean / Broadcast / Podcast)
//   - Separate Mic + System Audio volumes & mutes
//   - Live sidechain Auto-Ducking (mic RMS smoothly ducks system audio & music)
//   - Synced looping Background Music with smooth fade-in / fade-out
//   - Sample-accurate live Tactile UI Click SFX on every click timestamp

import { synthesizeClickImpulse, CLICK_DEDUP_MS } from './clicksfx.js';
import { defaultAudioSettings } from './audiomaster.js';
import { totalKeptMs, sourceToEditMs, segmentSpeed, segmentIndexAt } from './segments.js';

// Each HTMLMediaElement can only be bound to ONE MediaElementAudioSourceNode
// per document lifetime. Cache { ctx, source } per element so reloading/editing
// never throws InvalidStateError.
const ELEMENT_SOURCE_CACHE = new WeakMap();
let sharedAudioCtx = null;

function getSharedAudioContext() {
  if (typeof AudioContext === 'undefined' && typeof webkitAudioContext === 'undefined') {
    return null;
  }
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    const Ctor = typeof AudioContext !== 'undefined' ? AudioContext : webkitAudioContext;
    sharedAudioCtx = new Ctor();
  }
  return sharedAudioCtx;
}

function getOrCreateElementSource(ctx, mediaEl) {
  if (!ctx || !mediaEl) return null;
  const cached = ELEMENT_SOURCE_CACHE.get(mediaEl);
  if (cached && cached.ctx === ctx) {
    try { cached.source.disconnect(); } catch (_) { /* ok */ }
    return cached.source;
  }
  try {
    const source = ctx.createMediaElementSource(mediaEl);
    ELEMENT_SOURCE_CACHE.set(mediaEl, { ctx, source });
    return source;
  } catch (err) {
    console.warn('Could not attach media element to Web Audio:', err);
    return null;
  }
}

function enhanceParamsFor(preset) {
  if (preset === 'clean') {
    return {
      hpFreq: 80,
      lowGain: 0.5, lowFreq: 200,
      midCut: 0, midFreq: 420,
      presGain: 1.0, presFreq: 3200,
      highShelfGain: -0.5,
      compThreshold: -20, compRatio: 2.4,
      makeup: 1.28,
    };
  }
  if (preset === 'podcast') {
    return {
      hpFreq: 90,
      lowGain: 3.0, lowFreq: 180,
      midCut: -2.0, midFreq: 420,
      presGain: 3.0, presFreq: 3800,
      highShelfGain: -1.8,
      compThreshold: -22, compRatio: 3.5,
      makeup: 1.55,
    };
  }
  // 'broadcast'
  return {
    hpFreq: 80,
    lowGain: 2.0, lowFreq: 220,
    midCut: 0, midFreq: 420,
    presGain: 2.5, presFreq: 3200,
    highShelfGain: -1.2,
    compThreshold: -19, compRatio: 3.0,
    makeup: 1.42,
  };
}

/**
 * Create a live Web Audio studio mixer bound to a project's media elements.
 * Fail-soft: if Web Audio is unavailable, falls back safely without breaking preview.
 */
export function createAudioPreviewEngine(project) {
  let ctx = null;
  let initialized = false;
  let disposed = false;

  // Mic / Voice graph nodes
  let micSrc = null;
  let micDryGain = null;
  let micWetGain = null;
  let micHp = null;
  let micLowEq = null;
  let micMidCut = null;
  let micPresEq = null;
  let micDeEss = null;
  let micComp = null;
  let micMakeup = null;
  let micVolGain = null;
  let micAnalyser = null;
  let micTimeBuf = null;

  // System audio graph nodes
  let sysSrc = null;
  let sysVolGain = null;
  let sysDuckGain = null;

  // Music graph nodes
  let musicEl = null;
  let musicSrc = null;
  let musicVolGain = null;
  let musicFadeGain = null;
  let musicDuckGain = null;

  // Click SFX buffers + gain
  let clickGain = null;
  const clickBuffers = new Map();

  // Master limiter
  let masterLimiter = null;

  // Live playback state tracking
  let lastTickSrcMs = -1;
  let lastClickPlayedAt = -Infinity;
  let currentDuckLevel = 1.0;

  function settings() {
    return { ...defaultAudioSettings(), ...(project.settings || {}) };
  }

  function ensureInit() {
    if (disposed || initialized) return !!ctx;
    ctx = getSharedAudioContext();
    if (!ctx) return false;
    initialized = true;

    masterLimiter = ctx.createDynamicsCompressor();
    masterLimiter.threshold.value = -1.5;
    masterLimiter.knee.value = 3;
    masterLimiter.ratio.value = 18;
    masterLimiter.attack.value = 0.003;
    masterLimiter.release.value = 0.06;
    masterLimiter.connect(ctx.destination);

    // --- Mic / Voice Mastering Chain ---
    micVolGain = ctx.createGain();
    micAnalyser = ctx.createAnalyser();
    micAnalyser.fftSize = 512;
    micTimeBuf = new Float32Array(micAnalyser.fftSize);

    micDryGain = ctx.createGain();
    micWetGain = ctx.createGain();

    micHp = ctx.createBiquadFilter();
    micHp.type = 'highpass';
    micHp.Q.value = 0.707;

    micLowEq = ctx.createBiquadFilter();
    micLowEq.type = 'peaking';
    micLowEq.Q.value = 1.2;

    micMidCut = ctx.createBiquadFilter();
    micMidCut.type = 'peaking';
    micMidCut.Q.value = 1.5;

    micPresEq = ctx.createBiquadFilter();
    micPresEq.type = 'peaking';
    micPresEq.Q.value = 1.4;

    micDeEss = ctx.createBiquadFilter();
    micDeEss.type = 'highshelf';
    micDeEss.frequency.value = 6800;

    micComp = ctx.createDynamicsCompressor();
    micComp.knee.value = 6;
    micComp.attack.value = 0.008;
    micComp.release.value = 0.12;

    micMakeup = ctx.createGain();

    micDryGain.connect(micVolGain);
    micHp.connect(micLowEq);
    micLowEq.connect(micMidCut);
    micMidCut.connect(micPresEq);
    micPresEq.connect(micDeEss);
    micDeEss.connect(micComp);
    micComp.connect(micMakeup);
    micMakeup.connect(micWetGain);
    micWetGain.connect(micVolGain);

    micVolGain.connect(micAnalyser);
    micAnalyser.connect(masterLimiter);

    if (project.video) {
      micSrc = getOrCreateElementSource(ctx, project.video);
      if (micSrc) {
        micSrc.connect(micDryGain);
        micSrc.connect(micHp);
      }
    }

    // --- System Audio Track ---
    sysVolGain = ctx.createGain();
    sysDuckGain = ctx.createGain();
    sysVolGain.connect(sysDuckGain);
    sysDuckGain.connect(masterLimiter);
    attachSystemAudioElement();

    // --- Background Music Track ---
    musicVolGain = ctx.createGain();
    musicFadeGain = ctx.createGain();
    musicDuckGain = ctx.createGain();
    musicVolGain.connect(musicFadeGain);
    musicFadeGain.connect(musicDuckGain);
    musicDuckGain.connect(masterLimiter);
    attachMusicElement();

    // --- Click SFX Output ---
    clickGain = ctx.createGain();
    clickGain.connect(masterLimiter);

    applySettings();
    return true;
  }

  function attachSystemAudioElement() {
    if (!ctx || !sysVolGain) return;
    if (sysSrc) {
      try { sysSrc.disconnect(); } catch (_) { /* ok */ }
      sysSrc = null;
    }
    const el = project.systemAudio && project.systemAudio.audio;
    if (el) {
      sysSrc = getOrCreateElementSource(ctx, el);
      if (sysSrc) sysSrc.connect(sysVolGain);
    }
  }

  function attachMusicElement() {
    if (!ctx || !musicVolGain) return;
    if (musicSrc) {
      try { musicSrc.disconnect(); } catch (_) { /* ok */ }
      musicSrc = null;
    }
    musicEl = project.music && project.music.audio ? project.music.audio : null;
    if (musicEl) {
      musicSrc = getOrCreateElementSource(ctx, musicEl);
      if (musicSrc) musicSrc.connect(musicVolGain);
    }
  }

  function getClickBuffer(style) {
    if (!ctx) return null;
    const key = style || 'crisp';
    if (clickBuffers.has(key)) return clickBuffers.get(key);
    const imp = synthesizeClickImpulse(key, ctx.sampleRate);
    const buf = ctx.createBuffer(2, imp.length, imp.sampleRate);
    buf.copyToChannel(imp.left, 0);
    buf.copyToChannel(imp.right, 1);
    clickBuffers.set(key, buf);
    return buf;
  }

  function applySettings() {
    if (!ctx || disposed) return;
    const s = settings();
    const now = ctx.currentTime;

    // Voice mastering bypass / wet mix
    const enhOn = !!s.voiceEnhance;
    const p = enhanceParamsFor(s.voiceEnhancePreset || 'broadcast');
    micHp.frequency.setTargetAtTime(p.hpFreq, now, 0.015);
    micLowEq.frequency.setTargetAtTime(p.lowFreq, now, 0.015);
    micLowEq.gain.setTargetAtTime(p.lowGain, now, 0.015);
    micMidCut.frequency.setTargetAtTime(p.midFreq, now, 0.015);
    micMidCut.gain.setTargetAtTime(p.midCut, now, 0.015);
    micPresEq.frequency.setTargetAtTime(p.presFreq, now, 0.015);
    micPresEq.gain.setTargetAtTime(p.presGain, now, 0.015);
    micDeEss.gain.setTargetAtTime(p.highShelfGain, now, 0.015);
    micComp.threshold.setTargetAtTime(p.compThreshold, now, 0.015);
    micComp.ratio.setTargetAtTime(p.compRatio, now, 0.015);
    micMakeup.gain.setTargetAtTime(p.makeup, now, 0.015);

    micDryGain.gain.setTargetAtTime(enhOn ? 0 : 1, now, 0.02);
    micWetGain.gain.setTargetAtTime(enhOn ? 1 : 0, now, 0.02);

    const micVol = s.micMute ? 0 : Math.max(0, Math.min(2, Number(s.micVolume ?? 1)));
    micVolGain.gain.setTargetAtTime(micVol, now, 0.015);

    const sysVol = s.sysAudioMute ? 0 : Math.max(0, Math.min(2, Number(s.sysAudioVolume ?? 0.85)));
    sysVolGain.gain.setTargetAtTime(sysVol, now, 0.015);

    const musVol = s.musicMute ? 0 : Math.max(0, Math.min(1, Number(s.musicVolume ?? 0.25)));
    musicVolGain.gain.setTargetAtTime(musVol, now, 0.015);

    const clkVol = s.clickSfxEnabled ? Math.max(0, Math.min(1, Number(s.clickSfxVolume ?? 0.45))) : 0;
    clickGain.gain.setTargetAtTime(clkVol, now, 0.015);
  }

  function playClickNow(style, volumeOverride) {
    if (!ensureInit() || !ctx) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const s = settings();
    const buf = getClickBuffer(style || s.clickSfxStyle || 'crisp');
    if (!buf) return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    if (volumeOverride != null) {
      const g = ctx.createGain();
      g.gain.value = Math.max(0, Math.min(1, Number(volumeOverride)));
      src.connect(g);
      g.connect(masterLimiter);
    } else {
      src.connect(clickGain);
    }
    src.start();
  }

  function syncAuxPlayback(playing, srcMs, playbackRate, freezeOffsetMs = null) {
    const s = settings();
    const segs = project.segments || [];
    const idx = segmentIndexAt(segs, srcMs);
    const seg = idx >= 0 ? segs[idx] : null;
    const segSpd = seg ? segmentSpeed(seg) : 1;
    const rate = Math.min(16, Math.max(0.0625, (Number(playbackRate) || 1) * segSpd));
    const segMuted = !!(seg && (seg.muteAudio || (s.muteFastSegments && segSpd > 1.01)));
    const inFreeze = freezeOffsetMs != null;

    // 1) System Audio element tracks source timeline 1:1 (pauses cleanly during freeze-frames).
    const sysEl = project.systemAudio && project.systemAudio.audio;
    if (sysEl) {
      const wantMute = !!s.sysAudioMute || segMuted;
      if (sysEl.muted !== wantMute) sysEl.muted = wantMute;
      if (Math.abs(sysEl.playbackRate - rate) > 0.01) sysEl.playbackRate = rate;
      if (playing && !inFreeze) {
        if (Math.abs(sysEl.currentTime - srcMs / 1000) > 0.16) {
          try { sysEl.currentTime = srcMs / 1000; } catch (_) { /* ignore */ }
        }
        if (sysEl.paused) sysEl.play().catch(() => {});
      } else {
        if (!sysEl.paused) sysEl.pause();
      }
    }

    // 2) Background Music tracks edit timeline (looped, natural 1× speed — plays through freezes!).
    const mEl = project.music && project.music.audio;
    if (mEl) {
      const editMs = sourceToEditMs(segs, srcMs) + (inFreeze ? Math.max(0, Number(freezeOffsetMs) || 0) : 0);
      const keptSec = Math.max(0.1, totalKeptMs(segs) / 1000);
      const editSec = editMs / 1000;
      const mDur = Number.isFinite(mEl.duration) && mEl.duration > 0.2 ? mEl.duration : 0;
      const targetMusicS = mDur > 0 ? (editSec % mDur) : editSec;
      const musicRate = Math.min(16, Math.max(0.25, Number(playbackRate) || 1));

      if (mEl.muted !== !!s.musicMute) mEl.muted = !!s.musicMute;
      if (Math.abs(mEl.playbackRate - musicRate) > 0.01) mEl.playbackRate = musicRate;

      if (playing && !s.musicMute) {
        if (Math.abs(mEl.currentTime - targetMusicS) > 0.22) {
          try { mEl.currentTime = targetMusicS; } catch (_) { /* ignore */ }
        }
        if (mEl.paused) mEl.play().catch(() => {});
      } else {
        if (!mEl.paused) mEl.pause();
      }

      // Live fade-in / fade-out gain envelope
      if (ctx && musicFadeGain) {
        const fadeIn = Math.min(Math.max(0, Number(s.musicFadeInSec) || 0), keptSec * 0.45);
        const fadeOut = Math.min(Math.max(0, Number(s.musicFadeOutSec) || 0), keptSec * 0.45);
        let env = 1;
        if (fadeIn >= 0.05 && editSec < fadeIn) env = Math.min(env, editSec / fadeIn);
        if (fadeOut >= 0.05 && editSec > keptSec - fadeOut) {
          env = Math.min(env, Math.max(0, (keptSec - editSec) / fadeOut));
        }
        musicFadeGain.gain.setTargetAtTime(Math.max(0, Math.min(1, env)), ctx.currentTime, 0.02);
      }
    }
  }

  return {
    /** Call on play() inside a user gesture to unlock AudioContext. */
    onPlay(srcMs, playbackRate = 1) {
      ensureInit();
      if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
      applySettings();
      lastTickSrcMs = srcMs;
      syncAuxPlayback(true, srcMs, playbackRate);
    },

    onPause() {
      const sysEl = project.systemAudio && project.systemAudio.audio;
      if (sysEl && !sysEl.paused) sysEl.pause();
      const mEl = project.music && project.music.audio;
      if (mEl && !mEl.paused) mEl.pause();
      lastTickSrcMs = -1;
    },

    onSeek(srcMs) {
      const sysEl = project.systemAudio && project.systemAudio.audio;
      if (sysEl) {
        try { sysEl.currentTime = Math.max(0, srcMs / 1000); } catch (_) { /* ignore */ }
      }
      const mEl = project.music && project.music.audio;
      if (mEl && Number.isFinite(mEl.duration) && mEl.duration > 0.2) {
        const editSec = sourceToEditMs(project.segments || [], srcMs) / 1000;
        try { mEl.currentTime = editSec % mEl.duration; } catch (_) { /* ignore */ }
      }
      lastTickSrcMs = srcMs;
    },

    /** Re-attach when user picks or removes a background music file. */
    refreshMusic() {
      if (initialized) {
        attachMusicElement();
        applySettings();
      }
    },

    /** Apply updated sliders/toggles immediately with zero audio glitch. */
    syncSettings() {
      if (initialized) applySettings();
    },

    /** Preview a single click impulse immediately (for the "Test" button). */
    testClick(style, volume) {
      playClickNow(style, volume != null ? volume : settings().clickSfxVolume);
    },

    /**
     * Per-frame update during editor rAF loop:
     *   - Syncs system audio + background music playback & fades
     *   - Measures live mic RMS for smooth sidechain Auto-Ducking
     *   - Triggers live Tactile UI Click SFX when playhead crosses clicks
     */
    tick(srcMs, playing, playbackRate = 1, opts = null) {
      if (disposed) return { micRms: 0, ducking: false };
      const s = settings();
      const freezeOffsetMs = opts && opts.freezeOffsetMs != null ? opts.freezeOffsetMs : null;

      if (playing) {
        syncAuxPlayback(true, srcMs, playbackRate, freezeOffsetMs);
      }

      // Live sidechain auto-ducking envelope from mic AnalyserNode.
      let micRms = 0;
      let ducking = false;
      if (initialized && ctx && micAnalyser && micTimeBuf) {
        const micActive = !!project.hasAudio && !s.micMute && (Number(s.micVolume) || 0) > 0.001;
        if (playing && micActive) {
          micAnalyser.getFloatTimeDomainData(micTimeBuf);
          let sumSq = 0;
          for (let i = 0; i < micTimeBuf.length; i++) {
            const v = micTimeBuf[i];
            sumSq += v * v;
          }
          micRms = Math.sqrt(sumSq / micTimeBuf.length);
        }

        const amt = Math.max(0.05, Math.min(1, Number(s.autoDuckAmount ?? 0.65)));
        const speechThresh = 0.045 - amt * 0.03; // ~0.025 at default 0.65
        const targetFloor = Math.max(0.12, 1 - amt * 0.82); // ducks to ~0.46..0.18
        const speaking = micRms > speechThresh;
        ducking = speaking && (s.autoDuck || s.musicDuck);

        const now = ctx.currentTime;
        const sysTarget = (speaking && s.autoDuck) ? targetFloor : 1.0;
        const musTarget = (speaking && s.musicDuck) ? targetFloor : 1.0;
        currentDuckLevel = sysTarget;

        sysDuckGain.gain.setTargetAtTime(sysTarget, now, speaking ? 0.02 : 0.22);
        musicDuckGain.gain.setTargetAtTime(musTarget, now, speaking ? 0.02 : 0.22);
      }

      // Live Tactile UI Click SFX playback when playhead moves forward over clicks.
      if (playing && freezeOffsetMs == null && s.clickSfxEnabled && (Number(s.clickSfxVolume) || 0) > 0.001) {
        const clicks = project.clicks;
        if (Array.isArray(clicks) && clicks.length > 0 && lastTickSrcMs >= 0 && srcMs > lastTickSrcMs && srcMs - lastTickSrcMs < 350) {
          for (let i = 0; i < clicks.length; i++) {
            const ct = clicks[i].t;
            if (ct > lastTickSrcMs && ct <= srcMs) {
              const nowPerf = performance.now();
              if (nowPerf - lastClickPlayedAt >= CLICK_DEDUP_MS) {
                lastClickPlayedAt = nowPerf;
                playClickNow(s.clickSfxStyle || 'crisp');
              }
              break;
            }
          }
        }
      }
      if (playing) lastTickSrcMs = srcMs;

      return { micRms, ducking, duckGain: currentDuckLevel };
    },

    dispose() {
      disposed = true;
      try {
        const sysEl = project.systemAudio && project.systemAudio.audio;
        if (sysEl) sysEl.pause();
        const mEl = project.music && project.music.audio;
        if (mEl) mEl.pause();
      } catch (_) { /* ignore */ }
      for (const node of [
        micDryGain, micWetGain, micHp, micLowEq, micMidCut, micPresEq, micDeEss,
        micComp, micMakeup, micVolGain, micAnalyser,
        sysVolGain, sysDuckGain,
        musicVolGain, musicFadeGain, musicDuckGain,
        clickGain, masterLimiter,
      ]) {
        if (node) {
          try { node.disconnect(); } catch (_) { /* ok */ }
        }
      }
      if (micSrc) { try { micSrc.disconnect(); } catch (_) {} }
      if (sysSrc) { try { sysSrc.disconnect(); } catch (_) {} }
      if (musicSrc) { try { musicSrc.disconnect(); } catch (_) {} }
      clickBuffers.clear();
    },
  };
}
