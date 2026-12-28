import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeTools } from '../lib/register.js';
import { reviewerExec, runReviewerGate } from '../lib/reviewer-gate.js';

const tmpDir = () => mkdtemp(path.join(os.tmpdir(), 'arc-hoh-reviewer-'));

function gateArgs(candidate) {
  return {
    goal: 'g-review',
    candidate,
    cycle: 1,
    builder: 'builder-1',
    reviewer: 'reviewer-1',
    checks: [{ id: 'chk-1', command: 'npm test', exit: 0, excerpt: 'all suites passed' }],
    probes: [{ id: 'prb-1', description: 'empty and boundary input', result: 'pass' }],
    preservation: [{ id: 'pres-1', ok: true }],
    findings: [],
    requirements: [{ id: 'req-1', state: 'verified' }],
  };
}

test('reviewerExec attests family from the reviewer model and refuses a missing caller or model', () => {
  const exec = reviewerExec({ ARC_HOH_REVIEWER_ID: 'rev-gemini', ARC_HOH_REVIEWER_MODEL: 'gemini-4-carbon' });
  assert.equal(exec.agent.id, 'rev-gemini');
  assert.equal(exec.agent.model, 'gemini-4-carbon');
  assert.throws(() => reviewerExec({ ARC_HOH_REVIEWER_MODEL: 'gemini-4-carbon' }), /ARC_HOH_REVIEWER_ID/);
  assert.throws(() => reviewerExec({ ARC_HOH_REVIEWER_ID: 'rev-gemini' }), /ARC_HOH_REVIEWER_MODEL/);
});

test('the reviewer CLI can call the gate as a different attested family when subagents cannot use tools', async () => {
  const dir = await tmpDir();
  try {
    const env = { ARC_HOME: dir };
    const [propose, freeze] = makeTools((def) => def, env, { retain: async () => true });
    const builder = { agent: { id: 'session-laser', model: 'fortytwo/laser-blue' } };
    const file = path.join(dir, 'slice.mjs');
    await writeFile(file, 'export const ok = true;\n');
    await propose.execute({ goal: 'g-review', hypothesis: 'h', boundary: 'b', checks: ['npm test'], probes: ['empty'] }, builder);
    const frozen = await freeze.execute({ goal: 'g-review', files: [file] }, builder);

    const self = await runReviewerGate(gateArgs(frozen.candidate), {
      env: { ...env, ARC_HOH_REVIEWER_ID: 'session-laser', ARC_HOH_REVIEWER_MODEL: 'gemini-4-carbon' },
      retain: async () => true,
    });
    assert.equal(self.verdict, 'unmet');
    assert.match(self.reasons.join(' '), /froze the candidate also asks/);

    const sameFam = await runReviewerGate(gateArgs(frozen.candidate), {
      env: { ...env, ARC_HOH_REVIEWER_ID: 'rev-laser', ARC_HOH_REVIEWER_MODEL: 'fortytwo/laser-blue' },
      retain: async () => true,
    });
    assert.equal(sameFam.verdict, 'unmet');
    assert.match(sameFam.reasons.join(' '), /distinct model families/);

    const ok = await runReviewerGate(gateArgs(frozen.candidate), {
      env: { ...env, ARC_HOH_REVIEWER_ID: 'rev-gemini', ARC_HOH_REVIEWER_MODEL: 'gemini-4-carbon' },
      retain: async () => true,
    });
    assert.equal(ok.verdict, 'accepted');
    assert.equal(ok.retained, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
