import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_USD,
  USD_PER_KB,
  evaluateDiffBudget,
  measureDiffBytes,
  stripNonReviewDiffSections,
} from '../scripts/pr-budget.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('stripNonReviewDiffSections excludes lockfiles and generated benchmark payloads while keeping source diffs', () => {
  const samplePatch = [
    'diff --git a/native/Cargo.lock b/native/Cargo.lock',
    'index 1111111..2222222 100644',
    '--- a/native/Cargo.lock',
    '+++ b/native/Cargo.lock',
    '@@ -1,3 +1,3 @@',
    '-' + 'x'.repeat(170_000),
    '+' + 'y'.repeat(170_000),
    'diff --git a/plugins/arc-hoh/lib/gates.js b/plugins/arc-hoh/lib/gates.js',
    'index 3333333..4444444 100644',
    '--- a/plugins/arc-hoh/lib/gates.js',
    '+++ b/plugins/arc-hoh/lib/gates.js',
    '@@ -1,2 +1,3 @@',
    ' export function inferModelFamily(id) {',
    '+  return id;',
    ' }',
    'diff --git a/package-lock.json b/package-lock.json',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    '@@ -1 +1 @@',
    '-{}',
    '+{"lockfileVersion":3}',
    '',
  ].join('\n');

  const stripped = stripNonReviewDiffSections(Buffer.from(samplePatch, 'utf8')).toString('utf8');
  assert.doesNotMatch(stripped, /native\/Cargo\.lock/);
  assert.doesNotMatch(stripped, /package-lock\.json/);
  assert.match(stripped, /plugins\/arc-hoh\/lib\/gates\.js/);
  assert.ok(Buffer.byteLength(stripped, 'utf8') < 1_000);

  const tmpDir = path.join(ROOT, 'build', 'test-tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const patchFile = path.join(tmpDir, `pr-budget-${process.pid}.patch`);
  fs.writeFileSync(patchFile, samplePatch, 'utf8');
  try {
    const reviewBytes = measureDiffBytes({ file: patchFile });
    assert.ok(reviewBytes < 1_000);
    assert.equal(evaluateDiffBudget(reviewBytes).ok, true);
    const rawBytes = measureDiffBytes({ file: patchFile, includeLockfiles: true });
    assert.ok(rawBytes > DEFAULT_MAX_BYTES);
  } finally {
    fs.rmSync(patchFile, { force: true });
  }
});

test('pr-budget handles quoted paths with spaces, nested bun.lockb, raw binary patch bytes, and input validation', () => {
  const header = Buffer.from(
    [
      'diff --git "a/apps/web client/bun.lockb" "b/apps/web client/bun.lockb"',
      '--- "a/apps/web client/bun.lockb"',
      '+++ "b/apps/web client/bun.lockb"',
      '@@ -1 +1 @@',
      '+locked',
      'diff --git "a/src/my module.bin" "b/src/my module.bin"',
      '--- "a/src/my module.bin"',
      '+++ "b/src/my module.bin"',
      'GIT binary patch',
      '',
    ].join('\n'),
    'utf8',
  );
  // Invalid UTF-8 byte sequence 0xff 0xfe 0xfd must survive with exact byte length
  const rawBinaryPayload = Buffer.from([0xff, 0xfe, 0xfd, 0x00, 0x80, 0x0a]);
  const combined = Buffer.concat([header, rawBinaryPayload]);
  const stripped = stripNonReviewDiffSections(combined);
  assert.equal(stripped.includes(Buffer.from('bun.lockb')), false);
  assert.equal(stripped.includes(rawBinaryPayload), true, 'raw non-UTF8 bytes must be preserved byte-for-byte');

  assert.throws(() => measureDiffBytes({ pr: '42' }), /must be supplied together/);
  assert.throws(() => measureDiffBytes({ pr: 'not-a-num', repo: 'a/b' }), /Invalid --pr/);
  assert.throws(() => measureDiffBytes({ pr: '42', repo: 'bad repo' }), /Invalid --repo/);
  assert.throws(() => measureDiffBytes({ base: '--evil-flag' }), /Invalid git ref/);
  assert.equal(evaluateDiffBudget(100, { maxBytes: -5 }).state, 'fail_invalid_input');
  // Unrounded $10.00002 (> $10.00) must fail even if rounded to 2 decimal places
  assert.equal(evaluateDiffBudget(166_667, { maxBytes: 200_000, maxUsd: 10.0 }).ok, false);
});

test('PR diff budget enforces $10/request Macroscope limit (~$0.06/KB)', () => {
  assert.equal(DEFAULT_MAX_BYTES, 160_000);
  assert.equal(DEFAULT_MAX_USD, 10.0);
  assert.equal(USD_PER_KB, 0.06);

  const ok = evaluateDiffBudget(159_999);
  assert.equal(ok.ok, true);
  assert.equal(ok.state, 'pass');
  assert.ok(ok.estimated_macroscope_usd <= 10.0);

  const overBytes = evaluateDiffBudget(160_001);
  assert.equal(overBytes.ok, false);
  assert.equal(overBytes.state, 'fail_pr_budget');

  const overUsd = evaluateDiffBudget(166_668);
  assert.equal(overUsd.ok, false);
  assert.equal(overUsd.state, 'fail_pr_budget');
  assert.ok(overUsd.estimated_macroscope_usd > 10.0);

  const bad = evaluateDiffBudget(-1);
  assert.equal(bad.ok, false);
  assert.equal(bad.state, 'fail_invalid_input');
});

test('pr-screen.yml and claude.yml wire budget gate and Fable 5.2 formal review', () => {
  const screen = fs.readFileSync(path.join(ROOT, '.github/workflows/pr-screen.yml'), 'utf8');
  const claude = fs.readFileSync(path.join(ROOT, '.github/workflows/claude.yml'), 'utf8');

  assert.match(screen, /^  budget:\r?\n/m);
  assert.match(screen, /scripts\/pr-budget\.mjs --pr "\$PR_NUMBER" --repo "\$REPO_FULL" --max-bytes 160000 --max-usd 10/);
  assert.match(screen, /^  formal:\r?\n/m);
  assert.match(screen, /--model claude-fable-5-2/);
  assert.match(screen, /needs:\s*\[budget,\s*argon\]/);
  assert.match(screen, /needs\.budget\.result == 'success'/);
  assert.match(claude, /scripts\/pr-budget\.mjs --pr "\$PR_NUMBER" --repo "\$REPO_FULL" --max-bytes 160000 --max-usd 10/);
});
