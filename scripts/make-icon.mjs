// Generates build/icon.ico from the exact ArcMotion logo (build/logo.png).
// Prefer: python scripts/process-logo.py (also writes logo PNGs + website assets).
// This script only rebuilds the Windows ICO from an existing transparent logo.
// Run: node scripts/make-icon.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const logoPath = path.join(root, 'build', 'logo.png');
if (!fs.existsSync(logoPath)) {
  console.error('Missing build/logo.png — run: python scripts/process-logo.py');
  process.exit(1);
}

// Decode PNG (RGBA8, no interlace) enough to resample into ICO tiles.
function decodePng(buf) {
  if (buf[0] !== 0x89 || buf.toString('ascii', 1, 4) !== 'PNG') throw new Error('not PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || colorType !== 6) {
    throw new Error(`unsupported PNG (bitDepth=${bitDepth} colorType=${colorType}); need RGBA8`);
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4 + 1;
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride];
    if (filter !== 0) throw new Error(`unsupported PNG filter ${filter}`);
    raw.copy(rgba, y * width * 4, y * stride + 1, y * stride + 1 + width * 4);
  }
  return { width, height, rgba };
}

function sample(src, sw, sh, x, y) {
  const ix = Math.min(sw - 1, Math.max(0, Math.floor(x)));
  const iy = Math.min(sh - 1, Math.max(0, Math.floor(y)));
  const i = (iy * sw + ix) * 4;
  return [src[i], src[i + 1], src[i + 2], src[i + 3]];
}

function appTile(logo, size) {
  const px = Buffer.alloc(size * size * 4);
  const BG = [28, 28, 30];
  const EDGE = [58, 58, 62];
  const rad = size * 0.22;
  const inset = Math.max(1, size / 32);
  const margin = size * 0.16;
  const inner = size - margin * 2;
  const scale = Math.min(inner / logo.width, inner / logo.height);
  const dw = logo.width * scale;
  const dh = logo.height * scale;
  const ox = (size - dw) / 2;
  const oy = (size - dh) / 2;

  const sdRoundRect = (px_, py, cx, cy, hw, hh, r) => {
    const qx = Math.abs(px_ - cx) - (hw - r);
    const qy = Math.abs(py - cy) - (hh - r);
    const ox_ = Math.max(qx, 0);
    const oy_ = Math.max(qy, 0);
    return Math.hypot(ox_, oy_) + Math.min(Math.max(qx, qy), 0) - r;
  };
  const smooth = (e0, e1, x) => {
    const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };
  const aa = Math.max(size / 256, 0.75);
  const c = size / 2;
  const half = size * 0.5 - 0.5;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sx = x + 0.5;
      const sy = y + 0.5;
      const dTile = sdRoundRect(sx, sy, c, c, half, half, rad);
      const tileA = 1 - smooth(-aa, aa, dTile);
      const rim = smooth(-aa - Math.max(size / 64, 1), -aa, dTile);
      let r = BG[0] + (EDGE[0] - BG[0]) * rim;
      let g = BG[1] + (EDGE[1] - BG[1]) * rim;
      let b = BG[2] + (EDGE[2] - BG[2]) * rim;
      let a = tileA;

      // Soft inner inset rim
      const dIn = sdRoundRect(sx, sy, c, c, half - inset, half - inset, Math.max(1, rad - inset));
      if (dIn > 0) {
        /* keep edge color in the rim band */
      }

      if (sx >= ox && sy >= oy && sx < ox + dw && sy < oy + dh) {
        const lx = ((sx - ox) / dw) * logo.width;
        const ly = ((sy - oy) / dh) * logo.height;
        const [lr, lg, lb, la] = sample(logo.rgba, logo.width, logo.height, lx, ly);
        const ma = (la / 255) * tileA;
        r = r * (1 - ma) + lr * ma;
        g = g * (1 - ma) + lg * ma;
        b = b * (1 - ma) + lb * ma;
      }

      const i = (y * size + x) * 4;
      px[i] = Math.round(r);
      px[i + 1] = Math.round(g);
      px[i + 2] = Math.round(b);
      px[i + 3] = Math.round(a * 255);
    }
  }
  return px;
}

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
  ihdr[8] = 8;
  ihdr[9] = 6;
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

const logo = decodePng(fs.readFileSync(logoPath));
const SIZES = [16, 24, 32, 48, 64, 128, 256];
const pngs = SIZES.map((s) => ({ size: s, data: encodePng(appTile(logo, s), s) }));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(pngs.length, 4);

let offset = 6 + pngs.length * 16;
const entries = [];
for (const { size, data } of pngs) {
  const e = Buffer.alloc(16);
  e[0] = size === 256 ? 0 : size;
  e[1] = size === 256 ? 0 : size;
  e[2] = 0;
  e[3] = 0;
  e.writeUInt16LE(1, 4);
  e.writeUInt16LE(32, 6);
  e.writeUInt32LE(data.length, 8);
  e.writeUInt32LE(offset, 12);
  offset += data.length;
  entries.push(e);
}

fs.mkdirSync(path.join(root, 'build'), { recursive: true });
const out = path.join(root, 'build', 'icon.ico');
fs.writeFileSync(out, Buffer.concat([header, ...entries, ...pngs.map((p) => p.data)]));
fs.mkdirSync(path.join(root, 'src', 'assets'), { recursive: true });
fs.copyFileSync(out, path.join(root, 'src', 'assets', 'icon.ico'));
console.log(`wrote ${out} from ${logoPath} (${SIZES.join(', ')} px, ${fs.statSync(out).size} bytes)`);
