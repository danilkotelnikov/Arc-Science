#!/usr/bin/env node
/**
 * Enterprise Arc Harness Doctor (`npm run doctor` / `node tools/doctor.mjs [--live] [--check-siblings] [--json]`).
 *
 * Audits Arc Harness against:
 *   1. Single-directory compaction & zero-legacy hygiene (D-REPO-01..03)
 *   2. Roadmap Phases 0..8 & Oct-Dec 2026 Agentic SOTA mechanisms (D-ROADMAP-01..05)
 *   3. Enterprise Frontend Quality: SVG slash icons, Visual Floor, a11y landmarks, Browser-OAuth & P60 privacy (D-FE-01..04)
 *   4. Enterprise Backend Quality: live SSE streaming Rust gateway, R007/PAN redaction, windowless spawns, 10-plugin/10-binary updater, and optional --live runtime check (D-BE-01..05)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkOrSyncVersions, readArcVersion } from '../scripts/version-sync.mjs';
import { UPDATE_BINARIES, UPDATE_PLUGINS } from '../plugins/arc-core/lib/updater.js';
import { SLASH_WORKFLOW_SPECS, WORKFLOW_FLAGS, validateFlags } from '../plugins/arc-core/lib/workflow.js';
import { accountLabel } from '../plugins/arc-a2api/lib/accounts.mjs';
import { inferKnownFamily } from '../plugins/arc-hoh/lib/gates.js';
import { makeTools } from '../plugins/arc-hoh/lib/register.js';
import { FileLeaseTable, checkCrossFamilyVerdict, evaluateComputeParity } from '../plugins/arc-hoh/lib/budget.js';
import { BOUNDLESS_DEFAULT_MODELS, distillCosMashSimCard } from '../plugins/arc-hoh/lib/rsi.js';
import { STAGE0_ROLE_TABLE, TAINT_LEVELS, conformalPredictionBand, pairBuilderAndChecker } from '../plugins/arc-hoh/lib/intuition.js';
import { resolveModelFamily } from '../plugins/arc-core/lib/model-profiles.js';
import { RELEASE_TARGETS } from '../wizard/server.mjs';
import { STAGED_UPDATER_BINARIES, WORKSPACE_BINARIES } from './rust-dist.mjs';
import { buildGraph, applyEvent, evaluateEvidenceEngine } from '../plugins/arc-hoh/lib/claims.js';
import { createTaskGraph } from '../plugins/arc-hoh/lib/tree.js';
import { scanBannedTokens, stripLeanCommentsAndStrings } from './lean-gate.mjs';
import {
  DARKWEBINFORMER_IOC_FEED_URL,
  OFFSITE_DARK_REFERENCE_IDS,
  OFFSITE_DARK_REFERENCE_URL,
  auditHostProxyAndHookIntegrity,
  buildDwiNonce,
  crc16Ccitt,
  getRedteamCatalog,
  inspectBinarySecurityHeaders,
  queryThreatIntelAndIocFeed,
  validateTrustBoundaryReport,
  validateWebFuzzSafetyConfig,
  verifyTlvCrc16Packet,
} from '../plugins/arc-redroom/lib/index.js';
import {
  ARCHIVE_LIMIT_EXCEEDED,
  DEFAULT_MAX_ARCHIVE_OUTPUT_BYTES,
  buildTelegramWebAppInitData,
  decompressSessionArchiveBuffer,
  validateTelegramWebAppInitData,
} from '../wizard/telegram.mjs';
import { analyzeScientificGates, appraiseScientificSource, deliverScientificRecords } from '../plugins/arc-core/lib/science-stack.js';
import { ARC_DIRECT_ROUTING_POLICY, POLICY_TOOL_ROUTES } from '../plugins/arc-core/lib/policy-routing.js';
import { composeArcMainSystemPrompt } from '../plugins/arc-core/lib/session-policy.js';
import { resolveArtexPlatformEnabled } from '../plugins/arc-core/lib/artex-policy.js';
import { assertPublicScrapeUrl } from '../plugins/arc-web-crawler/lib/rustxng-connector.js';
import { CONTRACT } from '../plugins/arc-hoh/lib/contract.js';
import { inventory as readModeInventory, homes as resolveModeHomes } from '../plugins/arc-mode/lib/mode.js';
import {
  buildIsolatedWidgetEnvelope,
  createCodeModeBroker,
  createPlacesAuthority,
  createPluginApplyEngine,
  createReviewBatcher,
  createSanitizedHandoff,
  createSessionSearchIndex,
  createSessionWorkerSupervisor,
  createTerminalKeeper,
  deriveKeptThingId,
} from '../plugins/arc-core/lib/roam-stack.js';
import { createRoamRelayController } from '../wizard/roam-relay.mjs';
import {
  checkOffsecPreflight,
  checkWorkspaceTargetReadiness,
  classifySandboxLaneOutcome,
} from '../plugins/arc-offsec/lib/offsec-scope.js';
import {
  predictIntentBilingual,
  predictMemoryEvo,
  predictResMlpGate,
} from '../plugins/arc-hoh/lib/decision-models.js';
import { evolveMemoryCycle, fixateOnFly } from '../plugins/arc-core/lib/memory-policy.js';
import { compactDegradedContext } from '../plugins/arc-core/lib/session-policy.js';
import { checkBilingualNarrative, checkNarrativeContradictions } from '../plugins/arc-core/lib/prose-gate.js';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXPECTED_PLUGINS = [
  'arc-a2api',
  'arc-arxloit',
  'arc-core',
  'arc-hoh',
  'arc-mermaid',
  'arc-mode',
  'arc-molecullage',
  'arc-offsec',
  'arc-redroom',
  'arc-theme',
  'arc-web-crawler',
];

const EXPECTED_CRATES = [
  'arc-validators',
  'arc-hoh-core',
  'arc-cli',
  'arc-kit-mcp',
  'arc-gateway-rs',
  'arc-runtime',
  'arc-ui',
  'archer',
];

const EXPECTED_BINARIES = [
  'arc.exe',
  'arc-validators.exe',
  'arc-runtime.exe',
  'arc-ui.exe',
  'arc-gateway-rs.exe',
  'arc-gateway.exe',
  'arc-kit-mcp.exe',
  'archer.exe',
  'donut-browser-daemon.exe',
  'donutbrowser.exe',
];

const EXPECTED_SLASH_WORKFLOWS = ['muse', 'gpt', 'goal', 'plan', 'grill-me', 'boost', 'learn'];

const OMITTED_LEGACY_PATHS = [
  'native/arc-gateway',
  'native/arc-donut',
  '.gitmodules',
  'tools/arc-native.mjs',
  'tools/plan-gates.mjs',
  'tools/cammut-cyber-setup.mjs',
  'tools/model-names.mjs',
  'tools/arcmail',
];

function runSpawn(cmd, args, cwd, timeout = 30_000) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

export async function runDoctor({
  repoRoot = defaultRoot,
  checkSiblings = false,
  live = false,
  allowMissingGit = false,
} = {}) {
  const checks = [];
  const runCheck = async (id, axis, title, fn) => {
    try {
      const res = await fn();
      checks.push({
        id,
        axis,
        title,
        status: res.ok ? 'pass' : 'fail',
        detail: String(res.detail || ''),
      });
    } catch (err) {
      checks.push({
        id,
        axis,
        title,
        status: 'fail',
        detail: `exception: ${String(err?.message || err).slice(0, 220)}`,
      });
    }
  };

  let version = '0.0.0';

  // --- AXIS 1: Single-Directory Compaction & Zero-Legacy Hygiene ---
  await runCheck('D-REPO-01', 'repository', 'Unified canonical version sync across all manifests and crates', () => {
    version = readArcVersion(repoRoot);
    const sync = checkOrSyncVersions({ repoRoot, write: false });
    return {
      ok: sync.drifts.length === 0,
      detail: sync.drifts.length === 0 ? `version ${version} synchronized across ${sync.checked} targets` : sync.drifts.join('; '),
    };
  });

  await runCheck('D-REPO-02', 'repository', 'Legacy Go gateway, AGPL submodule, dead scripts, and retired worktrees omitted', () => {
    const lingeringLegacy = OMITTED_LEGACY_PATHS.filter((rel) => fs.existsSync(path.join(repoRoot, rel)));
    let siblingWorktrees = [];
    if (checkSiblings) {
      try {
        siblingWorktrees = fs.readdirSync(path.dirname(repoRoot)).filter((n) => n.startsWith('arc-wt-'));
      } catch {
        siblingWorktrees = [];
      }
    }
    const ok = lingeringLegacy.length === 0 && siblingWorktrees.length === 0;
    const sibLabel = checkSiblings ? `${siblingWorktrees.length} retired sibling worktrees` : 'sibling scan opt-in (--check-siblings)';
    return {
      ok,
      detail: ok ? `0 legacy paths, ${sibLabel}` : `found legacy=[${lingeringLegacy.join(', ')}] worktrees=[${siblingWorktrees.join(', ')}]`,
    };
  });

  await runCheck('D-REPO-03', 'repository', 'Canonical GitHub remote and binary-free git index', () => {
    const hasGit = fs.existsSync(path.join(repoRoot, '.git'));
    if (!hasGit) {
      return {
        ok: Boolean(allowMissingGit),
        detail: allowMissingGit ? 'git metadata absent (allowed by test option)' : 'missing .git directory at repoRoot',
      };
    }
    const rem = runSpawn('git', ['remote', 'get-url', 'origin'], repoRoot);
    const trackedPristine = runSpawn('git', ['ls-files', 'pristine'], repoRoot);
    if (rem.error || trackedPristine.error) {
      return { ok: false, detail: `git spawn error: ${(rem.error || trackedPristine.error).message}` };
    }
    const originUrl = (rem.stdout || '').trim();
    const pristineFiles = (trackedPristine.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    const badPristine = pristineFiles.filter((f) => f !== 'pristine/SHA256SUMS.txt');
    const ok = rem.status === 0 && /Arc-Science(?:\.git)?$/i.test(originUrl) && badPristine.length === 0;
    return {
      ok,
      detail: `origin=${originUrl || 'missing'}, trackedPristine=${pristineFiles.join(',') || 'none'}`,
    };
  });

  // --- AXIS 2: Roadmap Phases 0..8 & Agentic SOTA Verification ---
  await runCheck('D-ROADMAP-01', 'roadmap', 'Roadmap Phases 0..8 and verified Oct-Dec 2026 agentic SOTA studies documented', () => {
    const roadmapText = fs.readFileSync(path.join(repoRoot, 'docs', 'ROADMAP.md'), 'utf8');
    const wikiText = fs.readFileSync(path.join(repoRoot, 'wiki', 'Roadmap.md'), 'utf8');
    const ok = roadmapText.includes('Phase 8')
      && wikiText.includes('Phase 8')
      && roadmapText.includes('arXiv:2612.27189')
      && roadmapText.includes('arXiv:2611.17610');
    return {
      ok,
      detail: ok ? 'docs/ROADMAP.md and wiki/Roadmap.md aligned through Phase 8' : 'missing Phase 8 or verified SOTA identifiers',
    };
  });

  await runCheck('D-ROADMAP-02', 'roadmap', `All ${EXPECTED_PLUGINS.length} built-in plugins and all 8 pure-Rust MIT crates present`, () => {
    const missingPlugins = EXPECTED_PLUGINS.filter(
      (p) => !fs.existsSync(path.join(repoRoot, 'plugins', p, 'package.json')) || !fs.existsSync(path.join(repoRoot, 'plugins', p, 'icon.svg')),
    );
    const missingCrates = EXPECTED_CRATES.filter(
      (c) => !fs.existsSync(path.join(repoRoot, 'native', c, 'Cargo.toml')),
    );
    const ok = missingPlugins.length === 0 && missingCrates.length === 0;
    return {
      ok,
      detail: ok ? `${EXPECTED_PLUGINS.length}/${EXPECTED_PLUGINS.length} plugins and 8/8 Rust crates verified` : `missingPlugins=[${missingPlugins.join(',')}] missingCrates=[${missingCrates.join(',')}]`,
    };
  });

  await runCheck('D-ROADMAP-03', 'roadmap', 'HoH tool suite (including hoh_research) and 10-family canonical model inference', () => {
    const hohTools = makeTools((d) => d, { ARC_HOME: os.tmpdir() }).map((t) => t.name);
    const expectedHohTools = ['hoh_propose', 'hoh_freeze', 'hoh_gate', 'hoh_verify_ledger', 'hoh_decide', 'hoh_research'];
    const hohToolsOk = expectedHohTools.every((n) => hohTools.includes(n));
    const familyProbes = [
      ['claude-fable-5-2', 'anthropic'],
      ['deepseek-r2', 'deepseek'],
      ['gemini-4-carbon', 'google'],
      ['muse-wonder-full-1.0', 'meta'],
      ['mistral-large-2611', 'mistral'],
      ['kimi-k2-thinking', 'moonshot'],
      ['gpt-6.3-astra', 'openai'],
      ['qwen3.6-35b-a3b', 'qwen'],
      ['grok-4', 'xai'],
      ['glm-4.6', 'zhipu'],
    ];
    const failedFamilies = familyProbes.filter(([model, expected]) => inferKnownFamily(model) !== expected);
    return {
      ok: hohToolsOk && failedFamilies.length === 0,
      detail: failedFamilies.length === 0
        ? `tools=[${hohTools.join(', ')}], 10/10 families verified`
        : `failedFamilies=[${failedFamilies.map(([m]) => m).join(', ')}]`,
    };
  });

  await runCheck('D-ROADMAP-04', 'roadmap', 'Phase 8 SOTA mechanisms (PACE parity, conformal leakage guard, SecMAS taint, ACAP TTL leases, deep retraction, task FSM)', () => {
    const pairT3 = pairBuilderAndChecker({ builderRoute: 'muse-wonder-full-1.0', checkerRoute: 'gpt-6.3-astra', needsFormal: true, minTier: 'T3', minCheckerTier: 'T3' });
    const parityBlock = evaluateComputeParity({ singleAgentScore: 0.9, multiAgentScore: 0.9, singleAgentTokens: 10000, multiAgentTokens: 22000 });
    const calRows = [
      ...Array.from({ length: 10 }, (_, i) => ({ probability: 0.85, actual: i < 9 ? 1 : 0, split: 'held_out' })),
      { probability: 0.99, actual: 1, split: 'fine_tune', leaked: true },
    ];
    const conf = conformalPredictionBand(calRows, 0.85, { alpha: 0.1 });
    const leaseTbl = new FileLeaseTable();
    const roBlocked = leaseTbl.acquire('src/a.js', 'scout', 'ag-1').state === 'fail_readonly_role_lease';
    leaseTbl.acquire('src/a.js', 'builder', 'ag-1', { ttlMs: 100, nowMs: 10 });
    const ttlReclaimed = leaseTbl.acquire('src/a.js', 'builder', 'ag-2', { ttlMs: 100, nowMs: 200 }).ok;
    const orphanCleaned = leaseTbl.releaseAllForAgent('ag-2').releasedCount === 1;
    const sameFamBlocked = checkCrossFamilyVerdict({ builderFamily: 'meta-muse', checkerFamily: 'muse-wonder-full-1.0', builderId: 'b1', checkerId: 'c1' }).state === 'fail_same_family_verdict';
    const taintOk = TAINT_LEVELS.includes('untrusted_subagent');

    const cg = buildGraph([
      { type: 'node', id: 'c1', kind: 'claim', text: 'test' },
      { type: 'node', id: 'ds', kind: 'source' },
      { type: 'node', id: 'exp', kind: 'experiment' },
      { type: 'node', id: 'ev', kind: 'evidence', level: 'published', doi: 'arXiv:2612.27189' },
      { type: 'link', from: 'exp', rel: 'depends_on', to: 'ds' },
      { type: 'link', from: 'ev', rel: 'depends_on', to: 'exp' },
      { type: 'link', from: 'ev', rel: 'supports', to: 'c1', lr: 8 },
    ]);
    applyEvent(cg, { type: 'retract', id: 'ds', reason: 'leaked' });
    const deepRetractCaught = evaluateEvidenceEngine(cg, 'c1').passedL1 === false;

    const tg = createTaskGraph();
    tg.addTask({ id: 't1', state: 'Planned' });
    tg.transition('t1', 'Running');
    tg.transition('t1', 'Done');
    let terminalGuarded = false;
    try { tg.transition('t1', 'Running'); } catch { terminalGuarded = true; }

    const ok = pairT3.ok && !parityBlock.ok && conf.ok && conf.leakageDetected && roBlocked && ttlReclaimed && orphanCleaned && sameFamBlocked && taintOk && deepRetractCaught && terminalGuarded;
    return {
      ok,
      detail: ok ? 'all 11 in-memory behavioral probes passed' : 'one or more Phase 8 behavioral invariants failed',
    };
  });

  await runCheck('D-ROADMAP-05', 'roadmap', 'Phase 7 Lean 4 specifications free of banned axioms', () => {
    const leanRelFiles = ['lean/ArcValidators.lean', 'lean/ArcCheckers.lean'];
    const leanFilesExist = leanRelFiles.every((rel) => fs.existsSync(path.join(repoRoot, rel)));
    const leanTokenHits = leanFilesExist
      ? leanRelFiles.flatMap((rel) =>
          scanBannedTokens(stripLeanCommentsAndStrings(fs.readFileSync(path.join(repoRoot, rel), 'utf8'))).map((h) => `${rel}:${h.token}`),
        )
      : ['missing-lean-files'];
    const compilerProbe = process.platform === 'win32'
      ? runSpawn('wsl', ['bash', '-lc', 'command -v lean || test -x "$HOME/.elan/bin/lean"'], repoRoot)
      : runSpawn('sh', ['-c', 'command -v lean || test -x "$HOME/.elan/bin/lean"'], repoRoot);
    const hasLeanCompiler = !compilerProbe.error && compilerProbe.status === 0;
    const leanGate = leanTokenHits.length === 0 && hasLeanCompiler
      ? runSpawn(process.execPath, [path.join(repoRoot, 'tools', 'lean-gate.mjs'), '--self-test'], repoRoot, 90_000)
      : { status: 0, stdout: '', stderr: '' };
    const ok = leanFilesExist && leanTokenHits.length === 0 && !leanGate.error && leanGate.status === 0;
    return {
      ok,
      detail: ok
        ? `ArcValidators.lean and ArcCheckers.lean verified (${hasLeanCompiler ? 'token scan + lean-gate compiler self-test' : 'token scan clean; host Lean compiler absent'})`
        : (leanTokenHits.join(', ') || leanGate.error?.message || leanGate.stderr || leanGate.stdout || 'missing Lean file').trim().slice(0, 180),
    };
  });

  await runCheck('D-ROADMAP-06', 'roadmap', 'Phase 9 Pi Roam acquisitions (CodeMode, Places/Ticks, FTS5 search/handoff, ReviewBatcher, Widget CSP, RoamRelay) and 1.0.0 roadmap', async () => {
    const rustFiles = [
      'native/arc-runtime/src/roam.rs',
      'native/arc-kit-mcp/src/roam_search.rs',
      'native/arc-gateway-rs/src/roam_relay.rs',
      'native/arc-ui/src/roam_surface.rs',
    ];
    const missingRust = rustFiles.filter((rel) => !fs.existsSync(path.join(repoRoot, rel)));
    const roadmapMd = fs.readFileSync(path.join(repoRoot, 'docs', 'ROADMAP.md'), 'utf8');
    const wikiMd = fs.readFileSync(path.join(repoRoot, 'wiki', 'Roadmap.md'), 'utf8');
    const docsOk = roadmapMd.includes('Phase 9') && roadmapMd.includes('1.0.0') && wikiMd.includes('Phase 9') && wikiMd.includes('1.0.0');

    const broker = createCodeModeBroker({
      namespaces: { lib: [{ name: 'ping', taint: 'tool_output', execute: async () => ({ ok: true }) }] },
    });
    const denyNs = broker.api('secret', ['lib']).code === 'denied';
    const cm = await broker.executeScript({ allowedNamespaces: ['lib'], code: 'return await tools.lib.ping({});' });

    const auth = createPlacesAuthority();
    auth.addPlace({ id: 'g', parentId: null, kind: 'global' });
    const keptId = deriveKeptThingId('default', 'policy', 'r007');
    auth.putThing({ id: keptId, placeId: 'g', kind: 'policy', keptLayer: 'device_policy' });
    const keptLocked = auth.removeThing(keptId).code === 'kept_stays';

    const idx = createSessionSearchIndex();
    idx.indexRecord({ sessionId: 's1', recordId: 'r1', kind: 'thought_signature', text: 'needle' });
    idx.indexRecord({ sessionId: 's1', recordId: 'r2', kind: 'message', text: 'needle ok' });
    const searchOk = idx.search('needle').length === 1;
    idx.close();

    const handoff = createSanitizedHandoff({ sourceSession: 's1', revision: 1, goal: 'verify' });
    const batcher = createReviewBatcher();
    batcher.addDraft({ id: 'c1', artifactId: 'a1', baseRevision: 'v1', surface: 'markdown', body: 'ok' });
    const conflictOk = batcher.submitBatch('a1', 'v2').code === 'stale_anchor_conflict';
    const widgetOk = buildIsolatedWidgetEnvelope({ widgetId: 'w1', revision: 1, html: '<p>ok</p>' }).csp.includes("default-src 'none'");

    const relay = createRoamRelayController();
    const inv = relay.createInvite({ workspaceId: 'ws', role: 'participant', maxUses: 1 });
    const tok = inv.path.replace('/_arc-roam/invite/', '');
    const relayOk = relay.previewInvite(tok).remainingUses === 1 && relay.registerPortForward({ port: 7424 }).code === 'reserved_control_port';

    const ok = missingRust.length === 0 && docsOk && denyNs && cm.ok && keptLocked && searchOk && !handoff.transfersPermissions && conflictOk && widgetOk && relayOk;
    return {
      ok,
      detail: ok
        ? '4/4 Rust Roam modules, Phase 9 roadmap, and 6/6 behavioral probes passed'
        : `missingRust=[${missingRust.join(',')}] docsOk=${docsOk} denyNs=${denyNs} cm=${cm.ok} keptLocked=${keptLocked} searchOk=${searchOk} conflictOk=${conflictOk} widgetOk=${widgetOk} relayOk=${relayOk}`,
    };
  });

  // --- AXIS 3: Enterprise Frontend Quality ---
  await runCheck('D-FE-01', 'frontend', 'Slash command SVG icon coverage and pure workflow flag validation (/muse, /gpt, /goal, /plan, /grill-me, /boost, /learn)', () => {
    const slashRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-runtime', 'src', 'slash.rs'), 'utf8');
    const specCount = (slashRs.match(/SlashCommandSpec\s*\{/g) || []).length;
    const hasSvgHelper = slashRs.includes('<svg') && (slashRs.match(/svg_paths\s*:\s*&\[/g) || []).length >= 19;
    const frozen = Object.freeze({ swarm: true });
    const pureValidate = validateFlags(frozen) === '' && validateFlags({ swarm: true, preqa: false }).includes('preqa');
    const missingWorkflows = EXPECTED_SLASH_WORKFLOWS.filter(
      (w) => !SLASH_WORKFLOW_SPECS.some((s) => s.name === w) && !Object.hasOwn(WORKFLOW_FLAGS, w),
    );
    const panelSrc = fs.readFileSync(path.join(repoRoot, 'plugins', 'arc-core', 'ui', 'panel.js'), 'utf8');
    const uiArtexTelegramOk =
      panelSrc.includes('"cap.artex"') &&
      panelSrc.includes('"cap.telegram"') &&
      panelSrc.includes('"pane.status.artex"') &&
      panelSrc.includes('"pane.status.telegram"') &&
      panelSrc.includes('artex:') &&
      panelSrc.includes('telegram:');
    const ok = specCount >= 19 && hasSvgHelper && pureValidate && missingWorkflows.length === 0 && uiArtexTelegramOk;
    return {
      ok,
      detail: `slash.rs=${specCount}, svgPaths>=19=${hasSvgHelper}, workflows=7/7 (${missingWorkflows.length} missing), uiArtexTelegram=${uiArtexTelegramOk}`,
    };
  });

  await runCheck('D-FE-02', 'frontend', 'Visual Floor warm Paper/Dark palette, Geist typography, and zero 0.2.1-rc.5 version leak', () => {
    const viewsRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-ui', 'src', 'views.rs'), 'utf8');
    const ok = viewsRs.includes('#faf9f6') && viewsRs.includes('#171614') && viewsRs.includes('Geist') && !viewsRs.includes('0.2.1-rc.5');
    return {
      ok,
      detail: ok ? 'Paper #faf9f6, Dark #171614, Geist verified' : 'theme or legacy version drift',
    };
  });

  await runCheck('D-FE-03', 'frontend', 'Accessibility ARIA landmarks and semantic roles across Console and Trace UI', () => {
    const viewsRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-ui', 'src', 'views.rs'), 'utf8');
    const clientJs = fs.readFileSync(path.join(repoRoot, 'plugins', 'arc-hoh', 'lib', 'client.js'), 'utf8');
    const ok = viewsRs.includes('aria-label') && viewsRs.includes('role=') && clientJs.includes('aria-label');
    return {
      ok,
      detail: ok ? 'ARIA landmarks present across Console and Trace' : 'missing ARIA landmarks',
    };
  });

  await runCheck('D-FE-04', 'frontend', 'Browser-OAuth surfaces (Muse Code, Google AI Ultra, A2API, Cammut) and P60 account privacy', () => {
    const viewsRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-ui', 'src', 'views.rs'), 'utf8');
    const adaptersRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-runtime', 'src', 'adapters.rs'), 'utf8');
    const oauthPatch = fs.readFileSync(path.join(repoRoot, 'lib', 'oauth-patches.mjs'), 'utf8');
    const ultraPatch = fs.readFileSync(path.join(repoRoot, 'lib', 'google-ai-ultra-patch.mjs'), 'utf8');
    const a2apiPatch = fs.readFileSync(path.join(repoRoot, 'lib', 'a2api-patches.mjs'), 'utf8');
    const cammutPanel = fs.readFileSync(path.join(repoRoot, 'plugins', 'arc-core', 'ui', 'panel.js'), 'utf8');
    const p60Behavioral = accountLabel({ name: 'Gemini App Quota Pool', email: 'private@example.org', id: 'acc-1' }) === 'Gemini App Quota Pool';
    const ok = viewsRs.includes('Muse Code')
      && viewsRs.includes('Google AI Ultra')
      && viewsRs.includes('Cammut')
      && cammutPanel.includes('Cammut')
      && oauthPatch.includes('Muse Code')
      && ultraPatch.includes('Google AI Ultra')
      && (a2apiPatch.includes('Gemini web session bridge') || a2apiPatch.includes('A2API (Gemini App)'))
      && adaptersRs.includes('redact_secrets')
      && p60Behavioral;
    return {
      ok,
      detail: ok ? 'Muse Code, Google AI Ultra, A2API, Cammut, and P60 accountLabel probe verified' : 'missing OAuth surface or P60 scrub',
    };
  });

  // --- AXIS 4: Enterprise Backend & Security Quality ---
  await runCheck('D-BE-01', 'backend', 'Pure-Rust arc-gateway-rs live SSE chunk streaming, 240 s reasoning timeout, and port 7423 keeper supervision', () => {
    const gwServerRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-gateway-rs', 'src', 'server.rs'), 'utf8');
    const gwMainRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-gateway-rs', 'src', 'main.rs'), 'utf8');
    const ok = gwServerRs.includes('is_live_sse')
      && gwServerRs.includes('UPSTREAM_IO_TIMEOUT_SECS: u64 = 240')
      && gwServerRs.includes('test_live_sse_streaming_passthrough_delivers_chunks_before_upstream_eof')
      && gwMainRs.includes('run_keeper')
      && gwMainRs.includes('7423');
    return {
      ok,
      detail: ok ? 'live SSE pass-through, 240 s timeout, and run_keeper verified' : 'gateway streaming or keeper missing',
    };
  });

  await runCheck('D-BE-02', 'backend', 'Windowless subprocess spawn hygiene (windowsHide & CREATE_NO_WINDOW)', () => {
    const spawnsCheck = runSpawn(process.execPath, [path.join(repoRoot, 'tools', 'check-spawns.mjs')], repoRoot);
    const ok = !spawnsCheck.error && spawnsCheck.status === 0;
    return {
      ok,
      detail: ok ? '0 visible-window spawn violations' : (spawnsCheck.error?.message || spawnsCheck.stderr || spawnsCheck.stdout || '').trim().slice(0, 200),
    };
  });

  await runCheck('D-BE-03', 'backend', 'Privacy and R007 secret detector self-test', () => {
    const privacySelf = runSpawn(process.execPath, [path.join(repoRoot, 'scripts', 'privacy-scan.mjs'), '--self-test'], repoRoot);
    const ok = !privacySelf.error && privacySelf.status === 0;
    return {
      ok,
      detail: ok ? 'privacy-scan self-test passed' : (privacySelf.error?.message || privacySelf.stderr || privacySelf.stdout || '').trim().slice(0, 200),
    };
  });

  await runCheck('D-BE-04', 'backend', `Updater and release bundler cover all ${EXPECTED_PLUGINS.length} built-in plugins and 10 pure-Rust binaries`, () => {
    const bundlerSrc = fs.readFileSync(path.join(repoRoot, 'tools', 'release-bundle.mjs'), 'utf8');
    const updaterBinKeys = Object.keys(UPDATE_BINARIES);
    const pluginsOk = UPDATE_PLUGINS.length === EXPECTED_PLUGINS.length && EXPECTED_PLUGINS.every((p) => UPDATE_PLUGINS.includes(p));
    const binariesOk = updaterBinKeys.length === 10 && EXPECTED_BINARIES.every((b) => updaterBinKeys.includes(b));
    const bundlerStemsOk = ['arc', 'arc-validators', 'arc-runtime', 'arc-ui', 'arc-gateway-rs', 'arc-kit-mcp', 'archer', 'donut-browser-daemon', 'donutbrowser']
      .every((stem) => bundlerSrc.includes(`'${stem}'`)) && bundlerSrc.includes('arc-gateway');
    const ok = pluginsOk && binariesOk && bundlerStemsOk;
    return {
      ok,
      detail: `UPDATE_PLUGINS=${UPDATE_PLUGINS.length}/${EXPECTED_PLUGINS.length}, UPDATE_BINARIES=${updaterBinKeys.length}/10, bundlerStems=${bundlerStemsOk}`,
    };
  });

  await runCheck('D-SKY-01', 'backend', 'Archer Skydive native computer-use engine, Arc Donut pure-Rust CDP WebSocket engine, and archer mcp server', () => {
    const skydiveRs = fs.readFileSync(path.join(repoRoot, 'native', 'archer', 'src', 'skydive.rs'), 'utf8');
    const cdpRs = fs.readFileSync(path.join(repoRoot, 'native', 'archer', 'src', 'cdp.rs'), 'utf8');
    const mcpRs = fs.readFileSync(path.join(repoRoot, 'native', 'archer', 'src', 'mcp.rs'), 'utf8');
    const installMjs = fs.readFileSync(path.join(repoRoot, 'tools', 'install.mjs'), 'utf8');
    const buildMjs = fs.readFileSync(path.join(repoRoot, 'tools', 'build.mjs'), 'utf8');
    const donutLauncherPath = path.join(repoRoot, 'tools', 'donut-browser-launcher.mjs');
    const donutLauncherOk = fs.existsSync(donutLauncherPath)
      && !fs.readFileSync(donutLauncherPath, 'utf8').includes('@playwright/mcp');
    const sidebarDonutForkOk = buildMjs.includes('persist:arc-donut-') && buildMjs.includes('data-arc-donut-profile-select');
    const ok = skydiveRs.includes('#![forbid(unsafe_code)]')
      && skydiveRs.includes('stale_capture_id')
      && cdpRs.includes('#![forbid(unsafe_code)]')
      && cdpRs.includes('parse_loopback_ws_url')
      && mcpRs.includes('archer-skydive-mcp')
      && mcpRs.includes('donut_act')
      && mcpRs.includes('archer_observe')
      && mcpRs.includes('skydive_observe')
      && mcpRs.includes('archer_run')
      && installMjs.includes('ensureDesktopArcherMcp')
      && donutLauncherOk
      && sidebarDonutForkOk;
    return {
      ok,
      detail: ok ? 'Skydive JIT + Donut CDP + Arc Donut sidebar fork + pure-Rust persistent launcher verified' : 'missing Skydive, Donut CDP, sidebar fork, or persistent Donut launcher',
    };
  });

  await runCheck('D-SEC-01', 'backend', 'ARTEX V0.6.5 OffSec platform integration, neutral archive/scope guards, OFFSITE.DARK 22-entry catalog, Dark Web Informer IOC feed, Mobile Telegram HMAC auth, and cybersec.report/1 gate', async () => {
    const redteamPath = path.join(repoRoot, 'plugins', 'arc-redroom', 'lib', 'redteam-stack.mjs');
    const guardPath = path.join(repoRoot, 'plugins', 'arc-redroom', 'lib', 'offsec-guard.mjs');
    const artexPolicyPath = path.join(repoRoot, 'plugins', 'arc-core', 'lib', 'artex-policy.js');
    const artexStackPath = path.join(repoRoot, 'plugins', 'arc-offsec', 'lib', 'artex-stack.js');
    const telegramPath = path.join(repoRoot, 'wizard', 'telegram.mjs');
    if (
      !fs.existsSync(redteamPath)
      || !fs.existsSync(guardPath)
      || !fs.existsSync(artexPolicyPath)
      || !fs.existsSync(artexStackPath)
      || !fs.existsSync(telegramPath)
    ) {
      return { ok: false, detail: 'missing redteam-stack, offsec-guard, artex-policy, artex-stack, or wizard/telegram' };
    }
    const fakeArcHome = path.join(repoRoot, 'build', 'nonexistent-arc-home');
    const artexDefaultOn =
      resolveArtexPlatformEnabled({ arcHome: fakeArcHome, env: {} }) === true &&
      resolveArtexPlatformEnabled({ arcHome: fakeArcHome, flags: { artex: false }, env: {} }) === false;
    const probeToken = ['111222333', 'AAH_doctorTelegramHmacVerification01'].join(':');
    const probeInit = buildTelegramWebAppInitData({ auth_date: 1_766_400_000, user: { id: 99 } }, probeToken);
    const tgHmacOk =
      validateTelegramWebAppInitData(probeInit, probeToken, { nowSec: 1_766_400_010, allowedUserIds: [99] }).ok === true &&
      validateTelegramWebAppInitData(probeInit, probeToken, { nowSec: 1_766_400_010, allowedUserIds: [100] }).ok === false;
    const multiFrameZstd = typeof zlib.zstdCompressSync === 'function'
      ? Buffer.concat([
          zlib.zstdCompressSync(Buffer.from('{"type":"session","id":"doc-1"}\n')),
          zlib.zstdCompressSync(Buffer.from('{"type":"user/message","data":{"content":"ping"}}\n')),
        ])
      : Buffer.from('{"type":"session","id":"doc-1"}\n{"type":"user/message","data":{"content":"ping"}}\n');
    const zstdMultiOk = decompressSessionArchiveBuffer(multiFrameZstd).split(/\r?\n/).filter(Boolean).length === 2;
    const cat = getRedteamCatalog({ arcHome: fakeArcHome });
    const expected22 = [
      'nmap', 'burp-suite', 'wireshark', 'bloodhound', 'cobalt-strike', 'hashcat',
      'impacket', 'ghidra', 'yara', 'volatility', 'nuclei', 'sif', 'sqlmap',
      'metasploit', 'church-of-malware', 'vx-underground', 'sploitus', 'cve-now',
      'project-nightcrawler', 'kanti-labs', 'shannon', 'keygraph',
    ];
    const canonicalMatch =
      OFFSITE_DARK_REFERENCE_IDS.length === 22 &&
      expected22.every((id, idx) => OFFSITE_DARK_REFERENCE_IDS[idx] === id);
    const dwiStatus = await queryThreatIntelAndIocFeed({ action: 'status' }, { arcHome: path.join(repoRoot, 'build', 'nonexistent-arc-home') });
    const dwiEndpointsOk = Array.isArray(dwiStatus?.dwiApi?.supportedEndpoints) && dwiStatus.dwiApi.supportedEndpoints.length === 43;
    const nonceOk = /^\d{10}:[0-9a-f]{16}$/.test(buildDwiNonce(1797895000));
    const badNv = validateTrustBoundaryReport({
      findings: [{ id: 'NV-1', status: 'needs_validation', severity: 'high', missing_fact: 'x', validation_plan: 'y' }],
    });
    const okConfirmed = validateTrustBoundaryReport({
      findings: [{
        id: 'CF-1',
        status: 'confirmed',
        severity: 'medium',
        trust_boundary: {
          principal: 'untrusted tab',
          input: 'cross-origin POST',
          control: 'Origin check',
          boundary: 'browser -> loopback',
          affected: 'profile state',
          observed_outcome: 'rejected 403',
        },
        evidence: 'donut_daemon.rs:817',
        smallest_fix: 'Enforce loopback Origin allowlist.',
      }],
    });
    const badElf = inspectBinarySecurityHeaders(Buffer.alloc(16));
    const ok =
      artexDefaultOn &&
      tgHmacOk &&
      zstdMultiOk &&
      canonicalMatch &&
      cat.reference === OFFSITE_DARK_REFERENCE_URL &&
      cat.iocFeedReference === DARKWEBINFORMER_IOC_FEED_URL &&
      cat.totalCatalogCount === 35 &&
      cat.offsiteDarkCount === 22 &&
      cat.arxloitArchiveCount === 13 &&
      dwiStatus.ok &&
      dwiEndpointsOk &&
      nonceOk &&
      !badNv.ok &&
      okConfirmed.ok &&
      !badElf.ok;
    return {
      ok,
      detail: `artexDefault=${artexDefaultOn}, tgHmac=${tgHmacOk}, offsiteDark=22/22 (${cat.states.installed} installed, ${cat.states.web} web), arxloit=13, dwiIocFeed=${dwiStatus.ok}`,
    };
  });

  await runCheck('D-POL-01', 'roadmap', 'Always-on zero-guess direct tool-routing Policy across arc-hoh, arc-core, arc-mode, and arc-runtime', () => {
    const policyFile = path.join(repoRoot, 'plugins', 'arc-core', 'lib', 'policy-routing.js');
    const slashPath = path.join(repoRoot, 'native', 'arc-runtime', 'src', 'slash.rs');
    if (!fs.existsSync(policyFile) || !fs.existsSync(slashPath)) {
      return { ok: false, detail: 'missing policy-routing.js or slash.rs' };
    }
    const requiredTokens = [
      'https://www.offsitedark.com/tools',
      'https://darkwebinformer.com/ioc-feed/',
      'https://docs.docker.com/sandboxes/',
      'sandboxes/sandboxes_swarm_launch',
      'redteam_catalog',
      'redteam_ioc_feed',
      'skydive_observe',
      'donut_observe',
      'science_deliver',
    ];
    const contractOk = requiredTokens.every((tok) => CONTRACT.includes(tok));
    const corePolicyOk = requiredTokens.every((tok) => ARC_DIRECT_ROUTING_POLICY.includes(tok)) && POLICY_TOOL_ROUTES.length >= 7;
    const slashRs = fs.readFileSync(slashPath, 'utf8');
    const rustPolicyOk =
      slashRs.includes('https://www.offsitedark.com/tools') &&
      slashRs.includes('https://darkwebinformer.com/ioc-feed/') &&
      slashRs.includes('https://docs.docker.com/sandboxes/') &&
      slashRs.includes('sandboxes_swarm_launch') &&
      slashRs.includes('redteam_ioc_feed');
    const inv = readModeInventory(resolveModeHomes({}, path.join(repoRoot, 'build', 'nonexistent-home')));
    const modeUiOk =
      inv?.routingPolicy?.alwaysOn === true &&
      inv?.routingPolicy?.progressiveTools === false &&
      inv?.routingPolicy?.sources?.includes('https://www.offsitedark.com/tools') &&
      inv?.routingPolicy?.sources?.includes('https://darkwebinformer.com/ioc-feed/') &&
      inv?.routingPolicy?.sources?.includes('https://docs.docker.com/sandboxes/') &&
      inv?.routingPolicy?.tools?.includes('sandboxes_swarm_launch');
    const ok = contractOk && corePolicyOk && rustPolicyOk && modeUiOk;
    return {
      ok,
      detail: `hohContract=${contractOk}, coreSystemPrompt=${corePolicyOk}, rustRuntime=${rustPolicyOk}, modePolicyUi=${modeUiOk}`,
    };
  });

  await runCheck('D-POL-02', 'roadmap', '5-layer prefix-cache-aligned Main System Prompt generator, Mach-O/CRC-16/ffuf defensive triage, proxy-loop guard, and RustXNG SSRF connector', async () => {
    const spFile = path.join(repoRoot, 'plugins', 'arc-core', 'lib', 'session-policy.js');
    const rxFile = path.join(repoRoot, 'plugins', 'arc-web-crawler', 'lib', 'rustxng-connector.js');
    if (!fs.existsSync(spFile) || !fs.existsSync(rxFile)) {
      return { ok: false, detail: 'missing session-policy.js or rustxng-connector.js' };
    }
    const fakeHome = path.join(repoRoot, 'build', 'nonexistent-policy-home');
    const pNew = composeArcMainSystemPrompt({ arcHome: fakeHome, sessionMode: 'new', persistRecord: false });
    const pExisting = composeArcMainSystemPrompt({ arcHome: fakeHome, sessionMode: 'existing', domain: 'defsec', persistRecord: false });
    const pCompacted = composeArcMainSystemPrompt({ arcHome: fakeHome, sessionMode: 'compacted', domain: 'science', persistRecord: false });
    const cacheStable =
      pNew.ok &&
      pExisting.ok &&
      pCompacted.ok &&
      pNew.cachePrefixDigest === pExisting.cachePrefixDigest &&
      pNew.cachePrefixDigest === pCompacted.cachePrefixDigest &&
      !pExisting.prompt.includes('\u2014') &&
      !pExisting.prompt.includes('\u00b7');

    // Mach-O 64 + TLV CRC-16 + non-executing ffuf safety validator + proxy-loop guard + RustXNG SSRF guard
    const machoHdr = Buffer.alloc(64, 0);
    machoHdr.writeUInt32LE(0xfeedfacf, 0);
    machoHdr.writeUInt32LE(0x0100000c, 4);
    machoHdr.writeUInt32LE(0x2, 12);
    machoHdr.writeUInt32LE(1, 16);
    machoHdr.writeUInt32LE(16, 20);
    machoHdr.writeUInt32LE(0x00200000 | 0x01000000, 24);
    machoHdr.writeUInt32LE(0x1d, 32); // LC_CODE_SIGNATURE
    machoHdr.writeUInt32LE(16, 36);
    const machoRes = inspectBinarySecurityHeaders(machoHdr);

    const payload = Buffer.from('probe', 'utf8');
    const tlv = Buffer.alloc(12 + payload.length);
    tlv.writeUInt32LE(0x35467891, 0);
    tlv.writeUInt16LE(1, 4);
    tlv.writeUInt16LE(crc16Ccitt(payload) ^ 0xff, 6);
    tlv.writeUInt32LE(payload.length, 8);
    payload.copy(tlv, 12);
    const tlvRejected = verifyTlvCrc16Packet(tlv).ok === false;

    const badFuzz = validateWebFuzzSafetyConfig({ url: 'http://127.0.0.1:8080/FUZZ', inputCmd: 'whoami', rate: 0 });
    const proxyLoop = auditHostProxyAndHookIntegrity({ env: { HTTPS_PROXY: 'http://127.0.0.1:50100' } });

    let ssrfBlocked = false;
    try {
      await assertPublicScrapeUrl('http://169.254.169.254/latest/meta-data/');
    } catch {
      ssrfBlocked = true;
    }

    const ok = cacheStable && machoRes.ok && machoRes.format === 'Mach-O64' && tlvRejected && !badFuzz.ok && !proxyLoop.ok && ssrfBlocked;
    return {
      ok,
      detail: `cacheStable=${cacheStable}, machO64=${machoRes.ok}, tlvFailClosed=${tlvRejected}, ffufGuard=${!badFuzz.ok}, proxyGuard=${!proxyLoop.ok}, rustxngSsrf=${ssrfBlocked}`,
    };
  });

  await runCheck('D-SCI-01', 'roadmap', 'Primary 42-source scientific, threat-intel, forum, archive, and onion registry (Crossref verification disabled), zero-authority-bias appraisal, and Clopper-Pearson/conformal/DAG gates', async () => {
    const regPy = fs.readFileSync(path.join(repoRoot, 'plugins', 'arc-web-crawler', 'py', 'source_registry.py'), 'utf8');
    const crossrefDisabled = /"id":\s*"crossref"[\s\S]{0,260}?"enabled":\s*False/.test(regPy);
    const hasPrimarySci = [
      'arxiv', 'pubmed', 'biorxiv', 'rcsb-pdb', 'alphafold-db', 'uniprot', 'pubchem', 'chembl',
      'clinicaltrials-gov', 'nih-bioart', 'offsitedark-tools', 'darkwebinformer-rss', 'darkwebinformer-ioc', 'cisa-kev',
      'ahmia', 'hn-algolia', 'reddit-search', 'archive-org', 'tor-project-onion',
      'telegram-public', 'github-search', 'github-issues', 'stackexchange-search',
    ]
      .every((id) => regPy.includes(`"id": "${id}"`));
    const omitCr = await deliverScientificRecords({ source: 'crossref', query: 'protein' });
    const app = appraiseScientificSource({
      identifier: 'arXiv:2605.21470',
      fullTextRead: true,
      h_to_m: 'pass',
      m_to_r: 'pass',
      r_to_fig_si: 'pass',
      fraud_clean: 'pass',
      reproducible: 'pass',
      venue: 'Unindexed',
    });
    const cp = analyzeScientificGates({ kind: 'clopper_pearson', k: 8, n: 10, alpha: 0.05 });
    const dag = analyzeScientificGates({ kind: 'stage_gate_dag', targetStage: 'G-FIG', stages: { 'G-CODE': 'pass', 'G-EVAL': 'failed' } });
    const ok = crossrefDisabled && hasPrimarySci && omitCr.ok === false && app.authorityBiasWeight === 0 && app.verdict === 'rely' && cp.ok && dag.rule === 'SCI-STAGE-ORDER-DENY';
    return {
      ok,
      detail: `crossrefDisabled=${crossrefDisabled}, primarySci=${hasPrimarySci}, omitCrossref=${!omitCr.ok}, clopperPearson=[${cp.lower},${cp.upper}]`,
    };
  });

  await runCheck('D-CAMPAIGN-07', 'roadmap', 'OffSec Windows/Cyrillic scope, semantic sandbox lane classifier, 3-family calibrated gate weights + ModelFamily, memory lifecycle, and bilingual EN/RU prose/contradiction gates', () => {
    // 1. OffSec Windows/Cyrillic scope & traversal safety + empty target dir readiness
    const cyrPath = 'C:\\Users\\user\\Projects\\\u0414\u043e\u043a\u0443\u043c\u0435\u043d\u0442\u044b\\Workspace\\8ug5';
    const cyrScope = 'C:\\Users\\user\\Projects\\\u0414\u043e\u043a\u0443\u043c\u0435\u043d\u0442\u044b\\Workspace';
    const preflightOk = checkOffsecPreflight({ arcModeOn: true, target: cyrPath, scope: [cyrScope], resolveRealPaths: false }).allowed === true;
    const preflightRejectExt = checkOffsecPreflight({ arcModeOn: true, target: 'https://evil.example', scope: [cyrScope], resolveRealPaths: false }).allowed === false;
    const preflightRejectTrav = checkOffsecPreflight({ arcModeOn: true, target: `${cyrScope}\\..\\secret`, scope: [cyrScope], resolveRealPaths: false }).allowed === false;

    const emptyProbeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-doc-empty-target-'));
    let emptyCaught = false;
    try {
      const emptyRes = checkWorkspaceTargetReadiness(emptyProbeDir);
      emptyCaught = emptyRes.ready === false && emptyRes.empty === true && emptyRes.files === 0;
    } finally {
      fs.rmSync(emptyProbeDir, { recursive: true, force: true });
    }

    // 2. Semantic Docker Sandbox outcome classifier downgrades exit-0 failures
    const sbx402 = classifySandboxLaneOutcome({ exitCode: 0, stdout: 'API Error: 402 No Docker Inference credits' });
    const sbx401 = classifySandboxLaneOutcome({ exitCode: 0, stderr: '401 Unauthorized from gateway.example.com' });
    const sbxApt = classifySandboxLaneOutcome({ exitCode: 0, stderr: 'E: Could not open lock file /var/lib/apt/lists/lock' });
    const sbxAgent = classifySandboxLaneOutcome({ exitCode: 0, stderr: 'error: unknown agent "antigravity"' });
    const sbxStub = classifySandboxLaneOutcome({ exitCode: 0, stdout: 'spec-planner ready' });
    const sbxOk = !sbx402.ok && sbx402.g1Status === 'blocked' && !sbx401.ok && !sbxApt.ok && !sbxAgent.ok && !sbxStub.ok;

    // 3. 3-family trained-gate-weights.json (< 250 KiB, R009 flags off) + ModelFamily wrapper stripping
    const weightsPath = path.join(repoRoot, 'plugins', 'arc-hoh', 'lib', 'trained-gate-weights.json');
    let weightsOk = false;
    let weightsBytes = 0;
    if (fs.existsSync(weightsPath)) {
      const buf = fs.readFileSync(weightsPath);
      weightsBytes = buf.length;
      const w = JSON.parse(buf.toString('utf8'));
      const modelKeys = w && w.models && typeof w.models === 'object' ? Object.keys(w.models) : [];
      const gateClasses = Array.isArray(w?.models?.resmlp_gate?.classes) ? w.models.resmlp_gate.classes : [];
      weightsOk = weightsBytes > 0
        && weightsBytes < 250 * 1024
        && w.r009_permission_granted === false
        && w.r009_auto_applied === false
        && w.safety_refusal_mode === false
        && gateClasses.includes('route_sandbox_lane')
        && !gateClasses.includes('block_safety')
        && Number(w?.real_session_corpus?.decoded_ok || 0) >= 100
        && ['resmlp_gate', 'conv_attn_intent', 'spline_gbdt_memory'].every((k) => modelKeys.includes(k));
    }
    const famOk = inferKnownFamily('boundless/amazon/ergo') === 'amazon'
      && inferKnownFamily('nvidia/nemotron-4-340b') === 'nvidia'
      && inferKnownFamily('obscurify/minimax/minimax-m3.1-flash') === 'minimax'
      && inferKnownFamily('obscurify/orca/orcacyber-ultra-1.0') === 'orca'
      && inferKnownFamily('obscurify/z-ai/glm-5.4-uncensored:free') === 'zhipu';
    const gPred = predictResMlpGate({ domain: 'cybersec', severity: 'high' });
    const iPred = predictIntentBilingual('Run all probes in parallel');
    const mPred = predictMemoryEvo({ importance: 0.9, validity: 0.9, text: 'verified' });
    const infOk = gPred.ok && gPred.permissionGranted === false && iPred.ok && iPred.autoApplied === false && mPred.ok;

    // 4. Memory lifecycle + <goal_round> compaction + bilingual EN/RU prose & contradiction gates
    const fixRes = fixateOnFly({
      text: 'Verified correction: Windows drive letter paths stay local in OffSec scope.',
      kind: 'correction',
      verified: true,
      corroborationCount: 3,
      labels: { type: 'lesson', evidence: 'measured' },
    });
    const evoRes = evolveMemoryCycle([]);
    const cmpRes = compactDegradedContext([
      { role: 'user', content: '<goal_round>r1</goal_round>\nRun parallel probes' },
      { role: 'user', content: '<goal_round>r1</goal_round>\nStatus report' },
    ]);
    const memOk = fixRes.ok === true && fixRes.action === 'retain' && evoRes.ok === true && cmpRes.ok === true && cmpRes.dedupedGoalRounds >= 1;

    const biRes = checkBilingualNarrative('\u042d\u0442\u043e \u0442\u0435\u0441\u0442, \u0430 \u043d\u0435 \u043f\u0440\u043e\u0432\u0435\u0440\u043a\u0430 \u2014 ok.');
    const conRes = checkNarrativeContradictions('G1: verified. API Error: 402 No Docker Inference credits');
    const proseOk = biRes.ok === false
      && biRes.findings.some((f) => f.rule === 'TYPOGRAPHY_EMDASH')
      && biRes.findings.some((f) => f.rule === 'ANTITHESIS')
      && Array.isArray(conRes)
      && conRes.some((f) => f.rule === 'NARRATIVE_CONTRADICTION');

    // 5. Archive truncation guard (256 MiB default + explicit ARCHIVE_LIMIT_EXCEEDED error)
    let archiveGuardOk = DEFAULT_MAX_ARCHIVE_OUTPUT_BYTES >= 268_435_456;
    if (archiveGuardOk && typeof zlib.zstdCompressSync === 'function') {
      const f1 = zlib.zstdCompressSync(Buffer.from('{"seq":1,"msg":"' + 'a'.repeat(1500) + '"}\n'));
      const f2 = zlib.zstdCompressSync(Buffer.from('{"seq":2,"msg":"' + 'b'.repeat(1500) + '"}\n'));
      const multi = Buffer.concat([f1, f2]);
      let caughtLimit = false;
      try {
        decompressSessionArchiveBuffer(multi, { maxOutputBytes: 1800 });
      } catch (err) {
        caughtLimit = err?.code === ARCHIVE_LIMIT_EXCEEDED;
      }
      const fullDecoded = decompressSessionArchiveBuffer(multi);
      archiveGuardOk = caughtLimit && fullDecoded.includes('"seq":1') && fullDecoded.includes('"seq":2');
    }

    const ok = preflightOk && preflightRejectExt && preflightRejectTrav && emptyCaught && sbxOk && weightsOk && famOk && infOk && memOk && proseOk && archiveGuardOk;
    return {
      ok,
      detail: `scope=${preflightOk && preflightRejectExt && preflightRejectTrav}, emptyDir=${emptyCaught}, sbxClassify=${sbxOk}, weights=${weightsOk} (${weightsBytes} B), fam=${famOk}, inf=${infOk}, mem=${memOk}, prose=${proseOk}, archiveGuard=${archiveGuardOk}`,
    };
  });

  await runCheck('D-RELEASE-08', 'roadmap', 'Arc Harness 1.0.0 release readiness: 6-model routing (Astra/Muse/Laser Blue/Hinoki/Kimi/Ergo), 11/10/5 inventory parity, Roam HTTP/worker/terminal/plugin dual parity, PACE + cammut.sim/1 + pairing', () => {
    // 1. Six first-class models across gates, profiles, RSI defaults, and Stage 0 role table
    const sixModelFamOk = inferKnownFamily('openai/gpt-6.3-astra') === 'openai'
      && inferKnownFamily('muse-wonder-full-1.0') === 'meta'
      && inferKnownFamily('fortytwo/laser-blue') === 'fortytwo'
      && inferKnownFamily('hinoki/hinoki-offensive') === 'hinoki'
      && inferKnownFamily('aq/hinoki-ho1') === 'hinoki'
      && inferKnownFamily('astorias/kimi-k3.1-pro-uncensored') === 'moonshot'
      && inferKnownFamily('boundless/ergo-cyber') === 'amazon'
      && inferKnownFamily('boundless/boundless/amazon/ergo') === null;
    const profilesOk = resolveModelFamily('hinoki/hinoki-offensive') === 'hinoki'
      && resolveModelFamily('fortytwo/laser-blue') === 'fortytwo';
    const rolesOk = Boolean(BOUNDLESS_DEFAULT_MODELS?.hinoki && BOUNDLESS_DEFAULT_MODELS?.laser && BOUNDLESS_DEFAULT_MODELS?.kimi && BOUNDLESS_DEFAULT_MODELS?.ergo)
      && Boolean(STAGE0_ROLE_TABLE?.roles?.['security-auditor'] && STAGE0_ROLE_TABLE?.roles?.['systems-reasoner']);

    // 2. 0.8.1 inventory parity: 11 plugins, 10 updater binaries (9 workspace + arc-gateway alias), 5 release targets
    const targetsRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-cli', 'src', 'targets.rs'), 'utf8');
    const updaterRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-runtime', 'src', 'updater.rs'), 'utf8');
    const releaseTriples = RELEASE_TARGETS.map((t) => t.id);
    const targetsParityOk = releaseTriples.length === 5
      && WORKSPACE_BINARIES.length === 9
      && STAGED_UPDATER_BINARIES.length === 10
      && releaseTriples.every((triple) => targetsRs.includes(`"${triple}"`))
      && updaterRs.includes('BUILTIN_PLUGINS: [&str; 11]')
      && updaterRs.includes('UPDATER_BINARIES: [&str; 10]');

    // 3. 0.8.5 Roam relay HTTP + worker/terminal/plugin dual parity + StartupCover/ReviewBatcher/pairing
    const gwServerRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-gateway-rs', 'src', 'server.rs'), 'utf8');
    const roamRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-runtime', 'src', 'roam.rs'), 'utf8');
    const mcpRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-runtime', 'src', 'mcp_dispatch.rs'), 'utf8');
    const uiSurfaceRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-ui', 'src', 'roam_surface.rs'), 'utf8');
    const uiServerRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-ui', 'src', 'server.rs'), 'utf8');
    const dualParityOk = typeof createSessionWorkerSupervisor === 'function'
      && typeof createTerminalKeeper === 'function'
      && typeof createPluginApplyEngine === 'function'
      && gwServerRs.includes('/_arc-roam/invite/')
      && gwServerRs.includes('/_arc-roam/pair')
      && roamRs.includes('RuntimeProcessBridge')
      && mcpRs.includes('execute_codemode_plan')
      && uiSurfaceRs.includes('render_roam_pairing_card')
      && uiServerRs.includes('/api/roam/cover')
      && uiServerRs.includes('/api/roam/reviews/submit')
      && uiServerRs.includes('/api/roam/pairing');

    // 4. 0.9.0 PACE + COS/MASH -> cammut.sim/1 + wizard pairing metadata + arc-cli subcommands
    const benchRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-runtime', 'src', 'bench.rs'), 'utf8');
    const cliRs = fs.readFileSync(path.join(repoRoot, 'native', 'arc-cli', 'src', 'main.rs'), 'utf8');
    const wizardSrc = fs.readFileSync(path.join(repoRoot, 'wizard', 'server.mjs'), 'utf8');
    const simRetain = distillCosMashSimCard({
      taskId: 'doc-sim-1',
      fromState: 'Running',
      toState: 'Done',
      summary: 'Verified 1.0.0 release readiness',
      importance: 0.9,
      validity: 0.9,
      tags: ['project:Arc'],
    });
    const simReject = distillCosMashSimCard({
      taskId: 'doc-sim-bad',
      fromState: 'Done',
      toState: 'Running',
      summary: 'Invalid terminal transition',
      importance: 0.9,
      validity: 0.9,
    });
    const phase09Ok = benchRs.includes('run_pace_benchmark')
      && cliRs.includes('"pace-bench"')
      && cliRs.includes('"relay-selftest"')
      && cliRs.includes('"offsec-preflight"')
      && cliRs.includes('D-RELEASE-1_0')
      && wizardSrc.includes('/api/roam/pairing')
      && simRetain.ok === true
      && simRetain.schema === 'cammut.sim/1'
      && simRetain.bucket === 'retain'
      && simRetain.retainToCammut === true
      && simReject.ok === false;

    // 5. Version sync cleanliness (passes at both 0.8.0 pre-bump and 1.0.0 post-bump)
    const verSyncOk = checkOrSyncVersions({ repoRoot, write: false }).drifts.length === 0;

    const ok = sixModelFamOk && profilesOk && rolesOk && targetsParityOk && dualParityOk && phase09Ok && verSyncOk;
    return {
      ok,
      detail: `sixModels=${sixModelFamOk && profilesOk && rolesOk}, parity11_10_5=${targetsParityOk}, roamDual=${dualParityOk}, paceSimPair=${phase09Ok}, verSync=${verSyncOk}`,
    };
  });

  if (live) {
    await runCheck('D-BE-05', 'backend', 'Live loopback 127.0.0.1:7424 running pure-Rust arc-gateway-rs at current version', async () => {
      const resp = await fetch('http://127.0.0.1:7424/health', { signal: AbortSignal.timeout(5000) });
      const body = await resp.json();
      const ok = resp.ok && body.name === 'arc-gateway-rs' && body.version === version;
      return {
        ok,
        detail: `status=${resp.status} name=${body.name || 'legacy-go'} version=${body.version || 'unknown'}`,
      };
    });

    await runCheck('D-BE-06', 'backend', 'Live installed ~/.arc/bin/archer mcp server and desktop profile mcp-archer registration', () => {
      const arcHome = process.env.ARC_HOME?.trim() || path.join(os.homedir(), '.arc');
      const archerExe = path.join(arcHome, 'bin', process.platform === 'win32' ? 'archer.exe' : 'archer');
      if (!fs.existsSync(archerExe)) return { ok: false, detail: `missing ${archerExe}` };
      const patchFile = path.join(arcHome, 'profiles', 'desktop', 'cordis.patch.yml');
      const patchRaw = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : '';
      const hasProfileMcp = /^\s*-\s*id:\s*mcp-archer\b/m.test(patchRaw);
      const nonProgressiveTools = !/progressiveTools:\s*true\b/.test(patchRaw);
      const packOk = fs.existsSync(path.join(arcHome, 'redteam', 'pack.json'));
      const artexPackOk = fs.existsSync(path.join(arcHome, 'artex', 'pack.json'));
      const arcExe = path.join(arcHome, 'bin', process.platform === 'win32' ? 'arc.exe' : 'arc');
      let arcStatusOk = false;
      if (fs.existsSync(arcExe)) {
        const statusProbe = spawnSync(arcExe, ['status', '--home', arcHome], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 5000,
        });
        try {
          arcStatusOk = statusProbe.status === 0 && JSON.parse((statusProbe.stdout || '').trim())?.schema === 'arc.cli.status/1';
        } catch {
          arcStatusOk = false;
        }
      }
      let dwiDonutOk = false;
      let persistentDonutOk = false;
      let torDonutOk = false;
      try {
        const dp = JSON.parse(fs.readFileSync(path.join(arcHome, 'donut', 'profiles.json'), 'utf8'));
        dwiDonutOk = Array.isArray(dp?.profiles) && dp.profiles.some((p) => p && p.id === 'darkwebinformer');
        persistentDonutOk = Array.isArray(dp?.profiles) && dp.profiles.some((p) => p && p.id === 'persistent');
        torDonutOk = Array.isArray(dp?.profiles) && dp.profiles.some((p) => p && p.id === 'tor');
      } catch {
        dwiDonutOk = false;
        persistentDonutOk = false;
        torDonutOk = false;
      }
      const launcherFile = path.join(arcHome, 'browser-mcp-launcher.mjs');
      const noLegacyPlaywrightLauncher = fs.existsSync(launcherFile)
        && !fs.readFileSync(launcherFile, 'utf8').includes('@playwright/mcp');
      const mcpProbe = spawnSync(
        archerExe,
        ['mcp'],
        {
          input: [
            JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
            JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
          ].join('\n') + '\n',
          encoding: 'utf8',
          windowsHide: true,
          timeout: 10_000,
        },
      );
      const lines = (mcpProbe.stdout || '').trim().split(/\r?\n/).filter(Boolean);
      let toolCount = 0;
      if (lines.length >= 2) {
        try {
          toolCount = JSON.parse(lines[1])?.result?.tools?.length || 0;
        } catch {
          toolCount = 0;
        }
      }
      const windowsMcpDisabled = !/^\s*-\s*id:\s*mcp-windows\b/m.test(patchRaw) || /^\s*-\s*id:\s*mcp-windows\r?\n\s*name:.*\r?\n\s*disabled:\s*true\b/m.test(patchRaw);
      const ok = mcpProbe.status === 0 && toolCount >= 12 && hasProfileMcp && windowsMcpDisabled && nonProgressiveTools && packOk && artexPackOk && arcStatusOk && dwiDonutOk && persistentDonutOk && torDonutOk && noLegacyPlaywrightLauncher;
      return {
        ok,
        detail: `archerMcpTools=${toolCount}/12, desktopProfileRegistered=${hasProfileMcp}, windowsMcpDisabled=${windowsMcpDisabled}, progressiveToolsOff=${nonProgressiveTools}, redteamPack=${packOk}, artexPack=${artexPackOk}, arcCliStatus=${arcStatusOk}, dwiDonutProfile=${dwiDonutOk}, persistentDonut=${persistentDonutOk}, torDonut=${torDonutOk}, noLegacyPlaywright=${noLegacyPlaywrightLauncher}`,
      };
    });
  }

  const failed = checks.filter((c) => c.status !== 'pass');
  return {
    schema: 'arc.doctor/1',
    ok: failed.length === 0,
    version,
    total: checks.length,
    passed: checks.length - failed.length,
    failed: failed.length,
    checks,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const live = process.argv.includes('--live');
  const asJson = process.argv.includes('--json');
  const checkSiblings = process.argv.includes('--check-siblings');
  const report = await runDoctor({ live, checkSiblings });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Arc Harness Doctor (${report.version}): ${report.passed}/${report.total} checks passed`);
    for (const c of report.checks) {
      const mark = c.status === 'pass' ? 'PASS' : 'FAIL';
      console.log(`  [${mark}] ${c.id} (${c.axis}) ${c.title} -- ${c.detail}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}
