import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeTools } from '../lib/register.js';
import { traceView } from '../lib/trace.js';
import { ledgerFile } from '../lib/gates.js';
import {
  discoverLiveProfileRoutes,
  planSubagentDispatch,
  readCalibrationRecords,
  readSimRules,
  readRsiSummary,
} from '../lib/rsi.js';

const tmpDir = () => mkdtemp(path.join(os.tmpdir(), 'arc-hoh-rsi-'));

test('discoverLiveProfileRoutes inspects grant presence without leaking secrets (R007) and planSubagentDispatch enforces leases and PACE compute parity', async () => {
  const dir = await tmpDir();
  try {
    const desktopDir = path.join(dir, 'profiles', 'desktop');
    await mkdir(desktopDir, { recursive: true });
    // Fake credential records: include a raw secret value to prove R007 never leaks it
    await writeFile(path.join(desktopDir, '.credentials.yaml'), [
      'records:',
      '  llm-pi-ai/google-ai-ultra:',
      '    kind: grant',
      '    value: "ya29.SUPER_SECRET_TOKEN_NEVER_EXPOSE"', // privacy-scan: allow
      '  llm-pi-ai/meta:',
      '    kind: grant',
      '    value: "muse_SUPER_SECRET_KEY_NEVER_EXPOSE"', // privacy-scan: allow
    ].join('\n'));
    await writeFile(path.join(desktopDir, 'cordis.patch.yml'), [
      'plugins:',
      '  - id: antigravity-route',
      '    config:',
      '      provider: antigravity',
      '      model: agy:gemini-4-carbon-high',
    ].join('\n'));

    const live = await discoverLiveProfileRoutes({ ARC_HOME: dir }, dir);
    const serialized = JSON.stringify(live);
    assert.ok(!serialized.includes('SUPER_SECRET'), 'R007: secret values must never appear in route discovery');
    assert.ok(live.families.includes('google'), 'detects live google family');
    assert.ok(live.families.includes('meta'), 'detects live meta (Muse Code) family');
    assert.ok(live.providers.includes('google-ai-ultra'));
    assert.ok(live.providers.includes('meta'));

    // Fewer than two live configured families fails closed without inventing unconfigured routes
    const singleFamilyFail = planSubagentDispatch({
      role: 'builder',
      kind: 'build',
      agentId: 'sub-single-fam',
      liveRoutes: { providers: ['meta'], families: ['meta'], routesByFamily: { meta: ['meta/muse-wonder-full-1.0'] } },
    });
    assert.equal(singleFamilyFail.ok, false);
    assert.equal(singleFamilyFail.state, 'fail_insufficient_live_routes');

    // Cross-family subagent dispatch plan with exclusive write lease
    const plan1 = planSubagentDispatch({
      role: 'builder',
      kind: 'build',
      agentId: 'sub-builder-1',
      files: ['lib/oauth-patches.mjs'],
      maxTokens: 16384,
      liveRoutes: live,
      computeParity: {
        singleAgentScore: 0.72,
        multiAgentScore: 0.89,
        singleAgentTokens: 12000,
        multiAgentTokens: 18000,
        attentionTurns: 1,
      },
    });
    assert.equal(plan1.ok, true);
    assert.equal(plan1.permissionGranted, false);
    assert.notEqual(plan1.pair.builder.family, plan1.pair.checker.family, 'builder and checker must be cross-family');
    assert.equal(plan1.builderSubagent.taint, 'untrusted_subagent');
    assert.equal(plan1.leases.acquired.length, 1);

    // Conflicting write lease from another subagent on the same file fails closed
    const conflict = planSubagentDispatch({
      role: 'builder',
      kind: 'build',
      agentId: 'sub-builder-2',
      files: ['lib/oauth-patches.mjs'],
      maxTokens: 8192,
      liveRoutes: live,
      leaseTable: plan1.leaseTable,
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.state, 'fail_lease_conflict');

    // Wasteful multi-agent fan-out with more tokens and zero score gain fails PACE compute parity (arXiv:2611.17610)
    const wasteful = planSubagentDispatch({
      role: 'builder',
      kind: 'build',
      agentId: 'sub-builder-3',
      maxTokens: 8192,
      liveRoutes: live,
      computeParity: {
        singleAgentScore: 0.85,
        multiAgentScore: 0.85,
        singleAgentTokens: 10000,
        multiAgentTokens: 25000,
        attentionTurns: 1,
      },
    });
    assert.equal(wasteful.ok, false);
    assert.equal(wasteful.state, 'fail_compute_parity');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('closed-loop RSI & Harness^2: hoh_gate resolves calibration predictions, rewrites CRSI cammut.sim/1 rules by root cause, hydrates carry-over on hoh_propose, and exposes RSI summary in traceView', async () => {
  const dir = await tmpDir();
  try {
    const retainedNotes = [];
    const desktopDir = path.join(dir, 'profiles', 'desktop');
    await mkdir(desktopDir, { recursive: true });
    await writeFile(path.join(desktopDir, '.credentials.yaml'), [
      'records:',
      '  llm-pi-ai/google-ai-ultra:',
      '    kind: grant',
      '  llm-pi-ai/meta:',
      '    kind: grant',
    ].join('\n'));
    const env = { ARC_HOME: dir, ARC_AGY_CLI_PATH: 'none' };
    const [propose, freeze, gate, verify, decide] = makeTools((def) => def, env, {
      retain: async (note) => { retainedNotes.push(note); return true; },
    });
    const googleBuilder = { agent: { id: 'builder-g', model: 'gemini-4-neon' } };
    const museReviewer = { agent: { id: 'reviewer-m', model: 'muse-wonder-full-1.0' } };

    const targetFile = path.join(dir, 'feature.mjs');
    await writeFile(targetFile, 'export const v = 1;\n');

    // Task 1: Propose -> Decide (logs pending prediction) -> Freeze -> Unmet Gate (missing probe & failed check)
    const p1 = await propose.execute({
      goal: 'rsi-loop-1',
      hypothesis: 'Wire one-click OAuth',
      boundary: 'Do not touch user secrets',
      checks: ['npm test'],
      probes: ['expired token refresh'],
    }, googleBuilder);
    assert.equal(p1.seq, 1);

    const d1 = await decide.execute({
      goal: 'rsi-loop-1',
      probability: 0.9,
      minTier: 'T1',
      taint: 'clean',
      citations: ['arXiv:2610.14224'],
      checksPassed: false,
    }, googleBuilder);
    assert.equal(d1.packet.permissionGranted, false);
    assert.ok(d1.subagentPlan.ok);
    assert.equal(d1.subagentPlan.leases.dryRun, true, 'hoh_decide checks lease conflicts in dry-run mode without holding 15m write locks');

    // hoh_decide enforces PACE computeParity when supplied
    const badParityDecide = await decide.execute({
      goal: 'rsi-loop-1',
      probability: 0.9,
      minTier: 'T1',
      taint: 'clean',
      citations: ['arXiv:2611.17610'],
      computeParity: { singleAgentScore: 0.9, multiAgentScore: 0.88, singleAgentTokens: 5000, multiAgentTokens: 12000 },
    }, googleBuilder);
    assert.equal(badParityDecide.ok, false);
    assert.equal(badParityDecide.packet.action, 'block_compute_parity');

    // Freeze rejects wasteful PACE compute parity if explicitly violated
    await assert.rejects(
      () => freeze.execute({
        goal: 'rsi-loop-1',
        files: [targetFile],
        computeParity: { singleAgentScore: 0.9, multiAgentScore: 0.85, singleAgentTokens: 5000, multiAgentTokens: 9000 },
      }, googleBuilder),
      /compute parity/i,
    );

    const fr1 = await freeze.execute({
      goal: 'rsi-loop-1',
      files: [targetFile],
      composedProbes: ['expired token refresh'],
      computeParity: { singleAgentScore: 0.8, multiAgentScore: 0.94, singleAgentTokens: 5000, multiAgentTokens: 7000 },
    }, googleBuilder);

    const unmetGate = await gate.execute({
      goal: 'rsi-loop-1',
      candidate: fr1.candidate,
      cycle: 1,
      builder: 'builder-g',
      reviewer: 'reviewer-m',
      checks: [{ id: 'c1', command: 'npm test', exit: 1, excerpt: '1 failing test' }],
      probes: [],
      preservation: [{ id: 'pres-1', ok: true }],
      findings: [],
      requirements: [{ id: 'req-1', state: 'verified' }],
    }, museReviewer);
    assert.equal(unmetGate.verdict, 'unmet');

    // Verify closed-loop RSI resolved the prediction to actual = 0 and distilled CRSI cammut.sim/1 rules in place
    const calAfterFail = await readCalibrationRecords(env);
    assert.equal(calAfterFail.length, 1);
    assert.equal(calAfterFail[0].actual, 0);
    assert.equal(calAfterFail[0].goal, 'rsi-loop-1');

    const simRules1 = await readSimRules(env);
    assert.ok(simRules1.some((r) => r.schema === 'cammut.sim/1' && r.rootCause === 'missing_probe' && r.confidence < 0.6));
    assert.ok(simRules1.some((r) => r.schema === 'cammut.sim/1' && r.rootCause === 'failed_check' && r.confidence < 0.6));
    assert.equal(retainedNotes.some((n) => n.tags.includes('lesson:hoh-crsi')), false, 'first unconfirmed failure stays local until recurring or confirmed fixed');
    assert.ok(retainedNotes[retainedNotes.length - 1].tags.includes('hoh:slice'), 'gate slice verdict remains final retain entry');

    // Triggering the same root cause again rewrites the rule in place (occurrences: 2, confidence >= 0.6) and retains to Cammut
    await gate.execute({
      goal: 'rsi-loop-1',
      candidate: fr1.candidate,
      cycle: 2,
      builder: 'builder-g',
      reviewer: 'reviewer-m',
      checks: [{ id: 'c1', command: 'npm test', exit: 0, excerpt: 'all green' }],
      probes: [],
      preservation: [{ id: 'pres-1', ok: true }],
      findings: [],
      requirements: [{ id: 'req-1', state: 'verified' }],
    }, museReviewer);
    const simRules2 = await readSimRules(env);
    const missingProbeRules = simRules2.filter((r) => r.rootCause === 'missing_probe');
    assert.equal(missingProbeRules.length, 1, 'CRSI SIM rewrites active rule in place by root cause');
    assert.equal(missingProbeRules[0].occurrences, 2);
    assert.ok(missingProbeRules[0].confidence >= 0.6);
    assert.ok(retainedNotes.some((n) => n.tags.includes('lesson:hoh-crsi')), 'recurring confirmed CRSI SIM rule is retained to Cammut');

    // Task 2: Harness^2 cross-task carry-over hydrates active cammut.sim/1 rules (including activeRule text) on hoh_propose!
    const p2 = await propose.execute({
      goal: 'rsi-loop-2',
      hypothesis: 'Simplify OAuth and subagent routing',
      boundary: 'Preserve R007 and R009',
      checks: ['npm test'],
      probes: ['agy login status 0'],
    }, googleBuilder);
    assert.ok(Array.isArray(p2.carryOver) && p2.carryOver.length >= 1, 'hoh_propose hydrates confirmed CRSI SIM carry-over rules');
    assert.ok(p2.carryOver.some((r) => r.rootCause === 'missing_probe'));
    assert.match(propose.output.render({}, p2)[0].text, /Carry-over.*Execute and report at least one/i);

    // Complete Task 2 cleanly and confirm calibration resolves actual = 1 and traceView reports RSI metrics
    await decide.execute({
      goal: 'rsi-loop-2',
      probability: 0.85,
      minTier: 'T1',
      taint: 'clean',
      citations: ['arXiv:2611.18856'],
      checksPassed: false,
    }, googleBuilder);
    const fr2 = await freeze.execute({ goal: 'rsi-loop-2', files: [targetFile] }, googleBuilder);
    const okGate = await gate.execute({
      goal: 'rsi-loop-2',
      candidate: fr2.candidate,
      cycle: 1,
      builder: 'builder-g',
      reviewer: 'reviewer-m',
      checks: [{ id: 'c1', command: 'npm test', exit: 0, excerpt: '94 pass' }],
      probes: [{ id: 'p1', description: 'agy login status 0', result: 'pass' }],
      preservation: [{ id: 'pres-1', ok: true }],
      findings: [],
      requirements: [{ id: 'req-1', state: 'verified' }],
    }, museReviewer);
    assert.equal(okGate.verdict, 'accepted');

    const summary = await readRsiSummary(env);
    assert.equal(summary.resolvedCount, 2);
    assert.equal(typeof summary.brier, 'number');
    assert.equal(summary.simRuleCount, 2);

    const trace = await traceView(ledgerFile(env), () => 'brief', 20, env);
    assert.equal(trace.chain.ok, true);
    assert.equal(trace.rsi.resolvedCount, 2);
    assert.equal(trace.rsi.simRuleCount, 2);
    assert.equal((await verify.execute({}, {})).ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
