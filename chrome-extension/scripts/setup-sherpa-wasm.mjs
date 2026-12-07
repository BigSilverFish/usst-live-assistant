#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT_ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(EXT_ROOT, 'vendor', 'sherpa-runtime');

const MIRROR_BASES = [
  'https://hf-mirror.com/spaces/echoyzd/web-assembly-asr-sherpa-onnx-zh-en/resolve/main/',
  'https://huggingface.co/spaces/echoyzd/web-assembly-asr-sherpa-onnx-zh-en/resolve/main/',
];

const FILES = [
  'sherpa-onnx-asr.js',
  'sherpa-onnx-wasm-main-asr.js',
  'sherpa-onnx-wasm-main-asr.wasm',
];

async function fetchWithFallback(filename) {
  let lastErr = null;
  for (const base of MIRROR_BASES) {
    const url = `${base}${filename}`;
    try {
      const resp = await fetch(url);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} for ${url}`);
      }
      return Buffer.from(await resp.arrayBuffer());
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Failed to fetch ${filename}`);
}

function stripDataPreloadBlock(jsText) {
  const startMarker = 'if(!Module.expectedDataFileDownloads)';
  const startIdx = jsText.indexOf(startMarker);
  if (startIdx === -1) {
    throw new Error('Could not locate Emscripten .data preload block start in sherpa-onnx-wasm-main-asr.js');
  }
  const endMarker = '})();';
  const endIdx = jsText.indexOf(endMarker, startIdx);
  if (endIdx === -1) {
    throw new Error('Could not locate Emscripten .data preload block end in sherpa-onnx-wasm-main-asr.js');
  }
  const stripped = jsText.slice(0, startIdx) + jsText.slice(endIdx + endMarker.length);
  if (stripped.includes('.data')) {
    throw new Error('Residual .data reference found after stripping Emscripten preload block');
  }
  return stripped;
}

function verifyJsSafetyAndExports(name, text) {
  if (/\beval\s*\(/.test(text) || /new\s+Function\s*\(/.test(text)) {
    throw new Error(`CSP-unsafe eval/Function found in ${name}`);
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const summary = [];
  for (const file of FILES) {
    console.log(`Downloading ${file}...`);
    const buf = await fetchWithFallback(file);

    if (file === 'sherpa-onnx-wasm-main-asr.js') {
      const rawText = buf.toString('utf8');
      const stripped = stripDataPreloadBlock(rawText);
      verifyJsSafetyAndExports(file, stripped);
      const requiredSymbols = [
        'SherpaOnnxCreateOnlineRecognizer',
        'SherpaOnnxOnlineStreamAcceptWaveform',
        'SherpaOnnxDecodeOnlineStream',
        'SherpaOnnxOnlineStreamIsEndpoint',
        'FS_createDataFile',
      ];
      for (const sym of requiredSymbols) {
        if (!stripped.includes(sym)) {
          throw new Error(`Missing required Sherpa symbol ${sym} in ${file}`);
        }
      }
      fs.writeFileSync(path.join(OUT_DIR, file), stripped, 'utf8');
      summary.push({ file, bytes: Buffer.byteLength(stripped, 'utf8') });
    } else if (file.endsWith('.js')) {
      const text = buf.toString('utf8');
      verifyJsSafetyAndExports(file, text);
      if (!text.includes('OnlineRecognizer') || !text.includes('createOnlineRecognizer')) {
        throw new Error(`Missing OnlineRecognizer wrapper in ${file}`);
      }
      fs.writeFileSync(path.join(OUT_DIR, file), text, 'utf8');
      summary.push({ file, bytes: Buffer.byteLength(text, 'utf8') });
    } else {
      const magic = buf.subarray(0, 4).toString('hex');
      if (magic !== '0061736d' || buf.byteLength < 1_000_000) {
        throw new Error(`Invalid WASM binary for ${file}: magic=${magic}, size=${buf.byteLength}`);
      }
      fs.writeFileSync(path.join(OUT_DIR, file), buf);
      summary.push({ file, bytes: buf.byteLength });
    }
  }

  console.log(`Sherpa-ONNX streaming WASM runtime ready in ${path.relative(EXT_ROOT, OUT_DIR)}:`);
  for (const item of summary) {
    console.log(`  - ${item.file} (${(item.bytes / (1024 * 1024)).toFixed(2)} MB)`);
  }
}

main().catch((err) => {
  console.error('setup-sherpa-wasm failed:', err);
  process.exit(1);
});
