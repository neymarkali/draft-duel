'use strict';
// Draws the app icon (a football on the brand gradient) and writes every Android density.
// No image libraries needed: the PNG files are built here directly.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const RES = path.join(__dirname, 'android/app/src/main/res');

/* ---------- png writer ---------- */
const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return (buf) => { let c = -1; for (const b of buf) c = t[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
})();

function png(w, h, rgba) {
  const stride = w * 4 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * w * 4, (y + 1) * w * 4);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(CRC(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- tiny canvas ---------- */
function canvas(w, h) {
  const px = Buffer.alloc(w * h * 4);
  const blend = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= w || y >= h || a <= 0) return;
    const i = (y * w + x) * 4;
    const al = Math.min(1, a), ia = 1 - al;
    px[i] = px[i] * ia + r * al; px[i + 1] = px[i + 1] * ia + g * al; px[i + 2] = px[i + 2] * ia + b * al;
    px[i + 3] = Math.max(px[i + 3], Math.round(al * 255));
  };
  const inPoly = (pts, x, y) => {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  return {
    w, h, px,
    fill(fn) { for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const c = fn(x + .5, y + .5); if (c) blend(x, y, c[0], c[1], c[2], c[3] == null ? 1 : c[3]); } },
    circle(cx, cy, r, color) { this.fill((x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r ? color : null); },
    poly(pts, color) {
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      const x0 = Math.floor(Math.min(...xs)), x1 = Math.ceil(Math.max(...xs));
      const y0 = Math.floor(Math.min(...ys)), y1 = Math.ceil(Math.max(...ys));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (inPoly(pts, x + .5, y + .5)) blend(x, y, color[0], color[1], color[2], 1);
    },
  };
}

function roundRectMask(size, radius, circle) {
  return (x, y) => {
    if (circle) return ((x - size / 2) ** 2 + (y - size / 2) ** 2) <= (size / 2 - size * 0.02) ** 2;
    const r = radius, s = size;
    const dx = Math.max(r - x, 0, x - (s - r)), dy = Math.max(r - y, 0, y - (s - r));
    return dx * dx + dy * dy <= r * r;
  };
}

// icon: emerald gradient tile + white football with a dark pentagon and five spokes
function icon(size, circle, ss = 3) {
  const S = size * ss;
  const cv = canvas(S, S);
  const mask = roundRectMask(S, S * 0.22, circle);
  cv.fill((x, y) => {
    if (!mask(x, y)) return null;
    const t = y / S;
    const r = Math.round(6 + 12 * (1 - t)), g = Math.round(58 + 120 * (1 - t)), b = Math.round(40 + 50 * (1 - t));
    return [r, g, b, 1];
  });
  // glow
  cv.fill((x, y) => {
    if (!mask(x, y)) return null;
    const d = Math.hypot(x - S * 0.5, y - S * 0.42) / (S * 0.6);
    if (d > 1) return null;
    const a = (1 - d) ** 2 * 0.35;
    return [31, 224, 139, a];
  });
  const cx = S / 2, cy = S / 2, R = S * 0.29;
  cv.circle(cx, cy, R, [250, 252, 251, 1]);
  // pentagon
  const pent = [];
  for (let i = 0; i < 5; i++) {
    const a = -Math.PI / 2 + i * 2 * Math.PI / 5;
    pent.push([cx + Math.cos(a) * R * 0.46, cy + Math.sin(a) * R * 0.46]);
  }
  cv.poly(pent, [11, 38, 26, 1]);
  // spokes from the pentagon corners to the rim
  for (const [px, py] of pent) {
    const a = Math.atan2(py - cy, px - cx);
    const wdt = R * 0.10;
    const ox = -Math.sin(a) * wdt, oy = Math.cos(a) * wdt;
    cv.poly([[px + ox, py + oy], [px - ox, py - oy], [px + Math.cos(a) * R * 0.85 - ox * 0.4, py + Math.sin(a) * R * 0.85 - oy * 0.4], [px + Math.cos(a) * R * 0.85 + ox * 0.4, py + Math.sin(a) * R * 0.85 + oy * 0.4]], [11, 38, 26, 1]);
  }
  // thin gold ring
  cv.fill((x, y) => {
    const d = Math.hypot(x - cx, y - cy);
    return d < R + S * 0.012 && d > R - S * 0.002 && mask(x, y) ? [255, 197, 61, 0.9] : null;
  });
  // downsample
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let dy = 0; dy < ss; dy++) for (let dx = 0; dx < ss; dx++) {
      const i = ((y * ss + dy) * S + (x * ss + dx)) * 4;
      const al = cv.px[i + 3] / 255;
      r += cv.px[i] * al; g += cv.px[i + 1] * al; b += cv.px[i + 2] * al; a += al;
    }
    const n = ss * ss, o = (y * size + x) * 4;
    out[o] = a ? r / a : 0; out[o + 1] = a ? g / a : 0; out[o + 2] = a ? b / a : 0;
    out[o + 3] = Math.round(a / n * 255);
  }
  return png(size, size, out);
}

/* ---------- write assets ---------- */
const DENS = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
let written = 0;
for (const [d, k] of Object.entries(DENS)) {
  const dir = path.join(RES, 'mipmap-' + d);
  fs.mkdirSync(dir, { recursive: true });
  const size = Math.round(48 * k);
  fs.writeFileSync(path.join(dir, 'ic_launcher.png'), icon(size, false));
  fs.writeFileSync(path.join(dir, 'ic_launcher_round.png'), icon(size, true));
  const fg = path.join(dir, 'ic_launcher_foreground.png');
  if (fs.existsSync(fg)) fs.rmSync(fg);
  written += 2;
}
// adaptive icon XMLs point at the legacy PNGs so every launcher uses the new icon
for (const f of ['ic_launcher.xml', 'ic_launcher_round.xml']) {
  const p = path.join(RES, 'mipmap-anydpi-v26', f);
  if (fs.existsSync(p)) fs.rmSync(p);
}
// splash: solid brand colour, no stretched bitmap
for (const dir of fs.readdirSync(RES)) {
  const full = path.join(RES, dir);
  if (!fs.statSync(full).isDirectory() || !dir.startsWith('drawable')) continue;
  for (const f of fs.readdirSync(full)) {
    if (f === 'splash.png') { fs.rmSync(path.join(full, f)); written++; }
  }
}
fs.writeFileSync(path.join(RES, 'drawable/splash.xml'),
  '<?xml version="1.0" encoding="utf-8"?>\n<layer-list xmlns:android="http://schemas.android.com/apk/res/android">\n' +
  '  <item><shape android:shape="rectangle"><solid android:color="#050E0A"/></shape></item>\n</layer-list>\n');
console.log('icons written:', written);
