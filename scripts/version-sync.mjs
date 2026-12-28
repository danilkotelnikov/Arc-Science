#!/usr/bin/env node
/**
 * Single source of truth for Arc Harness independent versioning.
 * Reads root VERSION and verifies (or with --write, synchronizes) every manifest,
 * plugin, wizard companion, native Go/Rust binary source, CITATION.cff, and README badge.
 *
 * Usage:
 *   node scripts/version-sync.mjs --check   (exit 0 if all match, 1 on drift)
 *   node scripts/version-sync.mjs --write   (sync every target file to VERSION)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function readArcVersion(repoRoot = root) {
  const raw = fs.readFileSync(path.join(repoRoot, 'VERSION'), 'utf8').trim();
  if (!SEMVER_RE.test(raw)) {
    throw new Error(`Invalid VERSION "${raw}" in ${path.join(repoRoot, 'VERSION')}`);
  }
  return raw;
}

const JSON_MANIFESTS = [
  { file: 'package.json' },
  { file: 'plugins/arc-a2api/package.json' },
  { file: 'plugins/arc-arxloit/package.json' },
  { file: 'plugins/arc-core/package.json' },
  { file: 'plugins/arc-hoh/package.json' },
  { file: 'plugins/arc-mermaid/package.json' },
  { file: 'plugins/arc-mode/package.json' },
  { file: 'plugins/arc-molecullage/package.json' },
  { file: 'plugins/arc-offsec/package.json' },
  { file: 'plugins/arc-redroom/package.json' },
  { file: 'plugins/arc-theme/package.json' },
  { file: 'plugins/arc-web-crawler/package.json' },
];

const PATTERN_TARGETS = [
  {
    file: 'plugins/arc-a2api/lib/index.js',
    re: /(export const version = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
  },
  {
    file: 'plugins/arc-arxloit/lib/index.js',
    re: /(export const version = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
  },
  {
    file: 'plugins/arc-core/lib/index.js',
    re: /(export const version = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
  },
  {
    file: 'plugins/arc-hoh/lib/index.js',
    re: /(export const version = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
  },
  {
    file: 'plugins/arc-mermaid/lib/index.js',
    re: /(export const version = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
  },
  {
    file: 'plugins/arc-mode/lib/index.js',
    re: /(export const version = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
  },
  {
    file: 'plugins/arc-molecullage/lib/index.js',
    re: /(export const version = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
  },
  {
    file: 'plugins/arc-offsec/lib/index.js',
    re: /(export const version = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
  },
  {
    file: 'plugins/arc-redroom/lib/index.js',
    re: /(export const version = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
  },
  {
    file: 'plugins/arc-web-crawler/lib/index.js',
    re: /(export const version = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
  },
  {
    file: 'wizard/server.mjs',
    re: /(const VERSION = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'wizard/build-bundle.mjs',
    re: /(const version = ['"])([^'"]+)(['"];?)/,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'wizard/README.md',
    re: /(Arc-Harness-Wizard-)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)(\.zip)/,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-runtime/src/lib.rs',
    re: /(pub const VERSION: &str = ")([^"]+)(";)/,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-runtime/README.md',
    re: /((?:`arc-runtime` v|The arc-runtime crate \())([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)(\))/,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-ui/README.md',
    re: /((?:`arc-ui` v|The arc-ui crate \())([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)(\))/,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-kit-mcp/src/lib.rs',
    re: /(pub const SERVER_VERSION: &str = ")([^"]+)(";)/,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-gateway-rs/src/main.rs',
    re: /(\bprintln!\("arc-gateway-rs )([^"]+)("\);)/,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-gateway-rs/src/server.rs',
    re: /("version":\s*")([^"]+)(",)/,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-validators/Cargo.toml',
    re: /(^version\s*=\s*")([^"]+)(")/m,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-hoh-core/Cargo.toml',
    re: /(^version\s*=\s*")([^"]+)(")/m,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-cli/Cargo.toml',
    re: /(^version\s*=\s*")([^"]+)(")/m,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-kit-mcp/Cargo.toml',
    re: /(^version\s*=\s*")([^"]+)(")/m,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-gateway-rs/Cargo.toml',
    re: /(^version\s*=\s*")([^"]+)(")/m,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-runtime/Cargo.toml',
    re: /(^version\s*=\s*")([^"]+)(")/m,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/arc-ui/Cargo.toml',
    re: /(^version\s*=\s*")([^"]+)(")/m,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'native/archer/Cargo.toml',
    re: /(^version\s*=\s*")([^"]+)(")/m,
    replace: (v) => `$1${v}$3`,
    optional: true,
  },
  {
    file: 'CITATION.cff',
    re: /(^version:\s*)(\S+)/m,
    replace: (v) => `$1${v}`,
    optional: true,
  },
  {
    file: 'README.md',
    re: /(release-)([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)(-54453c)/,
    replace: (v) => `$1${v}$3`,
  },
];

export function checkOrSyncVersions({ repoRoot = root, write = false } = {}) {
  const version = readArcVersion(repoRoot);
  const drifts = [];
  const updated = [];
  let checked = 0;

  for (const entry of JSON_MANIFESTS) {
    const rel = typeof entry === 'string' ? entry : entry.file;
    const full = path.join(repoRoot, rel);
    if (entry.optional && !fs.existsSync(full)) continue;
    checked++;
    const raw = fs.readFileSync(full, 'utf8');
    const obj = JSON.parse(raw);
    if (obj.version !== version) {
      if (write) {
        const next = raw.replace(/("version"\s*:\s*")([^"]+)(")/, `$1${version}$3`);
        fs.writeFileSync(full, next, 'utf8');
        updated.push(`${rel}: ${obj.version} -> ${version}`);
      } else {
        drifts.push(`${rel}: expected ${version}, found ${obj.version}`);
      }
    }
  }

  for (const t of PATTERN_TARGETS) {
    const full = path.join(repoRoot, t.file);
    if (t.optional && !fs.existsSync(full)) continue;
    checked++;
    const raw = fs.readFileSync(full, 'utf8');
    const m = t.re.exec(raw);
    if (!m) {
      drifts.push(`${t.file}: version pattern not found`);
      continue;
    }
    if (m[2] !== version) {
      if (write) {
        const next = raw.replace(t.re, t.replace(version));
        fs.writeFileSync(full, next, 'utf8');
        updated.push(`${t.file}: ${m[2]} -> ${version}`);
      } else {
        drifts.push(`${t.file}: expected ${version}, found ${m[2]}`);
      }
    }
  }

  return { ok: drifts.length === 0, version, checked, drifts, updated };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const write = process.argv.includes('--write');
  const res = checkOrSyncVersions({ write });
  if (write) {
    for (const line of res.updated) console.log('updated:', line);
    if (res.drifts.length > 0) {
      for (const d of res.drifts) console.error('FAIL:', d);
      process.exit(1);
    }
    console.log(`version-sync: all ${res.checked} targets synced to Arc Harness ${res.version}`);
  } else {
    if (!res.ok) {
      for (const d of res.drifts) console.error('DRIFT:', d);
      process.exit(1);
    }
    console.log(`version-sync: PASS (all ${res.checked} targets at Arc Harness ${res.version})`);
  }
}
