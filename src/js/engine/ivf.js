// ivf.js — IVF (Indeo Video Format) container helpers.
// Used after ffmpeg remuxes WebM/MP4 video tracks with `-c:v copy -f ivf`.
// Pure Uint8Array parsing — works in Node tests and the Electron main process.

/**
 * @typedef {{ fourcc: string, width: number, height: number, timebaseNum: number, timebaseDen: number, frameCount: number }} IvfHeader
 * @typedef {{ offset: number, size: number, timestamp: number, keyframe: boolean }} IvfFrameIndex
 */

/** @param {Uint8Array} bytes */
export function parseIvfHeader(bytes) {
  if (!bytes || bytes.length < 32) throw new Error('IVF header too short');
  const mag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (mag !== 'DKIF') throw new Error(`not an IVF file (magic ${mag})`);
  const fourcc = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  const width = bytes[12] | (bytes[13] << 8);
  const height = bytes[14] | (bytes[15] << 8);
  const timebaseDen = u32(bytes, 16);
  const timebaseNum = u32(bytes, 20);
  const frameCount = u32(bytes, 24);
  return { fourcc, width, height, timebaseNum, timebaseDen, frameCount };
}

/**
 * Build a frame index over an IVF buffer (no packet copies).
 * @param {Uint8Array} bytes
 * @returns {{ header: IvfHeader, frames: IvfFrameIndex[] }}
 */
export function indexIvf(bytes) {
  const header = parseIvfHeader(bytes);
  const frames = [];
  let off = 32;
  let i = 0;
  while (off + 12 <= bytes.length) {
    const size = u32(bytes, off);
    const timestamp = u64(bytes, off + 4);
    off += 12;
    if (size < 0 || off + size > bytes.length) break;
    const data = bytes.subarray(off, off + size);
    const keyframe = i === 0 || isCodedKeyframe(header.fourcc, data);
    frames.push({ offset: off, size, timestamp, keyframe });
    off += size;
    i += 1;
  }
  return { header, frames };
}

/** Slice one frame's payload from the IVF buffer. */
export function ivfFrameData(bytes, frame) {
  return bytes.subarray(frame.offset, frame.offset + frame.size);
}

/** Convert IVF timestamp → milliseconds using the file timebase. */
export function ivfTimestampMs(header, timestamp) {
  const num = header.timebaseNum || 1;
  const den = header.timebaseDen || 1000;
  // pts_ms = timestamp * num / den * 1000, but IVF usually stores
  // timestamps already in timebase ticks where den/num ≈ fps.
  return (timestamp * num * 1000) / den;
}

/** Map a FourCC to a WebCodecs codec string (best-effort). */
export function fourccToCodec(fourcc) {
  const cc = String(fourcc || '').toUpperCase().replace(/\0/g, '');
  if (cc === 'VP80') return 'vp8';
  if (cc === 'VP90') return 'vp09.00.10.08';
  if (cc === 'H264' || cc === 'AVC1') return 'avc1.640028';
  if (cc === 'AV01') return 'av01.0.04M.08';
  return null;
}

/** Probe alternate VP9 codec strings when isConfigSupported rejects the default. */
export function codecCandidates(fourcc) {
  const cc = String(fourcc || '').toUpperCase().replace(/\0/g, '');
  if (cc === 'VP80') return ['vp8'];
  if (cc === 'VP90') {
    return [
      'vp09.00.10.08',
      'vp09.00.41.08',
      'vp09.00.51.08',
      'vp09.01.10.08',
      'vp09.02.10.08',
    ];
  }
  if (cc === 'H264' || cc === 'AVC1') {
    return ['avc1.640028', 'avc1.42E01E', 'avc1.4D401F'];
  }
  if (cc === 'AV01') return ['av01.0.04M.08'];
  return [];
}

export function isCodedKeyframe(fourcc, data) {
  if (!data || data.length < 1) return false;
  const cc = String(fourcc || '').toUpperCase().replace(/\0/g, '');
  if (cc === 'VP80') return (data[0] & 0x01) === 0;
  if (cc === 'VP90') return isVp9Keyframe(data);
  if (cc === 'H264' || cc === 'AVC1') return isAvcKeyframe(data);
  return false;
}

function isVp9Keyframe(data) {
  // Minimal VP9 uncompressed-header parse: frame_marker==2, then profile,
  // then show_existing_frame; if clear, frame_type==0 ⇒ keyframe.
  const br = bitReader(data);
  if (br.read(2) !== 2) return true;
  let profile = br.read(1);
  profile |= br.read(1) << 1;
  if (profile === 3) br.read(1); // reserved zero
  const showExisting = br.read(1);
  if (showExisting) return false;
  const frameType = br.read(1);
  return frameType === 0;
}

function isAvcKeyframe(data) {
  // Annex-B or length-prefixed: look for IDR NAL (type 5) or CRA (21).
  for (let i = 0; i + 4 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0) {
      let nalStart = -1;
      if (data[i + 2] === 1) nalStart = i + 3;
      else if (data[i + 2] === 0 && data[i + 3] === 1) nalStart = i + 4;
      if (nalStart >= 0 && nalStart < data.length) {
        const nalType = data[nalStart] & 0x1f;
        if (nalType === 5 || nalType === 7) return true;
        if (nalType === 1) return false;
      }
    }
  }
  return false;
}

/**
 * Build a 32-byte IVF file header (DKIF).
 * @param {{ fourcc?: string, width: number, height: number, timebaseNum?: number, timebaseDen?: number, frameCount?: number }} opts
 */
export function buildIvfHeader(opts) {
  const buf = new Uint8Array(32);
  const { fourcc = 'VP90', width, height, timebaseNum = 1, timebaseDen = 1000, frameCount = 0 } = opts;
  buf[0] = 0x44; buf[1] = 0x4b; buf[2] = 0x49; buf[3] = 0x46; // DKIF
  writeU16(buf, 4, 0); // version
  writeU16(buf, 6, 32); // header length
  const cc = String(fourcc).padEnd(4, ' ').slice(0, 4);
  buf[8] = cc.charCodeAt(0);
  buf[9] = cc.charCodeAt(1);
  buf[10] = cc.charCodeAt(2);
  buf[11] = cc.charCodeAt(3);
  writeU16(buf, 12, width);
  writeU16(buf, 14, height);
  writeU32(buf, 16, timebaseDen);
  writeU32(buf, 20, timebaseNum);
  writeU32(buf, 24, frameCount);
  return buf;
}

/** 12-byte IVF frame header + payload. timestamp is in timebase ticks. */
export function buildIvfFrame(payload, timestamp) {
  const size = payload.byteLength || payload.length;
  const buf = new Uint8Array(12 + size);
  writeU32(buf, 0, size);
  writeU32(buf, 4, timestamp >>> 0);
  writeU32(buf, 8, Math.floor(timestamp / 0x100000000) >>> 0);
  buf.set(payload instanceof Uint8Array ? payload : new Uint8Array(payload), 12);
  return buf;
}

function writeU16(buf, off, v) {
  buf[off] = v & 0xff;
  buf[off + 1] = (v >> 8) & 0xff;
}

function writeU32(buf, off, v) {
  buf[off] = v & 0xff;
  buf[off + 1] = (v >> 8) & 0xff;
  buf[off + 2] = (v >> 16) & 0xff;
  buf[off + 3] = (v >> 24) & 0xff;
}

function u32(bytes, off) {
  return (
    (bytes[off] |
      (bytes[off + 1] << 8) |
      (bytes[off + 2] << 16) |
      (bytes[off + 3] << 24)) >>> 0
  );
}

function u64(bytes, off) {
  // IVF timestamps fit comfortably in JS numbers for screen recordings.
  const lo = u32(bytes, off);
  const hi = u32(bytes, off + 4);
  return hi * 0x100000000 + lo;
}

function bitReader(data) {
  let bit = 0;
  return {
    read(n) {
      let v = 0;
      for (let i = 0; i < n; i++) {
        const byte = data[bit >> 3] || 0;
        const b = (byte >> (7 - (bit & 7))) & 1;
        v = (v << 1) | b;
        bit += 1;
      }
      return v;
    },
  };
}
