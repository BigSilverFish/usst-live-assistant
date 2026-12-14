#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CORE_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CORE_ROOT, '../..');

const args = new Set(process.argv.slice(2));
const syncAll = args.has('--all');
const syncChrome = syncAll || args.has('--chrome') || args.size === 0;
const syncAndroid = syncAll || args.has('--android');
const generateIcons = args.has('--icons');

function copyDirRecursive(src, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// Pure Node RGBA PNG generator (CRC32 + zlib.deflateSync)
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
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

function encodeRgbaPng(width, height, rgbaPixels) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    rgbaPixels.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderExtensionIconRgba(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const radius = size * 0.24;
  const cx = size / 2;
  const cy = size / 2;

  function insideRoundedRect(x, y) {
    const pad = Math.max(0.5, size * 0.04);
    const minX = pad;
    const minY = pad;
    const maxX = size - pad;
    const maxY = size - pad;
    if (x < minX || x > maxX || y < minY || y > maxY) return false;
    const ix = Math.max(minX + radius, Math.min(maxX - radius, x));
    const iy = Math.max(minY + radius, Math.min(maxY - radius, y));
    const dx = x - ix;
    const dy = y - iy;
    return dx * dx + dy * dy <= radius * radius;
  }

  function insidePlayTriangle(nx, ny) {
    // Normalized centered slightly left
    const left = -0.22;
    const right = 0.28;
    if (nx < left || nx > right) return false;
    const t = (nx - left) / (right - left);
    const halfH = 0.28 * (1 - t);
    return Math.abs(ny + 0.04) <= halfH;
  }

  function insideCaptionBars(nx, ny) {
    return (
      ny >= 0.25 &&
      ny <= 0.34 &&
      ((nx >= -0.26 && nx <= -0.02) || (nx >= 0.04 && nx <= 0.26))
    );
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      if (!insideRoundedRect(x + 0.5, y + 0.5)) {
        pixels[idx] = 0;
        pixels[idx + 1] = 0;
        pixels[idx + 2] = 0;
        pixels[idx + 3] = 0;
        continue;
      }

      const grad = (x + y) / (2 * size);
      // Deep academic blue -> vibrant cyan-blue
      let r = Math.round(29 + grad * 18);
      let g = Math.round(78 + grad * 76);
      let b = Math.round(216 + grad * 32);

      const nx = (x + 0.5 - cx) / size;
      const ny = (y + 0.5 - cy) / size;

      if (insidePlayTriangle(nx, ny) || insideCaptionBars(nx, ny)) {
        r = 255;
        g = 255;
        b = 255;
      }

      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
      pixels[idx + 3] = 255;
    }
  }
  return pixels;
}

if (syncChrome) {
  const srcDir = path.join(CORE_ROOT, 'src');
  const destDir = path.join(REPO_ROOT, 'chrome-extension', 'vendor', 'usst-live-core');
  copyDirRecursive(srcDir, destDir);
  console.log(`Synced shared core -> ${path.relative(REPO_ROOT, destDir)}`);
}

if (syncAndroid) {
  const androidDir = path.join(REPO_ROOT, 'live-media', 'src', 'main', 'assets', 'live_core');
  fs.mkdirSync(androidDir, { recursive: true });
  fs.copyFileSync(
    path.join(CORE_ROOT, 'src', 'inject', 'main-world-sniffer.js'),
    path.join(androidDir, 'main-world-sniffer.js'),
  );
  fs.copyFileSync(
    path.join(CORE_ROOT, 'src', 'ui', 'subtitle-overlay.js'),
    path.join(androidDir, 'subtitle-overlay.js'),
  );
  fs.copyFileSync(
    path.join(CORE_ROOT, 'src', 'ui', 'watermark-remover.js'),
    path.join(androidDir, 'watermark-remover.js'),
  );
  console.log(`Synced Android WebView scripts -> ${path.relative(REPO_ROOT, androidDir)}`);
}

if (generateIcons) {
  const iconsDir = path.join(REPO_ROOT, 'chrome-extension', 'icons');
  fs.mkdirSync(iconsDir, { recursive: true });
  for (const size of [16, 48, 128]) {
    const rgba = renderExtensionIconRgba(size);
    const png = encodeRgbaPng(size, size, rgba);
    const outPath = path.join(iconsDir, `icon-${size}.png`);
    fs.writeFileSync(outPath, png);
    console.log(`Generated ${path.relative(REPO_ROOT, outPath)} (${size}x${size})`);
  }
}
