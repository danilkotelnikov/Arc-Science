#!/usr/bin/env node
/**
 * Clean-room Rust workspace build and release-artifact helper.
 *
 * Commands:
 *   node tools/rust-dist.mjs --check            run cargo test --locked for the workspace
 *   node tools/rust-dist.mjs --build            build arc-cli in debug mode (--locked)
 *   node tools/rust-dist.mjs --build-release    build arc-cli in release mode (--locked)
 *   node tools/rust-dist.mjs --release          build release, stage build/rust/, write manifest and SHA256SUMS.txt
 *   node tools/rust-dist.mjs --manifest-check   verify the staged release binary, manifest and checksum file
 *   node tools/rust-dist.mjs --list-targets     print the five-target distribution matrix
 *
 * Uses temp-file stdio redirection (never pipes) and windowsHide: true for Windows sandbox safety.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(repoRoot, 'native', 'Cargo.toml');
const targetDir = path.join(repoRoot, 'build', 'cargo-target');
const releaseDir = path.join(repoRoot, 'build', 'rust');
const binaryExt = process.platform === 'win32' ? '.exe' : '';
const binaryName = `arc${binaryExt}`;
export const WORKSPACE_BINARIES = Object.freeze([
  'arc',
  'arc-validators',
  'arc-runtime',
  'arc-ui',
  'arc-gateway-rs',
  'arc-kit-mcp',
  'archer',
  'donut-browser-daemon',
  'donutbrowser',
]);
export const KEEPER_ALIAS_SOURCE = 'arc-gateway-rs';
export const KEEPER_ALIAS_TARGET = 'arc-gateway';
export const STAGED_UPDATER_BINARIES = Object.freeze([
  'arc',
  'arc-validators',
  'arc-runtime',
  'arc-ui',
  'arc-gateway-rs',
  'arc-gateway',
  'arc-kit-mcp',
  'archer',
  'donut-browser-daemon',
  'donutbrowser',
]);

export function runToTempFile(cmd, args, cwd = repoRoot) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-rust-dist-'));
  const outPath = path.join(dir, 'stdout.txt');
  const errPath = path.join(dir, 'stderr.txt');
  const outFd = fs.openSync(outPath, 'w');
  const errFd = fs.openSync(errPath, 'w');
  try {
    const res = spawnSync(cmd, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
    });
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    const stdout = fs.readFileSync(outPath, 'utf8');
    const stderr = fs.readFileSync(errPath, 'utf8');
    return { status: res.status ?? 1, error: res.error || null, stdout, stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function arcBinaryPath(profile = 'debug') {
  return path.join(targetDir, profile, binaryName);
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function buildArcCli({ release = false } = {}) {
  const args = ['build', '--manifest-path', manifestPath, '--target-dir', targetDir, '-p', 'arc-cli', '--locked'];
  if (release) args.push('--release');
  return runToTempFile('cargo', args, repoRoot);
}

export function testWorkspace() {
  return runToTempFile('cargo', ['test', '--manifest-path', manifestPath, '--target-dir', targetDir, '--locked'], repoRoot);
}

export function buildWorkspaceRelease() {
  return runToTempFile(
    'cargo',
    ['build', '--manifest-path', manifestPath, '--target-dir', targetDir, '--workspace', '--release', '--locked'],
    repoRoot,
  );
}

export function stageRelease() {
  const built = buildWorkspaceRelease();
  if (built.status !== 0) return { ok: false, stage: 'build', ...built };
  fs.mkdirSync(releaseDir, { recursive: true });

  const binaries = [];
  const sumLines = [];
  for (const stem of WORKSPACE_BINARIES) {
    const file = `${stem}${binaryExt}`;
    const src = path.join(targetDir, 'release', file);
    if (!fs.existsSync(src)) {
      return { ok: false, stage: 'stage', reason: `missing compiled release binary: ${src}` };
    }
    const dest = path.join(releaseDir, file);
    fs.copyFileSync(src, dest);
    const sha = sha256File(dest);
    const bytes = fs.statSync(dest).size;
    binaries.push({ file, bytes, sha256: sha });
    sumLines.push(`${sha}  ${file}`);
  }

  // Stage keeper alias arc-gateway(.exe) copied from arc-gateway-rs(.exe) for 10-binary updater parity.
  const aliasSrc = path.join(releaseDir, `${KEEPER_ALIAS_SOURCE}${binaryExt}`);
  const aliasFile = `${KEEPER_ALIAS_TARGET}${binaryExt}`;
  const aliasDest = path.join(releaseDir, aliasFile);
  if (!fs.existsSync(aliasSrc)) {
    return { ok: false, stage: 'stage', reason: `missing keeper alias source binary: ${aliasSrc}` };
  }
  fs.copyFileSync(aliasSrc, aliasDest);
  const aliasSha = sha256File(aliasDest);
  const aliasBytes = fs.statSync(aliasDest).size;
  binaries.push({ file: aliasFile, bytes: aliasBytes, sha256: aliasSha, aliasOf: `${KEEPER_ALIAS_SOURCE}${binaryExt}` });
  sumLines.push(`${aliasSha}  ${aliasFile}`);

  const dest = path.join(releaseDir, binaryName);
  const arcEntry = binaries.find((b) => b.file === binaryName);
  const sha = arcEntry.sha256;
  const versionRun = runToTempFile(dest, ['version'], repoRoot);
  if (versionRun.status !== 0) return { ok: false, stage: 'version', ...versionRun };
  const version = JSON.parse(versionRun.stdout.trim());
  const targetsRun = runToTempFile(dest, ['targets'], repoRoot);
  if (targetsRun.status !== 0) return { ok: false, stage: 'targets', ...targetsRun };
  const targets = JSON.parse(targetsRun.stdout.trim());
  const selftest = runToTempFile(dest, ['selftest'], repoRoot);
  if (selftest.status !== 0) return { ok: false, stage: 'selftest', ...selftest };
  const manifest = {
    schema: 'arc.release.manifest/1',
    name: 'arc',
    version: version.version,
    crate: 'arc-cli',
    profile: 'release',
    locked: true,
    host: { os: version.host_os, arch: version.host_arch },
    binary: { file: binaryName, bytes: fs.statSync(dest).size, sha256: sha },
    workspaceBinaries: WORKSPACE_BINARIES.length,
    stagedUpdaterBinaries: binaries.length,
    binaries,
    dsh_dependency: version.dsh_dependency,
    targets,
  };
  fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), `${sumLines.join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(releaseDir, 'RELEASE-MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { ok: true, releaseDir, ...manifest };
}

export function checkReleaseManifest() {
  const manifestFile = path.join(releaseDir, 'RELEASE-MANIFEST.json');
  const sumsFile = path.join(releaseDir, 'SHA256SUMS.txt');
  if (!fs.existsSync(manifestFile)) return { ok: false, reason: 'RELEASE-MANIFEST.json is missing' };
  if (!fs.existsSync(sumsFile)) return { ok: false, reason: 'SHA256SUMS.txt is missing' };
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const bin = path.join(releaseDir, manifest.binary?.file || binaryName);
  if (!fs.existsSync(bin)) return { ok: false, reason: 'release binary is missing' };
  const actualBytes = fs.statSync(bin).size;
  if (actualBytes !== manifest.binary?.bytes) return { ok: false, reason: 'manifest byte size differs from binary' };
  const actual = sha256File(bin);
  if (actual !== manifest.binary?.sha256) return { ok: false, reason: 'manifest digest differs from binary' };
  const sums = fs.readFileSync(sumsFile, 'utf8').trim().split(/\r?\n/);
  const expectedLine = `${actual}  ${path.basename(bin)}`;
  if (!sums.includes(expectedLine)) return { ok: false, reason: 'SHA256SUMS.txt does not match binary' };
  if (Array.isArray(manifest.binaries)) {
    for (const entry of manifest.binaries) {
      const entryPath = path.join(releaseDir, entry.file);
      if (!fs.existsSync(entryPath)) return { ok: false, reason: `missing staged workspace binary: ${entry.file}` };
      const entryBytes = fs.statSync(entryPath).size;
      if (entryBytes !== entry.bytes) return { ok: false, reason: `byte size mismatch for ${entry.file}` };
      const entrySha = sha256File(entryPath);
      if (entrySha !== entry.sha256) return { ok: false, reason: `sha256 mismatch for ${entry.file}` };
      if (!sums.includes(`${entrySha}  ${entry.file}`)) return { ok: false, reason: `SHA256SUMS.txt missing or mismatched for ${entry.file}` };
    }
  }
  const ver = runToTempFile(bin, ['version'], repoRoot);
  if (ver.status !== 0) return { ok: false, reason: 'staged binary version command failed', ...ver };
  const version = JSON.parse(ver.stdout.trim());
  if (version.version !== manifest.version) return { ok: false, reason: 'manifest version differs from binary' };
  if (version.dsh_dependency !== false) return { ok: false, reason: 'binary reports a DSH dependency' };
  const self = runToTempFile(bin, ['selftest'], repoRoot);
  if (self.status !== 0) return { ok: false, reason: 'staged binary selftest failed', ...self };
  return { ok: true, version: manifest.version, sha256: actual, bytes: actualBytes, binary: bin };
}

function emitResult(res) {
  if (res.error) process.stderr.write(`${res.error.message || res.error}\n`);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.stdout) process.stdout.write(res.stdout);
  return process.exit(typeof res.status === 'number' ? res.status : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flag = process.argv[2] || '--check';
  if (flag === '--build' || flag === '--build-release') {
    emitResult(buildArcCli({ release: flag === '--build-release' }));
  } else if (flag === '--release') {
    const res = stageRelease();
    if (!res.ok) {
      process.stderr.write(`${JSON.stringify({ ...res, ok: false, stage: res.stage || 'release' }, null, 2)}\n`);
      process.exit(1);
    }
    console.log(JSON.stringify(res, null, 2));
  } else if (flag === '--manifest-check') {
    const res = checkReleaseManifest();
    if (res.ok) console.log(JSON.stringify(res, null, 2));
    else process.stderr.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exit(res.ok ? 0 : 1);
  } else if (flag === '--list-targets') {
    const built = buildArcCli({ release: false });
    if (built.status !== 0) emitResult(built);
    emitResult(runToTempFile(arcBinaryPath('debug'), ['targets'], repoRoot));
  } else if (flag === '--check' || flag === '--test') {
    emitResult(testWorkspace());
  } else {
    process.stderr.write(`Unknown flag: ${flag}\n`);
    process.exit(2);
  }
}
