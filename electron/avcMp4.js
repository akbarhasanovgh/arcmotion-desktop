// avcMp4.js — stream WebCodecs AVCC (length-prefixed) H.264 into a CFR MP4.
//
// Why this exists: `ffmpeg -f h264 -c:v copy` on annex-B elementary streams
// often mis-detects access units around SPS/PPS/IDR (typical HW GOP ≈ 1s),
// producing periodic stutter even when the encoder ran as one continuous job.
// Here each EncodedVideoChunk is exactly one MP4 sample with an explicit
// duration — no annex-B AU heuristics.

'use strict';

const fs = require('fs');

/**
 * @typedef {{
 *   fd: number,
 *   mdatPath: string,
 *   mdatOffset: number,
 *   width: number,
 *   height: number,
 *   fps: number,
 *   timescale: number,
 *   frameDuration: number,
 *   samples: { size: number, keyframe: boolean }[],
 *   description: Buffer|null,
 *   bytesWritten: number,
 * }} AvcMp4Job
 */

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n & 0xffff, 0);
  return b;
}

function box(type, ...parts) {
  const body = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, 4, 'ascii');
  return Buffer.concat([header, body]);
}

function fullBox(type, version, flags, ...parts) {
  const vf = Buffer.alloc(4);
  vf.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0);
  return box(type, vf, ...parts);
}

/**
 * Return true if `buf` is already a structurally valid 4-byte length-prefixed
 * AVCC access unit (every NAL length chains cleanly to `buf.length` and every
 * NAL header has forbidden_zero_bit == 0 and a non-zero nal_unit_type).
 *
 * CRITICAL: Without this check, any AVCC NAL whose length is 256..511 bytes
 * (0x00 0x00 0x01 XX) starts with `00 00 01` and was previously misclassified
 * as Annex-B, shredding valid frames into corrupted H.264 garbage!
 *
 * @param {Buffer} buf
 * @returns {boolean}
 */
function isValidAvcc(buf) {
  if (!buf || buf.length < 5) return false;
  let off = 0;
  let count = 0;
  while (off + 4 <= buf.length) {
    const len = buf.readUInt32BE(off);
    off += 4;
    if (len === 0 || off + len > buf.length) return false;
    const hdr = buf[off];
    if ((hdr & 0x80) !== 0 || (hdr & 0x1f) === 0) return false;
    off += len;
    count += 1;
  }
  return count > 0 && off === buf.length;
}

/**
 * Convert annex-B (start-code) payload to AVCC (4-byte length prefixes).
 * If the buffer is already valid AVCC, return it unchanged.
 * @param {Buffer} buf
 * @returns {Buffer}
 */
function annexBToAvcc(buf) {
  if (!buf || buf.length < 4) return buf;
  if (isValidAvcc(buf)) return buf;
  const b0 = buf[0];
  const b1 = buf[1];
  const b2 = buf[2];
  const b3 = buf[3];
  const isAnnexB =
    (b0 === 0 && b1 === 0 && b2 === 1) ||
    (b0 === 0 && b1 === 0 && b2 === 0 && b3 === 1);
  if (!isAnnexB) return buf;

  const nals = [];
  let i = 0;
  while (i + 3 < buf.length) {
    let sc = -1;
    let scLen = 3;
    for (let j = i; j + 3 < buf.length; j++) {
      if (buf[j] === 0 && buf[j + 1] === 0) {
        if (buf[j + 2] === 1) {
          sc = j;
          scLen = 3;
          break;
        }
        if (j + 3 < buf.length && buf[j + 2] === 0 && buf[j + 3] === 1) {
          sc = j;
          scLen = 4;
          break;
        }
      }
    }
    if (sc < 0) break;
    const nalStart = sc + scLen;
    let next = -1;
    for (let j = nalStart; j + 3 < buf.length; j++) {
      if (buf[j] === 0 && buf[j + 1] === 0) {
        if (buf[j + 2] === 1) {
          next = j;
          break;
        }
        if (j + 3 < buf.length && buf[j + 2] === 0 && buf[j + 3] === 1) {
          next = j;
          break;
        }
      }
    }
    const nalEnd = next < 0 ? buf.length : next;
    if (nalEnd > nalStart) {
      nals.push(buf.subarray(nalStart, nalEnd));
    }
    i = nalEnd;
  }
  if (!nals.length) return buf;
  const parts = [];
  for (const nal of nals) {
    parts.push(u32(nal.length), nal);
  }
  return Buffer.concat(parts);
}

/**
 * Build avcC from SPS/PPS NAL units (without length prefixes).
 * @param {Buffer} sps
 * @param {Buffer} pps
 */
function buildAvcC(sps, pps) {
  const profile = sps[1];
  const compat = sps[2];
  const level = sps[3];
  return Buffer.concat([
    Buffer.from([
      1, // configurationVersion
      profile,
      compat,
      level,
      0xff, // 4 bytes NALU length
      0xe1, // one SPS
    ]),
    u16(sps.length),
    sps,
    Buffer.from([1]), // one PPS
    u16(pps.length),
    pps,
  ]);
}

/**
 * Extract SPS/PPS from an AVCC sample or annex-B keyframe.
 * @param {Buffer} sample
 * @returns {{ sps: Buffer, pps: Buffer }|null}
 */
function extractSpsPps(sample) {
  const avcc = annexBToAvcc(sample);
  let sps = null;
  let pps = null;
  let off = 0;
  while (off + 4 <= avcc.length) {
    const len = avcc.readUInt32BE(off);
    off += 4;
    if (len <= 0 || off + len > avcc.length) break;
    const nal = avcc.subarray(off, off + len);
    off += len;
    const typ = nal[0] & 0x1f;
    if (typ === 7 && !sps) sps = Buffer.from(nal);
    if (typ === 8 && !pps) pps = Buffer.from(nal);
  }
  if (sps && pps) return { sps, pps };
  return null;
}

/**
 * Normalize encoder description (avcC) from WebCodecs decoderConfig.description.
 * @param {ArrayBuffer|Buffer|Uint8Array} desc
 * @returns {Buffer|null}
 */
function normalizeDescription(desc) {
  if (!desc) return null;
  const buf = Buffer.isBuffer(desc)
    ? desc
    : Buffer.from(desc instanceof ArrayBuffer ? desc : desc.buffer, desc.byteOffset || 0, desc.byteLength || desc.length);
  if (buf.length < 7) return null;
  // Already avcC (version == 1)
  if (buf[0] === 1) return buf;
  // Sometimes description is raw SPS/PPS annex-B — try extract.
  const pair = extractSpsPps(buf);
  if (pair) return buildAvcC(pair.sps, pair.pps);
  return buf;
}

/**
 * @param {{ width: number, height: number, fps: number, mdatPath: string }} opts
 * @returns {AvcMp4Job}
 */
function createAvcMp4Job(opts) {
  const fps = Math.max(1, Math.min(120, Number(opts.fps) || 30));
  const timescale = Math.round(fps * 1000); // e.g. 60000 for 60fps
  const frameDuration = Math.round(timescale / fps); // 1000 ticks @ 60fps
  const fd = fs.openSync(opts.mdatPath, 'w');
  // Reserve 8-byte mdat header; patch size at finalize (or use 64-bit if huge).
  fs.writeSync(fd, Buffer.alloc(8));
  return {
    fd,
    mdatPath: opts.mdatPath,
    mdatOffset: 8,
    width: opts.width,
    height: opts.height,
    fps,
    timescale,
    frameDuration,
    samples: [],
    description: null,
    bytesWritten: 8,
  };
}

/**
 * @param {AvcMp4Job} job
 * @param {ArrayBuffer|Buffer|Uint8Array} description  avcC from decoderConfig
 */
function setDescription(job, description) {
  const d = normalizeDescription(description);
  if (d) job.description = d;
}

/**
 * Append one encoded frame (AVCC or annex-B).
 * @param {AvcMp4Job} job
 * @param {{ data: any, keyframe?: boolean }} chunk
 */
function writeSample(job, chunk) {
  let buf = Buffer.isBuffer(chunk.data)
    ? chunk.data
    : Buffer.from(
      chunk.data instanceof ArrayBuffer
        ? chunk.data
        : chunk.data.buffer,
      chunk.data.byteOffset || 0,
      chunk.data.byteLength != null ? chunk.data.byteLength : chunk.data.length
    );
  buf = annexBToAvcc(buf);
  if (!buf.length) return;

  if (!job.description && chunk.keyframe) {
    const pair = extractSpsPps(buf);
    if (pair) job.description = buildAvcC(pair.sps, pair.pps);
  }

  fs.writeSync(job.fd, buf);
  job.samples.push({ size: buf.length, keyframe: !!chunk.keyframe });
  job.bytesWritten += buf.length;
}

function writeFixed16_16(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE((Math.round(n * 65536) >>> 0), 0);
  return b;
}

function writeMatrix() {
  // unity matrix
  return Buffer.from([
    0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00,
  ]);
}

/**
 * Finalize: close mdat, write ftyp+moov+mdat to outPath.
 * @param {AvcMp4Job} job
 * @param {string} outPath
 * @returns {{ ok: true, frameCount: number } | { ok: false, reason: string }}
 */
function finalizeAvcMp4(job, outPath) {
  try { fs.closeSync(job.fd); } catch (_) { /* ignore */ }
  job.fd = null;

  const n = job.samples.length;
  if (!n) return { ok: false, reason: 'no encoded video samples' };
  if (!job.description) {
    return { ok: false, reason: 'missing avcC description (no keyframe SPS/PPS)' };
  }

  const mdatDataSize = job.bytesWritten - 8;
  // Patch mdat header in the temp file
  const mdatHeader = Buffer.alloc(8);
  // Use 32-bit size if fits; else leave and use wide — keep under 4GB for simplicity.
  if (mdatDataSize + 8 > 0xffffffff) {
    return { ok: false, reason: 'encoded video exceeds 4GB mdat limit' };
  }
  mdatHeader.writeUInt32BE(mdatDataSize + 8, 0);
  mdatHeader.write('mdat', 4, 4, 'ascii');
  const patchFd = fs.openSync(job.mdatPath, 'r+');
  fs.writeSync(patchFd, mdatHeader, 0, 8, 0);
  fs.closeSync(patchFd);

  const duration = n * job.frameDuration;
  const ftyp = box(
    'ftyp',
    Buffer.from('isom'),
    u32(0x200),
    Buffer.from('isom'),
    Buffer.from('iso2'),
    Buffer.from('avc1'),
    Buffer.from('mp41')
  );

  // stsd → avc1 → avcC
  const avc1Body = Buffer.concat([
    Buffer.alloc(6), // reserved
    u16(1), // data reference index
    Buffer.alloc(16), // pre-defined / reserved
    u16(job.width),
    u16(job.height),
    writeFixed16_16(72),
    writeFixed16_16(72),
    u32(0),
    u16(1),
    Buffer.alloc(32), // compressor name
    u16(0x0018),
    Buffer.from([0xff, 0xff]),
    box('avcC', job.description),
  ]);
  const stsd = fullBox('stsd', 0, 0, u32(1), box('avc1', avc1Body));

  // stts — constant frame duration
  const stts = fullBox('stts', 0, 0, u32(1), u32(n), u32(job.frameDuration));

  // stss — sync samples (1-based indices)
  const keyIdx = [];
  for (let i = 0; i < n; i++) {
    if (job.samples[i].keyframe) keyIdx.push(i + 1);
  }
  if (!keyIdx.length) keyIdx.push(1);
  const stssEntries = Buffer.concat(keyIdx.map((i) => u32(i)));
  const stss = fullBox('stss', 0, 0, u32(keyIdx.length), stssEntries);

  const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(n), u32(1));

  const stszEntries = Buffer.concat(job.samples.map((s) => u32(s.size)));
  const stsz = fullBox('stsz', 0, 0, u32(0), u32(n), stszEntries);

  // Placeholder stco — patched after we know moov size / mdat file offset
  // Layout: ftyp | moov | mdat
  // We'll build moov with temporary chunk offset, then rebuild.

  const buildMoov = (chunkOffset) => {
    const stco = fullBox('stco', 0, 0, u32(1), u32(chunkOffset));
    const stbl = box('stbl', stsd, stts, stss, stsc, stsz, stco);
    const url = fullBox('url ', 0, 1); // self-contained
    const dref = fullBox('dref', 0, 0, u32(1), url);
    const dinf = box('dinf', dref);
    const vmhd = fullBox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0));
    const minf = box('minf', vmhd, dinf, stbl);
    const hdlr = fullBox(
      'hdlr',
      0,
      0,
      u32(0),
      Buffer.from('vide'),
      u32(0),
      u32(0),
      u32(0),
      Buffer.from('VideoHandler\0')
    );
    const mdhd = fullBox(
      'mdhd',
      0,
      0,
      u32(0),
      u32(0),
      u32(job.timescale),
      u32(duration),
      u16(0x55c4), // und
      u16(0)
    );
    const mdia = box('mdia', mdhd, hdlr, minf);
    const tkhd = fullBox(
      'tkhd',
      0,
      3, // track enabled + in movie
      u32(0),
      u32(0),
      u32(1), // track id
      u32(0),
      u32(duration),
      u32(0),
      u32(0),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      writeMatrix(),
      writeFixed16_16(job.width),
      writeFixed16_16(job.height)
    );
    const trak = box('trak', tkhd, mdia);
    const mvhd = fullBox(
      'mvhd',
      0,
      0,
      u32(0),
      u32(0),
      u32(job.timescale),
      u32(duration),
      writeFixed16_16(1),
      u16(0x0100),
      u16(0),
      u32(0),
      u32(0),
      writeMatrix(),
      u32(0),
      u32(0),
      u32(0),
      u32(0),
      u32(0),
      u32(0),
      u32(2) // next track id
    );
    return box('moov', mvhd, trak);
  };

  // First pass: estimate moov size with dummy offset
  let moov = buildMoov(0);
  const mdatFileOffset = ftyp.length + moov.length;
  const chunkOffset = mdatFileOffset + 8; // skip mdat header
  moov = buildMoov(chunkOffset);

  // If size changed (shouldn't), rebuild once more
  if (ftyp.length + moov.length !== mdatFileOffset) {
    const co = ftyp.length + moov.length + 8;
    moov = buildMoov(co);
  }

  const out = fs.openSync(outPath, 'w');
  try {
    fs.writeSync(out, ftyp);
    fs.writeSync(out, moov);
    // Copy mdat file (explicit offsets — do not rely on fd position).
    const mdatFd = fs.openSync(job.mdatPath, 'r');
    try {
      const total = fs.fstatSync(mdatFd).size;
      const buf = Buffer.alloc(Math.min(1024 * 1024, Math.max(total, 1)));
      let pos = 0;
      while (pos < total) {
        const read = fs.readSync(mdatFd, buf, 0, Math.min(buf.length, total - pos), pos);
        if (read <= 0) break;
        fs.writeSync(out, buf, 0, read);
        pos += read;
      }
    } finally {
      fs.closeSync(mdatFd);
    }
  } finally {
    fs.closeSync(out);
  }

  try { fs.unlinkSync(job.mdatPath); } catch (_) { /* ignore */ }
  return { ok: true, frameCount: n };
}

function abortAvcMp4(job) {
  if (!job) return;
  try { if (job.fd != null) fs.closeSync(job.fd); } catch (_) { /* ignore */ }
  job.fd = null;
  try { if (job.mdatPath) fs.unlinkSync(job.mdatPath); } catch (_) { /* ignore */ }
}

module.exports = {
  createAvcMp4Job,
  setDescription,
  writeSample,
  finalizeAvcMp4,
  abortAvcMp4,
  annexBToAvcc,
  extractSpsPps,
  buildAvcC,
  normalizeDescription,
};
