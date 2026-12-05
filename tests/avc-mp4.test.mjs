// Unit tests for AVCC→MP4 mux helpers and export timestamp math.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  frameCountFor,
  frameTimestampUs,
  frameDurationUs,
  assertTimestampsMonotonic,
} from '../src/js/engine/exportmath.js';

const require = createRequire(import.meta.url);
const {
  annexBToAvcc,
  extractSpsPps,
  buildAvcC,
  createAvcMp4Job,
  writeSample,
  finalizeAvcMp4,
  abortAvcMp4,
} = require('../electron/avcMp4.js');

test('frameCountFor: 60fps × 5s = 300 frames', () => {
  assert.equal(frameCountFor(5000, 60), 300);
  assert.equal(frameCountFor(1000, 30), 30);
  assert.equal(frameCountFor(100, 60), 6);
});

test('frameTimestampUs is monotonic CFR with no drift at 60fps', () => {
  const fps = 60;
  const n = frameCountFor(5000, fps);
  assert.equal(n, 300);
  const ts = [];
  for (let i = 0; i < n; i++) ts.push(frameTimestampUs(i, fps));
  const check = assertTimestampsMonotonic(ts);
  assert.equal(check.ok, true, check.reason);
  // Frame 60 = exactly 1_000_000 µs
  assert.equal(frameTimestampUs(60, fps), 1_000_000);
  assert.equal(frameTimestampUs(0, fps), 0);
  // Duration covers ~1/fps
  assert.equal(frameDurationUs(60), Math.round(1_000_000 / 60));
});

test('assertTimestampsMonotonic rejects duplicates and regressions', () => {
  assert.equal(assertTimestampsMonotonic([0, 100, 200]).ok, true);
  assert.equal(assertTimestampsMonotonic([0, 100, 100]).ok, false);
  assert.equal(assertTimestampsMonotonic([0, 200, 150]).ok, false);
});

test('annexBToAvcc converts start-code NALs to length-prefixed', () => {
  // Two tiny fake NALs: type 1 slice-ish
  const nal1 = Buffer.from([0x65, 0x88, 0x84]); // IDR-ish header byte
  const nal2 = Buffer.from([0x41, 0x9a]);
  const annexb = Buffer.concat([
    Buffer.from([0, 0, 0, 1]), nal1,
    Buffer.from([0, 0, 0, 1]), nal2,
  ]);
  const avcc = annexBToAvcc(annexb);
  assert.equal(avcc.readUInt32BE(0), nal1.length);
  assert.deepEqual(avcc.subarray(4, 4 + nal1.length), nal1);
  assert.equal(avcc.readUInt32BE(4 + nal1.length), nal2.length);
});

test('annexBToAvcc leaves AVCC payloads unchanged', () => {
  const payload = Buffer.from([0x65, 0x01, 0x02]);
  const avcc = Buffer.concat([
    Buffer.from([0, 0, 0, payload.length]),
    payload,
  ]);
  const out = annexBToAvcc(avcc);
  assert.deepEqual(out, avcc);
});

test('REGRESSION: annexBToAvcc preserves AVCC NALs of length 256..511 (00 00 01 XX prefix)', () => {
  // Any 4-byte AVCC length in [256, 511] starts with 0x00 0x00 0x01 XX,
  // which previously tricked annexBToAvcc into shredding valid H.264 frames!
  const nal = Buffer.alloc(347, 0xaa);
  nal[0] = 0x41; // valid non-IDR slice header
  nal[100] = 0x00; nal[101] = 0x00; nal[102] = 0x01; // accidental bytes inside payload
  const len = Buffer.alloc(4);
  len.writeUInt32BE(nal.length, 0);
  const avcc = Buffer.concat([len, nal]);
  assert.equal(avcc[0], 0);
  assert.equal(avcc[1], 0);
  assert.equal(avcc[2], 1);
  const out = annexBToAvcc(avcc);
  assert.deepEqual(out, avcc);
});

test('extractSpsPps + buildAvcC round-trip from annex-B keyframe', () => {
  // Minimal fake SPS (type 7) / PPS (type 8) with profile/compat/level bytes.
  const sps = Buffer.from([0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9]);
  const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
  const key = Buffer.concat([
    Buffer.from([0, 0, 0, 1]), sps,
    Buffer.from([0, 0, 0, 1]), pps,
    Buffer.from([0, 0, 0, 1]), Buffer.from([0x65, 0x00]),
  ]);
  const pair = extractSpsPps(key);
  assert.ok(pair);
  assert.deepEqual(pair.sps, sps);
  assert.deepEqual(pair.pps, pps);
  const avcC = buildAvcC(pair.sps, pair.pps);
  assert.equal(avcC[0], 1);
  assert.equal(avcC[1], 0x64); // profile
});

test('finalizeAvcMp4 writes playable-shaped MP4 with N equal samples', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcmp4-'));
  const mdatPath = path.join(dir, 'out.mdat');
  const mp4Path = path.join(dir, 'out.mp4');
  const job = createAvcMp4Job({ width: 64, height: 48, fps: 60, mdatPath });

  const sps = Buffer.from([0x67, 0x64, 0x00, 0x1f, 0xac, 0xd9]);
  const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
  const idr = Buffer.from([0x65, 0x88, 0x84, 0x00]);
  const delta = Buffer.from([0x41, 0x9a, 0x00]);

  // Keyframe with SPS/PPS
  writeSample(job, {
    keyframe: true,
    data: Buffer.concat([
      Buffer.from([0, 0, 0, 1]), sps,
      Buffer.from([0, 0, 0, 1]), pps,
      Buffer.from([0, 0, 0, 1]), idr,
    ]),
  });
  // 299 more delta frames → 300 total (5s @ 60fps)
  for (let i = 1; i < 300; i++) {
    writeSample(job, {
      keyframe: i % 60 === 0, // simulate ~1s HW IDRs
      data: Buffer.concat([Buffer.from([0, 0, 0, 1]), delta]),
    });
  }

  const fin = finalizeAvcMp4(job, mp4Path);
  assert.equal(fin.ok, true, fin.reason);
  assert.equal(fin.frameCount, 300);
  assert.ok(fs.existsSync(mp4Path));
  const size = fs.statSync(mp4Path).size;
  assert.ok(size > 1000, `mp4 too small: ${size}`);

  // ftyp at start
  const head = Buffer.alloc(12);
  const fd = fs.openSync(mp4Path, 'r');
  fs.readSync(fd, head, 0, 12, 0);
  fs.closeSync(fd);
  assert.equal(head.toString('ascii', 4, 8), 'ftyp');

  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

test('finalizeAvcMp4 recovers avcC from keyframe when setDescription was never called', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcmp4-nodesc-'));
  const mdatPath = path.join(dir, 'out.mdat');
  const mp4Path = path.join(dir, 'out.mp4');
  const job = createAvcMp4Job({ width: 32, height: 24, fps: 30, mdatPath });
  const sps = Buffer.from([0x67, 0x42, 0x00, 0x1e, 0xaa]);
  const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
  writeSample(job, {
    keyframe: true,
    data: Buffer.concat([
      Buffer.from([0, 0, 0, 1]), sps,
      Buffer.from([0, 0, 0, 1]), pps,
      Buffer.from([0, 0, 0, 1]), Buffer.from([0x65, 0x00, 0x01]),
    ]),
  });
  writeSample(job, {
    keyframe: false,
    data: Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from([0x41, 0x00])]),
  });
  const fin = finalizeAvcMp4(job, mp4Path);
  assert.equal(fin.ok, true, fin.reason);
  assert.equal(fin.frameCount, 2);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});

test('finalizeAvcMp4 fails cleanly without SPS/PPS (no ffmpeg fallback)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcmp4-fail-'));
  const mdatPath = path.join(dir, 'out.mdat');
  const mp4Path = path.join(dir, 'out.mp4');
  const job = createAvcMp4Job({ width: 32, height: 24, fps: 30, mdatPath });
  // Delta-only NAL — no SPS/PPS, no description
  writeSample(job, {
    keyframe: true,
    data: Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.from([0x65, 0x00])]),
  });
  const fin = finalizeAvcMp4(job, mp4Path);
  assert.equal(fin.ok, false);
  assert.match(fin.reason, /avcC|SPS\/PPS/i);
  assert.equal(fs.existsSync(mp4Path), false);
  abortAvcMp4(job);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
});
