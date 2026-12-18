'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ICONS_DIR = path.join(__dirname, '..', 'public', 'icons');
fs.mkdirSync(ICONS_DIR, { recursive: true });

// Precompute CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, rgbaBuffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type 0
    rgbaBuffer.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function sdRoundedRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const e0x = bx - ax, e0y = by - ay;
  const e1x = cx - bx, e1y = cy - by;
  const e2x = ax - cx, e2y = ay - cy;
  const v0x = px - ax, v0y = py - ay;
  const v1x = px - bx, v1y = py - by;
  const v2x = px - cx, v2y = py - cy;

  const pq0 = v0x - e0x * clamp01((v0x * e0x + v0y * e0y) / (e0x * e0x + e0y * e0y));
  const pq0y = v0y - e0y * clamp01((v0x * e0x + v0y * e0y) / (e0x * e0x + e0y * e0y));
  const pq1 = v1x - e1x * clamp01((v1x * e1x + v1y * e1y) / (e1x * e1x + e1y * e1y));
  const pq1y = v1y - e1y * clamp01((v1x * e1x + v1y * e1y) / (e1x * e1x + e1y * e1y));
  const pq2 = v2x - e2x * clamp01((v2x * e2x + v2y * e2y) / (e2x * e2x + e2y * e2y));
  const pq2y = v2y - e2y * clamp01((v2x * e2x + v2y * e2y) / (e2x * e2x + e2y * e2y));

  const s = Math.sign(e0x * e2y - e0y * e2x);
  const d0 = pq0 * pq0 + pq0y * pq0y;
  const d1 = pq1 * pq1 + pq1y * pq1y;
  const d2 = pq2 * pq2 + pq2y * pq2y;
  const s0 = s * (v0x * e0y - v0y * e0x);
  const s1 = s * (v1x * e1y - v1y * e1x);
  const s2 = s * (v2x * e2y - v2y * e2x);

  const minD = Math.min(d0, d1, d2);
  const minS = Math.min(s0, s1, s2);
  return -Math.sqrt(minD) * Math.sign(minS);
}

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const aa = 1.5 / size;

  for (let y = 0; y < size; y++) {
    const ny = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;

      // Full-bleed dark backdrop for maskable compatibility
      let r = 11;
      let g = 13;
      let b = 23;
      const a = 255;

      // Inner rounded badge
      const badgeDist = sdRoundedRect(nx, ny, 0.5, 0.5, 0.43, 0.43, 0.14);
      const badgeAlpha = 1 - smoothstep(-aa, aa, badgeDist);

      if (badgeAlpha > 0) {
        // Diagonal rose (#e11d48) to violet (#7c3aed) gradient with subtle highlight
        const t = clamp01(nx * 0.65 + ny * 0.55 - 0.1);
        const br = 225 * (1 - t) + 124 * t;
        const bg = 29 * (1 - t) + 58 * t;
        const bb = 72 * (1 - t) + 237 * t;

        // Soft radial glow top-left
        const glowDist = Math.hypot(nx - 0.34, ny - 0.3);
        const glow = Math.max(0, 1 - glowDist / 0.55) * 0.18;

        const fr = Math.min(255, br + glow * 255);
        const fg = Math.min(255, bg + glow * 160);
        const fb = Math.min(255, bb + glow * 200);

        r = r * (1 - badgeAlpha) + fr * badgeAlpha;
        g = g * (1 - badgeAlpha) + fg * badgeAlpha;
        b = b * (1 - badgeAlpha) + fb * badgeAlpha;
      }

      // White video camera emblem: body + lens cone
      const camBody = sdRoundedRect(nx, ny, 0.42, 0.5, 0.175, 0.135, 0.045);
      const camCone = sdTriangle(nx, ny, 0.57, 0.5, 0.74, 0.39, 0.74, 0.61);
      const emblemDist = Math.min(camBody, camCone);
      const emblemAlpha = 1 - smoothstep(-aa, aa, emblemDist);

      if (emblemAlpha > 0) {
        r = r * (1 - emblemAlpha) + 255 * emblemAlpha;
        g = g * (1 - emblemAlpha) + 255 * emblemAlpha;
        b = b * (1 - emblemAlpha) + 255 * emblemAlpha;
      }

      // Small live dot in top-right of camera body
      const dotDist = Math.hypot(nx - 0.52, ny - 0.43) - 0.028;
      const dotAlpha = 1 - smoothstep(-aa, aa, dotDist);
      if (dotAlpha > 0) {
        r = r * (1 - dotAlpha) + 225 * dotAlpha;
        g = g * (1 - dotAlpha) + 29 * dotAlpha;
        b = b * (1 - dotAlpha) + 72 * dotAlpha;
      }

      const idx = (y * size + x) * 4;
      buf[idx] = Math.round(r);
      buf[idx + 1] = Math.round(g);
      buf[idx + 2] = Math.round(b);
      buf[idx + 3] = a;
    }
  }

  return encodePngRgba(size, size, buf);
}

const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#e11d48"/>
      <stop offset="100%" stop-color="#7c3aed"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" fill="#0b0d17"/>
  <rect x="36" y="36" width="440" height="440" rx="92" fill="url(#bg)"/>
  <rect x="126" y="186" width="180" height="140" rx="28" fill="#ffffff"/>
  <polygon points="292,256 382,196 382,316" fill="#ffffff"/>
  <circle cx="268" cy="222" r="14" fill="#e11d48"/>
</svg>
`;

fs.writeFileSync(path.join(ICONS_DIR, 'icon.svg'), svgContent, 'utf8');
fs.writeFileSync(path.join(ICONS_DIR, 'icon-192.png'), renderIcon(192));
fs.writeFileSync(path.join(ICONS_DIR, 'icon-512.png'), renderIcon(512));

console.log('Generated icon.svg, icon-192.png, and icon-512.png in public/icons/');
