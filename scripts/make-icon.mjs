// Generates build/icon.ico — the ArcMotion mark: a flat dark rounded square
// with the record-red dot and a thin ring, per the design DNA (flat, no
// gradients in chrome; record red #ff453a). Pure Node: rasterizes per-pixel,
// encodes each size as PNG (zlib deflate + CRC32), packs them into one ICO.
// Run: node scripts/make-icon.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const SIZES = [16, 24, 32, 48, 64, 128, 256];

// --- palette (design DNA) ---
const BG = [28, 28, 30];        // #1c1c1e app dark
const EDGE = [58, 58, 62];      // subtle rim so the tile reads on dark taskbars
const RED = [255, 69, 58];      // #ff453a record red
const RING = [242, 242, 245];   // #f2f2f5 text-primary white ring

const smooth = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

// Signed distance to a rounded rectangle centered at (cx,cy).
function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function raster(size) {
  const px = Buffer.alloc(size * size * 4);
  const c = size / 2;
  const half = size * 0.475;             // tile half-extent (small safe margin)
  const rad = size * 0.235;              // squircle-ish corner radius
  const dotR = size * 0.21;              // record dot
  const ringR = size * 0.30;             // thin ring around the dot
  const ringW = Math.max(size / 32, 1);  // ring stroke width
  const aa = Math.max(size / 256, 0.75); // anti-alias width

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sx = x + 0.5;
      const sy = y + 0.5;
      const dTile = sdRoundRect(sx, sy, c, c, half, half, rad);
      const tileA = 1 - smooth(-aa, aa, dTile);
      // base tile with a 1px-ish lighter rim
      const rim = smooth(-aa - Math.max(size / 64, 1), -aa, dTile);
      let r = BG[0] + (EDGE[0] - BG[0]) * rim;
      let g = BG[1] + (EDGE[1] - BG[1]) * rim;
      let b = BG[2] + (EDGE[2] - BG[2]) * rim;
      // white ring
      const dRing = Math.abs(Math.hypot(sx - c, sy - c) - ringR) - ringW / 2;
      const ringA = 1 - smooth(-aa, aa, dRing);
      r += (RING[0] - r) * ringA;
      g += (RING[1] - g) * ringA;
      b += (RING[2] - b) * ringA;
      // record dot on top
      const dDot = Math.hypot(sx - c, sy - c) - dotR;
      const dotA = 1 - smooth(-aa, aa, dDot);
      r += (RED[0] - r) * dotA;
      g += (RED[1] - g) * dotA;
      b += (RED[2] - b) * dotA;

      const i = (y * size + x) * 4;
      px[i] = Math.round(r);
      px[i + 1] = Math.round(g);
      px[i + 2] = Math.round(b);
      px[i + 3] = Math.round(tileA * 255);
    }
  }
  return px;
}

// --- minimal PNG encoder (RGBA8, no interlace) ---
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let cVal = n;
    for (let k = 0; k < 8; k++) cVal = cVal & 1 ? 0xedb88320 ^ (cVal >>> 1) : cVal >>> 1;
    t[n] = cVal >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let cVal = 0xffffffff;
  for (const b of buf) cVal = CRC_TABLE[(cVal ^ b) & 0xff] ^ (cVal >>> 8);
  return (cVal ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(rgba, size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  // scanlines with filter byte 0
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- ICO container (PNG-compressed entries, valid on Vista+) ---
const pngs = SIZES.map((s) => ({ size: s, data: encodePng(raster(s), s) }));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type: icon
header.writeUInt16LE(pngs.length, 4);

let offset = 6 + pngs.length * 16;
const entries = [];
for (const { size, data } of pngs) {
  const e = Buffer.alloc(16);
  e[0] = size === 256 ? 0 : size; // 0 means 256
  e[1] = size === 256 ? 0 : size;
  e[2] = 0;  // no palette
  e[3] = 0;  // reserved
  e.writeUInt16LE(1, 4);   // planes
  e.writeUInt16LE(32, 6);  // bpp
  e.writeUInt32LE(data.length, 8);
  e.writeUInt32LE(offset, 12);
  offset += data.length;
  entries.push(e);
}

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
fs.mkdirSync(path.join(root, 'build'), { recursive: true });
const out = path.join(root, 'build', 'icon.ico');
fs.writeFileSync(out, Buffer.concat([header, ...entries, ...pngs.map((p) => p.data)]));
console.log(`wrote ${out} (${SIZES.join(', ')} px, ${fs.statSync(out).size} bytes)`);
