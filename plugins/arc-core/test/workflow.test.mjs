import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SLASH_WORKFLOW_SPECS,
  activeWorkflowPrompt,
  emptyFlags,
  loadWorkflowState,
  mergeFlags,
  parseWorkflowArgs,
  registerWorkflowCommands,
  validateFlags,
  workflowPolicy,
} from '../lib/workflow.js';

test('workflow parser accepts mixed flags and rejects contradictions', () => {
  const ok = parseWorkflowArgs('--persistent --swarm --plan --defsec test the audit path');
  assert.equal(ok.ok, true);
  assert.equal(ok.flags.persistent, true);
  assert.equal(ok.flags.swarm, true);
  assert.equal(ok.flags.preqa, undefined);
  assert.equal(ok.task, 'test the audit path');
  assert.equal(mergeFlags(emptyFlags(), ok.flags).preqa, true, 'swarm implies preqa');
  assert.equal(parseWorkflowArgs('--defsec --offsec x').ok, false);
  assert.equal(parseWorkflowArgs('--offsec --science x').ok, false);
  assert.equal(parseWorkflowArgs('--unknown x').ok, false);
  assert.equal(parseWorkflowArgs('--swarm --no-preqa x').ok, false);
  assert.equal(parseWorkflowArgs('--science --plan write report').task, 'write report');
});

test('policy names active flags and domain rules', () => {
  const flags = mergeFlags(emptyFlags(), { plan: true, free: true, swarm: true, preqa: true, offsec: true });
  const text = workflowPolicy(flags, 'assess lab host');
  assert.match(text, /Active flags: .*--swarm/);
  assert.match(text, /Planning:/);
  assert.match(text, /Execution:/);
  assert.match(text, /Multi-agent/);
  assert.match(text, /Pre-QA gate:/);
  assert.match(text, /Domain scope: OffSec/);
  assert.match(text, /Task:\nassess lab host/);
});

test('workflow commands persist, reject contradictory persistent merges, and register general-purpose slash flags safely', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-workflow-'));
  const stateFile = path.join(dir, 'state.json');
  try {
    const commands = [];
    const seenNames = new Set(['plan']); // simulate host already owning /plan to verify collision guard
    registerWorkflowCommands(
      {
        has: (name) => seenNames.has(name),
        register: (definition) => {
          if (seenNames.has(definition.name)) throw new Error(`Duplicate command: ${definition.name}`);
          seenNames.add(definition.name);
          commands.push(definition);
          return () => {};
        },
      },
      { stateFile },
    );
    assert.equal(commands.some((c) => c.name === 'plan'), false, 'duplicate /plan skipped without throwing');

    // Cordis commands service exposes commands.find(sessionId, name) rather than has/get
    const cordisRegistered = [];
    registerWorkflowCommands(
      {
        find: (_sessionId, name) => (name === 'goal' || name === 'plan' ? { name } : undefined),
        register: (definition) => {
          if (definition.name === 'goal' || definition.name === 'plan') {
            throw new Error(`ctx.effect collision for ${definition.name}`);
          }
          cordisRegistered.push(definition);
          return () => {};
        },
      },
      { stateFile },
    );
    assert.equal(cordisRegistered.some((c) => c.name === 'goal' || c.name === 'plan'), false, 'Cordis find() guard skips host-owned /goal and /plan');

    // Re-register on clean command registry to exercise all commands
    commands.length = 0;
    registerWorkflowCommands({ register: (definition) => commands.push(definition) }, { stateFile });
    assert.equal(commands.some((c) => c.name === 'workflow'), true);
    for (const name of ['persistent', 'swarm', 'preqa', 'plan', 'free', 'defsec', 'offsec', 'science', 'muse', 'gpt', 'goal', 'grill-me', 'boost', 'learn']) {
      assert.equal(commands.some((c) => c.name === name), true, `missing /${name}`);
    }
    assert.ok(Array.isArray(SLASH_WORKFLOW_SPECS) && SLASH_WORKFLOW_SPECS.length >= 6);

    const sent = [];
    const agent = { followup: (message) => sent.push(message) };
    const workflow = commands.find((c) => c.name === 'workflow');
    const created = workflow.handler({ rawInput: '--persistent --swarm --defsec check the logs', agent });
    assert.equal(created.kind, 'success');
    assert.equal(loadWorkflowState(stateFile).persistent, true);
    assert.equal(loadWorkflowState(stateFile).flags.defsec, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0].content[0].text, /--swarm/);
    assert.match(sent[0].content[0].text, /Domain scope: DefSec/);
    assert.match(sent[0].content[0].text, /check the logs/);

    // Contradictory flag against persisted --defsec MUST fail closed before mutating stateFile!
    const contradict = workflow.handler({ rawInput: '--persistent --offsec should fail', agent });
    assert.equal(contradict.kind, 'error');
    assert.equal(loadWorkflowState(stateFile).flags.defsec, true);
    assert.equal(loadWorkflowState(stateFile).flags.offsec, false);
    assert.equal(sent.length, 1);

    const defsec = commands.find((c) => c.name === 'defsec');
    const bad = defsec.handler({ rawInput: '--offsec test', agent });
    assert.equal(bad.kind, 'error');
    assert.equal(loadWorkflowState(stateFile).flags.offsec, false);

    const plan = commands.find((c) => c.name === 'plan');
    const res = plan.handler({ rawInput: '--persist map the repo', agent });
    assert.equal(res.kind, 'success');
    assert.match(sent[1].content[0].text, /--plan/);
    assert.match(sent[1].content[0].text, /--defsec/, 'persistent flags stay active');
    assert.match(activeWorkflowPrompt(stateFile), /Domain scope: DefSec/);

    // General-purpose /muse and /gpt commands dispatch decision-point subagent prompts without false-positive refusals
    const muse = commands.find((c) => c.name === 'muse');
    const museRes = muse.handler({ rawInput: 'review blue-team firewall rules and MD trajectory stats', agent });
    assert.equal(museRes.kind, 'success');
    assert.match(sent[2].content[0].text, /Muse Wonder Full/i);
    assert.match(sent[2].content[0].text, /DP1/);

    const gpt = commands.find((c) => c.name === 'gpt');
    assert.match(gpt.description, /via AgentRun, Codex CLI, or Databricks/);
    assert.doesNotMatch(gpt.description, /acct2/);
    const gptRes = gpt.handler({ rawInput: 'verify formal proof and security boundary', agent });
    assert.equal(gptRes.kind, 'success');
    assert.match(sent[3].content[0].text, /GPT-6\.3 Astra/i);
    assert.match(sent[3].content[0].text, /AgentRun, Codex CLI, or Databricks/);
    assert.doesNotMatch(sent[3].content[0].text, /acct2/);

    const clear = workflow.handler({ rawInput: 'clear', agent });
    assert.equal(clear.kind, 'success');
    assert.equal(activeWorkflowPrompt(stateFile), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validateFlags and mergeFlags keep mutual exclusion without mutating caller input', () => {
  const f = mergeFlags(emptyFlags(), { offsec: true, science: true });
  assert.match(validateFlags(f), /contradict/);
  assert.equal(mergeFlags(emptyFlags(), { swarm: true }).preqa, true);
  const rawInput = Object.freeze({ swarm: true, preqa: false });
  assert.match(validateFlags(rawInput), /pre-QA|contradict/i);
  const unmutated = { swarm: true };
  assert.equal(validateFlags(unmutated), '');
  assert.equal(unmutated.preqa, undefined, 'validateFlags must remain pure and never mutate caller objects');
});
