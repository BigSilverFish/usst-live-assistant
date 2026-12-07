#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT_ROOT = path.resolve(__dirname, '..');
const NODE_MODULES = path.join(EXT_ROOT, 'node_modules');
const OUT_DIR = path.join(EXT_ROOT, 'vendor', 'asr-runtime');

const transformersDist = path.join(NODE_MODULES, '@huggingface', 'transformers', 'dist');
const ortDist = path.join(NODE_MODULES, 'onnxruntime-web', 'dist');

if (!fs.existsSync(transformersDist)) {
  console.error('Missing node_modules/@huggingface/transformers/dist. Run `npm install --ignore-scripts` inside chrome-extension/ first.');
  process.exit(1);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

// 1. Copy standalone browser bundle (with onnxruntime-web inlined, no bare imports) as transformers.web.js
const bundleCandidates = ['transformers.min.js', 'transformers.js'];
const chosenBundle = bundleCandidates.find((name) => fs.existsSync(path.join(transformersDist, name)));
if (!chosenBundle) {
  console.error(`No standalone transformers*.js found in ${transformersDist}. Contents:`, fs.readdirSync(transformersDist));
  process.exit(1);
}

const outBundlePath = path.join(OUT_DIR, 'transformers.web.js');
fs.copyFileSync(
  path.join(transformersDist, chosenBundle),
  outBundlePath,
);

const bareImportRegex = /\bimport\s*(?:[\w*{},\s]+\s*from\s*)?["'](?![./])[^"']+["']/;
const bundleSource = fs.readFileSync(outBundlePath, 'utf8');
const bareMatch = bundleSource.match(bareImportRegex);
if (bareMatch) {
  console.error(`Bare module specifier detected in ${chosenBundle}: ${bareMatch[0]}`);
  process.exit(1);
}

const copied = [
  {
    name: 'transformers.web.js',
    bytes: fs.statSync(path.join(OUT_DIR, 'transformers.web.js')).size,
    from: chosenBundle,
  },
];

// 2. Copy onnxruntime-web WASM & .mjs worker/glue files (deduplicated)
const seenNames = new Set(['transformers.web.js']);
for (const dir of [transformersDist, ortDist]) {
  if (!fs.existsSync(dir)) continue;
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.startsWith('ort-wasm')) continue;
    if (!entry.endsWith('.wasm') && !entry.endsWith('.mjs') && !entry.endsWith('.js')) continue;
    if (seenNames.has(entry)) continue;
    seenNames.add(entry);
    const srcPath = path.join(dir, entry);
    const destPath = path.join(OUT_DIR, entry);
    fs.copyFileSync(srcPath, destPath);
    copied.push({
      name: entry,
      bytes: fs.statSync(destPath).size,
      from: path.relative(EXT_ROOT, srcPath),
    });
  }
}

const hasWasm = copied.some((item) => item.name.endsWith('.wasm'));
if (!hasWasm) {
  console.error('No ort-wasm*.wasm files found in transformers/dist or onnxruntime-web/dist!');
  process.exit(1);
}

const totalBytes = copied.reduce((sum, item) => sum + item.bytes, 0);
console.log(`Offline ASR runtime prepared in ${path.relative(EXT_ROOT, OUT_DIR)}:`);
for (const item of copied) {
  console.log(`  - ${item.name} (${(item.bytes / (1024 * 1024)).toFixed(2)} MB) <- ${item.from}`);
}
console.log(`Total runtime size: ${(totalBytes / (1024 * 1024)).toFixed(2)} MB`);
