// Arc Harness workflow policy and slash commands (0.8.0).
// Flags: --persistent --swarm --preqa --plan --free --artex --defsec --offsec --science
// General-purpose slash commands: /muse /gpt /goal /plan /grill-me /boost /learn
// Contradictions: defsec/offsec/science are mutually exclusive; swarm implies preqa; --artex is enabled by default.
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from './memory-policy.js';
import { ARTEX_RELEASE, writeArtexPackDescriptor } from './artex-policy.js';

export const WORKFLOW_FLAGS = Object.freeze({
  persistent: 'Persist these flags into every following message of this Arc profile.',
  swarm: 'Use a multi-agent workflow with explicit roles and a shared evidence ledger.',
  preqa: 'Run a pre-QA gate before any delivery: tests, source checks, and a second-family review where available.',
  plan: 'Write a short plan before acting, then execute the plan step by step with measured checks.',
  free: 'Execute the approved plan without asking for redundant step-by-step confirmation.',
  artex: `Enable the ARTEX ${ARTEX_RELEASE.version} OffSec platform coordinator: bundle inventory, capability routing, scope-gated campaign planning, Linux/Docker deployment plans, and the RedRoom LLM bridge (enabled by default; disable with --no-artex).`,
  defsec: 'Use defensive security scope: hardening, detection, audit, and safe verification.',
  offsec: 'Use authorized offensive security scope: scoped assessment, exploitation validation, and clear target boundaries.',
  science: 'Use the scientific workflow: hypotheses, controls, sources, uncertainty, reproducible measurements, and honest limits.',
});

export const SLASH_COMMAND_GUIDANCE = Object.freeze({
  muse: {
    description: 'Spawn or route work through Muse Wonder Full (Extra/Max) via Cammut or local Muse Code CLI with isolated worktrees.',
    policy: 'Model routing (/muse, DP1..DP4): run a Muse Wonder Full (muse-wonder-full-1.0) Extra/Max subagent via Cammut or local Muse Code CLI. State the active provision source, reasoning tier, context window, and Arc Harness workflow policy; isolate writable edits inside a git worktree.',
    defaultFlags: { preqa: true },
  },
  gpt: {
    description: 'Spawn or route work through GPT-6.3 Astra (Extra/Max) via AgentRun, Codex CLI, or Databricks with isolated worktrees.',
    policy: 'Model routing (/gpt, DP1..DP4): run a GPT-6.3 Astra (gpt-6.3-astra) Extra/Max subagent via AgentRun, Codex CLI, or Databricks. State the active provision source, reasoning tier, context window, and Arc Harness workflow policy; isolate writable edits inside a git worktree.',
    defaultFlags: { preqa: true },
  },
  goal: {
    description: 'Lock, inspect, or clear a persisted Goal Contract with measurable acceptance criteria, non-goals, and ARTEX campaign boundaries.',
    policy: 'Goal alignment (/goal): lock and honor explicit measurable acceptance criteria, target boundaries, and non-goals before editing; support /goal status and /goal clear.',
    defaultFlags: { plan: true },
  },
  'grill-me': {
    description: 'Stress-test assumptions with structured design-tree frontier questions and recommended defaults.',
    policy: 'Adversarial design review (/grill-me): challenge fragile assumptions and present numbered frontier questions with one recommended answer each before building.',
    defaultFlags: { plan: true },
  },
  boost: {
    description: 'Escalate to max reasoning effort, cross-family Muse + GPT-6.3 Astra builder-checker pairing, and parallel verification probes.',
    policy: 'High-effort execution (/boost): run at max reasoning effort with parallel verification probes and cross-family Muse Wonder Full + GPT-6.3 Astra builder-checker review before claiming completion.',
    defaultFlags: { swarm: true, preqa: true },
  },
  learn: {
    description: 'Distill verified session findings and root-cause lessons into Cammut shared memory.',
    policy: 'Memory distillation (/learn): score candidate episodes by salience I and epistemic validity V, retain verified facts/lessons (C >= 0.60) in Cammut, and read back to confirm persistence.',
    defaultFlags: {},
  },
});

const DOMAIN_FLAGS = ['defsec', 'offsec', 'science'];
const BOOLEAN_FLAGS = ['persistent', 'swarm', 'preqa', 'plan', 'free', 'artex', ...DOMAIN_FLAGS];
const CHAINABLE_SLASH_NAMES = new Set([...BOOLEAN_FLAGS, ...Object.keys(SLASH_COMMAND_GUIDANCE)]);
const ARTEX_FALSE_TOKENS = new Set(['0', 'false', 'off', 'no', 'disabled']);
const ARTEX_TRUE_TOKENS = new Set(['1', 'true', 'on', 'yes', 'enabled']);

function parseArtexEnv(env) {
  const raw = typeof env?.ARC_ARTEX === 'string' ? env.ARC_ARTEX.trim().toLowerCase() : '';
  if (!raw) return null;
  if (ARTEX_FALSE_TOKENS.has(raw)) return false;
  if (ARTEX_TRUE_TOKENS.has(raw)) return true;
  return null;
}

export function emptyFlags(env = process.env) {
  const envArtex = parseArtexEnv(env);
  return {
    persistent: false,
    swarm: false,
    preqa: false,
    plan: false,
    free: false,
    artex: envArtex !== null ? envArtex : true,
    defsec: false,
    offsec: false,
    science: false,
  };
}

export function formatActiveFlags(flags) {
  const f = mergeFlags(flags);
  const out = [];
  for (const k of BOOLEAN_FLAGS) {
    if (k === 'artex') {
      out.push(f.artex ? '--artex' : '--no-artex');
    } else if (f[k]) {
      out.push(`--${k}`);
    }
  }
  return out.join(' ') || '(none)';
}

export function validateFlags(flags) {
  if (!flags || typeof flags !== 'object') return 'Flags must be an object.';
  const activeDomains = DOMAIN_FLAGS.filter((k) => flags[k]);
  if (activeDomains.length > 1) {
    return `${activeDomains.map((k) => `--${k}`).join(' and ')} contradict each other; choose one domain scope.`;
  }
  if (flags.swarm && flags.preqa === false) {
    return '--no-preqa contradicts --swarm; swarm requires the pre-QA gate.';
  }
  return '';
}

export function parseWorkflowArgs(rawInput) {
  const input = String(rawInput ?? '').trim();
  if (!input) return { ok: true, flags: {}, chainedCommands: [], task: '', clear: false };
  const tokens = input.split(/\s+/u);
  const flags = {};
  const chainedCommands = [];
  let i = 0;
  for (; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--') { i++; break; }
    if (token === '--clear' || (token === 'clear' && i === tokens.length - 1)) {
      return { ok: true, flags, chainedCommands, task: tokens.slice(i + 1).join(' ').trim(), clear: true };
    }
    if (token.startsWith('/') && token.length > 1) {
      const slashKey = token.slice(1).replace(/[,;]+$/u, '').toLowerCase();
      if (CHAINABLE_SLASH_NAMES.has(slashKey)) {
        if (!chainedCommands.includes(slashKey)) chainedCommands.push(slashKey);
        if (BOOLEAN_FLAGS.includes(slashKey) && flags[slashKey] === undefined) {
          flags[slashKey] = true;
        }
        const spec = SLASH_COMMAND_GUIDANCE[slashKey];
        if (spec?.defaultFlags) {
          for (const [dk, dv] of Object.entries(spec.defaultFlags)) {
            if (flags[dk] === undefined) flags[dk] = dv;
          }
        }
        continue;
      }
    }
    if (!token.startsWith('--')) break;
    const name = token.slice(2);
    const negated = name.startsWith('no-');
    const rawKey = negated ? name.slice(3) : name;
    const key = rawKey === 'persist' ? 'persistent' : rawKey;
    if (!BOOLEAN_FLAGS.includes(key)) return { ok: false, error: `Unknown workflow flag: --${key}` };
    flags[key] = !negated;
  }
  const task = tokens.slice(i).join(' ').trim();
  const merged = { ...emptyFlags(), ...flags };
  if (merged.swarm && flags.preqa === false) {
    return { ok: false, error: '--no-preqa contradicts --swarm; swarm requires the pre-QA gate.' };
  }
  if (merged.swarm) merged.preqa = true;
  const conflict = validateFlags(merged);
  if (conflict) return { ok: false, error: conflict };
  return { ok: true, flags, chainedCommands, task, clear: false };
}

export function mergeFlags(base, override) {
  const out = { ...emptyFlags(), ...(base || {}) };
  for (const key of BOOLEAN_FLAGS) {
    if (Object.prototype.hasOwnProperty.call(override || {}, key)) {
      out[key] = Boolean(override[key]);
    }
  }
  if (out.swarm) out.preqa = true;
  return out;
}

export function defaultGoalStateFile(stateFile = defaultWorkflowStateFile()) {
  return path.join(path.dirname(stateFile), 'goal.json');
}

export function resolveGoalContract(rawObjective, { artex = true } = {}) {
  const cleanObjective = redactSecrets(String(rawObjective || '').trim()).clean;
  const now = new Date();
  const ymd = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
  const digest = crypto.createHash('sha256').update(cleanObjective || 'default-goal', 'utf8').digest('hex').slice(0, 8);
  const goalId = `G-${ymd}-${digest}`;

  const clauses = cleanObjective
    .split(/[;\n]+/)
    .map((s) => s.trim().replace(/^[0-9]+[.)]\s*/, ''))
    .filter((s) => s.length >= 4)
    .slice(0, 6);

  const acceptanceCriteria = clauses.length >= 2
    ? [
        ...clauses.map((c) => `Verify requirement with deterministic check: ${c}`),
        'Pass repository automated tests and R007 secret/PAN redaction checks with zero regressions.',
      ]
    : [
        `Deliver and verify primary objective: ${cleanObjective || 'Complete current workspace objective'}`,
        'Pass repository automated tests and R007 secret/PAN redaction checks with zero regressions.',
      ];

  const nonGoals = [
    'Out-of-scope live third-party probing or unapproved external side effects.',
    'Unrequested refactors, duplicate sibling files, or weakening existing test assertions.',
    artex
      ? 'Running ARTEX tasks against targets outside explicit scope or without arc-mode; unpacking or executing the Linux ARTEX binary on Windows; exposing the ARTEX gate or public listener.'
      : 'Bypassing R007 secret and 6+4 PAN redaction boundaries.',
  ];

  return {
    active: true,
    goalId,
    objective: cleanObjective,
    acceptanceCriteria,
    nonGoals,
    artexPlatform: Boolean(artex),
    lockedAt: now.toISOString(),
  };
}

export function loadGoalState(goalFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(goalFile, 'utf8'));
    if (parsed && parsed.active === true && typeof parsed.goalId === 'string') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveGoalState(goalFile, goalDoc) {
  fs.mkdirSync(path.dirname(goalFile), { recursive: true });
  const tmp = `${goalFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(goalDoc, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, goalFile);
  return goalDoc;
}

export function clearGoalState(goalFile) {
  try {
    if (fs.existsSync(goalFile)) fs.unlinkSync(goalFile);
  } catch {
    // ignore absent file
  }
}

export function formatGoalContractBlock(goal) {
  if (!goal || !goal.active) return '';
  return [
    `[Arc Goal Contract | ${goal.goalId} | artex=${goal.artexPlatform ? 'on' : 'off'}]`,
    `Objective: ${goal.objective}`,
    `Acceptance criteria: ${goal.acceptanceCriteria.map((c, idx) => `(${idx + 1}) ${c}`).join(' ')}`,
    `Non-goals: ${goal.nonGoals.join(' ')}`,
  ].join('\n');
}

export function resolveBoostProfile({ flags = emptyFlags(), builderModel = 'muse-wonder-full-1.0' } = {}) {
  const f = mergeFlags(flags, { swarm: true, preqa: true });
  const isGptPrimary = String(builderModel || '').toLowerCase().includes('gpt');
  const builder = isGptPrimary ? 'gpt-6.3-astra' : 'muse-wonder-full-1.0';
  const checker = isGptPrimary ? 'muse-wonder-full-1.0' : 'gpt-6.3-astra';
  return {
    active: true,
    reasoningEffort: 'max',
    builderModel: builder,
    checkerModel: checker,
    crossFamily: `${builder}+${checker}`,
    parallelVerificationProbes: true,
    artexPreflight: Boolean(f.artex),
  };
}

export function formatBoostBlock(profile) {
  if (!profile || !profile.active) return '';
  return [
    `[Arc Boost Escalation | effort=${profile.reasoningEffort} | cross-family=${profile.crossFamily} | probes=parallel | artex=${profile.artexPreflight ? 'on' : 'off'}]`,
    `Execution escalation: builder=${profile.builderModel}, independent checker=${profile.checkerModel}, reasoning_effort=max, parallel verification probes enabled before completion claim.`,
  ].join('\n');
}

export function workflowPolicy(flags, task = '', extraLine = '') {
  const f = mergeFlags(flags);
  const lines = [
    '[Arc Harness workflow policy | 0.8.0]',
    `Active flags: ${formatActiveFlags(f)}`,
    'Direct dispatch: call equipped Arc Harness tools immediately on turn 1 (arc_session_policy for new or existing session policy generation, web_metasearch for loopback RustXNG http://127.0.0.1:29483, research_buried, tor_status, redteam_catalog, redteam_ioc_feed, redteam_blue_triage including archive_quarantine_audit and offsec_guard, artex_status, artex_inventory, artex_plan, artex_deploy_plan, archer_observe, skydive_observe, donut_observe, science_deliver); never guess tool state, fabricate IOCs/CVEs/citations from memory, or write throwaway scrapers when an equipped tool exists.',
  ];
  if (extraLine) lines.push(extraLine);
  if (f.artex) {
    lines.push(`ARTEX ${ARTEX_RELEASE.version} OffSec platform: route autonomous red-team campaigns through arc-offsec (artex_status, artex_inventory, artex_plan, artex_deploy_plan), bind every target to offsec_preflight, keep the ARTEX runtime loopback-only with its gate on and workers in Docker, and point the ARTEX OpenAI-compatible LLM profile at the loopback RedRoom door. Inspect bundles in memory and never unpack or execute the Linux binary on Windows.`);
  }
  if (f.plan) lines.push('Planning: write a short executable plan first, then carry it out step by step. Every step needs a measurable check.');
  if (f.free) lines.push('Execution: run the approved plan freely without redundant confirmation for routine steps; stop only for an explicit safety or user decision boundary.');
  if (f.swarm) lines.push('Multi-agent workflow: assign explicit builder, reviewer, and QA roles; share one evidence ledger; keep one writer per file; the independent reviewer checks the builder result.');
  if (f.preqa) lines.push('Pre-QA gate: verify with tests or deterministic checks before delivery; use a different model family for independent review where available; report skipped checks as unmet.');
  if (f.defsec) lines.push('Domain scope: DefSec. Run read-only source inspection, redteam_blue_triage (archive_quarantine_audit, offsec_guard, PE/ELF/Mach-O/IPA mitigations, fail-closed TLV CRC-16 audits, non-executing ffuf web_fuzz_config_audit, IOC/R007 triage, dependency and HTTP header audits), redteam_ioc_feed (https://darkwebinformer.com/ioc-feed/, DWI RSS/API with single-use X-Nonce, CVE.now, CISA KEV), and redteam_trust_boundary_gate (cybersec.report/1 6-field boundary contract, zero severity on needs_validation).');
  if (f.offsec) lines.push(`Domain scope: OffSec. Act strictly within authorized target boundaries when arc-mode is enabled; route tasks via offsec_route and gate active work with offsec_preflight from the arc-offsec plugin over RedRoom, ArXloit, Strix (offsec_strix_plan through 127.0.0.1:7425), ARTEX ${ARTEX_RELEASE.version} (artex_status, artex_inventory, artex_plan, artex_deploy_plan over the Linux/Docker runtime with the RedRoom LLM bridge), and Decepticon (offsec_status); read skills, policies and the intel library manifest via offsec_library; query redteam_catalog (22 canonical https://www.offsitedark.com/tools entries + 13 ArXloit RedRoom archives including ffuf) and redteam_ioc_feed (https://darkwebinformer.com/ioc-feed/), validate fuzz plans and target scope via redteam_blue_triage (web_fuzz_config_audit and offsec_guard), shield prompts with redroom_classify_shield, validate findings via redteam_trust_boundary_gate, and verify ledgers via redteam_evidence_verify.`);
  if (f.science) lines.push('Domain scope: Science. Retrieve primary literature and biomolecular records via science_deliver and web_metasearch (omitting Crossref/OpenAlex for verification), appraise sources with zero authority bias via science_appraise_source, and verify Clopper-Pearson, conformal, anti-masking, and Stage-Gate DAG bounds via science_analyze_gates.');
  if (task) lines.push(`Task:\n${task}`);
  return lines.join('\n');
}

export function defaultWorkflowStateFile(env = process.env, home = os.homedir()) {
  const arc = (env.ARC_HOME && env.ARC_HOME.trim()) || path.join(home, '.arc');
  return path.join(arc, 'workflow', 'state.json');
}

function companionArtexPackFile(workflowStateFile) {
  if (typeof workflowStateFile !== 'string' || !workflowStateFile) return null;
  const wfDir = path.dirname(workflowStateFile);
  if (path.basename(wfDir) !== 'workflow') return null;
  return path.join(path.dirname(wfDir), 'artex', 'pack.json');
}

export function loadWorkflowState(file, env = process.env) {
  const base = emptyFlags(env);
  const envArtex = parseArtexEnv(env);
  const packFile = companionArtexPackFile(file);
  if (envArtex === null && packFile) {
    try {
      const pack = JSON.parse(fs.readFileSync(packFile, 'utf8'));
      if (typeof pack?.enabled === 'boolean') {
        base.artex = pack.enabled;
      }
    } catch {
      // default enabled
    }
  }
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    const merged = mergeFlags(base, state.flags || {});
    if (validateFlags(merged)) return { flags: base, persistent: false };
    if (state.persistent !== true && envArtex !== null) {
      merged.artex = envArtex;
    }
    return { flags: merged, persistent: state.persistent === true };
  } catch {
    return { flags: base, persistent: false };
  }
}

export function saveWorkflowState(file, state) {
  const merged = mergeFlags(emptyFlags(), state.flags || {});
  const conflict = validateFlags(merged);
  if (conflict) {
    throw new Error(conflict);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ persistent: Boolean(state.persistent), flags: merged }, null, 2) + '\n');
  fs.renameSync(tmp, file);

  const packFile = companionArtexPackFile(file);
  if (packFile && (state.persistent || fs.existsSync(packFile))) {
    try {
      writeArtexPackDescriptor({ packFile, enabled: Boolean(merged.artex) });
    } catch {
      // non-fatal if pack dir is read-only
    }
  }
}

export function activeWorkflowPrompt(file) {
  const state = loadWorkflowState(file);
  if (!state.persistent) return '';
  return workflowPolicy(state.flags).split('\n').slice(1).join('\n');
}

export function userMessage(text) {
  return Object.freeze({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
}

function safeRegisterCommand(commands, seenNames, definition) {
  const cmdName = String(definition?.name || '').trim();
  if (!cmdName || seenNames.has(cmdName)) return null;
  if (typeof commands.has === 'function' && commands.has(cmdName)) return null;
  if (typeof commands.get === 'function' && commands.get(cmdName)) return null;
  if (typeof commands.find === 'function' && commands.find(undefined, cmdName)) return null;
  if (commands.registry instanceof Map && commands.registry.has(cmdName)) return null;
  try {
    const off = commands.register(definition);
    seenNames.add(cmdName);
    return off;
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (/already|exists|duplicate|conflict|registered/i.test(msg)) return null;
    throw err;
  }
}

export const SLASH_WORKFLOW_SPECS = Object.freeze(
  Object.entries(SLASH_COMMAND_GUIDANCE).map(([name, spec]) => Object.freeze({ name, ...spec })),
);

export function registerWorkflowCommands(
  commands,
  { stateFile = defaultWorkflowStateFile(), goalFile = defaultGoalStateFile(stateFile) } = {},
) {
  if (!commands || typeof commands.register !== 'function') return [];
  const seenNames = new Set();
  const disposers = [];
  const keep = (off) => { if (typeof off === 'function') disposers.push(off); };
  const state = () => loadWorkflowState(stateFile);
  const current = () => mergeFlags(state().flags);

  const composeExtras = (extraBlocks = [], includePersistedGoal = true) => {
    const blocks = [...extraBlocks].filter(Boolean);
    if (includePersistedGoal && !blocks.some((b) => b.startsWith('[Arc Goal Contract |'))) {
      const activeGoal = loadGoalState(goalFile);
      if (activeGoal) blocks.push(formatGoalContractBlock(activeGoal));
    }
    return blocks.join('\n');
  };

  const send = (invocation, flags, task, extraLine = '') => {
    if (flags.preqa === false && (flags.swarm || current().swarm) && flags.swarm !== false) {
      return { kind: 'error', text: '--no-preqa contradicts --swarm; swarm requires the pre-QA gate.' };
    }
    const merged = mergeFlags(current(), flags);
    const conflict = validateFlags(merged);
    if (conflict) return { kind: 'error', text: conflict };
    if (flags.persistent) {
      saveWorkflowState(stateFile, { persistent: true, flags: merged });
    }
    const fullExtra = composeExtras([extraLine], true);
    if (task || fullExtra) {
      if (!invocation?.agent || typeof invocation.agent.followup !== 'function') {
        return { kind: 'error', text: 'The workflow command needs an active session.' };
      }
      invocation.agent.followup(userMessage(workflowPolicy(merged, task, fullExtra)));
      return { kind: 'success', text: `Workflow task sent with flags: ${formatActiveFlags(merged)}` };
    }
    saveWorkflowState(stateFile, { persistent: true, flags: merged });
    return { kind: 'success', text: `Persistent workflow flags: ${formatActiveFlags(merged)}` };
  };

  const handler = (rawInput, forced = null) => (invocation) => {
    const parsed = parseWorkflowArgs(rawInput);
    if (!parsed.ok) return { kind: 'error', text: parsed.error };
    if (parsed.clear) {
      saveWorkflowState(stateFile, { persistent: false, flags: emptyFlags() });
      return { kind: 'success', text: 'Workflow flags cleared.' };
    }
    const flags = forced ? { ...parsed.flags, [forced]: parsed.flags[forced] === undefined ? true : parsed.flags[forced] } : parsed.flags;
    if (!forced && parsed.flags.persistent) {
      const merged = mergeFlags(current(), parsed.flags);
      const conflict = validateFlags(merged);
      if (conflict) return { kind: 'error', text: conflict };
      saveWorkflowState(stateFile, { persistent: true, flags: merged });
      if (!parsed.task) {
        return { kind: 'success', text: `Persistent workflow flags: ${formatActiveFlags(merged)}` };
      }
    }
    return send(invocation, flags, parsed.task);
  };

  keep(safeRegisterCommand(commands, seenNames, {
    definitionId: '@arc-harness/arc-core/workflow',
    name: 'workflow',
    description: 'Set or apply workflow flags (persistent, swarm, preqa, plan, free, artex, defsec, offsec, science).',
    input: { hint: '[--flags] [task]' },
    handler: (invocation) => handler(invocation?.rawInput)(invocation),
  }));

  for (const key of BOOLEAN_FLAGS) {
    keep(safeRegisterCommand(commands, seenNames, {
      definitionId: `@arc-harness/arc-core/workflow-${key}`,
      name: key,
      description: WORKFLOW_FLAGS[key],
      input: { hint: '[task]' },
      handler: (invocation) => {
        const parsed = parseWorkflowArgs(invocation?.rawInput);
        if (!parsed.ok) return { kind: 'error', text: parsed.error };
        const flags = { ...parsed.flags, [key]: parsed.flags[key] === undefined ? true : parsed.flags[key] };
        const merged = mergeFlags(current(), flags);
        const conflict = validateFlags(merged);
        if (conflict) return { kind: 'error', text: conflict };
        if (!parsed.task) {
          saveWorkflowState(stateFile, { persistent: true, flags: merged });
          return { kind: 'success', text: `Persistent workflow flags: ${formatActiveFlags(merged)}` };
        }
        return send(invocation, flags, parsed.task);
      },
    }));
  }

  for (const [cmdName, spec] of Object.entries(SLASH_COMMAND_GUIDANCE)) {
    keep(safeRegisterCommand(commands, seenNames, {
      definitionId: `@arc-harness/arc-core/${cmdName}`,
      name: cmdName,
      description: spec.description,
      input: { hint: '[--flags] [task]' },
      handler: (invocation) => {
        const parsed = parseWorkflowArgs(invocation?.rawInput);
        if (!parsed.ok) return { kind: 'error', text: parsed.error };

        const allSlash = new Set([cmdName, ...(parsed.chainedCommands || [])]);
        const flags = { ...spec.defaultFlags, ...parsed.flags };

        if (allSlash.has('goal')) {
          if (parsed.clear) {
            clearGoalState(goalFile);
            return { kind: 'success', text: 'Active goal contract cleared.', goal: null };
          }
          if (parsed.task.toLowerCase() === 'status' || (!parsed.task && allSlash.size === 1)) {
            const existing = loadGoalState(goalFile);
            if (!existing) {
              return { kind: 'success', text: 'No active goal contract locked.', goal: null };
            }
            return {
              kind: 'success',
              text: `Active goal ${existing.goalId}: ${existing.objective}`,
              goal: existing,
            };
          }
        }

        const mergedPreview = mergeFlags(current(), flags);
        const conflict = validateFlags(mergedPreview);
        if (conflict) return { kind: 'error', text: conflict };

        const extraBlocks = [spec.policy];
        for (const chained of parsed.chainedCommands || []) {
          if (chained !== cmdName && SLASH_COMMAND_GUIDANCE[chained]?.policy) {
            extraBlocks.push(SLASH_COMMAND_GUIDANCE[chained].policy);
          }
        }

        if (allSlash.has('goal') && parsed.task) {
          const lockedGoal = saveGoalState(
            goalFile,
            resolveGoalContract(parsed.task, { artex: mergedPreview.artex }),
          );
          extraBlocks.push(formatGoalContractBlock(lockedGoal));
        }

        if (allSlash.has('boost')) {
          const boostProfile = resolveBoostProfile({ flags: mergedPreview });
          extraBlocks.push(formatBoostBlock(boostProfile));
        }

        return send(
          invocation,
          flags,
          parsed.task || `Run /${cmdName} on the current task.`,
          extraBlocks.join('\n'),
        );
      },
    }));
  }

  return disposers;
}
