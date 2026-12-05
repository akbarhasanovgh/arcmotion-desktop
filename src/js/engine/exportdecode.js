// exportdecode.js — sequential WebCodecs VideoDecoder for offline export.
//
// Contract: frameIndex → exact timestamp → decode source frame (forward-only).
// No HTMLVideoElement, no playbackRate, no rAF pacing, no realtime clock.

import {
  codecCandidates,
  fourccToCodec,
  indexIvf,
  ivfFrameData,
  ivfTimestampMs,
} from './ivf.js';

/**
 * Build decode packets from an IVF buffer.
 * @param {Uint8Array} ivfBytes
 */
export function packetsFromIvf(ivfBytes) {
  const { header, frames } = indexIvf(ivfBytes);
  const packets = frames.map((f) => {
    const data = ivfFrameData(ivfBytes, f);
    const timestampMs = ivfTimestampMs(header, f.timestamp);
    return {
      timestampUs: Math.round(timestampMs * 1000),
      timestampMs,
      keyframe: f.keyframe,
      data,
    };
  });
  return {
    packets,
    meta: {
      fourcc: header.fourcc,
      width: header.width,
      height: header.height,
      codec: fourccToCodec(header.fourcc),
      timebaseNum: header.timebaseNum,
      timebaseDen: header.timebaseDen,
    },
  };
}

export function keyframeIndexAtOrBefore(packets, targetMs) {
  let best = 0;
  for (let i = 0; i < packets.length; i++) {
    if (packets[i].timestampMs - 0.5 > targetMs) break;
    if (packets[i].keyframe) best = i;
  }
  return best;
}

export function packetIndexAtOrBefore(packets, targetMs) {
  let lo = 0;
  let hi = packets.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (packets[mid].timestampMs <= targetMs + 0.05) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export async function probeVideoDecoder(meta, opts) {
  if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
    return null;
  }
  const codecs = codecCandidates(meta.fourcc);
  // Prefer hardware decode by default for massive throughput (falls back
  // cleanly to software when unsupported or when preferHardware === false).
  const preferHw = !(opts && opts.preferHardware === false);
  const hwModes = preferHw
    ? ['prefer-hardware', 'no-preference', 'prefer-software']
    : ['prefer-software', 'prefer-hardware', 'no-preference'];
  for (const codec of codecs) {
    for (const hardwareAcceleration of hwModes) {
      const config = {
        codec,
        codedWidth: meta.width || undefined,
        codedHeight: meta.height || undefined,
        hardwareAcceleration,
      };
      try {
        const support = await VideoDecoder.isConfigSupported(config);
        if (support && support.supported) {
          return {
            config: support.config || config,
            hardwareAcceleration,
          };
        }
      } catch (_) { /* try next */ }
    }
  }
  return null;
}

/**
 * Safely close a VideoFrame (or any object with close()). Ignores errors.
 * @param {VideoFrame|{close?: function}|null|undefined} frame
 */
export function closeVideoFrame(frame) {
  if (!frame || typeof frame.close !== 'function') return;
  try { frame.close(); } catch (_) { /* already closed */ }
}

/**
 * Draw a CanvasImageSource, then close it if it is a VideoFrame.
 * Use when the caller owns the frame and will not draw it again.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {CanvasImageSource} source
 * @param {...number} args  drawImage geometry args after the source
 */
export function drawImageAndCloseFrame(ctx, source, ...args) {
  try {
    ctx.drawImage(source, ...args);
  } finally {
    if (typeof VideoFrame !== 'undefined' && source instanceof VideoFrame) {
      closeVideoFrame(source);
    }
  }
}

/**
 * Ownership: `frameAt()` returns a frame the caller MUST close().
 * When VideoFrame.clone() is available, the decoder keeps `_current` and
 * returns a clone (safe for same-packet reuse). Otherwise ownership of
 * `_current` is transferred and the next same-index read re-decodes.
 */
export class SequentialSourceDecoder {
  constructor(packets, meta, probed) {
    this.packets = packets;
    this.meta = meta;
    this.probed = probed;
    this.hardwareAcceleration = probed.hardwareAcceleration;
    this._decoder = null;
    this._waiters = [];
    this._error = null;
    this._nextPacket = 0;
    this._current = null;
    this._currentPacketIdx = -1;
    this._resetCount = 0;
    this._chain = Promise.resolve();
    this._closed = false;
  }

  static async create(packets, meta, opts) {
    const probed = await probeVideoDecoder(meta, opts);
    if (!probed) return null;
    const dec = new SequentialSourceDecoder(packets, meta, probed);
    dec._open();
    return dec;
  }

  _open() {
    this._error = null;
    this._currentPacketIdx = -1;
    this._decoder = new VideoDecoder({
      output: (frame) => {
        closeVideoFrame(this._current);
        this._current = frame;
        const waiters = this._waiters.splice(0, this._waiters.length);
        for (const w of waiters) w.resolve(frame);
      },
      error: (err) => {
        this._error = err;
        const waiters = this._waiters.splice(0, this._waiters.length);
        for (const w of waiters) w.reject(err);
      },
    });
    this._decoder.configure(this.probed.config);
    this._nextPacket = 0;
  }

  async _resetToKeyframe(packetIndex) {
    this._resetCount += 1;
    closeVideoFrame(this._current);
    this._current = null;
    this._currentPacketIdx = -1;
    if (this._decoder) {
      try { this._decoder.close(); } catch (_) { /* ignore */ }
      this._decoder = null;
    }
    this._open();
    this._nextPacket = Math.max(0, packetIndex);
  }

  _waitFrame() {
    if (this._error) return Promise.reject(this._error);
    return new Promise((resolve, reject) => {
      this._waiters.push({ resolve, reject });
    });
  }

  _feed(packet) {
    const chunk = new EncodedVideoChunk({
      type: packet.keyframe ? 'key' : 'delta',
      timestamp: packet.timestampUs,
      data: packet.data,
    });
    this._decoder.decode(chunk);
  }

  async frameAt(targetMs) {
    if (this._closed) throw new Error('decoder closed');
    this._chain = this._chain.then(() => this._frameAtImpl(targetMs));
    return this._chain;
  }

  async _frameAtImpl(targetMs) {
    if (this._error) throw this._error;
    const packets = this.packets;
    if (!packets.length) throw new Error('no decode packets');

    const needIdx = packetIndexAtOrBefore(packets, targetMs);
    const needMs = packets[needIdx].timestampMs;

    // Fast path: the exact packet we need is already decoded in `_current`
    // (common during VFR static pauses and 30fps→60fps upsampling). Clone in O(1)
    // without feeding anything or resetting the decoder.
    if (this._current && this._currentPacketIdx === needIdx) {
      if (typeof this._current.clone === 'function') {
        try {
          return this._current.clone();
        } catch (_) { /* fall through */ }
      }
    }

    const lastDecoded = this._nextPacket - 1;
    const curMs = this._current ? this._current.timestamp / 1000 : -Infinity;

    // Jump backward (e.g. loop wrap or seek backward), or re-decode when we
    // already consumed the target packet without clone support.
    if (
      lastDecoded > needIdx ||
      (lastDecoded >= needIdx && !this._current) ||
      curMs - needMs > 50
    ) {
      await this._resetToKeyframe(keyframeIndexAtOrBefore(packets, targetMs));
    }

    while (this._nextPacket <= needIdx) {
      if (this._error) throw this._error;
      // Feed a burst, then drain — fewer waiter round-trips than per-packet wait.
      const burstEnd = Math.min(needIdx + 1, this._nextPacket + 32);
      while (this._nextPacket < burstEnd) {
        const pkt = packets[this._nextPacket];
        try {
          this._feed(pkt);
          this._nextPacket += 1;
        } catch (err) {
          const kf = keyframeIndexAtOrBefore(packets, pkt.timestampMs - 1);
          await this._resetToKeyframe(kf);
          break;
        }
      }
      while (this._decoder.decodeQueueSize > 24) {
        await this._waitFrame();
      }
    }

    // Drain until we have decoded through `needMs` (packets[needIdx].timestampMs),
    // NEVER comparing against `targetMs` (which is ahead of `needMs` during VFR
    // pauses and previously caused catastrophic future-packet over-reads and
    // full keyframe-reset storms on every static frame!).
    let spins = 0;
    while (
      !this._current &&
      this._decoder.decodeQueueSize > 0 &&
      spins++ < 64
    ) {
      await this._waitFrame();
    }
    spins = 0;
    while (
      this._current &&
      this._current.timestamp / 1000 + 0.75 < needMs &&
      this._decoder.decodeQueueSize > 0 &&
      spins++ < 64
    ) {
      await this._waitFrame();
    }

    // If a decoder with internal reorder/buffering latency still hasn't emitted
    // `needMs` after draining, flush is avoided unless truly empty; only feed a
    // lookahead packet if `this._current` is strictly behind `needMs` AND we
    // haven't already passed `needIdx` by more than 1 (never overshoot by >1 pkt).
    if (
      (!this._current || this._current.timestamp / 1000 + 0.75 < needMs) &&
      this._decoder.decodeQueueSize === 0 &&
      this._nextPacket <= needIdx &&
      this._nextPacket < packets.length
    ) {
      this._feed(packets[this._nextPacket++]);
      if (this._decoder.decodeQueueSize > 0) await this._waitFrame();
    }

    if (!this._current) {
      if (this._nextPacket < packets.length && this._decoder.decodeQueueSize === 0) {
        this._feed(packets[this._nextPacket++]);
      }
      if (!this._current) await this._waitFrame();
    }
    if (!this._current) throw new Error('decoder produced no frame');

    this._currentPacketIdx = needIdx;

    // Prefer clone so the decoder can keep `_current` for the next export
    // frame that maps to the same source packet (e.g. 60fps export from 30fps
    // source, or static VFR desktop pauses). Transfer ownership only when
    // clone is unavailable — then the next same-index read re-decodes.
    if (typeof this._current.clone === 'function') {
      try {
        return this._current.clone();
      } catch (_) { /* fall through to transfer */ }
    }
    const frame = this._current;
    this._current = null;
    this._currentPacketIdx = -1;
    return frame;
  }

  close() {
    this._closed = true;
    closeVideoFrame(this._current);
    this._current = null;
    if (this._decoder) {
      try { this._decoder.close(); } catch (_) { /* ignore */ }
      this._decoder = null;
    }
  }
}

/**
 * Drawable wrapper so the compositor can drawImage via project.video.
 * The wrapped VideoFrame is borrowed for synchronous draw only — the exporter
 * (caller of frameAt) retains ownership and must close() it after composite.
 */
export function videoFrameAsSource(frame, meta) {
  return {
    __exportVideoFrame: frame,
    readyState: 4,
    videoWidth: (frame && (frame.displayWidth || frame.codedWidth)) || meta.width || 0,
    videoHeight: (frame && (frame.displayHeight || frame.codedHeight)) || meta.height || 0,
  };
}
