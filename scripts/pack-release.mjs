#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const EXT_ROOT = path.join(REPO_ROOT, 'chrome-extension');
const CORE_ROOT = path.join(REPO_ROOT, 'shared', 'usst-live-core');
const DIST_DIR = path.join(REPO_ROOT, 'dist');

const isLite = process.argv.includes('--lite');

const EXCLUDED_TOP_LEVEL = new Set([
  'node_modules',
  'scripts',
  'package.json',
  'package-lock.json',
  'README.md',
]);
const EXCLUDED_BASENAMES = new Set(['node_modules', '.DS_Store', 'Thumbs.db']);

function isExcludedInLite(relPath) {
  if (!isLite) return false;
  if (relPath === 'vendor/asr-runtime/transformers.web.js') return true;
  if (relPath.startsWith('vendor/asr-runtime/ort-wasm')) return true;
  return (
    relPath === 'vendor/sherpa-runtime/sherpa-onnx-asr.js' ||
    relPath === 'vendor/sherpa-runtime/sherpa-onnx-wasm-main-asr.js' ||
    relPath === 'vendor/sherpa-runtime/sherpa-onnx-wasm-main-asr.wasm'
  );
}

function copyReleaseTree(srcDir, destDir, relBase = '') {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (EXCLUDED_BASENAMES.has(entry.name)) continue;
    if (!relBase && EXCLUDED_TOP_LEVEL.has(entry.name)) continue;

    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const nextRel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (isExcludedInLite(nextRel)) continue;

    if (entry.isDirectory()) {
      copyReleaseTree(srcPath, destPath, nextRel);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

const manifestPath = path.join(EXT_ROOT, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const version = manifest.version || '0.1.0';

console.log('1/3 Syncing shared core -> chrome-extension/vendor/usst-live-core...');
execFileSync(
  process.execPath,
  [path.join(CORE_ROOT, 'scripts', 'sync-targets.mjs'), '--chrome'],
  { cwd: REPO_ROOT, stdio: 'inherit' },
);

console.log('2/3 Validating extension & offline WASM runtimes...');
try {
  execFileSync(
    process.execPath,
    [path.join(EXT_ROOT, 'scripts', 'validate-extension.mjs')],
    { cwd: REPO_ROOT, stdio: 'inherit' },
  );
} catch (err) {
  console.error('\nValidation failed. If this is a fresh clone, run `npm run setup` first to download local WASM runtimes.');
  process.exit(err.status || 1);
}

const stageRoot = path.join(DIST_DIR, 'stage');
const stageFolderName = isLite ? 'usst-live-assistant-lite' : 'usst-live-assistant';
const stageFolder = path.join(stageRoot, stageFolderName);
const zipName = isLite
  ? `usst-live-assistant-v${version}-lite.zip`
  : `usst-live-assistant-v${version}.zip`;
const zipPath = path.join(DIST_DIR, zipName);

console.log(`3/3 Packaging ${path.relative(REPO_ROOT, zipPath)}...`);
fs.rmSync(stageRoot, { recursive: true, force: true });
fs.rmSync(zipPath, { force: true });
fs.mkdirSync(DIST_DIR, { recursive: true });

copyReleaseTree(EXT_ROOT, stageFolder);

try {
  if (process.platform === 'win32') {
    const cmd = `Compress-Archive -LiteralPath ${psSingleQuote(stageFolder)} -DestinationPath ${psSingleQuote(zipPath)} -Force`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
  } else {
    execFileSync('zip', ['-r', zipPath, stageFolderName], {
      cwd: stageRoot,
      stdio: 'inherit',
    });
  }
} finally {
  fs.rmSync(stageRoot, { recursive: true, force: true });
}

if (!fs.existsSync(zipPath)) {
  console.error(`Failed to generate release archive at ${zipPath}`);
  process.exit(1);
}

const rawBytes = fs.statSync(zipPath).size;
const sizeLabel = rawBytes >= 1024 * 1024
  ? `${(rawBytes / (1024 * 1024)).toFixed(2)} MB`
  : `${(rawBytes / 1024).toFixed(1)} KB`;
console.log(`Release archive ready: ${path.relative(REPO_ROOT, zipPath)} (${sizeLabel})`);
