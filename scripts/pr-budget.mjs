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
export const NON_REVIEW_DIFF_PATHS = new Set([
  'Cargo.lock',
  'native/Cargo.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'tools/bench-prose.data.json',
]);

function isNonReviewDiffPath(relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^[ab]\//, '').trim();
  if (!clean) return false;
  if (NON_REVIEW_DIFF_PATHS.has(clean)) return true;
  const base = path.posix.basename(clean);
  return base === 'Cargo.lock' || base === 'package-lock.json' || base === 'pnpm-lock.yaml' || base === 'yarn.lock';
}

export function stripNonReviewDiffSections(diffInput) {
  const text = Buffer.isBuffer(diffInput) ? diffInput.toString('utf8') : String(diffInput ?? '');
  if (!text.includes('diff --git ')) {
    return Buffer.isBuffer(diffInput) ? diffInput : Buffer.from(text, 'utf8');
  }
  const parts = text.split(/^(?=diff --git )/m);
  const kept = [];
  for (const part of parts) {
    if (!part.startsWith('diff --git ')) {
      if (part) kept.push(part);
      continue;
    }
    const nl = part.indexOf('\n');
    const header = (nl >= 0 ? part.slice(0, nl) : part).replace(/\r$/, '');
    const m = header.match(/^diff --git a\/(.+?) b\/(.+)$/);
    const candidatePath = m ? m[2] : '';
    if (!isNonReviewDiffPath(candidatePath)) {
      kept.push(part);
    }
  }
  return Buffer.from(kept.join(''), 'utf8');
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
  if (!Number.isInteger(diffBytes) || diffBytes < 0) {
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
  const estUsd = Number((diffKb1000 * USD_PER_KB).toFixed(4));
  const ok = diffBytes <= maxBytes && estUsd <= maxUsd;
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
  if (bytes !== undefined) return Number(bytes);
  const count = (buf) => (includeLockfiles ? buf.length : stripNonReviewDiffSections(buf).length);
  if (file) return count(fs.readFileSync(file));
  if (pr && repo) return count(runQuiet('gh', ['pr', 'diff', String(pr), '-R', repo], cwd));
  const targetBase = base || 'origin/main';
  return count(runQuiet('git', ['diff', '--binary', `${targetBase}...${head}`], cwd));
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

  const lockPatch = [
    'diff --git a/native/Cargo.lock b/native/Cargo.lock',
    '--- a/native/Cargo.lock',
    '+++ b/native/Cargo.lock',
    '+' + 'a'.repeat(170_000),
    'diff --git a/src/lib.js b/src/lib.js',
    '--- a/src/lib.js',
    '+++ b/src/lib.js',
    '+export const ok = true;',
    '',
  ].join('\n');
  assert.ok(stripNonReviewDiffSections(lockPatch).length < 200);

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
    maxBytes: arg('--max-bytes') ? Number(arg('--max-bytes')) : DEFAULT_MAX_BYTES,
    maxUsd: arg('--max-usd') ? Number(arg('--max-usd')) : DEFAULT_MAX_USD,
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : 1);
}
