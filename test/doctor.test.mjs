import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDoctor } from '../tools/doctor.mjs';
import { buildArcCli, arcBinaryPath, runToTempFile } from '../tools/rust-dist.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('enterprise Node doctor passes 100% across repository, roadmap Phases 0..8, frontend, and backend axes', async () => {
  const report = await runDoctor({ repoRoot, checkSiblings: false, live: false });
  assert.equal(
    report.ok,
    true,
    `doctor reported failures:\n${JSON.stringify(report.checks.filter((c) => c.status !== 'pass'), null, 2)}`,
  );
  assert.equal(report.failed, 0);
  assert.ok(report.total >= 16);
});

test('runDoctor isolates per-check errors on an empty directory without throwing and fails D-REPO-03 when .git is missing', async () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-doctor-empty-'));
  try {
    const report = await runDoctor({ repoRoot: emptyDir, checkSiblings: false, live: false });
    assert.equal(report.ok, false);
    assert.equal(report.total, 16, 'all 16 non-live checks must still report cleanly');
    const gitCheck = report.checks.find((c) => c.id === 'D-REPO-03');
    assert.equal(gitCheck?.status, 'fail');
    assert.match(gitCheck?.detail || '', /missing \.git/);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('pure-Rust arc CLI doctor subcommand verifies workspace and Phase 8 invariants with zero DSH dependency', () => {
  const built = buildArcCli({ release: false });
  assert.equal(built.status, 0, built.stderr);
  const bin = arcBinaryPath('debug');
  const res = runToTempFile(bin, ['doctor', repoRoot], repoRoot);
  assert.equal(res.status, 0, `arc doctor failed:\n${res.stdout}\n${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dsh_dependency, false);
  assert.ok(Array.isArray(parsed.checks) && parsed.checks.length >= 5);
});
