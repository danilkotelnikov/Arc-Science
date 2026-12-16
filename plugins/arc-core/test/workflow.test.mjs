import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activeWorkflowPrompt,
  emptyFlags,
  loadWorkflowState,
  mergeFlags,
  parseWorkflowArgs,
  registerWorkflowCommands,
  saveWorkflowState,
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

test('workflow commands persist and send policy messages', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-workflow-'));
  const stateFile = path.join(dir, 'state.json');
  const commands = [];
  registerWorkflowCommands({ register: (definition) => commands.push(definition) }, { stateFile });
  assert.equal(commands.some((c) => c.name === 'workflow'), true);
  for (const name of ['persistent', 'swarm', 'preqa', 'plan', 'free', 'defsec', 'offsec', 'science']) {
    assert.equal(commands.some((c) => c.name === name), true, name);
  }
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
  const clear = workflow.handler({ rawInput: 'clear', agent });
  assert.equal(clear.kind, 'success');
  assert.equal(activeWorkflowPrompt(stateFile), '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('validateFlags and mergeFlags keep mutual exclusion', () => {
  const f = mergeFlags(emptyFlags(), { offsec: true, science: true });
  assert.match(validateFlags(f), /contradict/);
  assert.equal(mergeFlags(emptyFlags(), { swarm: true }).preqa, true);
});
