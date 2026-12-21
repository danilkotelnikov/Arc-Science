import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FileLeaseTable,
  checkCrossFamilyVerdict,
  enforceSubagentCall,
  evaluateComputeParity,
} from '../lib/budget.js';

const ROLES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../roles');

test('G2.4 eight crew role skill files exist with expected route headers', () => {
  const expectedRoles = ['lead', 'framer', 'scout', 'builder', 'lean-prover', 'checker', 'red-team', 'archivist'];
  for (const r of expectedRoles) {
    const text = fs.readFileSync(path.join(ROLES_DIR, `${r}.md`), 'utf8');
    assert.ok(text.includes(`role: ${r}`), `missing role header in ${r}.md`);
    assert.ok(text.includes('route: '), `missing route header in ${r}.md`);
  }
});

test('G2.5 exclusive file lease blocks concurrent writer and enforces integrator-only commits', () => {
  const table = new FileLeaseTable();
  const first = table.acquire('plugins/arc-hoh/lib/claims.js', 'builder', 'agent-a');
  assert.equal(first.ok, true);

  const conflict = table.acquire('plugins\\arc-hoh\\lib\\claims.js', 'builder', 'agent-b');
  assert.equal(conflict.ok, false);
  assert.equal(conflict.state, 'fail_lease_conflict');

  const badRelease = table.release('plugins/arc-hoh/lib/claims.js', 'agent-b');
  assert.equal(badRelease.state, 'fail_not_holder');

  assert.equal(table.release('plugins/arc-hoh/lib/claims.js', 'agent-a').ok, true);
  assert.equal(table.acquire('plugins/arc-hoh/lib/claims.js', 'builder', 'agent-b').ok, true);

  assert.equal(table.acquire('./plugins/arc-hoh/lib/claims.js', 'builder', 'agent-c').state, 'fail_lease_conflict');
  assert.equal(table.acquire('plugins/arc-hoh/../arc-hoh/lib/claims.js', 'builder', 'agent-c').state, 'fail_lease_conflict');
  assert.equal(table.acquire('../outside.js', 'builder', 'agent-c').state, 'fail_bad_lease_args');
  assert.equal(table.acquire('/abs/claims.js', 'builder', 'agent-c').state, 'fail_bad_lease_args');

  assert.equal(table.acquire('plugins/arc-hoh/lib/ws.js', 'builder', '  agent-ws  ').ok, true);
  assert.equal(table.acquire('plugins/arc-hoh/lib/ws.js', 'builder', 'agent-ws').ok, true);
  assert.equal(table.release('plugins/arc-hoh/lib/ws.js', ' agent-ws ').released, true);

  assert.equal(table.assertIntegratorCommit('integrator').state, 'pass');
  assert.equal(table.assertIntegratorCommit('builder').state, 'fail_non_integrator_commit');
});

test('G2.6 cross-family verdict check refuses self-review and same-family verification', () => {
  const pass = checkCrossFamilyVerdict({
    builderFamily: 'google',
    checkerFamily: 'anthropic',
    builderId: 'builder-1',
    checkerId: 'checker-1',
    verdict: 'pass',
  });
  assert.equal(pass.state, 'pass');

  const sameFamily = checkCrossFamilyVerdict({
    builderFamily: 'google',
    checkerFamily: 'Google',
    builderId: 'builder-1',
    checkerId: 'checker-2',
  });
  assert.equal(sameFamily.state, 'fail_same_family_verdict');

  const selfReview = checkCrossFamilyVerdict({
    builderFamily: 'google',
    checkerFamily: 'anthropic',
    builderId: 'agent-1',
    checkerId: 'agent-1',
  });
  assert.equal(selfReview.state, 'fail_self_review');
});

test('G2.7 subagent calls require explicit positive maxTokens and record token accounting rows', () => {
  const missingLimit = enforceSubagentCall({ role: 'scout', route: 'gemini-4-hydrogen', usage: { inputTokens: 100 } });
  assert.equal(missingLimit.state, 'fail_missing_max_tokens');

  const overOutput = enforceSubagentCall({ role: 'builder', route: 'gemini-4-argon', maxTokens: 100, usage: { inputTokens: 500, outputTokens: 120 } });
  assert.equal(overOutput.state, 'fail_over_max_tokens');

  const valid = enforceSubagentCall({
    role: 'lean-prover',
    route: 'claude-fable-5-2',
    maxTokens: 4000,
    usage: { inputTokens: 1200, outputTokens: 850, cachedTokens: 900 },
  });
  assert.equal(valid.state, 'pass');
  assert.equal(valid.row.totalTokens, 2050);
  assert.equal(valid.row.cachedTokens, 900);
});

test('G2.8 FileLeaseTable enforces writable-role capability, TTL expiration, and orphan crash recovery', () => {
  const table = new FileLeaseTable();
  const readOnly = table.acquire('src/engine.js', 'scout', 'agent-scout');
  assert.equal(readOnly.ok, false);
  assert.equal(readOnly.state, 'fail_readonly_role_lease');

  const acq = table.acquire('src/engine.js', 'builder', 'agent-1', { ttlMs: 5000, nowMs: 1000 });
  assert.equal(acq.ok, true);
  assert.equal(table.acquire('src/engine.js', 'builder', 'agent-2', { nowMs: 4000 }).state, 'fail_lease_conflict');

  // After TTL expires (1000 + 5000 = 6000), another builder reclaims the stale lease cleanly
  const reclaimed = table.acquire('src/engine.js', 'builder', 'agent-2', { ttlMs: 5000, nowMs: 6001 });
  assert.equal(reclaimed.ok, true);
  assert.equal(table.holderOf('src/engine.js', 6500).agentId, 'agent-2');

  // Crashed agent orphan cleanup releases all leases held by that agent
  table.acquire('src/other.js', 'lean-prover', 'agent-2', { ttlMs: 5000, nowMs: 6500 });
  const swept = table.releaseAllForAgent('agent-2');
  assert.equal(swept.releasedCount, 2);
  assert.equal(table.holderOf('src/engine.js', 6500), null);
});

test('G2.9 canonical cross-family verdict blocks same-family aliases and PACE compute-parity meter rejects wasteful fan-out', () => {
  const disguisedAnthropic = checkCrossFamilyVerdict({
    builderFamily: 'anthropic',
    checkerFamily: 'claude-sonnet-5-5',
    builderId: 'b1',
    checkerId: 'c1',
  });
  assert.equal(disguisedAnthropic.state, 'fail_same_family_verdict');

  const disguisedMuse = checkCrossFamilyVerdict({
    builderFamily: 'meta-muse',
    checkerFamily: 'muse-wonder-full-1.0',
    builderId: 'b1',
    checkerId: 'c1',
  });
  assert.equal(disguisedMuse.state, 'fail_same_family_verdict');

  const museVsAstra = checkCrossFamilyVerdict({
    builderFamily: 'muse-wonder-full-1.0',
    checkerFamily: 'gpt-6.3-astra',
    builderId: 'b-muse',
    checkerId: 'c-astra',
  });
  assert.equal(museVsAstra.state, 'pass');
  assert.equal(museVsAstra.builderFamily, 'meta');
  assert.equal(museVsAstra.checkerFamily, 'openai');

  // PACE directional compute-parity rule: multi-agent fan-out spending more tokens without higher quality is rejected
  const wasteful = evaluateComputeParity({
    singleAgentScore: 0.88,
    multiAgentScore: 0.88,
    singleAgentTokens: 12000,
    multiAgentTokens: 28000,
    attentionTurns: 1,
  });
  assert.equal(wasteful.ok, false);
  assert.equal(wasteful.state, 'fail_compute_parity');

  const attentionTax = evaluateComputeParity({
    singleAgentScore: 0.70,
    multiAgentScore: 0.92,
    singleAgentTokens: 12000,
    multiAgentTokens: 18000,
    attentionTurns: 5,
    maxAttentionTurns: 3,
  });
  assert.equal(attentionTax.ok, false);
  assert.equal(attentionTax.state, 'fail_attention_tax');

  const justified = evaluateComputeParity({
    singleAgentScore: 0.72,
    multiAgentScore: 0.91,
    singleAgentTokens: 15000,
    multiAgentTokens: 19000,
    attentionTurns: 1,
    maxAttentionTurns: 3,
  });
  assert.equal(justified.ok, true);
  assert.equal(justified.state, 'pass');
});
