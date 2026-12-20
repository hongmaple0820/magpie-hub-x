// 零依赖生成 uni-app x TabBar 81x81 PNG 图标（5 Tab × 普通/高亮）与 192x192 App Logo
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STATIC_DIR = join(ROOT, "apps", "mobile-uniappx", "static");
const TABBAR_DIR = join(STATIC_DIR, "tabbar");
mkdirSync(TABBAR_DIR, { recursive: true });

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function encodePng(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(raw)),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeCanvas(size, hex) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const buf = Buffer.alloc(size * size * 4);
  const plot = (x, y, a = 1) => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    if (xi < 0 || yi < 0 || xi >= size || yi >= size) return;
    const idx = (yi * size + xi) * 4;
    const alpha = Math.max(0, Math.min(255, Math.round(a * 255)));
    if (alpha > buf[idx + 3]) {
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = alpha;
    }
  };
  const rect = (x0, y0, w, h, rad = 4, stroke = 0) => {
    for (let y = Math.floor(y0); y <= Math.ceil(y0 + h); y++) {
      for (let x = Math.floor(x0); x <= Math.ceil(x0 + w); x++) {
        const dx = Math.max(x0 + rad - x, 0, x - (x0 + w - rad));
        const dy = Math.max(y0 + rad - y, 0, y - (y0 + h - rad));
        const d = Math.hypot(dx, dy) - rad;
        if (stroke > 0) {
          if (d <= 0 && d >= -stroke) plot(x, y, 1);
        } else if (d <= 0) {
          plot(x, y, 1);
        }
      }
    }
  };
  const circle = (cx, cy, rad, stroke = 0) => {
    for (let y = Math.floor(cy - rad - 1); y <= Math.ceil(cy + rad + 1); y++) {
      for (let x = Math.floor(cx - rad - 1); x <= Math.ceil(cx + rad + 1); x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (stroke > 0) {
          if (d <= rad && d >= rad - stroke) plot(x, y, 1);
        } else if (d <= rad) {
          plot(x, y, 1);
        }
      }
    }
  };
  return { buf, rect, circle };
}

const ICONS = {
  cockpit: (c) => {
    c.rect(14, 14, 23, 23, 6, 5);
    c.rect(44, 14, 23, 23, 6, 5);
    c.rect(14, 44, 23, 23, 6, 5);
    c.rect(44, 44, 23, 23, 6, 5);
  },
  collab: (c) => {
    c.circle(30, 30, 11, 5);
    c.circle(53, 33, 9, 5);
    c.rect(15, 48, 30, 18, 9, 5);
    c.rect(44, 50, 23, 15, 7, 5);
  },
  sessions: (c) => {
    c.rect(14, 17, 53, 9, 4);
    c.rect(14, 36, 40, 9, 4);
    c.rect(14, 55, 48, 9, 4);
  },
  compute: (c) => {
    c.rect(16, 46, 12, 21, 4);
    c.rect(34, 22, 12, 45, 4);
    c.rect(52, 33, 12, 34, 4);
  },
  profile: (c) => {
    c.circle(40, 28, 13, 5);
    c.rect(18, 48, 44, 20, 10, 5);
  },
};

for (const [name, draw] of Object.entries(ICONS)) {
  for (const [suffix, hex] of [["", "#6E7685"], ["-active", "#2BC4D8"]]) {
    const c = makeCanvas(81, hex);
    draw(c);
    writeFileSync(join(TABBAR_DIR, `${name}${suffix}.png`), encodePng(81, 81, c.buf));
  }
}

const logo = makeCanvas(192, "#2BC4D8");
logo.rect(16, 16, 160, 160, 38, 12);
logo.circle(96, 96, 42, 12);
logo.circle(96, 96, 16, 0);
writeFileSync(join(STATIC_DIR, "logo.png"), encodePng(192, 192, logo.buf));

console.log("[gen-mobile-icons] OK — generated 10 TabBar PNGs (81x81) + logo.png (192x192)");
