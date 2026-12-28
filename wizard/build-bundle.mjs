#!/usr/bin/env node
// Build a self-contained Arc Harness Wizard installation bundle.
// Usage: node wizard/build-bundle.mjs
// Output: build/Arc-Harness-Wizard-<version>.zip and build/Arc-Harness-Wizard-<version>/SHA256SUMS.txt

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wizardDir = path.dirname(fileURLToPath(import.meta.url));
const version = '1.0.0';
const bundleName = `Arc-Harness-Wizard-${version}`;
const buildRoot = path.join(root, 'build');
const stageDir = path.join(buildRoot, bundleName);
const zipPath = path.join(buildRoot, `${bundleName}.zip`);

function copyRecursive(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (entry === 'tests' || entry === '.git') continue;
      copyRecursive(path.join(src, entry), path.join(dst, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

fs.rmSync(stageDir, { recursive: true, force: true });
fs.rmSync(zipPath, { force: true });
fs.mkdirSync(buildRoot, { recursive: true });
for (const name of ['server.mjs', 'telegram.mjs', 'start.ps1', 'start.sh', 'start.cmd', 'README.md', 'public', 'vendor']) {
  const src = path.join(wizardDir, name);
  if (fs.existsSync(src)) copyRecursive(src, path.join(stageDir, name));
}

const files = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else files.push(path.relative(stageDir, full).split(path.sep).join('/'));
  }
})(stageDir);
files.sort();
const lines = files.map((rel) => `${sha256(path.join(stageDir, rel))}  ${rel}`);
fs.writeFileSync(path.join(stageDir, 'SHA256SUMS.txt'), lines.join('\n') + '\n', 'utf8');

fs.chmodSync(path.join(stageDir, 'start.sh'), 0o755);
const tar = spawnSync('tar.exe', ['-a', '-c', '-f', zipPath, '-C', buildRoot, bundleName], { encoding: 'utf8', windowsHide: true });
if (tar.status !== 0) {
  const zip = spawnSync('zip', ['-qr', zipPath, bundleName], { cwd: buildRoot, encoding: 'utf8', windowsHide: true });
  if (zip.status !== 0) {
    console.error('zip failed:', tar.stderr || tar.error || zip.stderr || zip.error);
    process.exit(1);
  }
}
console.log(JSON.stringify({ ok: true, zip: zipPath, dir: stageDir, files: files.length, bytes: fs.statSync(zipPath).size, sha256: sha256(zipPath) }, null, 2));
