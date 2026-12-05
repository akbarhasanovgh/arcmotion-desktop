// audiomaster.js — FFmpeg Studio Audio Mastering, Dual-Track Mixer, Auto-Ducking,
// Background Music & Tactile UI Click SFX filter graph builder.
// Pure logic (no DOM / no Node fs) so it is unit-testable and shared cleanly
// between exporter.js and Electron main.

import { atempoChain } from './exportmath.js';
import { isFreezeSegment, segmentEditDurationMs } from './segments.js';

export const VOICE_ENHANCE_PRESETS = ['clean', 'broadcast', 'podcast'];

/** Canonical default audio settings merged into project.settings. */
export function defaultAudioSettings() {
  return {
    voiceEnhance: false,
    voiceEnhancePreset: 'broadcast',
    micVolume: 1.0,
    micMute: false,
    sysAudioVolume: 0.85,
    sysAudioMute: false,
    autoDuck: true,
    autoDuckAmount: 0.65,
    musicVolume: 0.25,
    musicMute: false,
    musicFadeInSec: 1.5,
    musicFadeOutSec: 2.0,
    musicDuck: true,
    clickSfxEnabled: false,
    clickSfxStyle: 'crisp',
    clickSfxVolume: 0.45,
    silenceThresholdDb: -36,
    silenceMinMs: 650,
  };
}

/**
 * Return the FFmpeg audio filter chain for One-Click "Enhance Voice".
 * Uses filters verified present in bundled ffmpeg-static (highpass, afftdn,
 * equalizer, deesser, acompressor, loudnorm, aresample).
 *
 * @param {'clean'|'broadcast'|'podcast'|'off'} preset
 * @returns {string[]}
 */
export function voiceEnhanceFilterChain(preset = 'broadcast') {
  if (preset === 'off' || !preset) return [];
  if (preset === 'clean') {
    return [
      'highpass=f=80',
      'afftdn=nr=10:nf=-28',
      'acompressor=threshold=-20dB:ratio=2.4:attack=10:release=140:makeup=2dB',
      'loudnorm=I=-16:TP=-1.5:LRA=12',
      'aresample=48000',
    ];
  }
  if (preset === 'podcast') {
    return [
      'highpass=f=90',
      'afftdn=nr=14:nf=-24',
      'equalizer=f=180:t=q:w=1.1:g=3',
      'equalizer=f=420:t=q:w=1.5:g=-2',
      'equalizer=f=3800:t=q:w=1.3:g=3',
      'deesser=i=0.3:m=0.5:f=0.5:s=o',
      'acompressor=threshold=-20dB:ratio=3.5:attack=6:release=100:makeup=4dB',
      'loudnorm=I=-14:TP=-1.5:LRA=9',
      'aresample=48000',
    ];
  }
  // 'broadcast' (default): warm, crisp -14 LUFS YouTube/studio voiceover.
  return [
    'highpass=f=80',
    'afftdn=nr=12:nf=-25',
    'equalizer=f=220:t=q:w=1.2:g=2',
    'equalizer=f=3200:t=q:w=1.4:g=2.5',
    'deesser=i=0.25:m=0.5:f=0.5:s=o',
    'acompressor=threshold=-18dB:ratio=3:attack=8:release=120:makeup=3dB',
    'loudnorm=I=-14:TP=-1.5:LRA=11',
    'aresample=48000',
  ];
}

/**
 * Map UI `autoDuckAmount` (0..1) into musical `sidechaincompress` parameters.
 * Higher amount lowers the trigger threshold and increases ducking ratio.
 */
export function sidechainDuckParams(amount = 0.65) {
  const a = Math.max(0.05, Math.min(1, Number(amount) || 0.65));
  const threshold = Number((0.055 - a * 0.04).toFixed(4)); // 0.053 .. 0.015
  const ratio = Number((2.2 + a * 9.8).toFixed(2));        // 2.7 .. 12.0
  return {
    threshold,
    ratio,
    attack: 15,
    release: 260,
    knee: 2.8,
    filter: `sidechaincompress=threshold=${threshold}:ratio=${ratio}:attack=15:release=260:knee=2.8:detection=rms:makeup=1`,
  };
}

/**
 * Determine whether the project has ANY audio track to export (mic, system
 * audio, background music, or synthesized tactile click SFX).
 */
export function hasAnyExportAudio(project) {
  if (!project) return false;
  const s = { ...defaultAudioSettings(), ...(project.settings || {}) };
  const mic = !!project.hasAudio && !s.micMute && (Number(s.micVolume) || 0) > 0.001;
  const sys = !!(project.systemAudio && project.systemAudio.blob)
    && !s.sysAudioMute && (Number(s.sysAudioVolume) || 0) > 0.001;
  const mus = !!(project.music && project.music.blob)
    && !s.musicMute && (Number(s.musicVolume) || 0) > 0.001;
  const clk = !!s.clickSfxEnabled
    && Array.isArray(project.clicks) && project.clicks.length > 0
    && (Number(s.clickSfxVolume) || 0) > 0.001;
  return mic || sys || mus || clk;
}

/**
 * Slice & speed-ramp an audio input across kept timeline `segments` (including
 * inserting clean silence pads for Smart Freeze-Frame hold segments).
 * Emits FFmpeg filter nodes into `parts` and returns `{ outLabel, totalDurationSec }`.
 */
function appendSegmentTrack(parts, inputIdx, segments, prefix, opts = {}) {
  const muteFast = !!opts.muteFastSegments;
  const labels = [];
  let totalSec = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const label = `[${prefix}${i}]`;
    if (isFreezeSegment(seg)) {
      const holdSec = Math.max(0.05, segmentEditDurationMs(seg) / 1000);
      totalSec += holdSec;
      parts.push(
        `anullsrc=r=48000:cl=stereo,atrim=start=0:end=${holdSec.toFixed(4)},asetpts=PTS-STARTPTS${label}`
      );
      labels.push(label);
      continue;
    }
    const inSec = Math.max(0, (Number(seg.inMs) || 0) / 1000);
    const outSec = Math.max(inSec + 0.02, (Number(seg.outMs) || 0) / 1000);
    const spd = Math.min(16, Math.max(0.25, Number(seg.speed) || 1));
    const editDur = (outSec - inSec) / spd;
    totalSec += editDur;
    const muted = !!seg.muteAudio || (muteFast && spd > 1.01);
    const filters = [
      `atrim=start=${inSec.toFixed(4)}:end=${outSec.toFixed(4)}`,
      'asetpts=PTS-STARTPTS',
      ...atempoChain(spd),
      'aformat=sample_rates=48000:channel_layouts=stereo',
    ];
    if (muted) filters.push('volume=0');
    parts.push(`[${inputIdx}:a]${filters.join(',')}${label}`);
    labels.push(label);
  }

  if (labels.length === 1) {
    return { outLabel: labels[0], totalDurationSec: totalSec };
  }
  const concatLabel = `[${prefix}_cat]`;
  parts.push(`${labels.join('')}concat=n=${labels.length}:v=0:a=1${concatLabel}`);
  return { outLabel: concatLabel, totalDurationSec: totalSec };
}

/**
 * Build the complete multi-track FFmpeg `-filter_complex` studio audio graph.
 *
 * Returns `null` when no audio tracks are active (video exports silent).
 * Otherwise returns:
 *   {
 *     inputs: Array<{ kind: 'mic'|'system'|'music'|'clicks', loop?: boolean }>,
 *     filterComplex: string,
 *     mapLabel: '[aout]',
 *     totalDurationSec: number,
 *     activeTracks: string[],
 *     needsProcessing: boolean,
 *   }
 *
 * Input indices are assigned sequentially starting at `inputBaseIndex` (0 for
 * `prepare-audio`, 1 for inline `mux-audio` where input 0 is the video).
 */
export function buildStudioAudioGraph({
  segments = [],
  hasMic = false,
  hasSystemAudio = false,
  hasMusic = false,
  hasClickSfx = false,
  settings = {},
  inputBaseIndex = 0,
} = {}) {
  const segs = Array.isArray(segments) && segments.length > 0 ? segments : [];
  if (segs.length === 0) return null;

  const s = { ...defaultAudioSettings(), ...(settings || {}) };
  const micVol = Math.max(0, Math.min(2, Number(s.micVolume ?? 1)));
  const sysVol = Math.max(0, Math.min(2, Number(s.sysAudioVolume ?? 0.85)));
  const musVol = Math.max(0, Math.min(1, Number(s.musicVolume ?? 0.25)));
  const clkVol = Math.max(0, Math.min(1, Number(s.clickSfxVolume ?? 0.45)));

  const micActive = !!hasMic && !s.micMute && micVol > 0.001;
  const sysActive = !!hasSystemAudio && !s.sysAudioMute && sysVol > 0.001;
  const musActive = !!hasMusic && !s.musicMute && musVol > 0.001;
  const clkActive = !!hasClickSfx && !!s.clickSfxEnabled && clkVol > 0.001;

  if (!micActive && !sysActive && !musActive && !clkActive) return null;

  // Compute exact edit timeline duration from kept segments (incl. freeze holds).
  let totalDurationSec = 0;
  for (const seg of segs) {
    totalDurationSec += segmentEditDurationMs(seg) / 1000;
  }
  totalDurationSec = Math.max(0.05, totalDurationSec);

  const inputs = [];
  const nextInputIdx = (descriptor) => {
    const idx = inputBaseIndex + inputs.length;
    inputs.push(descriptor);
    return idx;
  };

  const parts = [];
  const mixInputs = [];
  const activeTracks = [];

  const useSysDuck = micActive && sysActive && !!s.autoDuck;
  const useMusDuck = micActive && musActive && !!s.musicDuck;
  const duck = sidechainDuckParams(s.autoDuckAmount);

  // 1) Microphone / Voice track (with optional Studio Voice Mastering + sidechain split).
  if (micActive) {
    const micIdx = nextInputIdx({ kind: 'mic' });
    const segRes = appendSegmentTrack(parts, micIdx, segs, 'm', {
      muteFastSegments: !!s.muteFastSegments,
    });
    const chain = ['aformat=sample_rates=48000:channel_layouts=stereo'];
    if (s.voiceEnhance) {
      chain.push(...voiceEnhanceFilterChain(s.voiceEnhancePreset || 'broadcast'));
    }
    if (Math.abs(micVol - 1) >= 0.005) {
      chain.push(`volume=${micVol.toFixed(3)}`);
    }

    const scOutputs = [];
    if (useSysDuck) scOutputs.push('[mic_sc_sys]');
    if (useMusDuck) scOutputs.push('[mic_sc_mus]');

    if (scOutputs.length === 0) {
      parts.push(`${segRes.outLabel}${chain.join(',')}[mic_mix]`);
    } else {
      const splitCount = 1 + scOutputs.length;
      parts.push(
        `${segRes.outLabel}${chain.join(',')},asplit=${splitCount}[mic_mix]${scOutputs.join('')}`
      );
    }
    mixInputs.push('[mic_mix]');
    activeTracks.push('mic');
  }

  // 2) System Audio track (synced segment cuts/speeds + optional sidechain auto-ducking).
  if (sysActive) {
    const sysIdx = nextInputIdx({ kind: 'system' });
    const segRes = appendSegmentTrack(parts, sysIdx, segs, 's', {
      muteFastSegments: !!s.muteFastSegments,
    });
    const chain = ['aformat=sample_rates=48000:channel_layouts=stereo'];
    if (Math.abs(sysVol - 1) >= 0.005) {
      chain.push(`volume=${sysVol.toFixed(3)}`);
    }
    if (useSysDuck) {
      parts.push(`${segRes.outLabel}${chain.join(',')}[sys_pre]`);
      parts.push(`[sys_pre][mic_sc_sys]${duck.filter}[sys_mix]`);
    } else {
      parts.push(`${segRes.outLabel}${chain.join(',')}[sys_mix]`);
    }
    mixInputs.push('[sys_mix]');
    activeTracks.push('system');
  }

  // 3) Background Music track (stream-looped, trimmed to edit duration, soft fade in/out, auto-duck).
  if (musActive) {
    const musIdx = nextInputIdx({ kind: 'music', loop: true });
    const fadeIn = Math.min(Math.max(0, Number(s.musicFadeInSec) || 0), totalDurationSec * 0.45);
    const fadeOut = Math.min(Math.max(0, Number(s.musicFadeOutSec) || 0), totalDurationSec * 0.45);
    const fadeOutStart = Math.max(0, totalDurationSec - fadeOut);

    const chain = [
      `atrim=start=0:end=${totalDurationSec.toFixed(4)}`,
      'asetpts=PTS-STARTPTS',
      'aformat=sample_rates=48000:channel_layouts=stereo',
    ];
    if (fadeIn >= 0.05) {
      chain.push(`afade=t=in:st=0:d=${fadeIn.toFixed(3)}`);
    }
    if (fadeOut >= 0.05) {
      chain.push(`afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOut.toFixed(3)}`);
    }
    chain.push(`volume=${musVol.toFixed(3)}`);

    if (useMusDuck) {
      parts.push(`[${musIdx}:a]${chain.join(',')}[mus_pre]`);
      parts.push(`[mus_pre][mic_sc_mus]${duck.filter}[mus_mix]`);
    } else {
      parts.push(`[${musIdx}:a]${chain.join(',')}[mus_mix]`);
    }
    mixInputs.push('[mus_mix]');
    activeTracks.push('music');
  }

  // 4) Tactile UI Click SFX track (pre-synthesized sample-accurate stereo WAV).
  if (clkActive) {
    const clkIdx = nextInputIdx({ kind: 'clicks' });
    parts.push(
      `[${clkIdx}:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=${clkVol.toFixed(3)}[clk_mix]`
    );
    mixInputs.push('[clk_mix]');
    activeTracks.push('clicks');
  }

  // 5) Final mixdown + brickwall lookahead limiter (prevents clipping at unity gain).
  if (mixInputs.length === 1) {
    parts.push(
      `${mixInputs[0]}alimiter=limit=0.95:attack=5:release=50[aout]`
    );
  } else {
    parts.push(
      `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=longest:dropout_transition=0:normalize=0,`
      + `atrim=start=0:end=${totalDurationSec.toFixed(4)},asetpts=PTS-STARTPTS,`
      + `alimiter=limit=0.95:attack=5:release=50[aout]`
    );
  }

  return {
    inputs,
    filterComplex: parts.join(';'),
    mapLabel: '[aout]',
    totalDurationSec,
    activeTracks,
    needsProcessing: true,
  };
}
