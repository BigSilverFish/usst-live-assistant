#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(EXT_ROOT, '..');

const failures = [];
function assert(cond, msg) {
  if (!cond) failures.push(msg);
}

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = '89504e470d0a1a0a';
  if (buf.subarray(0, 8).toString('hex') !== sig) {
    throw new Error(`${filePath} is not a valid PNG`);
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

// 1. Validate manifest.json
const manifestPath = path.join(EXT_ROOT, 'manifest.json');
assert(fs.existsSync(manifestPath), 'Missing manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

assert(manifest.manifest_version === 3, 'manifest_version must be 3');
assert(manifest.action && !manifest.action.default_popup, 'action must exist and must NOT define default_popup when using sidePanel');
assert(manifest.side_panel?.default_path, 'side_panel.default_path is required');
assert(manifest.background?.service_worker, 'background.service_worker is required');

// Check referenced files & icons
const referencedPaths = [
  manifest.side_panel?.default_path,
  manifest.background?.service_worker,
];

for (const [size, relPath] of Object.entries(manifest.icons || {})) {
  const abs = path.join(EXT_ROOT, relPath);
  assert(fs.existsSync(abs), `Missing icon ${relPath}`);
  if (fs.existsSync(abs)) {
    const dim = readPngDimensions(abs);
    const expected = Number(size);
    assert(dim.width === expected && dim.height === expected, `${relPath} dimensions ${dim.width}x${dim.height} !== ${expected}x${expected}`);
  }
}

for (const [size, relPath] of Object.entries(manifest.action?.default_icon || {})) {
  const abs = path.join(EXT_ROOT, relPath);
  assert(fs.existsSync(abs), `Missing action icon ${relPath}`);
  if (fs.existsSync(abs)) {
    const dim = readPngDimensions(abs);
    const expected = Number(size);
    assert(dim.width === expected && dim.height === expected, `${relPath} dimensions ${dim.width}x${dim.height} !== ${expected}x${expected}`);
  }
}

for (const cs of manifest.content_scripts || []) {
  for (const jsFile of cs.js || []) {
    referencedPaths.push(jsFile);
  }
}

for (const rel of referencedPaths) {
  if (!rel) continue;
  assert(!rel.includes('..'), `Relative parent path '..' forbidden in manifest: ${rel}`);
  assert(fs.existsSync(path.join(EXT_ROOT, rel)), `Referenced file missing: ${rel}`);
}

// 2. Check HTML files for inline <script> or inline event handlers
function collectFiles(dir, exts) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, exts));
    } else if (exts.some((e) => entry.name.endsWith(e))) {
      out.push(full);
    }
  }
  return out;
}

// Verify offline WASM & Sherpa-ONNX streaming runtime artifacts
const asrRuntimeDir = path.join(EXT_ROOT, 'vendor', 'asr-runtime');
const loaderPath = path.join(asrRuntimeDir, 'loader.js');
const bundlePath = path.join(asrRuntimeDir, 'transformers.web.js');
assert(fs.existsSync(loaderPath), 'Missing vendor/asr-runtime/loader.js');
assert(fs.existsSync(bundlePath), 'Missing vendor/asr-runtime/transformers.web.js (run setup-offline-asr.mjs)');
const hasRuntimeWasm = fs.existsSync(asrRuntimeDir) && fs.readdirSync(asrRuntimeDir).some((n) => n.startsWith('ort-wasm') && n.endsWith('.wasm'));
assert(hasRuntimeWasm, 'Missing ort-wasm*.wasm in vendor/asr-runtime/ (run setup-offline-asr.mjs)');

const sherpaDir = path.join(EXT_ROOT, 'vendor', 'sherpa-runtime');
const sherpaLoaderPath = path.join(sherpaDir, 'sherpa-loader.js');
const sherpaAsrJsPath = path.join(sherpaDir, 'sherpa-onnx-asr.js');
const sherpaWasmJsPath = path.join(sherpaDir, 'sherpa-onnx-wasm-main-asr.js');
const sherpaWasmBinPath = path.join(sherpaDir, 'sherpa-onnx-wasm-main-asr.wasm');
assert(fs.existsSync(sherpaLoaderPath), 'Missing vendor/sherpa-runtime/sherpa-loader.js');
assert(fs.existsSync(sherpaAsrJsPath), 'Missing vendor/sherpa-runtime/sherpa-onnx-asr.js (run setup-sherpa-wasm.mjs)');
assert(fs.existsSync(sherpaWasmJsPath), 'Missing vendor/sherpa-runtime/sherpa-onnx-wasm-main-asr.js (run setup-sherpa-wasm.mjs)');
assert(fs.existsSync(sherpaWasmBinPath), 'Missing vendor/sherpa-runtime/sherpa-onnx-wasm-main-asr.wasm (run setup-sherpa-wasm.mjs)');
if (fs.existsSync(sherpaWasmBinPath)) {
  const buf = fs.readFileSync(sherpaWasmBinPath);
  assert(buf.subarray(0, 4).toString('hex') === '0061736d' && buf.byteLength > 1_000_000, 'sherpa-onnx-wasm-main-asr.wasm is invalid or truncated');
}
for (const file of [sherpaAsrJsPath, sherpaWasmJsPath]) {
  if (fs.existsSync(file)) {
    const src = fs.readFileSync(file, 'utf8');
    assert(!/\beval\s*\(/.test(src) && !/new\s+Function\s*\(/.test(src), `CSP-unsafe eval/Function in ${path.relative(EXT_ROOT, file)}`);
    assert(!src.includes('.data'), `Unexpected Emscripten .data preload reference in ${path.relative(EXT_ROOT, file)}`);
  }
}

const bareImportRegex = /\bimport\s*(?:[\w*{},\s]+\s*from\s*)?["'](?![./])[^"']+["']/;
for (const file of [bundlePath, loaderPath, sherpaLoaderPath]) {
  if (fs.existsSync(file)) {
    const src = fs.readFileSync(file, 'utf8');
    const bare = src.match(bareImportRegex);
    assert(!bare, `Bare ES module specifier forbidden in browser runtime (${path.relative(EXT_ROOT, file)}): ${bare?.[0]}`);
  }
}

for (const htmlFile of collectFiles(EXT_ROOT, ['.html'])) {
  const html = fs.readFileSync(htmlFile, 'utf8');
  assert(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `Inline <script> forbidden in MV3: ${path.relative(EXT_ROOT, htmlFile)}`);
  assert(!/\son[a-z]+\s*=/i.test(html), `Inline event handler forbidden in MV3: ${path.relative(EXT_ROOT, htmlFile)}`);
}

// 3. Syntax-check first-party JS/MJS files in shared/usst-live-core and chrome-extension
const jsFiles = [
  ...collectFiles(path.join(REPO_ROOT, 'shared', 'usst-live-core'), ['.js', '.mjs']),
  ...collectFiles(EXT_ROOT, ['.js', '.mjs']).filter((f) => {
    const rel = path.relative(EXT_ROOT, f).replace(/\\/g, '/');
    if (rel.startsWith('vendor/asr-runtime/') && !rel.endsWith('/loader.js')) return false;
    if (rel.startsWith('vendor/sherpa-runtime/') && !rel.endsWith('/sherpa-loader.js')) return false;
    return true;
  }),
];

for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failures.push(`Syntax error in ${path.relative(REPO_ROOT, file)}: ${err.stderr?.toString() || err.message}`);
  }
}

if (failures.length > 0) {
  console.error('Extension validation FAILED:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`Extension validation PASSED (${jsFiles.length} JS/MJS files checked, manifest/icons/CSP OK).`);
