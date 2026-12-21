// arc-hoh 0.4.0 (2026-11-18): the research stage of the Arc research gate (research/DESIGN.md in arc-harness).
// research.js is the generated pure core. This file adds what touches the disk: one receipt ledger per goal,
// the hoh_research tool and the hoh_freeze precondition. Receipts are reports of the agent: the app has no hook
// that sees its tool calls, so a probe here is as true as the agent that reports it.
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clip, goalEvents, lastEvent, ledgerFile, withLedger } from './gates.js';
import * as R from './research.js';

const ACTIONS = ['plan', 'probe', 'note', 'status', 'next'];
const MAX_PROBES = 8;
const sha = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');
const sha8 = (text) => sha(text).slice(0, 8);

// domains.json and lexicon.json: byte copies of research/ in arc-harness. The test compares them when that folder exists.
let cfg = null;
const config = () => (cfg ??= Object.fromEntries([['domains', './research-domains.json'], ['lexicon', './research-lexicon.json']]
  .map(([k, f]) => [k, JSON.parse(readFileSync(fileURLToPath(new URL(f, import.meta.url)), 'utf8'))])));

// ---------- the receipt ledger: rows of DESIGN.md, one JSONL file per goal ----------
const GENESIS = '0'.repeat(64);
const canon = (v) => {
  if (Array.isArray(v)) return `[${v.map((x) => canon(x === undefined ? null : x)).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
};
const rowHash = (row, prev) => sha(prev + canon(Object.fromEntries(Object.entries(row).filter(([k]) => k !== 'hash'))));
const stemOf = (goal) => `${String(goal).replace(/[^\w-]/g, '_').slice(0, 60)}-${sha8(goal)}`;
/** The receipt ledger of a goal: the research folder next to the hoh ledger. */
export const researchFile = (goal, env = process.env) => path.join(path.dirname(ledgerFile(env)), 'research', `${stemOf(goal)}.jsonl`);

function readRows(file) {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}
// One synchronous read and append keeps seq and prev in line inside one process.
// ponytail: no lock file; add one if two processes ever share a goal.
function append(file, rows, agent) {
  const last = readRows(file).at(-1);
  let prev = last?.hash || GENESIS, seq = last?.seq || 0;
  mkdirSync(path.dirname(file), { recursive: true });
  const out = rows.map((row) => {
    const body = { v: 1, ...row, ...(agent && !row.agent ? { agent } : {}), seq: ++seq, at: new Date().toISOString(), prev };
    body.hash = prev = rowHash(body, prev);
    return body;
  });
  appendFileSync(file, out.map((b) => `${JSON.stringify(b)}\n`).join(''), 'utf8');
  return out;
}
/** Walk the chain. badAt is the 1-based line of the first break, or null. */
export function verifyResearch(file) {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return { ok: true, n: 0, badAt: null }; }
  let prev = GENESIS, n = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    n++;
    let r;
    try { r = JSON.parse(line); } catch { return { ok: false, n, badAt: n }; }
    if (r.seq !== n || r.prev !== prev || r.hash !== rowHash(r, prev)) return { ok: false, n, badAt: n };
    prev = r.hash;
  }
  return { ok: true, n, badAt: null };
}

/** The one switch of the lab: ~/.cammut/gate.json, key research_gate. block counts only with research_gate_block true. */
export function researchMode(env = process.env) {
  let c = {};
  try { c = JSON.parse(readFileSync(path.join(env.GATE_HOME || path.join(os.homedir(), '.cammut'), 'gate.json'), 'utf8')); } catch { /* missing means off */ }
  return c.research_gate === 'block' ? (c.research_gate_block === true ? 'block' : 'warn') : c.research_gate === 'warn' ? 'warn' : 'off';
}

// ---------- text for the agent ----------
const stepText = (goal, s) => (s.pkind === 'note'
  ? `record ${s.domain} with hoh_research note: goal "${goal}", domain "${s.domain}", decision (${R.DECISIONS.join(', ')}), name, url, why.`
  : `${s.pkind} probe for ${s.domain}: query "${s.query}" (for example ${s.tool}). Report it with hoh_research probe${s.then ? ', then record the domain with hoh_research note' : ''}.`);
const nextOf = (goal, state) => R.nextProbes(state, 3, { cli: 'hoh_research' })
  .map((x) => ({ domain: x.domain, pkind: x.pkind, tool: x.tool, input: x.input, query: x.query, text: stepText(goal, x) }));

function view(action, goal, state, env, said, wrote = 0) {
  const planned = !!state.plan, s = R.summary(state);
  const done = s.domains.filter((d) => d.state !== 'open').length;
  const next = planned && !s.ok ? nextOf(goal, state) : [];
  const tail = !planned ? 'No plan yet: call hoh_research with action plan.'
    : s.ok ? (state.tier === 'skip' ? 'Tier skip: this goal needs no research.' : `Research covers the plan${s.waived.length ? ` (waived: ${s.waived.join(', ')})` : ''}.`)
      : `${done} of ${s.domains.length} domains done, measure ${s.measure}. Next: ${next.map((n, i) => `${i + 1}) ${n.text}`).join(' ')}`;
  return {
    action, goal, tier: planned ? state.tier : 'none', covered: planned && s.ok, measure: s.measure, done, total: s.domains.length,
    mode: researchMode(env), chain: verifyResearch(researchFile(goal, env)).ok, rows: wrote, next,
    domains: s.domains.map((d) => ({ id: d.id, state: d.state, unmet: d.unmet, note: d.note, credited: d.credited })),
    message: [said, tail].filter(Boolean).join(' '),
  };
}

// ---------- probes ----------
// A tool name the core does not know can still be reported with a kind. The kind is then read as the matching known tool.
const AS = { local: 'Grep', installed: 'ToolSearch', catalog: 'COMPOSIO_SEARCH_TOOLS', code: 'mcp__searchcode__code_search', web: 'WebSearch', papers: 'mcp__pubmed__search_articles', memory: 'mcp__hindsight__recall', registry: 'Bash' };
function toProbe(item, opts) {
  if (!item || typeof item.tool !== 'string' || !item.tool.trim()) throw new Error('hoh_research probe: each probe needs the name of the tool you called');
  const input = item.input && typeof item.input === 'object' ? item.input : { query: item.query };
  let p = R.classify(item.tool, input, item.response, opts);
  if (!p && AS[item.kind]) {
    const asTool = AS[item.kind];
    p = R.classify(asTool, asTool === 'Bash' ? { command: `npm search ${item.query || ''}` } : input, item.response, opts);
  }
  if (!p) throw new Error(`hoh_research probe: "${item.tool}" is not a known search tool. Add kind: one of ${Object.keys(AS).join(', ')}.`);
  return { ...p, tool: item.tool.slice(0, 80) };
}

// ---------- the Trace ----------
// One hoh ledger row per domain that is done or exhausted. The read and the append run under the ledger lock, so parallel calls write one row.
function mirror(env, goal, state, agent) {
  const file = ledgerFile(env);
  return withLedger(file, async (put) => {
    const have = new Set((await goalEvents(file, goal, 'research')).map((r) => `${r.task}|${r.domain}`));
    for (const d of R.summary(state).domains) {
      if (d.state === 'open' || have.has(`${state.task}|${d.id}`)) continue;
      const n = d.notes.at(-1);
      await put({ type: 'research', goal, task: state.task, domain: d.id, state: d.state, ...(n ? { decision: n.decision, name: clip(n.name, 120) } : {}), probes: d.credited, kinds: Object.keys(d.kinds), caller: agent });
    }
  });
}

// ---------- the freeze precondition ----------
function judge(goal, files, env, agent) {
  const mode = researchMode(env);
  if (mode === 'off') return null;
  const tmp = [os.tmpdir()], list = files || [];
  const target = list.find((f) => !R.isScratchPath(f, { tmp })) ?? list[0];
  if (!target || !R.isWrite('Write', { file_path: target }, { tmp })) return null;   // a scratch candidate is no build step
  const file = researchFile(goal, env), state = R.fold(readRows(file));
  const call = { tool: 'Write', input: { file_path: target }, mode, tmp, cwd: process.cwd(), ledgerDir: path.dirname(file), cli: 'hoh_research', agent };
  // The core allows a task with no plan (the hook plans each prompt by itself). The app has no such hook, so no plan is a refusal.
  const v = state.plan ? R.decide(state, call)
    : { allow: false, mode_effect: mode === 'block' ? 'deny' : 'log', reason: `Research gate: no research plan for goal "${goal}".`, next: [], flags: ['no-plan'] };
  const flags = verifyResearch(file).ok ? v.flags : [...v.flags, 'chain-broken'];
  append(file, [R.gateRow(state.plan ? state : { task: `${stemOf(goal)}:0` }, { ...call, tool: 'hoh_freeze' }, { ...v, flags })], agent);
  if (v.mode_effect !== 'deny') return null;
  const steps = v.next.map((s, i) => `${i + 1}) ${stepText(goal, s)}`);
  return `hoh_freeze: ${v.reason}${state.plan ? '' : ` Call hoh_research with action plan and goal "${goal}" first.`}${steps.length ? ` Next: ${steps.join(' ')}` : ''}`;
}
/** Returns the refusal text when the research plan of the goal does not cover a build, else null. A failure inside the gate lets the call through. */
export function freezeGuard(goal, files, env = process.env, agent = null) {
  try { return judge(goal, files, env, agent); } catch (e) {
    try { append(researchFile(goal, env), [{ kind: 'error', task: `${stemOf(goal)}:0`, where: 'hoh_freeze', message: String((e && e.message) || e).slice(0, 160) }], agent); } catch { /* nothing more to do */ }
    return null;
  }
}

// ---------- the tool ----------
export function makeResearchTool(defineTool, env = process.env, { agentOf = () => null } = {}) {
  return defineTool({
    name: 'hoh_research',
    description: 'Research stage, before you build. Find existing instances first, in several domains, and leave a receipt for each search. Actions: plan (make the domain plan of the goal from the task text), probe (report searches you ran, each with the tool name, the query and the text it returned), note (record your decision for one domain: adopt, adapt, reference, reject or none-found), status, next (the next searches to run). hoh_freeze refuses a build while the plan is not covered, and the refusal names the next search. The receipt of a search is your own report: report real calls only.',
    parameters: {
      action: { type: 'string', required: true, enum: ACTIONS, description: 'plan, probe, note, status or next.' },
      goal: { type: 'string', required: true, description: 'Short name of the task. Use the same name as hoh_propose and hoh_freeze.' },
      prompt: { type: 'string', description: 'For plan: the task as the user wrote it. Default: the hypothesis of the proposal, else the goal.' },
      probes: {
        type: 'array', description: `For probe: up to ${MAX_PROBES} searches you ran.`,
        items: { type: 'object', additionalProperties: false, properties: {
          tool: { type: 'string', required: true, description: 'The name of the tool you called.' },
          query: { type: 'string', description: 'The query, at least 3 words.' },
          input: { type: 'object', additionalProperties: true, description: 'The exact tool input, when the query alone does not show it.' },
          response: { type: 'string', required: true, description: 'The text the tool returned, or its top results. The ledger keeps only its length, line count and a hash.' },
          kind: { type: 'string', enum: Object.keys(AS), description: 'Only when the tool name is not a known search tool.' },
        } },
      },
      domain: { type: 'string', description: 'For note: the domain id from the plan.' },
      decision: { type: 'string', enum: R.DECISIONS, description: 'For note: what you decided about the best candidate you found.' },
      name: { type: 'string', description: 'For note: the candidate. Needed unless the decision is none-found.' },
      url: { type: 'string', description: 'For note: where the candidate lives.' },
      why: { type: 'string', description: 'For note: the reason, at least 3 words.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', required: true }, goal: { type: 'string', required: true }, tier: { type: 'string', required: true },
          covered: { type: 'boolean', required: true }, measure: { type: 'integer', required: true },
          done: { type: 'integer', required: true }, total: { type: 'integer', required: true },
          mode: { type: 'string', required: true }, chain: { type: 'boolean', required: true }, rows: { type: 'integer', required: true },
          next: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
          domains: { type: 'array', required: true, items: { type: 'object', additionalProperties: true } },
          message: { type: 'string', required: true },
        },
      },
      render: (_args, v) => [{ type: 'text', text: v.message }],
    },
    async execute(args, exec) {
      const goal = typeof args.goal === 'string' ? args.goal : '', agent = agentOf(exec);   // the goal as given: hoh_propose and hoh_freeze match it exactly
      if (!goal.trim()) throw new Error('hoh_research needs a goal');
      if (!ACTIONS.includes(args.action)) throw new Error(`hoh_research: action must be one of ${ACTIONS.join(', ')}`);
      const file = researchFile(goal, env);
      let rows = readRows(file), state = R.fold(rows);
      if (args.action === 'status' || args.action === 'next') return view(args.action, goal, state, env, '');
      if (args.action === 'plan') {
        const prop = await lastEvent(ledgerFile(env), goal, 'propose');
        rows = readRows(file); state = R.fold(rows);   // read again after the await: a parallel plan may have written
        if (state.plan) return view('plan', goal, state, env, `A plan exists for this goal (task ${state.task}) and stays.`);
        // A goal that reaches hoh_freeze builds something, so the task text always counts as a build.
        const p = R.plan(`build ${args.prompt || prop?.hypothesis || goal}`, { ...config(), hash: sha });
        const task = `${stemOf(goal)}:${rows.filter((r) => r.kind === 'plan').length + 1}`;
        append(file, [{ kind: 'plan', task, ...p }], agent);
        state = R.fold(readRows(file));
        await mirror(env, goal, state, agent);
        return view('plan', goal, state, env, `Plan made: tier ${state.tier}, ${state.order.length} domain(s) (${state.order.join(', ') || 'none'}).`, 1);
      }
      if (!state.plan) throw new Error(`hoh_research: no plan for goal "${goal}". Call hoh_research with action plan first.`);
      const out = [];
      let said = '';
      if (args.action === 'probe') {
        const items = Array.isArray(args.probes) ? args.probes : [];
        if (!items.length || items.length > MAX_PROBES) throw new Error(`hoh_research probe: give 1 to ${MAX_PROBES} probes`);
        const opts = { tmp: [os.tmpdir()], ledgerDir: path.dirname(file), lexicon: config().lexicon, hash: sha };
        const probes = items.map((it) => toProbe(it, opts));   // all or none: a bad entry writes nothing
        for (const p of probes) {
          const r = R.observe(state, { ...p, ...(agent ? { agent } : {}) }, { lexicon: config().lexicon });
          state = r.state; out.push(...r.rows);
        }
        const seen = out.filter((r) => r.kind === 'probe');
        said = `Recorded ${seen.length} probe(s), ${seen.filter((r) => r.credited).length} credited${seen.some((r) => !r.credited) ? `; not credited: ${seen.filter((r) => !r.credited).map((r) => r.why_not).join(', ')}` : ''}.`;
      } else {
        const r = R.note(state, { domain: args.domain, decision: args.decision, name: args.name, url: args.url, why: args.why });
        if (r.error) throw new Error(`hoh_research note: ${r.error}`);
        state = r.state; out.push(...r.rows);
        said = `Note recorded for ${args.domain}.`;
      }
      append(file, out, agent);
      await mirror(env, goal, state, agent);
      return view(args.action, goal, state, env, said, out.length);
    },
    presentCall: (args) => ({ card: 'generic', title: `Research (${args.action})`, kind: 'other', rawInput: { goal: args.goal, action: args.action } }),
  });
}
