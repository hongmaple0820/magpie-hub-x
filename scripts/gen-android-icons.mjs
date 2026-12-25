// 零依赖从 apps/mobile-uniappx/static/logo.png 生成 Android 打包所需各尺寸图标并同步写入 manifest.json
// 支持任意非隔行 8-bit PNG（RGB / RGBA / Grayscale / Indexed），透明背景自动合成黑曜石底色 (#0D0F12) 以适配 Android 桌面与自适应图标裁切。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MOBILE_DIR = join(ROOT, "apps", "mobile-uniappx");
const SOURCE_LOGO = join(MOBILE_DIR, "static", "logo.png");
const OUT_DIR = join(MOBILE_DIR, "static", "icons", "android");
const MANIFEST_PATH = join(MOBILE_DIR, "manifest.json");

const BG_RGB = [0x0d, 0x0f, 0x12]; // #0D0F12，与 App.uvue / pages.json 深色背景对齐

const ANDROID_ICON_SPECS = [
  { key: "hdpi", size: 72, relPath: "static/icons/android/72x72.png" },
  { key: "xhdpi", size: 96, relPath: "static/icons/android/96x96.png" },
  { key: "xxhdpi", size: 144, relPath: "static/icons/android/144x144.png" },
  { key: "xxxhdpi", size: 192, relPath: "static/icons/android/192x192.png" },
];

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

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

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("Invalid PNG signature");
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idats = [];

  let offset = 8;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  if (width <= 0 || height <= 0) throw new Error("Missing IHDR in PNG");
  if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth: ${bitDepth} (expected 8)`);
  if (interlace !== 0) throw new Error("Interlaced PNG is not supported");

  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = channelsByType[colorType];
  if (!bpp) throw new Error(`Unsupported PNG color type: ${colorType}`);

  const raw = inflateSync(Buffer.concat(idats));
  const stride = width * bpp;
  const recon = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const dstStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + 1 + x];
      const a = x >= bpp ? recon[dstStart + x - bpp] : 0;
      const b = y > 0 ? recon[dstStart - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[dstStart - stride + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error(`Unknown PNG filter: ${filter}`);
      recon[dstStart + x] = out;
    }
  }

  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    if (colorType === 6) {
      const s = i * 4;
      rgba[o] = recon[s];
      rgba[o + 1] = recon[s + 1];
      rgba[o + 2] = recon[s + 2];
      rgba[o + 3] = recon[s + 3];
    } else if (colorType === 2) {
      const s = i * 3;
      rgba[o] = recon[s];
      rgba[o + 1] = recon[s + 1];
      rgba[o + 2] = recon[s + 2];
      rgba[o + 3] = 255;
    } else if (colorType === 3) {
      const idx = recon[i];
      rgba[o] = palette ? palette[idx * 3] : 0;
      rgba[o + 1] = palette ? palette[idx * 3 + 1] : 0;
      rgba[o + 2] = palette ? palette[idx * 3 + 2] : 0;
      rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
    } else if (colorType === 4) {
      const s = i * 2;
      rgba[o] = recon[s];
      rgba[o + 1] = recon[s];
      rgba[o + 2] = recon[s];
      rgba[o + 3] = recon[s + 1];
    } else {
      const v = recon[i];
      rgba[o] = v;
      rgba[o + 1] = v;
      rgba[o + 2] = v;
      rgba[o + 3] = 255;
    }
  }
  return { width, height, rgba };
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
    PNG_SIG,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(raw, { level: 9 })),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function compositeOverBackground(rgba, bgRgb) {
  const out = Buffer.alloc(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3] / 255;
    const inv = 1 - a;
    out[i] = Math.round(rgba[i] * a + bgRgb[0] * inv);
    out[i + 1] = Math.round(rgba[i + 1] * a + bgRgb[1] * inv);
    out[i + 2] = Math.round(rgba[i + 2] * a + bgRgb[2] * inv);
    out[i + 3] = 255;
  }
  return out;
}

function resizeRgba(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return Buffer.from(src);
  const dst = Buffer.alloc(dstW * dstH * 4);

  // Downscaling: area-averaging box filter for sharp anti-aliased icons
  if (dstW <= srcW && dstH <= srcH) {
    const scaleX = srcW / dstW;
    const scaleY = srcH / dstH;
    for (let dy = 0; dy < dstH; dy++) {
      const y0 = dy * scaleY;
      const y1 = (dy + 1) * scaleY;
      const syStart = Math.floor(y0);
      const syEnd = Math.min(srcH - 1, Math.ceil(y1) - 1);
      for (let dx = 0; dx < dstW; dx++) {
        const x0 = dx * scaleX;
        const x1 = (dx + 1) * scaleX;
        const sxStart = Math.floor(x0);
        const sxEnd = Math.min(srcW - 1, Math.ceil(x1) - 1);

        let r = 0, g = 0, b = 0, a = 0, wSum = 0;
        for (let sy = syStart; sy <= syEnd; sy++) {
          const wy = Math.min(sy + 1, y1) - Math.max(sy, y0);
          if (wy <= 0) continue;
          for (let sx = sxStart; sx <= sxEnd; sx++) {
            const wx = Math.min(sx + 1, x1) - Math.max(sx, x0);
            if (wx <= 0) continue;
            const w = wx * wy;
            const si = (sy * srcW + sx) * 4;
            const sa = src[si + 3] / 255;
            r += src[si] * sa * w;
            g += src[si + 1] * sa * w;
            b += src[si + 2] * sa * w;
            a += sa * w;
            wSum += w;
          }
        }
        const di = (dy * dstW + dx) * 4;
        const outA = wSum > 0 ? a / wSum : 0;
        if (a > 1e-6) {
          dst[di] = Math.max(0, Math.min(255, Math.round(r / a)));
          dst[di + 1] = Math.max(0, Math.min(255, Math.round(g / a)));
          dst[di + 2] = Math.max(0, Math.min(255, Math.round(b / a)));
        }
        dst[di + 3] = Math.max(0, Math.min(255, Math.round(outA * 255)));
      }
    }
    return dst;
  }

  // Upscaling: bilinear interpolation
  for (let dy = 0; dy < dstH; dy++) {
    const sy = ((dy + 0.5) * srcH) / dstH - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let dx = 0; dx < dstW; dx++) {
      const sx = ((dx + 0.5) * srcW) / dstW - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;
      const di = (dy * dstW + dx) * 4;

      for (let c = 0; c < 4; c++) {
        const top = src[i00 + c] * (1 - fx) + src[i10 + c] * fx;
        const bot = src[i01 + c] * (1 - fx) + src[i11 + c] * fx;
        dst[di + c] = Math.max(0, Math.min(255, Math.round(top * (1 - fy) + bot * fy)));
      }
    }
  }
  return dst;
}

if (!existsSync(SOURCE_LOGO)) {
  throw new Error(`Source logo not found: ${SOURCE_LOGO}`);
}

const decoded = decodePng(readFileSync(SOURCE_LOGO));
const opaqueSrc = compositeOverBackground(decoded.rgba, BG_RGB);

mkdirSync(OUT_DIR, { recursive: true });
const androidIconsMap = {};
const generated = [];

for (const spec of ANDROID_ICON_SPECS) {
  const resized = resizeRgba(opaqueSrc, decoded.width, decoded.height, spec.size, spec.size);
  const pngBuf = encodePng(spec.size, spec.size, resized);
  const outPath = join(MOBILE_DIR, spec.relPath);
  writeFileSync(outPath, pngBuf);
  androidIconsMap[spec.key] = spec.relPath;
  generated.push({ ...spec, bytes: pngBuf.length });
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
manifest.app = manifest.app || {};
manifest.app.distribute = manifest.app.distribute || {};
manifest.app.distribute.icons = manifest.app.distribute.icons || {};
manifest.app.distribute.icons.android = { ...androidIconsMap };

manifest["app-android"] = manifest["app-android"] || {};
manifest["app-android"].distribute = manifest["app-android"].distribute || {};
manifest["app-android"].distribute.icons = { ...androidIconsMap };

writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + "\n", "utf8");

console.log(
  `[gen-android-icons] OK — source static/logo.png (${decoded.width}x${decoded.height}) -> ` +
    generated.map((g) => `${g.key}=${g.size}x${g.size} (${g.bytes}B)`).join(", "),
);
