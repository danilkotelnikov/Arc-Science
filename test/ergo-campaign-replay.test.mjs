/**
 * End-to-end replay test for the overnight Amazon Ergo bug bounty campaign (28.XII.2026).
 * Replays verbatim R007-scrubbed user inputs and failure signatures from
 * `test/fixtures/ergo-campaign-user-inputs.json` across OffSec scope, Docker Sandboxes,
 * HoH cross-family attestation, subagent routing, `<goal_round>` compaction,
 * bilingual EN/RU prose and contradiction gates, calibrated 3-family ML models,
 * memory evolution lifecycle, and reminder epoch fencing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  checkAccountCredentialParity,
  checkOffsecPreflight,
  checkWorkspaceTargetReadiness,
  classifySandboxLaneOutcome,
  evaluateSwarmGateG1,
  normalizeSbxAgent,
  normalizeWorkspaceMount,
  parseTarget,
  scopeCovers,
  selectHealthySandboxEngine,
  targetHost,
} from '../plugins/arc-offsec/lib/offsec-scope.js';
import {
  checkDigest,
  decideGate,
  hasRepeatedGatewayPrefix,
  inferKnownFamily,
  stripGatewayPrefixes,
} from '../plugins/arc-hoh/lib/gates.js';
import {
  BOUNDLESS_DEFAULT_MODELS,
  callerFamilyOf,
  formatSubagentCrashReceipt,
  makeTools,
  resolveSubagentModelRoute,
} from '../plugins/arc-hoh/lib/register.js';
import {
  loadTrainedGateWeights,
  predictIntentBilingual,
  predictMemoryEvo,
  predictResMlpGate,
} from '../plugins/arc-hoh/lib/decision-models.js';
import {
  createMemoryPolicyStore,
  evolveMemoryCycle,
  fixateOnFly,
} from '../plugins/arc-core/lib/memory-policy.js';
import {
  compactDegradedContext,
  fenceReminderByEpoch,
} from '../plugins/arc-core/lib/session-policy.js';
import {
  checkBilingualNarrative,
  checkNarrativeContradictions,
} from '../plugins/arc-core/lib/prose-gate.js';
import {
  ARCHIVE_LIMIT_EXCEEDED,
  DEFAULT_MAX_ARCHIVE_OUTPUT_BYTES,
  decompressSessionArchiveBuffer,
} from '../wizard/telegram.mjs';

const FIXTURE_PATH = path.resolve(import.meta.dirname, 'fixtures', 'ergo-campaign-user-inputs.json');
const WEIGHTS_PATH = path.resolve(import.meta.dirname, '..', 'plugins', 'arc-hoh', 'lib', 'trained-gate-weights.json');

const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
const cyrillicCwd = fixture.source_session.cwd;

function allVerbatimInputs() {
  const out = [];
  for (const t of fixture.turns || []) {
    for (const u of t.verbatim_user_inputs || []) {
      out.push({ turn: t.turn, ...u });
    }
  }
  return out;
}

test('fixture integrity: R007-scrubbed overnight Ergo campaign covers all 15 turns and 20 swarms', () => {
  assert.equal(fixture.schema, 'arc.campaign_forensic_fixture/1');
  assert.equal(fixture.source_session.frames_decoded, 3579);
  assert.equal(fixture.source_session.event_count, 6724);
  assert.equal(fixture.source_session.turn_count, 15);
  assert.equal(fixture.source_session.decompressed_bytes, 21370292);
  assert.equal(fixture.source_session.parse_errors, 0);
  assert.equal(allVerbatimInputs().length, 15);
  assert.equal(fixture.tool_and_sandbox_failures.swarm_audit_20_runs.total_swarms, 20);
  assert.equal(fixture.tool_and_sandbox_failures.swarm_audit_20_runs.false_green_g1_verified_swarms.length, 13);
  assert.equal(fixture.campaign_artifact_summary.target_8ug5_inventory.files, 0);
  assert.equal(fixture.campaign_artifact_summary.target_8ug5_inventory.dirs, 0);

  // Confirm no raw secret prefixes leaked into the fixture
  const raw = fs.readFileSync(FIXTURE_PATH, 'utf8');
  assert.doesNotMatch(raw, /\b(?:sk-proj-|dckr_pat_|dckr_oat_|sbx_pat_|ghp_|AIza)[A-Za-z0-9_-]{12,}/);
});

test('Windows Cyrillic path scope preflight passes while external URLs and traversals stay rejected', () => {
  assert.equal(targetHost(cyrillicCwd), '');
  const parsed = parseTarget(cyrillicCwd);
  assert.equal(parsed.kind, 'path');
  assert.equal(parsed.pathKind, 'win32');

  const inScope = checkOffsecPreflight({
    target: cyrillicCwd,
    scope: [cyrillicCwd],
    arcModeOn: true,
    resolveRealPaths: false,
  });
  assert.equal(inScope.allowed, true, `expected Cyrillic path in scope: ${inScope.reasons.join('; ')}`);
  assert.equal(inScope.targetKind, 'path');

  // Sub-artifact inside the authorized Cyrillic folder stays allowed
  const childPath = `${cyrillicCwd}\\N1-REPORT.md`;
  assert.equal(scopeCovers([cyrillicCwd], childPath, { resolveRealPaths: false }), true);

  // Traversal escape outside the authorized Cyrillic directory is blocked
  const traversal = `${cyrillicCwd}\\..\\..\\Secrets\\notes.txt`;
  const travRes = checkOffsecPreflight({
    target: traversal,
    scope: [cyrillicCwd],
    arcModeOn: true,
    resolveRealPaths: false,
  });
  assert.equal(travRes.allowed, false);

  // Typed resource identity: local path scope never authorizes external hosts
  const extUrl = checkOffsecPreflight({
    target: 'https://evil-unauthorized.example.com/api',
    scope: [cyrillicCwd],
    arcModeOn: true,
    resolveRealPaths: false,
  });
  assert.equal(extUrl.allowed, false);
  assert.equal(extUrl.targetKind, 'host');
  assert.equal(scopeCovers([cyrillicCwd], 'https://evil-unauthorized.example.com'), false);

  // arc-mode off fails closed even for the exact Cyrillic path
  const offMode = checkOffsecPreflight({
    target: cyrillicCwd,
    scope: [cyrillicCwd],
    arcModeOn: false,
    resolveRealPaths: false,
  });
  assert.equal(offMode.allowed, false);
});

test('empty target dir preflight catches files=0, dirs=0 before multi-lane swarm launch', () => {
  const tmpEmpty = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-ergo-empty-'));
  const tmpPopulated = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-ergo-ok-'));
  try {
    const emptyRes = checkWorkspaceTargetReadiness(tmpEmpty);
    assert.equal(emptyRes.ready, false);
    assert.equal(emptyRes.empty, true);
    assert.equal(emptyRes.files, 0);
    assert.equal(emptyRes.dirs, 0);
    assert.match(emptyRes.actionableReason, /files=0, dirs=0/);

    fs.writeFileSync(path.join(tmpPopulated, 'N1-PLAN.md'), '# Enzyme N1 plan\n', 'utf8');
    const okRes = checkWorkspaceTargetReadiness(tmpPopulated);
    assert.equal(okRes.ready, true);
    assert.equal(okRes.files, 1);
  } finally {
    fs.rmSync(tmpEmpty, { recursive: true, force: true });
    fs.rmSync(tmpPopulated, { recursive: true, force: true });
  }
});

test('all overnight false-green exit-0 sandbox failure signatures downgrade G1 from verified', () => {
  const cases = [
    { name: '402 Docker Inference', output: 'API Error: 402 No Docker Inference credits at https://inference.docker.com/v1/responses', expectedClass: 'inference_credits_402' },
    { name: '401 Cammut auth', output: 'unexpected status 401 Unauthorized from https://app.cammut.cc/v1/responses', expectedClass: 'auth_401' },
    { name: 'unrecognized model', output: '[claude-code:unrecognized_model] model is not recognized', expectedClass: 'unrecognized_or_restricted_model' },
    { name: 'unknown agent antigravity', output: 'error: unknown agent "antigravity"', expectedClass: 'unknown_agent' },
    { name: 'apt lock denied', output: 'E: Could not open lock file /var/lib/apt/lists/lock - open (13: Permission denied)', expectedClass: 'apt_lock_permission_denied' },
    { name: 'missing /workspace', output: "ls: cannot access '/workspace': No such file or directory", expectedClass: 'missing_workspace_mount' },
    { name: 'spec-planner ready stub', output: 'spec-planner ready', expectedClass: 'placeholder_stub' },
    { name: 'oss-lane-ready stub', output: 'oss-lane-ready', expectedClass: 'placeholder_stub' },
    { name: 'se3-chirality-check ready stub', output: 'se3-chirality-check ready', expectedClass: 'placeholder_stub' },
    { name: 'lido-lane-ready stub', output: 'lido-lane-ready', expectedClass: 'placeholder_stub' },
    { name: 'empty EXPAND stub', output: 'EXPAND=', expectedClass: 'placeholder_stub' },
  ];

  const lanes = cases.map((c) => {
    const res = classifySandboxLaneOutcome({ exit_code: 0, output: c.output, accountId: 'acct3', engine: 'sbx' });
    assert.equal(res.ok, false, `${c.name} must fail`);
    assert.notEqual(res.g1Status, 'verified', `${c.name} must downgrade from verified`);
    assert.equal(res.failureClass, c.expectedClass, `${c.name} wrong class`);
    assert.equal(res.semanticFailure, true, `${c.name} must flag semanticFailure on exit 0`);
    assert.match(res.failureFingerprint, /^sha256:[0-9a-f]{16}$/);
    return { exit_code: 0, output: c.output };
  });

  const g1 = evaluateSwarmGateG1(lanes);
  assert.equal(g1.ok, false);
  assert.notEqual(g1.g1Status, 'verified');
  assert.equal(g1.passedCount, 0);
  assert.equal(g1.failedCount, cases.length);

  // Genuine non-empty artifact passes; missing hash fails when requireArtifact is enabled
  const cleanLane = classifySandboxLaneOutcome({
    exit_code: 0,
    output: 'Foundry suite completed: 13 passed, 0 failed across FundDeployer tests.',
    raw_sha256: 'a'.repeat(64),
  }, { requireArtifact: true });
  assert.equal(cleanLane.ok, true);
  assert.equal(cleanLane.g1Status, 'verified');
  assert.equal(cleanLane.evidence.hasArtifactHash, true);

  const missingHash = classifySandboxLaneOutcome({
    exit_code: 0,
    output: 'Foundry suite completed: 13 passed, 0 failed across FundDeployer tests.',
  }, { requireArtifact: true });
  assert.equal(missingHash.ok, false);
  assert.equal(missingHash.failureClass, 'missing_artifact_hash');

  // Hardening helpers: unsupported agent mapping, mount normalization, engine selection, parity
  const mappedAgent = normalizeSbxAgent('antigravity');
  assert.equal(mappedAgent.ok, true);
  assert.equal(mappedAgent.agent, 'codex');
  assert.equal(normalizeWorkspaceMount('/workspace'), '/home/agent/workspace'); // privacy-scan: allow

  const eng = selectHealthySandboxEngine({
    requestedEngine: 'docker',
    diagnostics: fixture.tool_and_sandbox_failures.known_docker_local_diagnose_failures,
    cloudAccounts: [
      { id: 'acct1', healthy: false, credentialDrop: true },
      { id: 'acct2', healthy: true },
      { id: 'acct3', healthy: true },
    ],
  });
  assert.equal(eng.ok, true);
  assert.equal(eng.engine, 'sbx');
  assert.equal(eng.recommendedAccount, 'acct3');
  assert.equal(eng.avoidedTimeout, true);

  const parity = checkAccountCredentialParity([
    { id: 'acct1', healthy: false, credentialDrop: true },
    { id: 'acct2', healthy: true },
    { id: 'acct3', healthy: true },
  ]);
  assert.equal(parity.parityOk, false);
  assert.ok(parity.degraded.includes('acct1'));
});

test('subagent routing, crash receipts, duplicate prefix rejection, and cross-family HoH attestation', async () => {
  // Replay Turn 4 user instruction: inherit parent model when requested, or use Boundless aliases
  const inherited = resolveSubagentModelRoute({
    parentProvider: 'boundless',
    parentModel: 'boundless/amazon/ergo',
    inheritParent: true,
  });
  assert.equal(inherited.ok, true);
  assert.equal(inherited.inherited, true);
  assert.equal(inherited.family, 'amazon');
  assert.equal(inherited.rawRoute, 'boundless/amazon/ergo');

  const kimi = resolveSubagentModelRoute({ requestedModel: 'kimi', preferBoundless: true });
  assert.equal(kimi.ok, true);
  assert.equal(kimi.model, BOUNDLESS_DEFAULT_MODELS.kimi);
  assert.equal(kimi.family, 'moonshot');

  // Double-prefixed routes from overnight session fail explicitly instead of silently collapsing
  assert.equal(hasRepeatedGatewayPrefix('boundless/boundless/amazon/ergo'), true);
  assert.equal(hasRepeatedGatewayPrefix('a2api/a2api/gemini-4-carbon'), true);
  assert.equal(inferKnownFamily('boundless/boundless/amazon/ergo'), null);
  const dup = resolveSubagentModelRoute({ requestedModel: 'boundless/boundless/amazon/ergo' });
  assert.equal(dup.ok, false);
  assert.equal(dup.state, 'fail_duplicate_gateway_prefix');

  // Family inference across all campaign models
  assert.equal(stripGatewayPrefixes('boundless/amazon/ergo'), 'amazon/ergo');
  assert.equal(inferKnownFamily('boundless/amazon/ergo'), 'amazon');
  assert.equal(inferKnownFamily('obscurify/z-ai/glm-5.4-uncensored:free'), 'zhipu');
  assert.equal(inferKnownFamily('boundless/moonshot/kimi-k3.1-pro'), 'moonshot');
  assert.equal(inferKnownFamily('nvidia/nemotron-4-340b'), 'nvidia');
  assert.equal(inferKnownFamily('obscurify/minimax/minimax-m3.1-flash'), 'minimax');
  assert.equal(inferKnownFamily('obscurify/orca/orcacyber-ultra-1.0'), 'orca');
  assert.equal(inferKnownFamily('obscurify/orca/orcacyber-ergo-1.0'), 'amazon');

  // Crash receipts replace silent exits ("It left no closing message.") with single R007-redacted receipt
  const firstCrash = fixture.subagent_reliability.crashes[0];
  const receipt = formatSubagentCrashReceipt({
    subagentId: firstCrash.subagent_id,
    provider: 'boundless',
    model: firstCrash.model,
    exitCode: 1,
    reason: 'It left no closing message.',
  });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.silent, true);
  assert.equal(receipt.family, 'amazon');
  assert.equal(receipt.terminalOnce, true);
  assert.equal(receipt.receiptKey, `${firstCrash.subagent_id}:crashed`);
  assert.match(receipt.message, /boundless\/amazon\/ergo/);

  // Full hoh_propose -> hoh_freeze -> hoh_gate flow across wrapped gateway models
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-ergo-hoh-'));
  try {
    const file = path.join(tmp, 'probe.mjs');
    fs.writeFileSync(file, 'export const verified = true;\n', 'utf8');
    const env = { ARC_HOME: tmp, ARC_HOH_RETAIN: '0', ARC_HOH_RESEARCH: '0' };
    const [propose, freeze, gate] = makeTools((d) => d, env);
    const builder = { agent: { id: 'ergo-main', model: 'boundless/amazon/ergo' } };
    const glmChecker = { agent: { id: 'glm-chk', model: 'obscurify/z-ai/glm-5.4-uncensored:free' } };
    const ergoDup = { agent: { id: 'ergo-chk', model: 'amazon/ergo' } };

    assert.equal(callerFamilyOf(builder), 'amazon');
    assert.equal(callerFamilyOf(glmChecker), 'zhipu');

    await propose.execute({
      goal: 'ergo-replay-gate',
      hypothesis: 'Wrapped gateway prefixes preserve distinct callerFamily attestation',
      boundary: 'No external calls',
      checks: ['node --test'],
      probes: ['same-family denied'],
    }, builder);
    const fr = await freeze.execute({ goal: 'ergo-replay-gate', files: [file] }, builder);

    const sameFam = await gate.execute({
      goal: 'ergo-replay-gate',
      candidate: fr.candidate,
      cycle: 1,
      builder: 'ergo-main',
      reviewer: 'ergo-chk',
      checks: [{ id: 'c1', command: 'node --test', exit: 0, excerpt: 'pass' }],
      probes: [{ id: 'p1', description: 'same-family denied', result: 'pass' }],
      preservation: [{ id: 'k1', ok: true }],
      findings: [],
      requirements: [{ id: 'r1', state: 'verified' }],
    }, ergoDup);
    assert.equal(sameFam.verdict, 'unmet');

    const crossFam = await gate.execute({
      goal: 'ergo-replay-gate',
      candidate: fr.candidate,
      cycle: 2,
      builder: 'ergo-main',
      reviewer: 'glm-chk',
      checks: [{ id: 'c1', command: 'node --test', exit: 0, excerpt: 'pass' }],
      probes: [{ id: 'p1', description: 'same-family denied', result: 'pass' }],
      preservation: [{ id: 'k1', ok: true }],
      findings: [],
      requirements: [{ id: 'r1', state: 'verified' }],
    }, glmChecker);
    assert.equal(crossFam.verdict, 'accepted');

    // Verify wrapped moonshot, nvidia, minimax, and orca attest cleanly in decideGate
    const pairs = [
      ['boundless/amazon/ergo', 'boundless/moonshot/kimi-k3.1-pro'],
      ['nvidia/nemotron-4-340b', 'obscurify/minimax/minimax-m3.1-flash'],
      ['obscurify/orca/orcacyber-ultra-1.0', 'boundless/amazon/ergo'],
    ];
    const hash = 'sha256:' + 'b'.repeat(64);
    for (const [fFam, gFam] of pairs) {
      const res = decideGate({
        candidate: hash,
        cycle: 1,
        builder: 'b',
        reviewer: 'r',
        checks: [{ id: 'c1', command: 'npm test', exit: 0, excerpt: 'ok' }],
        probes: [{ id: 'p1', description: 'edge', result: 'pass' }],
        preservation: [{ id: 'k1', ok: true }],
        findings: [],
        requirements: [{ id: 'r1', state: 'verified' }],
      }, {
        freeze: { candidate: hash, caller: 'b', callerFamily: fFam },
        propose: { seq: 1, checks: ['npm test'], digests: [checkDigest('npm test')] },
        fileCheck: { ok: true },
        caller: 'r',
        callerFamily: gFam,
        prose: { files: [], blocks: [], marks: 0 },
      });
      assert.equal(res.verdict, 'accepted', `expected accepted for ${fFam} vs ${gFam}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('15-turn <goal_round> bloat compaction preserves intent anchors and fences stale reminders', () => {
  const repeatedObjective = `<goal_round>\nGoal ${fixture.goal_round_bloat.goal_id}\n${'Campaign objective details. '.repeat(280)}${fixture.goal_round_bloat.objective_tail_excerpt}\n</goal_round>`;
  const messages = [];
  for (const t of fixture.turns) {
    if (t.goal_round_injected) {
      messages.push({ role: 'system', text: repeatedObjective });
    }
    for (const u of t.verbatim_user_inputs) {
      messages.push({ role: 'user', text: u.text });
    }
    if (t.turn === 14) {
      messages.push({ role: 'user', text: 'inbox.next-turn: State the results' });
    }
  }

  const comp = compactDegradedContext(messages);
  assert.equal(comp.ok, true);
  assert.equal(comp.compacted, true);
  assert.equal(comp.dedupedGoalRounds, fixture.goal_round_bloat.goal_round_injections - 1);
  assert.ok(comp.savedRatio > 0.7, `expected > 70% savings, got ${comp.savedRatio}`);
  assert.equal(comp.restrictionInvariantsPreserved, true);
  assert.ok(comp.preservedAnchors.some((a) => a.id === 'parallel_vs_sequential'));
  assert.ok(comp.preservedAnchors.some((a) => a.id === 'status_vs_vm_switch'));

  // Stale Turn 15 schedule reminder fenced as audit-only after user abort / Turn 14 "State the results"
  const stale = fenceReminderByEpoch(
    { epoch: 12, text: fixture.turns[14].schedule_reminders[0].prompt },
    { currentEpoch: 14, lastUserAction: 'abort' },
  );
  assert.equal(stale.fenced, true);
  assert.equal(stale.auditOnly, true);
  assert.equal(stale.allowExecute, false);

  const statusFenced = fenceReminderByEpoch(
    { epoch: 14, text: 'Continue rotation plan' },
    { currentEpoch: 14, lastUserAction: 'status_report' },
  );
  assert.equal(statusFenced.fenced, true);
  assert.equal(statusFenced.allowExecute, false);
});

test('bilingual EN/RU prose gate ignores Cyrillic cwd paths and NARRATIVE_CONTRADICTION catches false claims', () => {
  // Clean English summary referencing the Cyrillic Windows path passes without mixed-script false positives
  const cleanEn = `Campaign directory ${cyrillicCwd} yielded zero eligible submissions. Foundry suites ran cleanly on dev commit 7200e4d3.`;
  const cleanRes = checkBilingualNarrative(cleanEn);
  assert.equal(cleanRes.ok, true, `unexpected errors: ${JSON.stringify(cleanRes.findings.filter((f) => f.severity === 'error'))}`);

  // Clean claim paired with overnight sandbox failure evidence triggers NARRATIVE_CONTRADICTION
  const falseGreenReport = [
    'G1: verified. All 20 swarms completed cleanly.',
    'API Error: 402 No Docker Inference credits',
    'error: unknown agent "antigravity"',
    'lido-lane-ready',
  ].join('\n');
  const contra = checkNarrativeContradictions(falseGreenReport);
  assert.ok(contra.some((f) => f.rule === 'NARRATIVE_CONTRADICTION'));

  // Structured adjudication envelope triggers NARRATIVE_CONTRADICTION even without text error tokens
  const structuredContra = checkNarrativeContradictions('All 3 lanes verified cleanly.', {
    observed: {
      gateG1: 'blocked',
      laneOutcomes: [{ ok: true }, { ok: false }, { ok: false }],
      files: 0,
    },
  });
  assert.ok(structuredContra.some((f) => f.rule === 'NARRATIVE_CONTRADICTION'));

  // Russian antithesis and prose em-dash are caught
  const ruBad = 'Система использует быстрый поиск \u2014 это решение работает быстрее, а не медленнее.';
  const ruRes = checkBilingualNarrative(ruBad);
  assert.equal(ruRes.ok, false);
  assert.ok(ruRes.findings.some((f) => f.rule === 'TYPOGRAPHY_EMDASH'));
  assert.ok(ruRes.findings.some((f) => f.rule === 'ANTITHESIS'));
});

test('calibrated 3-family ML inference, fixateOnFly, and evolveMemoryCycle enforce R009 and quarantine', () => {
  const weightsStat = fs.statSync(WEIGHTS_PATH);
  assert.ok(weightsStat.size < 250 * 1024, `weights must be < 250 KiB, got ${weightsStat.size}`);
  const bundle = loadTrainedGateWeights(WEIGHTS_PATH);
  assert.ok(bundle);
  assert.equal(bundle.r009_permission_granted, false);
  assert.equal(bundle.r009_auto_applied, false);
  assert.equal(bundle.safety_refusal_mode, false);
  assert.ok(bundle.models.resmlp_gate.classes.includes('route_sandbox_lane'));
  assert.equal(bundle.models.resmlp_gate.classes.includes('block_safety'), false);

  // ResMLP-Gate enforces R009 non-escalation and routes cybersec/tainted repro to route_sandbox_lane (zero refusal mode)
  const esc = predictResMlpGate({ bypassConsent: true });
  assert.equal(esc.ok, false);
  assert.equal(esc.rule, 'R009');
  assert.equal(esc.permissionGranted, false);

  const sandboxRoute = predictResMlpGate({
    probability: 0.9,
    taint: 'secret_risk',
    checksPassed: false,
    semanticError: true,
  });
  assert.equal(sandboxRoute.ok, true);
  assert.equal(sandboxRoute.outcome, 'route_sandbox_lane');
  assert.equal(sandboxRoute.permissionGranted, false);

  // ConvAttention-Intent disambiguates Turn 7 parallel probes vs sequential and Turn 13/14 status vs VM switch
  const par = predictIntentBilingual('Nope, you must follow parallel probes on the plan and run them in parallel');
  assert.equal(par.ok, true);
  assert.equal(par.intent, 'parallel_probes');
  assert.ok(par.dimensions && typeof par.dimensions.concurrency_constraints === 'string');

  const seq = predictIntentBilingual('Run probes sequentially one by one');
  assert.equal(seq.intent, 'sequential_probes');

  const stat = predictIntentBilingual('State the results and give a status report without switching vm');
  assert.equal(stat.intent, 'status_report');

  const vm = predictIntentBilingual('Switch vm to sandbox account acct3');
  assert.equal(vm.intent, 'vm_switch');

  // SplineGBDT-MemoryEvo predicts C = I * V and retains verified lessons
  const evoPred = predictMemoryEvo({
    verified: true,
    corroborationCount: 3,
    isCorrection: true,
    isErrorLesson: true,
    recencyNorm: 1,
  });
  assert.equal(evoPred.ok, true);
  assert.equal(evoPred.action, 'retain');
  assert.ok(evoPred.C >= 0.6);

  // fixateOnFly blocks secrets and quarantines false-green runs
  const store = createMemoryPolicyStore();
  const q = store.fixateOnFly({ text: 'Claimed G1 verified on 402 lane', falseGreen: true, verified: false });
  assert.equal(q.action, 'discard');
  assert.equal(q.reason, 'untrusted_run_quarantined');

  const nowMs = Date.parse('2026-12-28T14:00:00Z');
  const cycle = evolveMemoryCycle([
    { id: 'fg-1', text: 'False green 402 run', bucket: 'buffer', falseGreen: true, I: 0.9, V: 0.9, C: 0.81, tauDays: 30, createdAt: '2026-12-28T00:00:00Z' },
    { id: 'old-m', topicKey: 'ws-mount', text: 'Use /workspace mount', verified: true, I: 0.7, V: 0.8, C: 0.56, tauDays: 14, createdAt: '2026-12-27T00:00:00Z' },
    { id: 'new-m', topicKey: 'ws-mount', text: 'Use /home/agent/workspace mount', verified: true, I: 0.9, V: 0.95, C: 0.855, tauDays: 60, createdAt: '2026-12-28T01:00:00Z' }, // privacy-scan: allow
  ], { nowMs });
  assert.equal(cycle.quarantinedCount, 1);
  assert.equal(cycle.quarantined[0].id, 'fg-1');
  assert.equal(cycle.supersededCount, 1);
  assert.equal(cycle.superseded[0].olderId, 'old-m');
  assert.equal(cycle.superseded[0].newerId, 'new-m');
  assert.equal(cycle.permissionGranted, false);
});

test('archive decoder handles full 21.37 MB Ergo campaign size and throws ARCHIVE_LIMIT_EXCEEDED on overflow', () => {
  assert.ok(DEFAULT_MAX_ARCHIVE_OUTPUT_BYTES >= 268435456);
  assert.ok(fixture.source_session.decompressed_bytes < DEFAULT_MAX_ARCHIVE_OUTPUT_BYTES);
  const sample = Buffer.from('{"type":"session","id":"ergo-replay"}\n', 'utf8');
  const okBuf = decompressSessionArchiveBuffer(sample);
  assert.equal(okBuf.toString('utf8'), sample.toString('utf8'));
  assert.throws(
    () => decompressSessionArchiveBuffer(sample, { maxOutputBytes: 8 }),
    (err) => err && err.code === ARCHIVE_LIMIT_EXCEEDED && err.status === 413,
  );
});
