import test from 'node:test';
import assert from 'node:assert/strict';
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
