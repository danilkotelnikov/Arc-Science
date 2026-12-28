import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDoctor } from '../tools/doctor.mjs';
import { buildArcCli, arcBinaryPath, runToTempFile } from '../tools/rust-dist.mjs';
import { composeArcMainSystemPrompt } from '../plugins/arc-core/lib/session-policy.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('enterprise Node doctor passes 100% across repository, roadmap Phases 0..8, frontend, and backend axes', async () => {
  const report = await runDoctor({ repoRoot, checkSiblings: false, live: false });
  assert.equal(
    report.ok,
    true,
    `doctor reported failures:\n${JSON.stringify(report.checks.filter((c) => c.status !== 'pass'), null, 2)}`,
  );
  assert.equal(report.failed, 0);
  assert.equal(report.total, 24);
  assert.equal(report.checks.find((c) => c.id === 'D-ROADMAP-06')?.status, 'pass');
  assert.equal(report.checks.find((c) => c.id === 'D-POL-01')?.status, 'pass');
  assert.equal(report.checks.find((c) => c.id === 'D-POL-02')?.status, 'pass');
  assert.equal(report.checks.find((c) => c.id === 'D-CAMPAIGN-07')?.status, 'pass');
  assert.equal(report.checks.find((c) => c.id === 'D-RELEASE-08')?.status, 'pass');
});

test('runDoctor isolates per-check errors on an empty directory without throwing and fails D-REPO-03 when .git is missing', async () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-doctor-empty-'));
  try {
    const report = await runDoctor({ repoRoot: emptyDir, checkSiblings: false, live: false });
    assert.equal(report.ok, false);
    assert.equal(report.total, 24, 'all 24 non-live checks must still report cleanly');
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

  const polRes = runToTempFile(bin, ['policy', '--mode', 'existing', '--domain', 'defsec', '--json'], repoRoot);
  assert.equal(polRes.status, 0, `arc policy failed:\n${polRes.stdout}\n${polRes.stderr}`);
  const polJson = JSON.parse(polRes.stdout.trim());
  assert.equal(polJson.ok, true);
  assert.equal(polJson.sessionMode, 'existing');
  assert.equal(polJson.domain, 'defsec');
  assert.match(polJson.cachePrefixDigest, /^sha256:[0-9a-f]{64}$/);
  const jsPol = composeArcMainSystemPrompt({
    arcHome: path.join(repoRoot, 'build', 'nonexistent-parity-home'),
    sessionMode: 'existing',
    domain: 'defsec',
    persistRecord: false,
  });
  assert.equal(polJson.cachePrefixDigest, jsPol.cachePrefixDigest, 'JS and Rust cachePrefixDigest must match byte-for-byte');
  assert.ok(polJson.prompt.includes('arc_session_policy'));

  // Non-blocking `arc status` / `arc info` reports the ARTEX V0.6.5 OffSec platform, Mobile Telegram Sync, and Goal state without leaking secrets
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-cli-status-'));
  try {
    const defStatusRes = runToTempFile(bin, ['status', '--home', tmpHome], repoRoot);
    assert.equal(defStatusRes.status, 0, `arc status failed:\n${defStatusRes.stdout}\n${defStatusRes.stderr}`);
    const defStatus = JSON.parse(defStatusRes.stdout.trim());
    assert.equal(defStatus.schema, 'arc.cli.status/1');
    assert.equal(defStatus.ok, true);
    assert.equal(defStatus.artex.enabled, true);
    assert.equal(defStatus.artex.enabledByDefault, true);
    assert.equal(defStatus.artex.name, 'artex-platform');
    assert.equal(defStatus.artex.version, 'V0.6.5');
    assert.equal(defStatus.artex.role, 'autonomous-red-team-execution');
    assert.equal(defStatus.telegram.configured, false);

    const flagOffRes = runToTempFile(bin, ['status', '--home', tmpHome, '--no-artex'], repoRoot);
    assert.equal(JSON.parse(flagOffRes.stdout.trim()).artex.enabled, false);

    fs.mkdirSync(path.join(tmpHome, 'artex'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, 'artex', 'pack.json'), JSON.stringify({ enabled: false }), 'utf8');
    fs.mkdirSync(path.join(tmpHome, 'telegram'), { recursive: true });
    const fakeSecret = ['123456789', 'AAF_cliStatusTestSecretToken0001'].join(':');
    fs.writeFileSync(
      path.join(tmpHome, 'telegram', 'config.json'),
      JSON.stringify({ botToken: fakeSecret, allowedUserIds: [777, 888], publicUrl: 'https://arc-mobile.example.test' }),
      'utf8',
    );
    fs.mkdirSync(path.join(tmpHome, 'workflow'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, 'workflow', 'goal.json'),
      JSON.stringify({ active: true, goalId: 'G-20261222-abcd1234' }),
      'utf8',
    );

    const cfgStatusRes = runToTempFile(bin, ['info', '--home', tmpHome], repoRoot);
    assert.equal(cfgStatusRes.status, 0);
    assert.equal(cfgStatusRes.stdout.includes('AAF_cliStatusTestSecretToken'), false, 'arc info must never echo botToken');
    const cfgStatus = JSON.parse(cfgStatusRes.stdout.trim());
    assert.equal(cfgStatus.artex.enabled, false);
    assert.equal(cfgStatus.telegram.configured, true);
    assert.equal(cfgStatus.telegram.hasBotToken, true);
    assert.equal(cfgStatus.telegram.allowedUserCount, 2);
    assert.equal(cfgStatus.telegram.publicUrl, 'https://arc-mobile.example.test');
    assert.equal(cfgStatus.workflow.goalId, 'G-20261222-abcd1234');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
