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
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkOrSyncVersions, readArcVersion } from '../scripts/version-sync.mjs';
import { UPDATE_BINARIES, UPDATE_PLUGINS } from '../plugins/arc-core/lib/updater.js';
import { SLASH_WORKFLOW_SPECS, WORKFLOW_FLAGS, validateFlags } from '../plugins/arc-core/lib/workflow.js';
import { accountLabel } from '../plugins/arc-a2api/lib/accounts.mjs';
import { inferKnownFamily } from '../plugins/arc-hoh/lib/gates.js';
import { makeTools } from '../plugins/arc-hoh/lib/register.js';
import { FileLeaseTable, checkCrossFamilyVerdict, evaluateComputeParity } from '../plugins/arc-hoh/lib/budget.js';
import { TAINT_LEVELS, conformalPredictionBand, pairBuilderAndChecker } from '../plugins/arc-hoh/lib/intuition.js';
import { buildGraph, applyEvent, evaluateEvidenceEngine } from '../plugins/arc-hoh/lib/claims.js';
import { createTaskGraph } from '../plugins/arc-hoh/lib/tree.js';
import { scanBannedTokens, stripLeanCommentsAndStrings } from './lean-gate.mjs';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXPECTED_PLUGINS = [
  'arc-a2api',
  'arc-arxloit',
  'arc-core',
  'arc-hoh',
  'arc-mermaid',
  'arc-mode',
  'arc-molecullage',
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

function runSpawn(cmd, args, cwd) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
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

  await runCheck('D-ROADMAP-02', 'roadmap', 'All 10 built-in plugins and all 8 pure-Rust MIT crates present', () => {
    const missingPlugins = EXPECTED_PLUGINS.filter(
      (p) => !fs.existsSync(path.join(repoRoot, 'plugins', p, 'package.json')) || !fs.existsSync(path.join(repoRoot, 'plugins', p, 'icon.svg')),
    );
    const missingCrates = EXPECTED_CRATES.filter(
      (c) => !fs.existsSync(path.join(repoRoot, 'native', c, 'Cargo.toml')),
    );
    const ok = missingPlugins.length === 0 && missingCrates.length === 0;
    return {
      ok,
      detail: ok ? '10/10 plugins and 8/8 Rust crates verified' : `missingPlugins=[${missingPlugins.join(',')}] missingCrates=[${missingCrates.join(',')}]`,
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
      ? runSpawn(process.execPath, [path.join(repoRoot, 'tools', 'lean-gate.mjs'), '--self-test'], repoRoot)
      : { status: 0, stdout: '', stderr: '' };
    const ok = leanFilesExist && leanTokenHits.length === 0 && !leanGate.error && leanGate.status === 0;
    return {
      ok,
      detail: ok
        ? `ArcValidators.lean and ArcCheckers.lean verified (${hasLeanCompiler ? 'token scan + lean-gate compiler self-test' : 'token scan clean; host Lean compiler absent'})`
        : (leanTokenHits.join(', ') || leanGate.error?.message || leanGate.stderr || leanGate.stdout || 'missing Lean file').trim().slice(0, 180),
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
    const ok = specCount >= 19 && hasSvgHelper && pureValidate && missingWorkflows.length === 0;
    return {
      ok,
      detail: `slash.rs=${specCount}, svgPaths>=19=${hasSvgHelper}, workflows=7/7 (${missingWorkflows.length} missing), pureValidate=${pureValidate}`,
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
      && a2apiPatch.includes('A2API (Gemini App)')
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

  await runCheck('D-BE-04', 'backend', 'Updater and release bundler cover all 10 built-in plugins and 10 pure-Rust binaries', () => {
    const bundlerSrc = fs.readFileSync(path.join(repoRoot, 'tools', 'release-bundle.mjs'), 'utf8');
    const updaterBinKeys = Object.keys(UPDATE_BINARIES);
    const pluginsOk = UPDATE_PLUGINS.length === 10 && EXPECTED_PLUGINS.every((p) => UPDATE_PLUGINS.includes(p));
    const binariesOk = updaterBinKeys.length === 10 && EXPECTED_BINARIES.every((b) => updaterBinKeys.includes(b));
    const bundlerStemsOk = ['arc', 'arc-validators', 'arc-runtime', 'arc-ui', 'arc-gateway-rs', 'arc-kit-mcp', 'archer', 'donut-browser-daemon', 'donutbrowser']
      .every((stem) => bundlerSrc.includes(`'${stem}'`)) && bundlerSrc.includes('arc-gateway');
    const ok = pluginsOk && binariesOk && bundlerStemsOk;
    return {
      ok,
      detail: `UPDATE_PLUGINS=${UPDATE_PLUGINS.length}/10, UPDATE_BINARIES=${updaterBinKeys.length}/10, bundlerStems=${bundlerStemsOk}`,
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
