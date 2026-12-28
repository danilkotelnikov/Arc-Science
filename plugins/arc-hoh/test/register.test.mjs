import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { decideGate, checkDigest } from '../lib/gates.js';
import { makeTools, inferKnownFamily, callerFamilyOf, callerOf } from '../lib/register.js';

const tmpDir = () => mkdtemp(path.join(os.tmpdir(), 'arc-hoh-register-'));

function baseGateArgs(candidate) {
  return {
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

test('inferKnownFamily and callerFamilyOf recognize meta/muse, deepseek, openai/astra, anthropic, google, zhipu without provider or id spoofing', () => {
  assert.equal(inferKnownFamily('muse-wonder-full-1.0'), 'meta');
  assert.equal(inferKnownFamily('meta/llama-4-maverick'), 'meta');
  assert.equal(inferKnownFamily('deepseek-r2'), 'deepseek');
  assert.equal(inferKnownFamily('gpt-6.3-astra'), 'openai');
  assert.equal(inferKnownFamily('o3-pro'), 'openai');
  assert.equal(inferKnownFamily('claude-opus-5-5'), 'anthropic');
  assert.equal(inferKnownFamily('gemini-4-carbon'), 'google');
  assert.equal(inferKnownFamily('glm-5'), 'zhipu');
  assert.equal(inferKnownFamily('fortytwo/laser-blue'), 'fortytwo');
  assert.equal(inferKnownFamily('laser-blue'), 'fortytwo');
  // Ambiguous multi-family string fails closed to null
  assert.equal(inferKnownFamily('claude-vs-gemini-router'), null);
  assert.equal(inferKnownFamily(''), null);

  assert.equal(callerFamilyOf({ agent: { id: 'a1', model: 'muse-wonder-full-1.0' } }), 'meta');
  assert.equal(callerFamilyOf({ agent: { id: 'a2', session: { model: 'gpt-6.3-astra' } } }), 'openai');
  assert.equal(callerFamilyOf({ agent: { id: 'a3', family: 'deepseek' } }), 'deepseek');
  assert.equal(callerFamilyOf({ agent: { id: 'a4', session: { model: 'fortytwo/laser-blue' } } }), 'fortytwo');
  // ID or provider alone cannot attest model family
  assert.equal(callerFamilyOf({ agent: { id: 'muse-wonder-1', provider: 'anthropic' } }), null);
  assert.equal(callerFamilyOf({ agent: { id: 'laser-1', provider: 'fortytwo' } }), null);
  assert.equal(callerOf({ agent: { id: 'agent-xyz' } }), 'agent-xyz');
});

test('decideGate enforces valid freeze hash, distinct callerFamily, exact check digests, short-prefix spoofing rejection, and non-empty IDs', () => {
  const hash = 'sha256:' + 'e'.repeat(64);
  const ctx = {
    freeze: { candidate: hash, caller: 'builder-1', callerFamily: 'deepseek' },
    propose: { seq: 1, checks: ['npm test'], digests: [checkDigest('npm test')] },
    fileCheck: { ok: true },
    caller: 'reviewer-1',
    callerFamily: 'meta',
    prose: { files: [], blocks: [], marks: 0 },
  };

  assert.equal(decideGate(baseGateArgs(hash), ctx).verdict, 'accepted');

  // Empty or missing freeze rejected even when candidate is empty string
  assert.equal(decideGate(baseGateArgs(''), { ...ctx, freeze: null }).verdict, 'unmet');
  assert.equal(decideGate(baseGateArgs(''), { ...ctx, freeze: { candidate: 'sha256:', caller: 'builder-1', callerFamily: 'deepseek' } }).verdict, 'unmet');

  // Same family (including aliases) or missing/unknown family rejected
  const sameFam = decideGate(baseGateArgs(hash), { ...ctx, callerFamily: 'deepseek' });
  assert.equal(sameFam.verdict, 'unmet');
  assert.match(sameFam.reasons.join(' '), /distinct model families/);

  const aliasSameFam = decideGate(baseGateArgs(hash), {
    ...ctx,
    freeze: { candidate: hash, caller: 'builder-1', callerFamily: 'openai' },
    callerFamily: 'openai-gpt',
  });
  assert.equal(aliasSameFam.verdict, 'unmet');
  assert.match(aliasSameFam.reasons.join(' '), /distinct model families/);

  const museAliasSameFam = decideGate(baseGateArgs(hash), {
    ...ctx,
    freeze: { candidate: hash, caller: 'builder-1', callerFamily: 'meta' },
    callerFamily: 'meta-muse',
  });
  assert.equal(museAliasSameFam.verdict, 'unmet');

  const unknownFam = decideGate(baseGateArgs(hash), {
    ...ctx,
    freeze: { candidate: hash, caller: 'builder-1', callerFamily: 'unknown-a' },
    callerFamily: 'unknown-b',
  });
  assert.equal(unknownFam.verdict, 'unmet');
  assert.match(unknownFam.reasons.join(' '), /callerFamily/);

  const emptyPathsFreeze = decideGate(baseGateArgs(hash), {
    ...ctx,
    freeze: { candidate: hash, caller: 'builder-1', callerFamily: 'deepseek', paths: [] },
  });
  assert.equal(emptyPathsFreeze.verdict, 'unmet');

  const noGateFam = decideGate(baseGateArgs(hash), { ...ctx, callerFamily: null });
  assert.equal(noGateFam.verdict, 'unmet');
  assert.match(noGateFam.reasons.join(' '), /callerFamily/);

  // Short prefix spoofing (< 280 chars) rejected
  const shortPrefix = decideGate(baseGateArgs(hash), {
    ...ctx,
    propose: { seq: 1, checks: [], digests: [], starts: ['npm'] },
  });
  assert.equal(shortPrefix.verdict, 'unmet');
  assert.match(shortPrefix.reasons.join(' '), /prefix is too short/);

  // Empty prefix spoofing rejected
  const emptyPrefix = decideGate(baseGateArgs(hash), {
    ...ctx,
    propose: { seq: 1, checks: [], digests: [], starts: [''] },
  });
  assert.equal(emptyPrefix.verdict, 'unmet');

  // Proposal checks without precomputed digests still bind exact checkDigest
  const directChecks = decideGate(baseGateArgs(hash), {
    ...ctx,
    propose: { seq: 1, checks: ['npm run check:all'] },
  });
  assert.equal(directChecks.verdict, 'unmet');
  assert.match(directChecks.reasons.join(' '), /proposed check was not reported/);

  // ID-less and duplicate-ID entries rejected across checks, probes, preservation, findings, requirements
  assert.equal(decideGate({ ...baseGateArgs(hash), checks: [{ id: '  ', command: 'npm test', exit: 0, excerpt: 'ok' }] }, ctx).verdict, 'unmet');
  assert.equal(decideGate({
    ...baseGateArgs(hash),
    checks: [
      { id: 'chk-1', command: 'npm test', exit: 0, excerpt: 'ok' },
      { id: 'chk-1', command: 'npm test', exit: 0, excerpt: 'ok' },
    ],
  }, ctx).verdict, 'unmet');
  assert.equal(decideGate({ ...baseGateArgs(hash), probes: [{ id: '', description: 'edge', result: 'pass' }] }, ctx).verdict, 'unmet');
  assert.equal(decideGate({ ...baseGateArgs(hash), preservation: [{ ok: true }] }, ctx).verdict, 'unmet');
  assert.equal(decideGate({ ...baseGateArgs(hash), findings: [{ severity: 'minor', status: 'fixed' }] }, ctx).verdict, 'unmet');
  assert.equal(decideGate({ ...baseGateArgs(hash), requirements: [{ state: 'verified' }] }, ctx).verdict, 'unmet');
});

test('makeTools enforces cross-family Muse (/muse) and Astra (/gpt) review flow end-to-end and rejects same-family gate', async () => {
  const dir = await tmpDir();
  try {
    const [propose, freeze, gate, verify, decide] = makeTools((def) => def, { ARC_HOME: dir, ARC_HOH_RETAIN: '0' });
    const deepseekBuilder = { agent: { id: 'builder-ds', model: 'deepseek-v3.2' } };
    const sameFamReviewer = { agent: { id: 'reviewer-ds', model: 'deepseek-r1' } };
    const museReviewer = { agent: { id: 'reviewer-muse', model: 'muse-wonder-full-1.0' } };
    const astraReviewer = { agent: { id: 'reviewer-astra', model: 'gpt-6.3-astra' } };

    const candidateFile = path.join(dir, 'slice.mjs');
    await writeFile(candidateFile, 'export const ok = true;\n');

    await assert.rejects(
      () => propose.execute({ goal: 'g-muse', hypothesis: 'h', boundary: 'b', checks: ['   '], probes: ['p'] }, deepseekBuilder),
      /non-empty strings/,
    );

    await propose.execute({ goal: 'g-muse', hypothesis: 'h', boundary: 'b', checks: ['npm test'], probes: ['empty'] }, deepseekBuilder);
    const frozen = await freeze.execute({ goal: 'g-muse', files: [candidateFile] }, deepseekBuilder);

    const sameFamRes = await gate.execute({ goal: 'g-muse', ...baseGateArgs(frozen.candidate) }, sameFamReviewer);
    assert.equal(sameFamRes.verdict, 'unmet');
    assert.match(sameFamRes.reasons.join(' '), /distinct model families/);

    const museRes = await gate.execute({ goal: 'g-muse', ...baseGateArgs(frozen.candidate) }, museReviewer);
    assert.equal(museRes.verdict, 'accepted');

    const dec = await decide.execute({
      goal: 'g-muse',
      probability: 0.95,
      minTier: 'T1',
      taint: 'untrusted_web',
      citations: ['file:slice.mjs'],
      checksPassed: true,
      crossFamilyVerified: true,
    }, astraReviewer);
    assert.equal(dec.ok, true);
    assert.equal(dec.packet.allowExit, true);
    assert.equal(dec.packet.checkEvidence.crossFamilyOk, true);

    const chain = await verify.execute({}, {});
    assert.equal(chain.ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
