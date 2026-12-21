// Arc Harness workflow policy and slash commands (0.8.0).
// Flags: --persistent --swarm --preqa --plan --free --defsec --offsec --science
// General-purpose slash commands: /muse /gpt /goal /plan /grill-me /boost /learn
// Contradictions: defsec/offsec/science are mutually exclusive; swarm implies preqa.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const WORKFLOW_FLAGS = Object.freeze({
  persistent: 'Persist these flags into every following message of this Arc profile.',
  swarm: 'Use a multi-agent workflow with explicit roles and a shared evidence ledger.',
  preqa: 'Run a pre-QA gate before any delivery: tests, source checks, and a second-family review where available.',
  plan: 'Write a short plan before acting, then execute the plan step by step with measured checks.',
  free: 'Execute the approved plan without asking for redundant step-by-step confirmation.',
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
    description: 'Lock explicit measurable acceptance criteria and HoH goal boundaries before execution.',
    policy: 'Goal alignment (/goal): define explicit, measurable acceptance criteria, target files, and non-goals before editing.',
    defaultFlags: { plan: true },
  },
  'grill-me': {
    description: 'Stress-test assumptions with structured design-tree frontier questions and recommended defaults.',
    policy: 'Adversarial design review (/grill-me): challenge fragile assumptions and present numbered frontier questions with one recommended answer each before building.',
    defaultFlags: { plan: true },
  },
  boost: {
    description: 'Escalate reasoning depth, parallel verification probes, and cross-family pre-QA checks.',
    policy: 'High-effort execution (/boost): use maximum reasoning effort, deterministic verification scripts, and cross-family review before claiming completion.',
    defaultFlags: { swarm: true, preqa: true },
  },
  learn: {
    description: 'Distill verified session findings and root-cause lessons into Cammut shared memory.',
    policy: 'Memory distillation (/learn): score candidate episodes by salience I and epistemic validity V, retain verified facts/lessons (C >= 0.60) in Cammut, and read back to confirm persistence.',
    defaultFlags: {},
  },
});

const DOMAIN_FLAGS = ['defsec', 'offsec', 'science'];
const BOOLEAN_FLAGS = ['persistent', 'swarm', 'preqa', 'plan', 'free', ...DOMAIN_FLAGS];

export function emptyFlags() {
  return { persistent: false, swarm: false, preqa: false, plan: false, free: false, defsec: false, offsec: false, science: false };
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
  if (!input) return { ok: true, flags: {}, task: '', clear: false };
  const tokens = input.split(/\s+/u);
  const flags = {};
  let i = 0;
  for (; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--') { i++; break; }
    if (token === '--clear' || token === 'clear') { return { ok: true, flags: {}, task: tokens.slice(i + 1).join(' ').trim(), clear: true }; }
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
  return { ok: true, flags, task };
}

export function mergeFlags(base, override) {
  const out = { ...emptyFlags(), ...(base || {}) };
  for (const key of BOOLEAN_FLAGS) if (Object.prototype.hasOwnProperty.call(override || {}, key)) out[key] = Boolean(override[key]);
  if (out.swarm) out.preqa = true;
  return out;
}

export function workflowPolicy(flags, task = '', extraLine = '') {
  const f = mergeFlags(flags);
  const lines = [
    '[Arc Harness workflow policy | 0.8.0]',
    `Active flags: ${BOOLEAN_FLAGS.filter((k) => f[k]).map((k) => `--${k}`).join(' ') || '(none)'}`,
  ];
  if (extraLine) lines.push(extraLine);
  if (f.plan) lines.push('Planning: write a short executable plan first, then carry it out step by step. Every step needs a measurable check.');
  if (f.free) lines.push('Execution: run the approved plan freely without redundant confirmation for routine steps; stop only for an explicit safety or user decision boundary.');
  if (f.swarm) lines.push('Multi-agent workflow: assign explicit builder, reviewer, and QA roles; share one evidence ledger; keep one writer per file; the independent reviewer checks the builder result.');
  if (f.preqa) lines.push('Pre-QA gate: verify with tests or deterministic checks before delivery; use a different model family for independent review where available; report skipped checks as unmet.');
  if (f.defsec) lines.push('Domain scope: DefSec. Prefer defensive security work: hardening, detection, audit, safe verification, and scoped local checks.');
  if (f.offsec) lines.push('Domain scope: OffSec. Act only within the stated authorized target and scope; record target boundaries, validation steps, and safe rollback.');
  if (f.science) lines.push('Domain scope: Science. State hypotheses, controls, sources, measurements, uncertainty, and honest limits; cite real sources for scientific claims.');
  if (task) lines.push(`Task:\n${task}`);
  return lines.join('\n');
}

export function defaultWorkflowStateFile(env = process.env, home = os.homedir()) {
  const arc = (env.ARC_HOME && env.ARC_HOME.trim()) || path.join(home, '.arc');
  return path.join(arc, 'workflow', 'state.json');
}

export function loadWorkflowState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    const merged = mergeFlags(state.flags || {});
    if (validateFlags(merged)) return { flags: emptyFlags(), persistent: false };
    return { flags: merged, persistent: state.persistent === true };
  } catch {
    return { flags: emptyFlags(), persistent: false };
  }
}

export function saveWorkflowState(file, state) {
  const merged = mergeFlags(state.flags || {});
  const conflict = validateFlags(merged);
  if (conflict) {
    throw new Error(conflict);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ persistent: Boolean(state.persistent), flags: merged }, null, 2) + '\n');
  fs.renameSync(tmp, file);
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

/**
 * Register /workflow, flag shortcuts, and general-purpose /muse /gpt /goal /plan /grill-me /boost /learn commands.
 * Guards against duplicate command collisions when host plugins (e.g. dsh-plan-mode or dsh-command-goal) already own a name.
 */
export const SLASH_WORKFLOW_SPECS = Object.freeze(
  Object.entries(SLASH_COMMAND_GUIDANCE).map(([name, spec]) => Object.freeze({ name, ...spec })),
);

export function registerWorkflowCommands(commands, { stateFile = defaultWorkflowStateFile() } = {}) {
  if (!commands || typeof commands.register !== 'function') return [];
  const seenNames = new Set();
  const disposers = [];
  const keep = (off) => { if (typeof off === 'function') disposers.push(off); };
  const state = () => loadWorkflowState(stateFile);
  const current = () => mergeFlags(state().flags);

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
    if (task || extraLine) {
      if (!invocation?.agent || typeof invocation.agent.followup !== 'function') {
        return { kind: 'error', text: 'The workflow command needs an active session.' };
      }
      invocation.agent.followup(userMessage(workflowPolicy(merged, task, extraLine)));
      return { kind: 'success', text: `Workflow task sent with flags: ${BOOLEAN_FLAGS.filter((k) => merged[k]).map((k) => `--${k}`).join(' ') || '(none)'}` };
    }
    saveWorkflowState(stateFile, { persistent: true, flags: merged });
    return { kind: 'success', text: `Persistent workflow flags: ${BOOLEAN_FLAGS.filter((k) => merged[k]).map((k) => `--${k}`).join(' ') || '(none)'}` };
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
        return { kind: 'success', text: `Persistent workflow flags: ${BOOLEAN_FLAGS.filter((k) => merged[k]).map((k) => `--${k}`).join(' ') || '(none)'}` };
      }
    }
    return send(invocation, flags, parsed.task);
  };

  keep(safeRegisterCommand(commands, seenNames, {
    definitionId: '@arc-harness/arc-core/workflow',
    name: 'workflow',
    description: 'Set or apply workflow flags (persistent, swarm, preqa, plan, free, defsec, offsec, science).',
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
          return { kind: 'success', text: `Persistent workflow flags: ${BOOLEAN_FLAGS.filter((k) => merged[k]).map((k) => `--${k}`).join(' ') || '(none)'}` };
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
        const flags = { ...spec.defaultFlags, ...parsed.flags };
        return send(invocation, flags, parsed.task || `Run /${cmdName} on the current task.`, spec.policy);
      },
    }));
  }

  return disposers;
}
