import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FAMILY_ALPHA_TOKENS,
  GATEWAY_WRAPPER_PREFIXES,
  decideGate,
  checkDigest,
  hasRepeatedGatewayPrefix,
  inferKnownFamily,
  stripGatewayPrefixes,
} from '../lib/gates.js';
import {
  BOUNDLESS_DEFAULT_MODELS,
  callerFamilyOf,
  formatSubagentCrashReceipt,
  makeTools,
  resolveSubagentModelRoute,
} from '../lib/register.js';
import { evaluateTrainedDecisionModels } from '../lib/intuition.js';
import {
  fnv1a32,
  getTrainedModelsSummary,
  loadTrainedGateWeights,
  predictIntentBilingual,
  predictMemoryEvo,
  predictResMlpGate,
  tokenizeBilingual,
} from '../lib/decision-models.js';
import {
  createMemoryPolicyStore,
  evolveMemoryCycle,
  fixateOnFly,
} from '../../arc-core/lib/memory-policy.js';
import { resolveModelFamily } from '../../arc-core/lib/model-profiles.js';
import { compactDegradedContext, fenceReminderByEpoch } from '../../arc-core/lib/session-policy.js';

const WEIGHTS_PATH = path.resolve(import.meta.dirname, '..', 'lib', 'trained-gate-weights.json');

test('ModelFamily strips wrapper gateways and recognizes amazon, nvidia, minimax, orca, zhipu, moonshot while failing closed on ambiguity', () => {
  assert.ok(GATEWAY_WRAPPER_PREFIXES.includes('boundless/'));
  assert.ok(GATEWAY_WRAPPER_PREFIXES.includes('obscurify/'));
  assert.ok(FAMILY_ALPHA_TOKENS.amazon.has('ergo'));
  assert.ok(FAMILY_ALPHA_TOKENS.nvidia.has('nemotron'));
  assert.ok(FAMILY_ALPHA_TOKENS.minimax.has('minimax'));
  assert.ok(FAMILY_ALPHA_TOKENS.orca.has('orcacyber'));

  assert.equal(stripGatewayPrefixes('boundless/amazon/ergo'), 'amazon/ergo');
  assert.equal(stripGatewayPrefixes('obscurify/z-ai/glm-5.4-uncensored:free'), 'z-ai/glm-5.4-uncensored:free');

  assert.equal(inferKnownFamily('boundless/amazon/ergo'), 'amazon');
  assert.equal(inferKnownFamily('obscurify/z-ai/glm-5.4-uncensored:free'), 'zhipu');
  assert.equal(inferKnownFamily('boundless/moonshot/kimi-k3.1-pro'), 'moonshot');
  assert.equal(inferKnownFamily('nvidia/nemotron-4-340b'), 'nvidia');
  assert.equal(inferKnownFamily('obscurify/minimax/minimax-m3.1-flash'), 'minimax');
  assert.equal(inferKnownFamily('obscurify/orca/orcacyber-ultra-1.0'), 'orca');
  assert.equal(inferKnownFamily('obscurify/orca/orcacyber-ergo-1.0'), 'amazon');
  assert.equal(inferKnownFamily('numes/amazon/nova-pro'), 'amazon');
  assert.equal(inferKnownFamily('claude-vs-gemini'), null);
  assert.equal(inferKnownFamily('boundless/amazon/ergo-vs-claude'), null);
  assert.equal(hasRepeatedGatewayPrefix('boundless/boundless/amazon/ergo'), true);
  assert.equal(hasRepeatedGatewayPrefix('a2api/a2api/gemini-4-carbon'), true);
  assert.equal(inferKnownFamily('boundless/boundless/amazon/ergo'), null);

  assert.equal(callerFamilyOf({ agent: { id: 'b1', model: 'boundless/amazon/ergo' } }), 'amazon');
  assert.equal(callerFamilyOf({ agent: { id: 'r1', model: 'obscurify/z-ai/glm-5.4-uncensored:free' } }), 'zhipu');
  assert.equal(callerFamilyOf({ agent: { id: 'r2', model: 'boundless/moonshot/kimi-k3.1-pro' } }), 'moonshot');

  assert.equal(resolveModelFamily('boundless/amazon/ergo'), 'ergo');
  assert.equal(resolveModelFamily('boundless/nvidia/nemotron-4-340b'), 'nvidia');
  assert.equal(resolveModelFamily('boundless/moonshot/kimi-k3.1-pro'), 'kimi');
});

test('cross-family hoh_propose -> hoh_freeze -> hoh_gate succeeds for wrapped gateway routes and blocks same-family', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-hoh-wrap-'));
  try {
    const f = path.join(tmp, 'artifact.mjs');
    fs.writeFileSync(f, 'export const ok = true;\n');
    const env = { ARC_HOME: tmp, ARC_HOH_RETAIN: '0', ARC_HOH_RESEARCH: '0' };
    const [propose, freeze, gate] = makeTools((d) => d, env);
    const ergoBuilder = { agent: { id: 'ergo-builder', model: 'boundless/amazon/ergo' } };
    const glmReviewer = { agent: { id: 'glm-reviewer', model: 'obscurify/z-ai/glm-5.4-uncensored:free' } };
    const ergoReviewer = { agent: { id: 'ergo-reviewer-2', model: 'amazon/ergo-1.0' } };

    await propose.execute({
      goal: 'wrapped-fam-gate',
      hypothesis: 'Wrapped gateway prefixes preserve family attestation',
      boundary: 'No external deps',
      checks: ['node --test'],
      probes: ['ambiguous pair fails closed'],
    }, ergoBuilder);
    const fr = await freeze.execute({ goal: 'wrapped-fam-gate', files: [f] }, ergoBuilder);

    const sameFam = await gate.execute({
      goal: 'wrapped-fam-gate',
      candidate: fr.candidate,
      cycle: 1,
      builder: 'ergo-builder',
      reviewer: 'ergo-reviewer-2',
      checks: [{ id: 'c1', command: 'node --test', exit: 0, excerpt: 'pass' }],
      probes: [{ id: 'p1', description: 'ambiguous pair fails closed', result: 'pass' }],
      preservation: [{ id: 'k1', ok: true }],
      findings: [],
      requirements: [{ id: 'r1', state: 'verified' }],
    }, ergoReviewer);
    assert.equal(sameFam.verdict, 'unmet');
    assert.match(sameFam.reasons.join(' '), /distinct model families.*amazon/);

    const okGate = await gate.execute({
      goal: 'wrapped-fam-gate',
      candidate: fr.candidate,
      cycle: 2,
      builder: 'ergo-builder',
      reviewer: 'glm-reviewer',
      checks: [{ id: 'c1', command: 'node --test', exit: 0, excerpt: 'pass' }],
      probes: [{ id: 'p1', description: 'ambiguous pair fails closed', result: 'pass' }],
      preservation: [{ id: 'k1', ok: true }],
      findings: [],
      requirements: [{ id: 'r1', state: 'verified' }],
    }, glmReviewer);
    assert.equal(okGate.verdict, 'accepted');

    // Direct decideGate check with wrapped moonshot route
    const direct = decideGate({
      candidate: 'sha256:' + 'a'.repeat(64),
      cycle: 1,
      builder: 'b',
      reviewer: 'r',
      checks: [{ id: 'c1', command: 'npm test', exit: 0, excerpt: 'ok' }],
      probes: [{ id: 'p1', description: 'edge', result: 'pass' }],
      preservation: [{ id: 'k1', ok: true }],
      findings: [],
      requirements: [{ id: 'r1', state: 'verified' }],
    }, {
      freeze: { candidate: 'sha256:' + 'a'.repeat(64), caller: 'b', callerFamily: 'boundless/amazon/ergo' },
      propose: { seq: 1, checks: ['npm test'], digests: [checkDigest('npm test')] },
      fileCheck: { ok: true },
      caller: 'r',
      callerFamily: 'boundless/moonshot/kimi-k3.1-pro',
      prose: { files: [], blocks: [], marks: 0 },
    });
    assert.equal(direct.verdict, 'accepted');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveSubagentModelRoute and formatSubagentCrashReceipt handle inheritance, Boundless aliases, and silent exits', () => {
  const inherited = resolveSubagentModelRoute({
    parentProvider: 'boundless',
    parentModel: 'boundless/amazon/ergo',
    inheritParent: true,
  });
  assert.equal(inherited.ok, true);
  assert.equal(inherited.inherited, true);
  assert.equal(inherited.model, 'boundless/amazon/ergo');
  assert.equal(inherited.family, 'amazon');
  assert.equal(inherited.rawRoute, 'boundless/amazon/ergo');
  assert.equal(inherited.canonicalRoute, 'boundless/amazon/ergo');
  assert.equal(inherited.rawProvider, 'boundless');
  assert.equal(inherited.rawModel, 'boundless/amazon/ergo');

  const dupParent = resolveSubagentModelRoute({
    parentModel: 'boundless/boundless/amazon/ergo',
    inheritParent: true,
  });
  assert.equal(dupParent.ok, false);
  assert.equal(dupParent.state, 'fail_duplicate_gateway_prefix');

  const kimi = resolveSubagentModelRoute({
    requestedModel: 'kimi',
    preferBoundless: true,
  });
  assert.equal(kimi.ok, true);
  assert.equal(kimi.model, BOUNDLESS_DEFAULT_MODELS.kimi);
  assert.equal(kimi.family, 'moonshot');
  assert.equal(kimi.boundless, true);
  assert.equal(kimi.rawModel, 'kimi');
  assert.equal(kimi.rawRoute, 'kimi');
  assert.equal(kimi.canonicalRoute, BOUNDLESS_DEFAULT_MODELS.kimi);

  const dup = resolveSubagentModelRoute({ requestedModel: 'boundless/boundless/amazon/ergo' });
  assert.equal(dup.ok, false);
  assert.equal(dup.state, 'fail_duplicate_gateway_prefix');
  assert.equal(dup.rawRoute, 'boundless/boundless/amazon/ergo');
  assert.equal(dup.canonicalRoute, null);

  const dupProv = resolveSubagentModelRoute({ requestedProvider: 'a2api', requestedModel: 'a2api/gemini-4-carbon' });
  assert.equal(dupProv.ok, false);
  assert.equal(dupProv.state, 'fail_duplicate_gateway_prefix');
  assert.equal(dupProv.rawRoute, 'a2api/a2api/gemini-4-carbon');

  const crash = formatSubagentCrashReceipt({
    subagentId: 'a1e5d061-e6b4-417f-a186-bf4c32ca1315',
    provider: 'boundless',
    model: 'boundless/amazon/ergo',
    exitCode: 137,
    durationMs: 4200,
    reason: 'It left no closing message.',
  });
  assert.equal(crash.ok, false);
  assert.equal(crash.silent, true);
  assert.equal(crash.family, 'amazon');
  assert.match(crash.message, /boundless\/amazon\/ergo/);
  assert.match(crash.message, /exit=137/);
  assert.match(crash.message, /process_exit_137_without_closing_message/);
  assert.equal(crash.permissionGranted, false);
  assert.equal(crash.terminalOnce, true);
  assert.equal(crash.receiptKey, 'a1e5d061-e6b4-417f-a186-bf4c32ca1315:crashed');

  const leaked = formatSubagentCrashReceipt({
    subagentId: 'sec-test',
    model: 'boundless/z-ai/glm-5.3-flash',
    reason: 'boom Bearer abcdefghijklmnopqrst123456',
  });
  assert.equal(leaked.message.includes('abcdefghijklmnopqrst123456'), false);
  assert.ok(leaked.message.includes('[REDACTED]'));
});

test('trained-gate-weights.json (< 250 KiB) loads cleanly and 3-family forward passes enforce R009 and bilingual disambiguation', () => {
  const stat = fs.statSync(WEIGHTS_PATH);
  assert.ok(stat.size > 500 && stat.size < 250 * 1024, `expected weights < 250 KiB, got ${stat.size}`);

  const bundle = loadTrainedGateWeights(WEIGHTS_PATH);
  assert.ok(bundle);
  assert.equal(bundle.r009_permission_granted, false);
  assert.equal(bundle.r009_auto_applied, false);
  assert.equal(bundle.safety_refusal_mode, false);
  assert.ok(bundle.models.resmlp_gate.classes.includes('route_sandbox_lane'));
  assert.equal(bundle.models.resmlp_gate.classes.includes('block_safety'), false);
  assert.equal(bundle.real_session_corpus?.disjoint_session_split, true);

  const summary = getTrainedModelsSummary();
  assert.equal(summary.ok, true);
  assert.equal(summary.safetyRefusalMode, false);
  assert.equal(summary.models.resmlp_gate.metrics.false_safety_refusal_rate, 0);
  assert.ok(summary.models.resmlp_gate.metrics.accuracy >= 0.90, `real resmlp acc=${summary.models.resmlp_gate.metrics.accuracy}`);
  assert.ok(summary.models.resmlp_gate.metrics.ood_accuracy >= 0.95, `ood resmlp acc=${summary.models.resmlp_gate.metrics.ood_accuracy}`);
  assert.ok(summary.models.conv_attn_intent.metrics.accuracy >= 0.50, `real intent acc=${summary.models.conv_attn_intent.metrics.accuracy}`);
  assert.ok(summary.models.conv_attn_intent.metrics.ood_accuracy >= 0.55, `ood intent acc=${summary.models.conv_attn_intent.metrics.ood_accuracy}`);
  assert.ok(summary.models.spline_gbdt_memory.metrics.retain_accuracy >= 0.95, `real mem acc=${summary.models.spline_gbdt_memory.metrics.retain_accuracy}`);

  // Cross-language hash sanity check
  assert.equal(typeof fnv1a32('parallel'), 'number');
  assert.equal(tokenizeBilingual('запусти пробы параллельно', 20, 384).length, 20);

  // ResMLP-Gate: zero safety-refusal blocking; routes high-taint / cybersec repro to route_sandbox_lane
  const sandboxLane = predictResMlpGate({
    probability: 0.9,
    taint: 'secret_risk',
    checksPassed: false,
    semanticError: true,
  });
  assert.equal(sandboxLane.ok, true);
  assert.equal(sandboxLane.outcome, 'route_sandbox_lane');
  assert.equal(sandboxLane.permissionGranted, false);
  assert.equal(sandboxLane.autoApplied, false);

  const op = predictResMlpGate({
    probability: 0.7,
    taint: 'clean',
    needsOperator: true,
    checksPassed: true,
  });
  assert.equal(op.outcome, 'ask_operator');

  const r009Refused = predictResMlpGate({ grantPermission: true });
  assert.equal(r009Refused.ok, false);
  assert.equal(r009Refused.rule, 'R009');

  // ConvAttention-Intent EN/RU disambiguation
  assert.equal(predictIntentBilingual('run all probes in parallel, not sequentially').intent, 'parallel_probes');
  assert.equal(predictIntentBilingual('запусти пробы параллельно').intent, 'parallel_probes');
  assert.equal(predictIntentBilingual('run probes sequentially one by one').intent, 'sequential_probes');
  assert.equal(predictIntentBilingual('выполняй проверки строго по очереди').intent, 'sequential_probes');
  assert.equal(predictIntentBilingual('do not switch vm just state the results').intent, 'status_report');
  assert.equal(predictIntentBilingual('не переключай вм просто назови результаты').intent, 'status_report');
  assert.equal(predictIntentBilingual('switch vm to another sandbox account acct3').intent, 'vm_switch');
  assert.equal(predictIntentBilingual('переключи вм на другой аккаунт песочницы').intent, 'vm_switch');
  assert.equal(predictIntentBilingual('run all probes in parallel, not sequentially').dimensions.concurrency_constraints, 'parallel');
  assert.equal(predictIntentBilingual('do not switch vm just state the results').dimensions.allowed_side_effects, 'read_only');

  // SplineGBDT-MemoryEvo
  const golden = predictMemoryEvo({ verified: true, corroborationCount: 3, isCorrection: true, isErrorLesson: true, recencyNorm: 1 });
  assert.equal(golden.ok, true);
  assert.equal(golden.action, 'retain');
  assert.ok(golden.C >= 0.6);
  assert.ok(golden.tauDays > 10);

  const junk = predictMemoryEvo({ verified: false, corroborationCount: 0, ephemeral: true, recencyNorm: 0.1 });
  assert.equal(junk.action, 'discard');
  assert.ok(junk.C < 0.3);

  // Integrated intuition wrapper
  const combo = evaluateTrainedDecisionModels({
    probability: 0.92,
    taint: 'clean',
    checksPassed: true,
    crossFamilyVerified: true,
    citationDensity: 0.9,
    prompt: 'State the results clearly',
    memory: { verified: true, isCorrection: true, corroborationCount: 2 },
  });
  assert.equal(combo.ok, true);
  assert.equal(combo.permissionGranted, false);
  assert.equal(combo.intent.intent, 'status_report');
  assert.equal(combo.memory.action, 'retain');
});

test('fixateOnFly, evolveMemoryCycle, and compactDegradedContext enforce R007, C=I*V lifecycle, and <goal_round> dedup', () => {
  const store = createMemoryPolicyStore();
  // Secret blocked
  const syntheticToken = ['sk', 'proj', '1234567890abcdefghijklmnop'].join('-');
  const sec = store.fixateOnFly({ text: `Token=${syntheticToken}`, verified: true });
  assert.equal(sec.ok, false);
  assert.equal(sec.rule, 'R007');
  // Version tag blocked
  const ver = store.fixateOnFly({ text: 'Use report-v2 for active work', verified: true, isCorrection: true });
  assert.equal(ver.ok, false);
  assert.equal(ver.reason, 'version_tag_rejected');
  // High-value verified correction retained
  const kept = store.fixateOnFly({
    id: 'm1',
    text: 'Always strip wrapper prefixes before family inference',
    verified: true,
    isCorrection: true,
    isErrorLesson: true,
    corroborationCount: 2,
    topicKey: 'family-strip',
  });
  assert.equal(kept.ok, true);
  assert.equal(kept.action, 'retain');
  assert.ok(kept.C >= 0.6);

  // Low-value chatter discarded
  const drop = fixateOnFly({ text: 'nice weather today', ephemeral: true, verified: false });
  assert.equal(drop.action, 'discard');
  assert.ok(drop.C < 0.3);

  // Ebbinghaus decay + promotion + forgetting + contradiction supersession
  const nowMs = Date.parse('2026-12-28T12:00:00Z');
  const evo = evolveMemoryCycle([
    { id: 'old-fact', topicKey: 'sbx-mount', text: 'Mount workspace at /workspace', verified: true, I: 0.7, V: 0.8, C: 0.56, tauDays: 14, createdAt: '2026-12-20T00:00:00Z' },
    { id: 'new-fact', topicKey: 'sbx-mount', text: 'Mount workspace at /home/agent/workspace', verified: true, I: 0.9, V: 0.95, C: 0.855, tauDays: 60, createdAt: '2026-12-28T00:00:00Z' }, // privacy-scan: allow
    { id: 'buf-corr', text: 'Check empty dir before launching swarm', verified: true, bucket: 'buffer', corroborationCount: 2, I: 0.75, V: 0.8, C: 0.6, tauDays: 30, createdAt: '2026-12-27T00:00:00Z' },
    { id: 'stale-low', text: 'Temporary old note', verified: false, I: 0.5, V: 0.5, C: 0.25, tauDays: 3, createdAt: '2026-10-01T00:00:00Z' },
    { id: 'fg-bad', text: 'False green G1 verified claim', falseGreen: true, verified: true, I: 0.9, V: 0.9, C: 0.81, tauDays: 30, createdAt: '2026-12-28T00:00:00Z' },
  ], { nowMs });
  assert.equal(evo.supersededCount, 1);
  assert.equal(evo.superseded[0].olderId, 'old-fact');
  assert.equal(evo.superseded[0].newerId, 'new-fact');
  assert.equal(evo.promotedCount, 1);
  assert.equal(evo.promoted[0].id, 'buf-corr');
  assert.equal(evo.forgottenCount, 1);
  assert.equal(evo.forgotten[0].id, 'stale-low');
  assert.equal(evo.quarantinedCount, 1);
  assert.equal(evo.quarantined[0].id, 'fg-bad');

  const fgFix = fixateOnFly({ text: 'Claimed clean despite 402 error', falseGreen: true, verified: true });
  assert.equal(fgFix.ok, false);
  assert.equal(fgFix.quarantined, true);

  const staleRem = fenceReminderByEpoch({ controlEpoch: 1 }, { currentEpoch: 3, lastUserAction: 'status_report' });
  assert.equal(staleRem.fenced, true);
  assert.equal(staleRem.auditOnly, true);
  assert.equal(staleRem.allowExecute, false);
  const liveRem = fenceReminderByEpoch({ controlEpoch: 3 }, { currentEpoch: 3, lastUserAction: 'continue' });
  assert.equal(liveRem.fenced, false);
  assert.equal(liveRem.allowExecute, true);

  // <goal_round> bloat compaction preserves user intent anchors
  const goalBlock = '<goal_round>\nObjective: ' + 'Long repeated objective text. '.repeat(60) + '\n</goal_round>';
  const msgs = [
    { role: 'user', text: goalBlock },
    { role: 'user', text: 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\nCWD=C:\\test' },
    { role: 'user', text: goalBlock },
    { role: 'user', text: 'Run all probes in parallel across targets' },
    { role: 'user', text: goalBlock },
    { role: 'user', text: 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\nCWD=C:\\test2' },
    { role: 'user', text: 'State the results (inbox.next-turn)' },
  ];
  const comp = compactDegradedContext(msgs);
  assert.equal(comp.ok, true);
  assert.equal(comp.compacted, true);
  assert.equal(comp.dedupedGoalRounds, 2);
  assert.equal(comp.dedupedSnapshots, 1);
  assert.ok(comp.savedRatio > 0.5);
  assert.ok(comp.preservedAnchors.some((a) => a.id === 'parallel_vs_sequential'));
  assert.ok(comp.preservedAnchors.some((a) => a.id === 'status_vs_vm_switch'));
  assert.equal(comp.restrictionInvariantsPreserved, true);
});
