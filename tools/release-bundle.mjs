#!/usr/bin/env node
/**
 * Build the self-contained Arc Harness release bundle for GitHub Releases:
 *   build/release/Arc-Harness-Kit-<version>-win-x64.zip
 *   build/release/SHA256SUMS.txt
 *
 * Includes:
 * - VERSION, LICENSE, NOTICE.md, THIRD_PARTY_LICENSES/, CHANGELOG.md, README.md, install.cmd
 * - All 11 built-in Arc plugins (arc-a2api, arc-arxloit, arc-core, arc-hoh, arc-mermaid, arc-mode, arc-molecullage, arc-offsec, arc-redroom, arc-theme, arc-web-crawler)
 * - All pure-Rust workspace binaries (arc, arc-validators, arc-runtime, arc-ui, arc-gateway-rs + arc-gateway drop-in keeper alias, arc-kit-mcp, archer, donut-browser-daemon, donutbrowser)
 * - Build kit scripts (tools/, lib/, brand/, brandtext/, theme/, policies/, scripts/, installer/)
 * - Release manifest (RELEASE-MANIFEST.json) with Arc Harness version, git commit, binary digests and a `files` map
 *   (SHA-256 of every file under plugins/ and bin/); the installed app's updater checks each file against it
 *
 * Usage:
 *   node tools/release-bundle.mjs [--out <dir>] [--skip-native]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readArcVersion } from '../scripts/version-sync.mjs';
import { stageRelease } from './rust-dist.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function runCmd(cmd, args, cwd, env = process.env) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', windowsHide: true });
  if (r.error || r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${r.error?.message || r.stderr || `exit ${r.status}`}`);
  }
  return r.stdout.trim();
}

function copyIfExists(src, dst) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (p) => {
      const base = path.basename(p);
      return base !== 'node_modules' && base !== '__pycache__' && base !== 'target' && !base.endsWith('.pyc');
    },
  });
  return true;
}

/** SHA-256 of every file under plugins/ and bin/ of a staged bundle, keyed by POSIX path from the bundle root. */
export function manifestFiles(stageDir) {
  const files = {};
  const walk = (rel) => {
    const dir = path.join(stageDir, rel);
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(r);
      else files[r] = sha256File(path.join(stageDir, r));
    }
  };
  walk('plugins');
  walk('bin');
  return files;
}

/** prebuilt: { 'arc-gateway.exe': Buffer } puts ready binaries in bin/ instead of building them (tests, offline kits). */
export function buildReleaseBundle({ repoRoot = root, outDir, skipNative = false, prebuilt = null } = {}) {
  const version = readArcVersion(repoRoot);
  const targetDir = path.resolve(outDir || path.join(repoRoot, 'build', 'release'));
  const bundleName = `Arc-Harness-Kit-${version}-win-x64`;
  const stageDir = path.join(targetDir, bundleName);
  const zipPath = path.join(targetDir, `${bundleName}.zip`);
  const sumsPath = path.join(targetDir, 'SHA256SUMS.txt');

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  const topFiles = [
    'VERSION', 'package.json', 'README.md', 'CHANGELOG.md', 'CITATION.cff',
    'LICENSE', 'NOTICE.md', 'SECURITY.md', 'install.cmd',
  ];
  for (const f of topFiles) {
    copyIfExists(path.join(repoRoot, f), path.join(stageDir, f));
  }

  const dirs = [
    'THIRD_PARTY_LICENSES',
    'plugins',
    'tools',
    'lib',
    'scripts',
    'brand',
    'brandtext',
    'theme',
    'policies',
    'installer',
  ];
  for (const d of dirs) {
    copyIfExists(path.join(repoRoot, d), path.join(stageDir, d));
  }

  const binaries = [];
  if (!skipNative) {
    const binDir = path.join(stageDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const ext = process.platform === 'win32' ? '.exe' : '';
    const rustReleaseDir = path.join(repoRoot, 'build', 'rust');
    const manifestFile = path.join(rustReleaseDir, 'RELEASE-MANIFEST.json');
    let ready = false;
    if (fs.existsSync(manifestFile)) {
      try {
        const curMan = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        ready = curMan.version === version
          && Array.isArray(curMan.binaries)
          && curMan.binaries.every((b) => fs.existsSync(path.join(rustReleaseDir, b.file)));
      } catch {
        ready = false;
      }
    }
    if (!ready && fs.existsSync(path.join(repoRoot, 'native', 'Cargo.toml'))) {
      const staged = stageRelease();
      if (!staged.ok) {
        throw new Error(`Rust workspace release staging failed at ${staged.stage}: ${staged.reason || staged.stderr || 'unknown'}`);
      }
    }
    const stems = [
      'arc',
      'arc-validators',
      'arc-runtime',
      'arc-ui',
      'arc-gateway-rs',
      'arc-kit-mcp',
      'archer',
      'donut-browser-daemon',
      'donutbrowser',
    ];
    for (const stem of stems) {
      const file = `${stem}${ext}`;
      const src = path.join(rustReleaseDir, file);
      if (fs.existsSync(src)) {
        const dst = path.join(binDir, file);
        fs.copyFileSync(src, dst);
        binaries.push({ name: file, bytes: fs.statSync(dst).size, sha256: sha256File(dst) });
        if (stem === 'arc-gateway-rs') {
          const aliasName = `arc-gateway${ext}`;
          const aliasDst = path.join(binDir, aliasName);
          fs.copyFileSync(src, aliasDst);
          binaries.push({ name: aliasName, bytes: fs.statSync(aliasDst).size, sha256: sha256File(aliasDst) });
        }
      }
    }
  }

  if (prebuilt) {
    const binDir = path.join(stageDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const [name, bytes] of Object.entries(prebuilt)) {
      fs.writeFileSync(path.join(binDir, name), bytes);
      binaries.push({ name, bytes: bytes.length, sha256: sha256File(path.join(binDir, name)) });
    }
  }

  let gitCommit = 'unknown';
  try {
    gitCommit = runCmd('git', ['rev-parse', 'HEAD'], repoRoot);
  } catch {
    // ignore outside git
  }

  const plugins = fs.readdirSync(path.join(stageDir, 'plugins')).filter((n) =>
    fs.statSync(path.join(stageDir, 'plugins', n)).isDirectory(),
  ).sort();

  const manifest = {
    product: 'Arc Harness',
    version,
    builtAt: new Date().toISOString(),
    gitCommit,
    plugins,
    binaries,
    files: manifestFiles(stageDir),
  };
  fs.writeFileSync(path.join(stageDir, 'RELEASE-MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  fs.rmSync(zipPath, { force: true });
  if (process.platform === 'win32') {
    // the system tar (bsdtar) writes zip; a GNU tar earlier in PATH (Git Bash) reads "C:" as a host name
    runCmd(path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'tar.exe'), ['-a', '-cf', zipPath, '-C', targetDir, bundleName], targetDir);
  } else {
    runCmd('zip', ['-rq', zipPath, bundleName], targetDir);
  }

  const zipSha = sha256File(zipPath);
  const sumLines = [`${zipSha}  ${path.basename(zipPath)}`];
  for (const b of binaries) {
    sumLines.push(`${b.sha256}  bin/${b.name}`);
  }
  fs.writeFileSync(sumsPath, sumLines.join('\n') + '\n', 'utf8');

  return { version, zipPath, sumsPath, zipSha, zipBytes: fs.statSync(zipPath).size, plugins, binaries };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  const skipNative = process.argv.includes('--skip-native');
  const res = buildReleaseBundle({ outDir: arg('--out'), skipNative });
  console.log(JSON.stringify(res, null, 2));
}
