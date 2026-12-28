import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadTrainedGateWeights,
  predictIntentBilingual,
  predictMemoryEvo,
  predictResMlpGate,
} from '../plugins/arc-hoh/lib/decision-models.js';
import { runDecisionEfficiencyBenchmark } from '../tools/bench-decision-efficiency.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEIGHTS_PATH = path.join(REPO_ROOT, 'plugins', 'arc-hoh', 'lib', 'trained-gate-weights.json');
const EXT = process.platform === 'win32' ? '.exe' : '';
const ARC_BIN = path.join(REPO_ROOT, 'build', 'rust', `arc${EXT}`);

test('safety_refusal_mode is absent and tampered safety bundles are rejected in JS', () => {
  const raw = fs.readFileSync(WEIGHTS_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.safety_refusal_mode, false);
  assert.ok(parsed.models.resmlp_gate.classes.includes('route_sandbox_lane'));
  assert.equal(parsed.models.resmlp_gate.classes.includes('block_safety'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-tmp-no-safety-'));
  try {
    const f1 = path.join(tmpDir, 'bad-mode.json');
    fs.writeFileSync(f1, raw.replace('"safety_refusal_mode":false', '"safety_refusal_mode":true'), 'utf8');
    assert.equal(loadTrainedGateWeights(f1), null);

    const f2 = path.join(tmpDir, 'bad-class.json');
    fs.writeFileSync(f2, raw.replace('"route_sandbox_lane"', '"block_safety"'), 'utf8');
    assert.equal(loadTrainedGateWeights(f2), null);

    const f3 = path.join(tmpDir, 'ragged.json');
    fs.writeFileSync(f3, raw.replace('"in_dim":12', '"in_dim":11'), 'utf8');
    assert.equal(loadTrainedGateWeights(f3), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('multi-arm A/B efficiency benchmark proves false-green suppression, zero safety refusals, and PACE gain', () => {
  const tmpOut = path.join(os.tmpdir(), `arc-decision-bench-${process.pid}.json`);
  let report;
  try {
    report = runDecisionEfficiencyBenchmark({ writeReport: true, outPath: tmpOut });
    assert.equal(fs.existsSync(tmpOut), true);
  } finally {
    fs.rmSync(tmpOut, { force: true });
  }
  assert.equal(report.safety_refusal_mode, false);
  assert.equal(report.false_safety_refusal_count, 0);
  assert.ok(report.sandbox_lane_routed_actual >= 3);
  assert.equal(report.ab_sandbox_false_greens.arm_b_false_greens, 0);
  assert.equal(report.ab_sandbox_false_greens.suppression_pct, 100);
  assert.ok(report.ab_intent_disambiguation.arm_b_accuracy >= report.ab_intent_disambiguation.arm_a_accuracy);
  assert.equal(report.ab_memory_quarantine.arm_b_correct, report.ab_memory_quarantine.n);
  assert.equal(report.ab_context_compaction.stale_reminder_fenced, true);
  assert.equal(report.pace_parity.ok, true);
});

test('compiled Rust arc bench-models matches Node.js outputs with numerical parity and zero safety mode', (t) => {
  if (!fs.existsSync(ARC_BIN)) {
    t.skip('build/rust/arc.exe not staged yet');
    return;
  }
  const res = spawnSync(ARC_BIN, ['bench-models', '--iters', '2000', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const rust = JSON.parse(res.stdout.trim());
  assert.equal(rust.ok, true);
  assert.equal(rust.safety_refusal_mode, false);
  assert.ok(rust.resmlp_ops_per_sec > 5000);
  assert.ok(rust.intent_ops_per_sec > 1000);
  assert.ok(rust.memory_ops_per_sec > 5000);

  const jsGate = predictResMlpGate([0.9, 0.1, 0.4, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 1.0, 0.2, 0.5]);
  const jsIntent = predictIntentBilingual('Probe remaining bug bounty targets in parallel and report status');
  const jsMem = predictMemoryEvo([1.0, 0.85, 0.9, 1.0, 1.0, 0.0, 0.0, 0.0]);

  assert.equal(rust.gate_outcome_sample, jsGate.outcome);
  assert.ok(Math.abs(rust.gate_cal_prob_sample - jsGate.calibratedProbability) < 1e-4, `gate diff: ${rust.gate_cal_prob_sample} vs ${jsGate.calibratedProbability}`);
  assert.equal(rust.intent_sample, jsIntent.intent);
  assert.ok(Math.abs(rust.intent_conf_sample - jsIntent.confidence) < 1e-4, `intent diff: ${rust.intent_conf_sample} vs ${jsIntent.confidence}`);
  assert.equal(rust.memory_action_sample, jsMem.action);
  assert.ok(Math.abs(rust.memory_composite_sample - jsMem.C) < 2e-4, `mem diff: ${rust.memory_composite_sample} vs ${jsMem.C}`);
});
