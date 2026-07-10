// Integration test: the bundled ffmpeg-static binary resolves and encodes a
// tiny raw-RGBA frame pipe to a non-zero mp4 AND webm (the exact pipeline the
// frame-by-frame exporter uses).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const require = createRequire(import.meta.url);
const ffmpegPath = require('ffmpeg-static');

const W = 128;
const H = 72;
const FPS = 30;
const FRAMES = 10;

function frame(i) {
  const buf = Buffer.alloc(W * H * 4);
  for (let p = 0; p < W * H; p++) {
    buf[p * 4] = (p + i * 7) % 256;
    buf[p * 4 + 1] = (p * 2) % 256;
    buf[p * 4 + 2] = 90;
    buf[p * 4 + 3] = 255;
  }
  return buf;
}

function encode(format) {
  return new Promise((resolve, reject) => {
    const out = path.join(os.tmpdir(), `motionlite-test-${Date.now()}.${format}`);
    const codec = format === 'webm'
      ? ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '36', '-cpu-used', '5']
      : ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22'];
    const args = [
      '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`,
      '-r', String(FPS), '-i', '-', '-an', ...codec, '-pix_fmt', 'yuv420p', out,
    ];
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', reject);
    proc.on('close', (code) => {
      const size = fs.existsSync(out) ? fs.statSync(out).size : 0;
      try { fs.unlinkSync(out); } catch (_) { /* ignore */ }
      if (code !== 0 || size === 0) {
        reject(new Error(`ffmpeg ${format} failed (exit ${code}): ${stderr.slice(-400)}`));
      } else {
        resolve(size);
      }
    });
    for (let i = 0; i < FRAMES; i++) proc.stdin.write(frame(i));
    proc.stdin.end();
  });
}

test('ffmpeg-static binary exists', () => {
  assert.ok(ffmpegPath, 'ffmpeg-static resolved a path');
  assert.ok(fs.existsSync(ffmpegPath), `binary exists at ${ffmpegPath}`);
});

test('raw RGBA frame pipe → non-zero mp4', async () => {
  const size = await encode('mp4');
  assert.ok(size > 0, `mp4 size ${size}`);
});

test('raw RGBA frame pipe → non-zero webm', async () => {
  const size = await encode('webm');
  assert.ok(size > 0, `webm size ${size}`);
});
