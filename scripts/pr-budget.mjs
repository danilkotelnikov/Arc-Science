// Deterministic pull request diff budget gate for Macroscope analysis ($10/request cap at ~$0.06/KB).
// Usage:
//   node scripts/pr-budget.mjs --pr <num> --repo <owner/name> [--max-bytes 160000] [--max-usd 10]
//   node scripts/pr-budget.mjs --base <ref> [--head <ref>] [--max-bytes 160000]
//   node scripts/pr-budget.mjs --file <diff.patch>
//   node scripts/pr-budget.mjs --self-test
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const USD_PER_KB = 0.06;
export const DEFAULT_MAX_USD = 10.0;
// 160,000 bytes stays below $10 under both 1000-byte KB ($9.60) and 1024-byte KiB ($9.38) billing.
export const DEFAULT_MAX_BYTES = 160_000;
export const NON_REVIEW_BASENAMES = new Set([
  'Cargo.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
]);
export const NON_REVIEW_DIFF_PATHS = new Set([
  'Cargo.lock',
  'native/Cargo.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'tools/bench-prose.data.json',
  'plugins/arc-hoh/lib/trained-gate-weights.json',
  'test/fixtures/ergo-campaign-user-inputs.json',
]);

const PR_RE = /^\d+$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REF_RE = /^[A-Za-z0-9_./@^~-]+$/;

function unquoteGitPath(raw) {
  let s = String(raw || '').trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s
      .slice(1, -1)
      .replace(/(?:\\[0-7]{3})+/g, (seq) => {
        const bytes = seq.slice(1).split('\\').map((o) => parseInt(o, 8));
        return Buffer.from(bytes).toString('utf8');
      })
      .replace(/\\([\\"])/g, '$1')
      .replace(/\\t/g, '\t')
      .replace(/\\n/g, '\n');
  }
  return s.replace(/\\/g, '/').replace(/^[ab]\//, '').trim();
}

export function isNonReviewDiffPath(relPath) {
  const clean = unquoteGitPath(relPath);
  if (!clean || clean === '/dev/null') return false;
  if (NON_REVIEW_DIFF_PATHS.has(clean)) return true;
  return NON_REVIEW_BASENAMES.has(path.posix.basename(clean));
}

function extractSectionPaths(sectionHeaderBlock) {
  const lines = sectionHeaderBlock.split(/\r?\n/);
  const first = lines[0] || '';
  const candidates = [];

  // 1. Prefer explicit +++ / --- extended header lines (unambiguous for paths with spaces and deletions)
  for (let i = 1; i < Math.min(lines.length, 12); i++) {
    const line = lines[i];
    if (line.startsWith('@@ ') || line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) break;
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim();
      if (p !== '/dev/null') candidates.push(p);
    } else if (line.startsWith('--- ')) {
      const p = line.slice(4).trim();
      if (p !== '/dev/null') candidates.push(p);
    } else if (line.startsWith('rename to ')) {
      candidates.push(line.slice('rename to '.length).trim());
    } else if (line.startsWith('rename from ')) {
      candidates.push(line.slice('rename from '.length).trim());
    }
  }
  if (candidates.length > 0) return candidates;

  // 2. Fallback to `diff --git` first line (quoted or unquoted)
  const quoted = first.match(/^diff --git ("(?:[^"\\]|\\.)+"|\S+)\s+("(?:[^"\\]|\\.)+"|\S+)$/);
  if (quoted) return [quoted[2], quoted[1]];
  const plain = first.match(/^diff --git a\/(.+?) b\/(.+)$/);
  if (plain) return [plain[2], plain[1]];
  return [];
}

export function stripNonReviewDiffSections(diffInput) {
  const buf = Buffer.isBuffer(diffInput) ? diffInput : Buffer.from(String(diffInput ?? ''), 'utf8');
  const marker = Buffer.from('diff --git ', 'utf8');
  const firstIdx = buf.indexOf(marker);
  if (firstIdx < 0) return buf;

  const starts = [];
  let pos = 0;
  while (pos < buf.length) {
    const idx = buf.indexOf(marker, pos);
    if (idx < 0) break;
    if (idx === 0 || buf[idx - 1] === 0x0a) {
      starts.push(idx);
    }
    pos = idx + marker.length;
  }
  if (starts.length === 0) return buf;

  const chunks = [];
  if (starts[0] > 0) {
    chunks.push(buf.subarray(0, starts[0]));
  }
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length;
    const slice = buf.subarray(start, end);
    const headEnd = Math.min(slice.length, 2048);
    const headText = slice.subarray(0, headEnd).toString('utf8');
    const paths = extractSectionPaths(headText);
    const drop = paths.length > 0 && paths.every((p) => isNonReviewDiffPath(p));
    if (!drop) {
      chunks.push(slice);
    }
  }
  return Buffer.concat(chunks);
}

function runQuiet(cmd, args, cwd = process.cwd()) {
  const r = spawnSync(cmd, args, {
    cwd,
    timeout: 60_000,
    windowsHide: true,
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}: ${r.stderr?.toString('utf8') || ''}`);
  }
  return r.stdout;
}

export function evaluateDiffBudget(diffBytes, { maxBytes = DEFAULT_MAX_BYTES, maxUsd = DEFAULT_MAX_USD } = {}) {
  if (
    !Number.isInteger(diffBytes)
    || diffBytes < 0
    || !Number.isFinite(maxBytes)
    || maxBytes < 0
    || !Number.isFinite(maxUsd)
    || maxUsd < 0
  ) {
    return {
      ok: false,
      state: 'fail_invalid_input',
      diff_bytes: diffBytes,
      diff_kb: null,
      estimated_macroscope_usd: null,
      max_bytes: maxBytes,
      cap_usd: maxUsd,
    };
  }
  const diffKb1000 = diffBytes / 1000;
  const diffKb1024 = diffBytes / 1024;
  const rawUsd = diffKb1000 * USD_PER_KB;
  const estUsd = Number(rawUsd.toFixed(4));
  const ok = diffBytes <= maxBytes && rawUsd <= maxUsd + 1e-12;
  return {
    ok,
    state: ok ? 'pass' : 'fail_pr_budget',
    diff_bytes: diffBytes,
    diff_kb: Number(diffKb1024.toFixed(2)),
    diff_decimal_kb: Number(diffKb1000.toFixed(2)),
    estimated_macroscope_usd: estUsd,
    max_bytes: maxBytes,
    cap_usd: maxUsd,
  };
}

function validateRef(ref, label) {
  const s = String(ref || '').trim();
  if (!s || s.startsWith('-') || !REF_RE.test(s) || s.includes('..')) {
    throw Object.assign(new Error(`Invalid git ref for ${label}: ${ref}`), { code: 'INVALID_INPUT' });
  }
  return s;
}

export function measureDiffBytes({
  file,
  bytes,
  pr,
  repo,
  base,
  head = 'HEAD',
  includeLockfiles = false,
  cwd = process.cwd(),
} = {}) {
  if (bytes !== undefined) {
    const n = Number(bytes);
    if (!Number.isInteger(n) || n < 0) {
      throw Object.assign(new Error(`Invalid --bytes value: ${bytes}`), { code: 'INVALID_INPUT' });
    }
    return n;
  }
  if ((pr !== undefined && repo === undefined) || (pr === undefined && repo !== undefined)) {
    throw Object.assign(new Error('Both --pr and --repo must be supplied together'), { code: 'INVALID_INPUT' });
  }
  const count = (buf) => (includeLockfiles ? buf.length : stripNonReviewDiffSections(buf).length);
  if (file !== undefined) {
    if (!String(file).trim()) {
      throw Object.assign(new Error('Empty --file path'), { code: 'INVALID_INPUT' });
    }
    return count(fs.readFileSync(file));
  }
  if (pr !== undefined && repo !== undefined) {
    const prStr = String(pr).trim();
    const repoStr = String(repo).trim();
    if (!PR_RE.test(prStr)) {
      throw Object.assign(new Error(`Invalid --pr number: ${pr}`), { code: 'INVALID_INPUT' });
    }
    if (!REPO_RE.test(repoStr)) {
      throw Object.assign(new Error(`Invalid --repo owner/name: ${repo}`), { code: 'INVALID_INPUT' });
    }
    return count(runQuiet('gh', ['pr', 'diff', prStr, '-R', repoStr], cwd));
  }
  const targetBase = validateRef(base || 'origin/main', '--base');
  const targetHead = validateRef(head || 'HEAD', '--head');
  return count(runQuiet('git', ['diff', '--binary', `${targetBase}...${targetHead}`], cwd));
}

export function selfTest() {
  const pass = evaluateDiffBudget(120_000);
  assert.equal(pass.ok, true);
  assert.equal(pass.state, 'pass');
  assert.ok(pass.estimated_macroscope_usd <= 10.0);

  const edge = evaluateDiffBudget(DEFAULT_MAX_BYTES);
  assert.equal(edge.ok, true);
  assert.equal(edge.state, 'pass');

  const over = evaluateDiffBudget(180_000);
  assert.equal(over.ok, false);
  assert.equal(over.state, 'fail_pr_budget');
  assert.ok(over.estimated_macroscope_usd > 10.0);

  const badCap = evaluateDiffBudget(100, { maxUsd: Number.NaN });
  assert.equal(badCap.ok, false);
  assert.equal(badCap.state, 'fail_invalid_input');

  const lockPatch = [
    'diff --git a/native/Cargo.lock b/native/Cargo.lock',
    '--- a/native/Cargo.lock',
    '+++ b/native/Cargo.lock',
    '+' + 'a'.repeat(170_000),
    'diff --git "a/packages/web app/bun.lockb" "b/packages/web app/bun.lockb"',
    '--- "a/packages/web app/bun.lockb"',
    '+++ "b/packages/web app/bun.lockb"',
    '+binary',
    'diff --git "a/\\320\\277\\320\\260\\320\\277\\320\\272\\320\\260/Cargo.lock" "b/\\320\\277\\320\\260\\320\\277\\320\\272\\320\\260/Cargo.lock"',
    '--- "a/\\320\\277\\320\\260\\320\\277\\320\\272\\320\\260/Cargo.lock"',
    '+++ "b/\\320\\277\\320\\260\\320\\277\\320\\272\\320\\260/Cargo.lock"',
    '+' + 'b'.repeat(50_000),
    'diff --git a/src/lib.js b/src/lib.js',
    '--- a/src/lib.js',
    '+++ b/src/lib.js',
    '+export const ok = true;',
    '',
  ].join('\n');
  assert.ok(stripNonReviewDiffSections(lockPatch).length < 200);

  assert.throws(() => measureDiffBytes({ pr: '55' }), /must be supplied together/);
  assert.throws(() => measureDiffBytes({ pr: 'abc', repo: 'owner/name' }), /Invalid --pr/);
  assert.throws(() => measureDiffBytes({ base: '--upload-pack=evil' }), /Invalid git ref/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-budget-'));
  try {
    const f = path.join(tmp, 'small.patch');
    fs.writeFileSync(f, 'x'.repeat(1024));
    assert.equal(measureDiffBytes({ file: f }), 1024);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('pr-budget self-test: PASS');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.includes('--self-test')) {
    selfTest();
    process.exit(0);
  }
  try {
    const diffBytes = measureDiffBytes({
      file: arg('--file'),
      bytes: arg('--bytes'),
      pr: arg('--pr'),
      repo: arg('--repo'),
      base: arg('--base'),
      head: arg('--head') || 'HEAD',
      includeLockfiles: argv.includes('--include-lockfiles'),
    });
    const res = evaluateDiffBudget(diffBytes, {
      maxBytes: arg('--max-bytes') !== undefined ? Number(arg('--max-bytes')) : DEFAULT_MAX_BYTES,
      maxUsd: arg('--max-usd') !== undefined ? Number(arg('--max-usd')) : DEFAULT_MAX_USD,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    const state = err?.code === 'INVALID_INPUT' ? 'fail_invalid_input' : 'fail_diff_command';
    console.log(JSON.stringify({ ok: false, state, error: String(err?.message || err) }, null, 2));
    process.exit(1);
  }
}
