// arc-hoh 0.8.0: Live subagent routing, closed-loop bounded RSI calibration,
// Gemini CRSI Self-Improvement Memory (cammut.sim/1, arXiv:2611.18856),
// and Harness^2 (arXiv:2610.14224) cross-task carry-over.
// Invariants: R007 (never retains or exposes credential secret values), R009 (never escalates permissions or auto-applies policy).
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  FileLeaseTable,
  READONLY_LEASE_ROLES,
  WRITABLE_LEASE_ROLES,
  enforceSubagentCall,
  evaluateComputeParity,
} from './budget.js';
import { clip, hasRepeatedGatewayPrefix, inferKnownFamily, ledgerFile, stripGatewayPrefixes } from './gates.js';
import {
  brierScore,
  conformalPredictionBand,
  crossFitPlatt2Fold,
  enforceConsentNonEscalation,
  logPropensityDecision,
  pairBuilderAndChecker,
  routeTaskStage0,
} from './intuition.js';
import {
  getTrainedModelsSummary,
  predictIntentBilingual,
  predictMemoryEvo,
  predictResMlpGate,
} from './decision-models.js';
import { TASK_STATES, TASK_TRANSITIONS } from './tree.js';
import { redactSecrets } from '../../arc-core/lib/memory-policy.js';

const fileLocks = new Map();
function withFileLock(targetPath, fn) {
  const key = path.resolve(targetPath);
  const run = (fileLocks.get(key) || Promise.resolve()).then(fn, fn);
  fileLocks.set(key, run.then(() => undefined, () => undefined));
  return run;
}

export function hohStateDir(env = process.env, home = os.homedir()) {
  return path.dirname(ledgerFile(env, home));
}

export function calibrationFile(env = process.env, home = os.homedir()) {
  return path.join(hohStateDir(env, home), 'calibration.jsonl');
}

export function simRulesFile(env = process.env, home = os.homedir()) {
  return path.join(hohStateDir(env, home), 'sim-rules.jsonl');
}

async function readJsonLines(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed);
      } catch {}
    }
    return out;
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeJsonLinesAtomic(filePath, rows) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const payload = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  await writeFile(tmp, payload, 'utf8');
  await rename(tmp, filePath);
}

const PROVIDER_FAMILY_MAP = Object.freeze({
  'google-ai-ultra': 'google',
  google: 'google',
  'google-vertex': 'google',
  antigravity: 'google',
  a2api: 'google',
  meta: 'meta',
  'vertex-meta': 'meta',
  openai: 'openai',
  anthropic: 'anthropic',
  'refuseless-ai': 'deepseek',
});

const OAUTH_SUBSCRIPTION_CATALOG = Object.freeze({
  'google-ai-ultra': ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen'],
  google: ['gemini-4-argon', 'gemini-4-carbon'],
  'google-vertex': ['gemini-4-argon', 'gemini-4-carbon'],
  meta: ['muse-wonder-full-1.0', 'muse-wonder-1.0', 'muse-spark-1.3'],
  openai: ['gpt-6.3-astra'],
});

function resolveArcRoot(env = process.env, home = os.homedir()) {
  if (env.ARC_HOME && String(env.ARC_HOME).trim()) return String(env.ARC_HOME).trim();
  return path.join(home, '.arc');
}

/**
 * Discover live configured provider and model routes in <ARC_HOME>/profiles/desktop.
 * Scans only provider header keys in .credentials.yaml while discarding all value/token lines (R007).
 */
export async function discoverLiveProfileRoutes(env = process.env, home = os.homedir()) {
  const arcRoot = resolveArcRoot(env, home);
  const desktopDir = path.join(arcRoot, 'profiles', 'desktop');
  const providers = new Set();
  const families = new Set();
  const routesByFamily = Object.create(null);
  const addRoute = (provRaw, modelIds = []) => {
    const prov = String(provRaw || '').trim().toLowerCase();
    if (!prov || /^(value|kind|records|plugins|config|id|name|enabled|true|false)$/i.test(prov)) return;
    if (!Array.isArray(modelIds) || modelIds.length === 0) return;
    providers.add(prov);
    for (const rawModel of modelIds) {
      const m = String(rawModel || '').trim();
      if (!m) continue;
      const fam = PROVIDER_FAMILY_MAP[prov] || inferKnownFamily(m) || inferKnownFamily(prov);
      if (!fam) continue;
      families.add(fam);
      if (!routesByFamily[fam]) routesByFamily[fam] = [];
      const entry = `${prov}/${m}`;
      if (!routesByFamily[fam].includes(entry)) routesByFamily[fam].push(entry);
    }
  };

  // 1. Scan OAuth grant provider header keys in .credentials.yaml (discarding all value/secret lines)
  const credPath = path.join(desktopDir, '.credentials.yaml');
  try {
    const rawCred = await readFile(credPath, 'utf8');
    for (const line of rawCred.split(/\r?\n/)) {
      if (/^\s*(?:value|secret|token|refresh|access|password|key)\s*:/i.test(line)) continue;
      const keyMatch = line.match(/^\s{2,4}["']?llm-pi-ai\/([a-z0-9_.-]+)["']?\s*:\s*$/i);
      if (keyMatch) {
        const prov = keyMatch[1].toLowerCase();
        const catalog = OAUTH_SUBSCRIPTION_CATALOG[prov];
        if (catalog) addRoute(prov, catalog);
      }
    }
  } catch {}

  // 2. Scan explicit provider + model pairs declared in cordis.patch.yml
  const patchPath = path.join(desktopDir, 'cordis.patch.yml');
  try {
    const rawPatch = await readFile(patchPath, 'utf8');
    let lastProvider = null;
    for (const line of rawPatch.split(/\r?\n/)) {
      if (/token|secret|key|password|authorization|bearer/i.test(line)) continue;
      const provMatch = line.match(/^\s*-?\s*provider:\s*["']?([a-z0-9_.-]+)["']?\s*$/i);
      if (provMatch) {
        lastProvider = provMatch[1];
        continue;
      }
      const modMatch = line.match(/^\s*model:\s*["']?([a-z0-9_:./-]+)["']?\s*$/i);
      if (modMatch && lastProvider) {
        addRoute(lastProvider, [modMatch[1]]);
      }
    }
  } catch {}

  // 3. Check local official Antigravity CLI binary availability and active sign-in status
  const agyCandidate = env.ARC_AGY_CLI_PATH && env.ARC_AGY_CLI_PATH !== 'none'
    ? env.ARC_AGY_CLI_PATH
    : (process.platform === 'win32'
      ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
      : path.join(home, '.local', 'bin', 'agy'));
  let agyAvailable = false;
  if (agyCandidate && existsSync(agyCandidate)) {
    if (env.ARC_AGY_CLI_PATH && env.ARC_AGY_CLI_PATH !== 'none') {
      agyAvailable = true;
    } else {
      try {
        const probe = spawnSync(agyCandidate, ['login', '--status'], {
          encoding: 'utf8',
          timeout: 4000,
          windowsHide: true,
        });
        const out = `${probe.stdout || ''}\n${probe.stderr || ''}`;
        agyAvailable = probe.status === 0 && /signed in/i.test(out) && !/not signed in|logged out/i.test(out);
      } catch {
        agyAvailable = false;
      }
    }
  }
  if (agyAvailable) addRoute('google-ai-ultra', OAUTH_SUBSCRIPTION_CATALOG['google-ai-ultra']);

  return {
    providers: [...providers],
    families: [...families],
    routesByFamily,
    agyAvailable,
  };
}

function mapSpecToHostSubagent(spec, liveRoutes) {
  if (!spec) return null;
  const fam = spec.family;
  const liveForFam = liveRoutes?.routesByFamily?.[fam] || [];
  if (liveForFam.length === 0) return null;
  const slash = liveForFam[0].indexOf('/');
  if (slash <= 0) return null;
  const provider = liveForFam[0].slice(0, slash);
  const model = liveForFam[0].slice(slash + 1);
  return {
    provider,
    model,
    canonicalRoute: spec.route,
    family: fam,
    tier: spec.tier,
    reasoning_effort: spec.tierRank >= 2 ? 'xhigh' : 'high',
    taint: 'untrusted_subagent',
    liveConfigured: true,
    slashFallback: fam === 'meta' ? '/muse' : (fam === 'openai' ? '/gpt' : null),
  };
}

const sharedLeaseTable = new FileLeaseTable({ defaultTtlMs: 15 * 60 * 1000 });

/**
 * Plan cross-family builder/checker subagent execution with FileLeaseTable locking and PACE compute parity (arXiv:2611.17610).
 */
export function planSubagentDispatch(input = {}) {
  const esc = enforceConsentNonEscalation(input);
  if (!esc.ok) {
    return { ok: false, state: esc.state, rule: 'R009', permissionGranted: false, autoApplied: false, violations: esc.violations };
  }

  if (input.computeParity && typeof input.computeParity === 'object') {
    const parity = evaluateComputeParity(input.computeParity);
    if (!parity.ok) {
      return {
        ok: false,
        state: parity.state,
        reason: parity.reason || 'multi-agent compute parity check failed',
        computeParity: parity,
        permissionGranted: false,
        autoApplied: false,
      };
    }
  }

  const stage0 = routeTaskStage0({
    id: input.id || input.goal || 'subagent-task',
    role: input.role,
    kind: input.kind,
    builderFamily: input.builderFamily,
  });
  if (!stage0.ok) return stage0;

  const liveFamilies = Array.isArray(input.liveRoutes?.families) ? input.liveRoutes.families : [];
  if (liveFamilies.length < 2) {
    return {
      ok: false,
      state: 'fail_insufficient_live_routes',
      liveFamilies,
      reason: 'fewer than two distinct live configured model families are available for cross-family subagent dispatch',
      slashFallback: ['/muse', '/gpt'],
      permissionGranted: false,
      autoApplied: false,
    };
  }
  const pair = pairBuilderAndChecker({
    minTier: input.minTier,
    minCheckerTier: input.minCheckerTier,
    needsFormal: input.needsFormal,
    allowedFamilies: liveFamilies,
  });
  if (!pair.ok) {
    return { ...pair, liveFamilies, permissionGranted: false, autoApplied: false };
  }
  const builderSubagent = mapSpecToHostSubagent(pair.builder, input.liveRoutes);
  const checkerSubagent = mapSpecToHostSubagent(pair.checker, input.liveRoutes);
  if (!builderSubagent || !checkerSubagent) {
    return {
      ok: false,
      state: 'fail_unmapped_live_route',
      liveFamilies,
      reason: 'paired family lacks an explicit provider/model route in the active profile',
      permissionGranted: false,
      autoApplied: false,
    };
  }

  const maxTokens = Number.isInteger(input.maxTokens) && input.maxTokens > 0 ? input.maxTokens : 16384;
  const budgetCheck = enforceSubagentCall({
    role: stage0.role,
    route: pair.builder.route,
    maxTokens,
  });
  if (!budgetCheck.ok) {
    return { ...budgetCheck, permissionGranted: false, autoApplied: false };
  }

  const acquireLeases = input.acquireLeases !== false;
  const leaseTable = input.leaseTable instanceof FileLeaseTable ? input.leaseTable : sharedLeaseTable;
  const requestedFiles = Array.isArray(input.files) ? input.files.filter((f) => typeof f === 'string' && f.trim()) : [];
  const agentId = typeof input.agentId === 'string' && input.agentId.trim() ? input.agentId.trim() : `agent:${stage0.role}`;
  const acquired = [];
  const readonlyHolders = [];

  if (requestedFiles.length > 0) {
    if (WRITABLE_LEASE_ROLES.has(stage0.role)) {
      if (acquireLeases) {
        for (const relFile of requestedFiles) {
          const res = leaseTable.acquire(relFile, stage0.role, agentId, { ttlMs: input.leaseTtlMs });
          if (!res.ok) {
            for (const prev of acquired) leaseTable.release(prev.file, agentId);
            return {
              ok: false,
              state: res.state,
              file: res.file || relFile,
              holder: res.holder || null,
              error: res.error || 'exclusive write lease conflict',
              permissionGranted: false,
              autoApplied: false,
            };
          }
          acquired.push(res.lease);
        }
      } else {
        for (const relFile of requestedFiles) {
          const holder = leaseTable.holderOf(relFile);
          if (holder && holder.agentId !== agentId) {
            return {
              ok: false,
              state: 'fail_lease_conflict',
              file: relFile,
              holder,
              error: `dry-run conflict: file ${relFile} is leased by ${holder.agentId}`,
              permissionGranted: false,
              autoApplied: false,
            };
          }
        }
      }
    } else if (READONLY_LEASE_ROLES.has(stage0.role)) {
      for (const relFile of requestedFiles) {
        const holder = leaseTable.holderOf(relFile);
        if (holder) readonlyHolders.push(holder);
      }
    }
  }

  return {
    ok: true,
    state: 'pass',
    stage0,
    pair,
    builderSubagent,
    checkerSubagent,
    budget: budgetCheck.row,
    leases: { acquired, readonlyHolders, dryRun: !acquireLeases },
    ...(acquireLeases ? { leaseTable } : {}),
    computeParity: input.computeParity ? evaluateComputeParity(input.computeParity) : null,
    permissionGranted: false,
    autoApplied: false,
  };
}

// ---------------------------------------------------------------------------
// Closed-Loop Bounded RSI Calibration (Platt 2-Fold OOF + Leakage-Free Conformal)
// ---------------------------------------------------------------------------

export async function readCalibrationRecords(env = process.env, stateDirOverride = null) {
  const file = stateDirOverride ? path.join(stateDirOverride, 'calibration.jsonl') : calibrationFile(env);
  return readJsonLines(file);
}

export async function readCalibrationScaler(env = process.env, candidateProbability = 0.5, stateDirOverride = null) {
  const records = await readCalibrationRecords(env, stateDirOverride);
  const resolved = records.filter((r) => r.actual === 0 || r.actual === 1);
  const platt = crossFitPlatt2Fold(resolved);
  const conformal = conformalPredictionBand(resolved, candidateProbability);
  const brier = brierScore(resolved);
  return {
    records,
    resolved,
    platt,
    conformal,
    summary: {
      totalPredictions: records.length,
      resolvedCount: resolved.length,
      brier: typeof brier === 'number' ? Number(brier.toFixed(6)) : null,
      oofBrier: typeof platt.oofBrier === 'number' ? Number(platt.oofBrier.toFixed(6)) : null,
      scalerUsable: platt.usable === true,
      conformalQHat: conformal.ok ? conformal.qHat : null,
      conformalBounds: conformal.ok ? [conformal.lowerBound, conformal.upperBound] : null,
    },
  };
}

export async function recordPendingDecision(env = process.env, entry = {}) {
  const file = calibrationFile(env);
  return withFileLock(file, async () => {
    const rows = await readJsonLines(file);
    const prop = logPropensityDecision({
      contextId: entry.goal || 'goal',
      candidates: ['answer_now', 'run_one_cheap_check', 'open_tree_hoh', 'ask_operator', 'abstain'],
      baselineAction: entry.outcome || 'open_tree_hoh',
      chosenAction: entry.outcome || 'open_tree_hoh',
      loggingPropensity: 1.0,
      mode: 'stop',
    });
    const record = {
      id: typeof entry.id === 'string' && entry.id ? entry.id : `DEC-${rows.length + 1}`,
      goal: String(entry.goal || 'unspecified'),
      candidate: typeof entry.candidate === 'string' && entry.candidate ? entry.candidate : null,
      probability: typeof entry.probability === 'number' && Number.isFinite(entry.probability) ? entry.probability : 0.5,
      rawProbability: typeof entry.rawProbability === 'number' && Number.isFinite(entry.rawProbability) ? entry.rawProbability : 0.5,
      action: String(entry.action || 'unknown'),
      outcome: String(entry.outcome || 'abstain'),
      route: entry.route || null,
      checkerRoute: entry.checkerRoute || null,
      propensity: prop.ok ? prop.propensity : 1.0,
      split: 'held_out',
      actual: null,
      permissionGranted: false,
      autoApplied: false,
      ts: new Date().toISOString(),
    };
    rows.push(record);
    await writeJsonLinesAtomic(file, rows);
    return record;
  });
}

export async function resolveGoalCalibration(env = process.env, goal, verdict, opts = {}) {
  const file = calibrationFile(env);
  const actual = verdict === 'accepted' ? 1 : 0;
  const targetCandidate = typeof opts.candidate === 'string' && opts.candidate ? opts.candidate : null;
  const cycle = Number.isInteger(opts.cycle) ? opts.cycle : null;
  return withFileLock(file, async () => {
    const rows = await readJsonLines(file);
    let targetIdx = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (!row || row.goal !== goal || row.actual !== null) continue;
      if (targetCandidate && row.candidate && row.candidate !== targetCandidate) continue;
      targetIdx = i;
      break;
    }
    if (targetIdx === -1) return { updated: 0, actual };
    const resolvedAt = new Date().toISOString();
    rows[targetIdx] = {
      ...rows[targetIdx],
      actual,
      reward: actual === 1 ? 1 : 0,
      resolvedVerdict: verdict,
      resolvedCandidate: targetCandidate ?? rows[targetIdx].candidate ?? null,
      resolvedCycle: cycle,
      resolvedAt,
    };
    await writeJsonLinesAtomic(file, rows);
    return { updated: 1, actual };
  });
}

// ---------------------------------------------------------------------------
// Gemini CRSI Self-Improvement Memory (cammut.sim/1, arXiv:2611.18856)
// ---------------------------------------------------------------------------

const ROOT_CAUSE_PATTERNS = Object.freeze([
  Object.freeze({
    rootCause: 'missing_probe',
    re: /no probes|probe\s+\S+:\s*(?:failed|no result)|a probe needs/i,
    activeRule: 'Execute and report at least one edge-case or rival-option probe (result=pass) before calling hoh_gate.',
  }),
  Object.freeze({
    rootCause: 'failed_check',
    re: /exit code|timed out|no output excerpt|no acceptance checks|a check has no/i,
    activeRule: 'Run every proposed acceptance check command to exit 0 with a non-empty output excerpt before freezing.',
  }),
  Object.freeze({
    rootCause: 'unreported_check',
    re: /proposed check was not reported|prefix is too short/i,
    activeRule: 'Report every proposed acceptance check command word-for-word in hoh_gate.',
  }),
  Object.freeze({
    rootCause: 'changed_after_freeze',
    re: /files changed after the freeze|candidate hash differs|no freeze recorded/i,
    activeRule: 'Re-run hoh_freeze after any file edit and pass the exact returned candidate digest to hoh_gate.',
  }),
  Object.freeze({
    rootCause: 'same_family_verdict',
    re: /distinct model families|callerFamily/i,
    activeRule: 'Route hoh_gate verification through an attested cross-family reviewer (/muse, /gpt, or cross-family subagent).',
  }),
  Object.freeze({
    rootCause: 'self_certification',
    re: /same agent|froze the candidate also asks|independence cannot be proven/i,
    activeRule: 'Never call hoh_gate from the builder agent that froze the candidate.',
  }),
  Object.freeze({
    rootCause: 'prose_violation',
    re: /prose gate/i,
    activeRule: 'Clean public prose blocks and self-undercutting sentences on frozen files before calling hoh_freeze.',
  }),
  Object.freeze({
    rootCause: 'open_finding',
    re: /finding\s+\S+:.*still open|rejected finding needs a reason/i,
    activeRule: 'Fix or refute every open blocking and major finding with measured evidence before calling hoh_gate.',
  }),
  Object.freeze({
    rootCause: 'unverified_requirement',
    re: /requirement|no preservation|preservation\s+\S+:\s*not confirmed/i,
    activeRule: 'Confirm every preservation invariant and mark all requirements verified with direct evidence before hoh_gate.',
  }),
  Object.freeze({
    rootCause: 'cycle_limit',
    re: /past the limit of/i,
    activeRule: 'Stop after three failed HoH cycles and ask the operator before starting a fourth cycle.',
  }),
]);

export function classifyGateRootCauses(reasons = []) {
  const hits = new Map();
  for (const raw of Array.isArray(reasons) ? reasons : []) {
    const text = String(raw || '').trim();
    if (!text) continue;
    let matched = false;
    for (const spec of ROOT_CAUSE_PATTERNS) {
      if (spec.re.test(text)) {
        hits.set(spec.rootCause, spec.activeRule);
        matched = true;
      }
    }
    if (!matched) {
      const shortHash = createHash('sha256').update(text.toLowerCase()).digest('hex').slice(0, 6);
      hits.set(`gate_precondition_${shortHash}`, `Satisfy HoH gate precondition before submission: ${clip(text, 140)}`);
    }
  }
  return [...hits.entries()].map(([rootCause, activeRule]) => ({ rootCause, activeRule }));
}

export async function readSimRules(env = process.env, stateDirOverride = null) {
  const file = stateDirOverride ? path.join(stateDirOverride, 'sim-rules.jsonl') : simRulesFile(env);
  return readJsonLines(file);
}

function computeSimConfidence(occurrences, resolvedCount) {
  const salience = Number(Math.min(1, 0.35 + 0.20 * occurrences + (resolvedCount > 0 ? 0.25 : 0)).toFixed(4));
  const validity = resolvedCount > 0
    ? Number(Math.min(1, 0.75 + 0.10 * resolvedCount).toFixed(4))
    : (occurrences >= 2 ? 0.80 : 0.50);
  const confidence = Number((salience * validity).toFixed(4));
  return { salience, validity, confidence };
}

/**
 * Rewrite CRSI cammut.sim/1 rules in place grouped by rootCause (zero stale historical commentary).
 * First-occurrence unconfirmed failures stay local (C < 0.60); recurring or fixed root causes cross C >= 0.60.
 */
export async function upsertSimRulesFromGate(env = process.env, { goal, verdict, reasons = [] } = {}) {
  const goalLabel = clip(String(goal || 'unspecified'), 80);
  const file = simRulesFile(env);
  if (verdict === 'accepted') {
    return withFileLock(file, async () => {
      const existing = await readJsonLines(file);
      let changed = false;
      const now = new Date().toISOString();
      const confirmed = [];
      const next = existing.map((prev) => {
        if (!prev || prev.lastGoal !== goalLabel) return prev;
        changed = true;
        const occurrences = Number.isInteger(prev.occurrences) ? prev.occurrences : 1;
        const resolvedCount = (Number.isInteger(prev.resolvedCount) ? prev.resolvedCount : 0) + 1;
        const { salience, validity, confidence } = computeSimConfidence(occurrences, resolvedCount);
        const wasRetained = prev.retainedToCammut === true;
        const shouldRetain = !wasRetained && confidence >= 0.6;
        const updated = {
          ...prev,
          resolvedCount,
          salience,
          validity,
          confidence,
          retainedToCammut: wasRetained || shouldRetain,
          updatedAt: now,
          permissionGranted: false,
          autoApplied: false,
        };
        if (shouldRetain) confirmed.push(updated);
        return updated;
      });
      if (changed) await writeJsonLinesAtomic(file, next);
      return confirmed;
    });
  }

  const classified = classifyGateRootCauses(reasons);
  if (classified.length === 0) return [];
  return withFileLock(file, async () => {
    const existing = await readJsonLines(file);
    const byCause = new Map(existing.filter((r) => r && typeof r.rootCause === 'string').map((r) => [r.rootCause, r]));
    const now = new Date().toISOString();
    const newlyConfirmed = [];

    for (const { rootCause, activeRule } of classified) {
      const prev = byCause.get(rootCause);
      const occurrences = (Number.isInteger(prev?.occurrences) ? prev.occurrences : 0) + 1;
      const resolvedCount = Number.isInteger(prev?.resolvedCount) ? prev.resolvedCount : 0;
      const { salience, validity, confidence } = computeSimConfidence(occurrences, resolvedCount);
      const wasRetained = prev?.retainedToCammut === true;
      const shouldRetain = !wasRetained && confidence >= 0.6;
      const nextRule = {
        schema: 'cammut.sim/1',
        rootCause,
        activeRule,
        occurrences,
        resolvedCount,
        salience,
        validity,
        confidence,
        retainedToCammut: wasRetained || shouldRetain,
        lastGoal: goalLabel,
        updatedAt: now,
        permissionGranted: false,
        autoApplied: false,
      };
      byCause.set(rootCause, nextRule);
      if (shouldRetain) newlyConfirmed.push(nextRule);
    }

    const ordered = [...byCause.values()].sort((a, b) => (b.occurrences - a.occurrences) || a.rootCause.localeCompare(b.rootCause));
    await writeJsonLinesAtomic(file, ordered);
    return newlyConfirmed;
  });
}

/**
 * Query active cammut.sim/1 carry-over rules for Harness^2 cross-task carry-over at hoh_propose time.
 */
export async function queryCarryOverRules(env = process.env, { limit = 5 } = {}) {
  const rules = await readSimRules(env);
  return rules
    .filter((r) => r && r.schema === 'cammut.sim/1' && typeof r.confidence === 'number' && r.confidence >= 0.6)
    .sort((a, b) => (b.occurrences - a.occurrences) || (b.confidence - a.confidence))
    .slice(0, limit)
    .map((r) => ({
      rootCause: r.rootCause,
      activeRule: r.activeRule,
      occurrences: r.occurrences,
      confidence: r.confidence,
    }));
}

export const BOUNDLESS_DEFAULT_MODELS = Object.freeze({
  ergo: 'boundless/amazon/ergo',
  glm: 'boundless/z-ai/glm-5.3-flash',
  kimi: 'boundless/moonshotai/kimi-k3.1-pro',
  nemotron: 'boundless/nvidia/nemotron-4-340b',
  minimax: 'boundless/minimax/minimax-m3.1-flash',
  laser: 'fortytwo/laser-blue',
  'laser-blue': 'fortytwo/laser-blue',
  hinoki: 'hinoki/hinoki-offensive',
  'hinoki-offensive': 'hinoki/hinoki-offensive',
});

/**
 * Resolve subagent model/provider cleanly:
 * - When inheritParent is true and no explicit model override is requested, reuse parent's exact model/provider.
 * - Maps shorthand Boundless aliases ("ergo", "glm", "kimi", etc.) to canonical wrapper routes.
 * - Never silently swaps to an unrelated model family.
 */
export function resolveSubagentModelRoute({
  parentProvider = '',
  parentModel = '',
  requestedProvider = '',
  requestedModel = '',
  inheritParent = true,
  preferBoundless = false,
} = {}) {
  const reqMod = String(requestedModel || '').trim();
  const reqProv = String(requestedProvider || '').trim();
  const parMod = String(parentModel || '').trim();
  const parProv = String(parentProvider || '').trim();

  if (reqMod) {
    const rawRoute = reqProv ? `${reqProv}/${reqMod}` : reqMod;
    if (hasRepeatedGatewayPrefix(reqMod) || (reqProv && hasRepeatedGatewayPrefix(`${reqProv}/${reqMod}`))) {
      return {
        ok: false,
        state: 'fail_duplicate_gateway_prefix',
        rawRoute,
        canonicalRoute: null,
        rawModel: reqMod,
        rawProvider: reqProv || null,
        reason: 'repeated gateway prefix rejected to preserve model identity',
        permissionGranted: false,
      };
    }
    const aliasKey = stripGatewayPrefixes(reqMod).split('/').pop()?.split(':')[0] || '';
    const mappedBoundless = (preferBoundless || reqProv.toLowerCase() === 'boundless' || /^boundless\//i.test(reqMod))
      ? BOUNDLESS_DEFAULT_MODELS[aliasKey]
      : null;
    const finalModel = mappedBoundless || reqMod;
    const finalProvider = reqProv || (finalModel.toLowerCase().startsWith('boundless/') ? 'boundless' : (parProv || 'inherited'));
    const canonicalRoute = finalModel.toLowerCase().startsWith(`${finalProvider.toLowerCase()}/`)
      ? finalModel
      : `${finalProvider}/${finalModel}`;
    return {
      ok: true,
      provider: finalProvider,
      model: finalModel,
      rawRoute,
      canonicalRoute,
      rawProvider: reqProv || null,
      rawModel: reqMod,
      family: inferKnownFamily(finalModel) || inferKnownFamily(finalProvider),
      inherited: false,
      boundless: finalProvider.toLowerCase() === 'boundless' || finalModel.startsWith('boundless/'),
      permissionGranted: false,
    };
  }

  if (inheritParent && parMod) {
    const finalProvider = parProv || (parMod.includes('/') ? parMod.split('/')[0] : 'inherited');
    const rawRoute = parProv && !parMod.toLowerCase().startsWith(`${parProv.toLowerCase()}/`)
      ? `${parProv}/${parMod}`
      : parMod;
    if (hasRepeatedGatewayPrefix(parMod) || hasRepeatedGatewayPrefix(rawRoute)) {
      return {
        ok: false,
        state: 'fail_duplicate_gateway_prefix',
        rawRoute,
        canonicalRoute: null,
        rawModel: parMod,
        rawProvider: parProv || null,
        reason: 'repeated gateway prefix rejected to preserve model identity',
        permissionGranted: false,
      };
    }
    const canonicalRoute = parMod.toLowerCase().startsWith(`${finalProvider.toLowerCase()}/`)
      ? parMod
      : `${finalProvider}/${parMod}`;
    return {
      ok: true,
      provider: finalProvider,
      model: parMod,
      rawRoute,
      canonicalRoute,
      rawProvider: parProv || null,
      rawModel: parMod,
      family: inferKnownFamily(parMod) || inferKnownFamily(finalProvider),
      inherited: true,
      boundless: finalProvider.toLowerCase() === 'boundless' || /^boundless\//i.test(parMod),
      permissionGranted: false,
    };
  }

  return {
    ok: false,
    state: 'fail_no_subagent_route',
    reason: 'no explicit requestedModel or inheritable parentModel provided',
    permissionGranted: false,
  };
}

const CRASH_SECRET_RE = /\b(?:cmt_[0-9a-f]{16,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/gi;

/**
 * Replace silent subagent exits ("It left no closing message.") with a structured,
 * R007-redacted crash receipt naming subagent id, model, provider, family, and cause.
 */
export function formatSubagentCrashReceipt(info = {}) {
  const subagentId = String(info.subagentId || info.id || 'unknown-subagent').trim();
  const model = String(info.model || 'unknown-model').trim();
  const provider = String(info.provider || 'unknown-provider').trim();
  const family = info.family || inferKnownFamily(model) || inferKnownFamily(provider) || 'unknown';
  const exitCode = Number.isInteger(info.exitCode) ? info.exitCode : null;
  const durationMs = Number.isFinite(info.durationMs) ? Math.max(0, Math.round(info.durationMs)) : null;
  const rawReason = String(info.reason || info.error || info.stderr || '').replace(CRASH_SECRET_RE, '[REDACTED]').trim();
  const wasSilent = !rawReason || /left no closing message/i.test(rawReason);
  const reason = wasSilent
    ? (exitCode !== null && exitCode !== 0 ? `process_exit_${exitCode}_without_closing_message` : 'silent_exit_no_closing_message')
    : clip(rawReason, 240);
  const status = info.stopped ? 'stopped' : 'crashed';
  const message = `Subagent ${subagentId} ${status} [provider=${provider} model=${model} family=${family}${exitCode !== null ? ` exit=${exitCode}` : ''}${durationMs !== null ? ` duration_ms=${durationMs}` : ''}] reason: ${reason}`;
  const receiptKey = `${subagentId}:${status}`;
  return {
    ok: false,
    status,
    receiptKey,
    terminalOnce: true,
    subagentId,
    provider,
    model,
    family,
    exitCode,
    durationMs,
    silent: wasSilent,
    reason,
    message,
    permissionGranted: false,
  };
}

/**
 * Distill a typed COS/MASH 13-state task transition event into a Cammut cammut.sim/1 card.
 * Enforces valid transition edges, C = I * V scoring (discard < 0.30, buffer [0.30, 0.60),
 * retain >= 0.60), R007 + 6+4 PAN secret redaction, and R009 non-escalation.
 */
export function distillCosMashSimCard(event = {}) {
  const esc = enforceConsentNonEscalation(event);
  if (!esc.ok) {
    return { ok: false, state: 'fail_r009_escalation', rule: 'R009', violations: esc.violations, permissionGranted: false, autoApplied: false };
  }
  const fromState = String(event.fromState || event.from || '').trim();
  const toState = String(event.toState || event.to || '').trim();
  if (!TASK_STATES.includes(fromState) || !TASK_STATES.includes(toState)) {
    return { ok: false, state: 'fail_unknown_task_state', fromState, toState, permissionGranted: false, autoApplied: false };
  }
  const allowedNext = TASK_TRANSITIONS[fromState] || [];
  if (!allowedNext.includes(toState)) {
    return { ok: false, state: 'fail_invalid_transition', fromState, toState, allowedNext: [...allowedNext], permissionGranted: false, autoApplied: false };
  }
  const rawLesson = String(event.lesson || event.activeRule || event.summary || '').trim();
  if (!rawLesson) {
    return { ok: false, state: 'fail_empty_lesson', permissionGranted: false, autoApplied: false };
  }
  const red = redactSecrets(rawLesson);
  const redCause = redactSecrets(String(event.rootCause || `${fromState.toLowerCase()}_to_${toState.toLowerCase()}`));
  if ((red.redacted || redCause.redacted) && event.rejectOnSecret === true) {
    return { ok: false, state: 'fail_r007_secret', rule: 'R007', permissionGranted: false, autoApplied: false };
  }
  const I = Number(Math.min(1, Math.max(0, Number(event.salience ?? event.I ?? (toState === 'Done' || toState === 'Failed' || toState === 'Rework' ? 0.85 : 0.55)))).toFixed(4));
  const V = Number(Math.min(1, Math.max(0, Number(event.validity ?? event.V ?? (event.verified === true ? 0.92 : (toState === 'Failed' || toState === 'Cancelled' ? 0.45 : 0.65))))).toFixed(4));
  const C = Number((I * V).toFixed(4));
  const bucket = C < 0.30 ? 'discard' : (C < 0.60 ? 'buffer' : 'retain');
  const retainToCammut = bucket === 'retain' && event.falseGreen !== true && event.cancelled !== true && toState !== 'Cancelled';
  const kind = String(event.kind || 'COS').toUpperCase() === 'MASH' ? 'MASH' : 'COS';
  const safeGoal = redactSecrets(String(event.goal || 'unspecified')).clean.slice(0, 80);
  return {
    ok: true,
    schema: 'cammut.sim/1',
    source: kind,
    transition: { from: fromState, to: toState },
    rootCause: redCause.clean.slice(0, 64),
    activeRule: clip(red.clean, 300),
    goal: safeGoal,
    salience: I,
    validity: V,
    confidence: C,
    bucket,
    retainToCammut,
    redactedSecrets: red.count + redCause.count,
    updatedAt: event.updatedAt || new Date().toISOString(),
    permissionGranted: false,
    autoApplied: false,
  };
}

/** Optional additive ML signal bundle under R009 non-escalation. */
export function scoreDecisionWithTrainedModels(input = {}) {
  const esc = enforceConsentNonEscalation(input);
  if (!esc.ok) {
    return { ok: false, state: 'fail_r009_escalation', rule: 'R009', violations: esc.violations, permissionGranted: false, autoApplied: false };
  }
  const gate = predictResMlpGate(input);
  const intent = typeof input.prompt === 'string' && input.prompt.trim()
    ? predictIntentBilingual(input.prompt)
    : null;
  const memory = input.memory && typeof input.memory === 'object'
    ? predictMemoryEvo(input.memory)
    : null;
  return {
    ok: gate.ok,
    gate,
    intent,
    memory,
    summary: getTrainedModelsSummary(),
    permissionGranted: false,
    autoApplied: false,
  };
}

export async function readRsiSummary(env = process.env, stateDirOverride = null) {
  const [cal, simRules] = await Promise.all([
    readCalibrationScaler(env, 0.5, stateDirOverride),
    readSimRules(env, stateDirOverride),
  ]);
  return {
    ...cal.summary,
    simRuleCount: simRules.length,
    topSimRules: simRules.slice(0, 4).map((r) => ({
      rootCause: r.rootCause,
      activeRule: r.activeRule,
      occurrences: r.occurrences,
      confidence: r.confidence,
    })),
  };
}
