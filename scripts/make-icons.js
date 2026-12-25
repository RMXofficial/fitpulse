// Renders the app icon (same design as public/icons/icon.svg) to PNGs without any dependencies.
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../public/icons');
const BG = [0x2a, 0x78, 0xd6];
const LINE = [[10, 34], [21, 34], [26, 22], [34, 44], [40, 30], [54, 30]];

function distSeg(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

function insideRoundRect(x, y, r) {
  const cx = Math.min(Math.max(x, r), 64 - r), cy = Math.min(Math.max(y, r), 64 - r);
  return x >= 0 && y >= 0 && x <= 64 && y <= 64 && Math.hypot(x - cx, y - cy) <= r;
}

function render(size, { maskable = false, square = false } = {}) {
  const px = Buffer.alloc(size * size * 4);
  const SS = 4;
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    let bgA = 0, lineA = 0;
    for (let sj = 0; sj < SS; sj++) for (let si = 0; si < SS; si++) {
      let x = ((i + (si + 0.5) / SS) / size) * 64, y = ((j + (sj + 0.5) / SS) / size) * 64;
      const bg = maskable || square ? true : insideRoundRect(x, y, 14);
      if (maskable) { x = (x - 32) / 0.72 + 32; y = (y - 32) / 0.72 + 32; } // keep art inside the safe zone
      if (!bg) continue;
      bgA++;
      let d = Infinity;
      for (let k = 0; k < LINE.length - 1; k++) d = Math.min(d, distSeg(x, y, LINE[k], LINE[k + 1]));
      if (d <= 2.5) lineA++;
    }
    const n = SS * SS, a = bgA / n, l = lineA / Math.max(1, bgA);
    const o = (j * size + i) * 4;
    for (let c = 0; c < 3; c++) px[o + c] = Math.round(BG[c] * (1 - l) + 255 * l);
    px[o + 3] = Math.round(a * 255);
  }
  return png(size, size, px);
}

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

for (const s of [192, 512]) writeFileSync(`${OUT}/icon-${s}.png`, render(s));
writeFileSync(`${OUT}/icon-180.png`, render(180, { square: true })); // iOS rounds the corners itself
writeFileSync(`${OUT}/icon-maskable-512.png`, render(512, { maskable: true }));
console.log('icons written to', OUT);
