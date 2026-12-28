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

test('ARTEX V0.6.5 platform flag is enabled by default, controllable via --artex and --no-artex, and /goal + /boost resolve deterministically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-goal-boost-'));
  const stateFile = path.join(dir, 'state.json');
  const goalFile = path.join(dir, 'goal.json');
  try {
    // 1. --artex is true by default and controllable via --no-artex / --artex
    assert.equal(emptyFlags().artex, true);
    assert.match(workflowPolicy(emptyFlags(), 'audit local service'), /--artex/);
    assert.match(workflowPolicy(emptyFlags(), 'audit local service'), /ARTEX V0\.6\.5 OffSec platform/);
    assert.match(workflowPolicy(emptyFlags(), 'audit local service'), /artex_plan/);
    const disabled = parseWorkflowArgs('--no-artex run local sandbox');
    assert.equal(disabled.ok, true);
    assert.equal(disabled.flags.artex, false);
    const disabledMerged = mergeFlags(emptyFlags(), disabled.flags);
    assert.equal(disabledMerged.artex, false);
    assert.match(workflowPolicy(disabledMerged, 'run local sandbox'), /--no-artex/);

    const commands = [];
    registerWorkflowCommands({ register: (definition) => commands.push(definition) }, { stateFile });
    assert.equal(commands.some((c) => c.name === 'artex'), true, 'registers /artex flag shortcut');

    const sent = [];
    const agent = { followup: (msg) => sent.push(msg) };
    const goalCmd = commands.find((c) => c.name === 'goal');
    const boostCmd = commands.find((c) => c.name === 'boost');

    // 2. /goal status works even without an active session before and after locking
    const emptyStatus = goalCmd.handler({ rawInput: 'status' });
    assert.equal(emptyStatus.kind, 'success');
    assert.match(emptyStatus.text, /No active goal/i);

    // 3. /goal locks a structured Goal Contract on disk (scrubbing R007 secrets) and injects it into the turn
    const fakeSecret = 'sk-' + 'proj-1234567890abcdefghijklmnop';
    const locked = goalCmd.handler({
      rawInput: `--defsec Plan the ARTEX V0.6.5 campaign; verify Mobile Telegram HMAC sync; key=${fakeSecret}`,
      agent,
    });
    assert.equal(locked.kind, 'success');
    assert.equal(fs.existsSync(goalFile), true);
    const persistedGoal = JSON.parse(fs.readFileSync(goalFile, 'utf8'));
    assert.equal(persistedGoal.active, true);
    assert.match(persistedGoal.goalId, /^G-\d{8}-[0-9a-f]{8}$/);
    assert.equal(persistedGoal.artexPlatform, true);
    assert.ok(Array.isArray(persistedGoal.acceptanceCriteria) && persistedGoal.acceptanceCriteria.length >= 2);
    assert.ok(Array.isArray(persistedGoal.nonGoals) && persistedGoal.nonGoals.length >= 2);
    assert.equal(JSON.stringify(persistedGoal).includes(fakeSecret), false);
    assert.match(sent.at(-1).content[0].text, /\[Arc Goal Contract \| G-/);
    assert.match(sent.at(-1).content[0].text, /--defsec/);

    const activeStatus = goalCmd.handler({ rawInput: 'status' });
    assert.equal(activeStatus.kind, 'success');
    assert.ok(activeStatus.text.includes(persistedGoal.goalId));

    // 4. /boost escalates to effort=max, pairs cross-family Muse + GPT-6.3 Astra, and carries active Goal Contract
    const boosted = boostCmd.handler({
      rawInput: 'Execute cross-family verification probes on webhook auth',
      agent,
    });
    assert.equal(boosted.kind, 'success');
    const boostPrompt = sent.at(-1).content[0].text;
    assert.match(boostPrompt, /--swarm/);
    assert.match(boostPrompt, /--preqa/);
    assert.match(boostPrompt, /\[Arc Boost Escalation \| effort=max \| cross-family=muse-wonder-full-1\.0\+gpt-6\.3-astra/);
    assert.match(boostPrompt, new RegExp(persistedGoal.goalId));

    // 5. /goal clear removes active goal contract
    const cleared = goalCmd.handler({ rawInput: 'clear' });
    assert.equal(cleared.kind, 'success');
    assert.equal(fs.existsSync(goalFile), false);

    // 6. Combined /goal /boost on the same line locks a new Goal Contract AND activates Max-Effort Cross-Family Boost
    const combined = goalCmd.handler({
      rawInput: '/boost --no-artex Build mobile offline sync cursor and verify roundtrip',
      agent,
    });
    assert.equal(combined.kind, 'success');
    const combinedPrompt = sent.at(-1).content[0].text;
    assert.match(combinedPrompt, /\[Arc Goal Contract \| G-/);
    assert.match(combinedPrompt, /\[Arc Boost Escalation \| effort=max/);
    assert.match(combinedPrompt, /--no-artex/);
    const combinedGoal = JSON.parse(fs.readFileSync(goalFile, 'utf8'));
    assert.equal(combinedGoal.artexPlatform, false);

    // 7. Bare `/goal` with empty input reports active goal status without requiring an agent session
    const bareStatus = goalCmd.handler({ rawInput: '' });
    assert.equal(bareStatus.kind, 'success');
    assert.ok(bareStatus.text.includes(combinedGoal.goalId));

    // 8. Tasks starting with the English verb "clear ..." MUST NOT trigger `clear: true` and wipe the Goal Contract
    const clearVerbTask = goalCmd.handler({
      rawInput: 'clear stale session cache files; verify zero leaks',
      agent,
    });
    assert.equal(clearVerbTask.kind, 'success');
    assert.equal(fs.existsSync(goalFile), true, 'multi-word objective starting with "clear" must lock goal, not delete it');
    const clearVerbGoal = JSON.parse(fs.readFileSync(goalFile, 'utf8'));
    assert.match(clearVerbGoal.objective, /^clear stale session cache files/);

    // 9. ARC_ARTEX=0 environment variable and <arcHome>/artex/pack.json synchronize with loadWorkflowState / saveWorkflowState
    const arcHome = path.join(dir, 'fake-arc-home');
    const wfStatePath = path.join(arcHome, 'workflow', 'state.json');
    const packPath = path.join(arcHome, 'artex', 'pack.json');
    assert.equal(emptyFlags({ ARC_ARTEX: '0' }).artex, false);
    assert.equal(loadWorkflowState(wfStatePath, { ARC_ARTEX: '0' }).flags.artex, false);
    fs.mkdirSync(path.dirname(packPath), { recursive: true });
    fs.writeFileSync(packPath, JSON.stringify({ name: 'artex-platform', version: 'V0.6.5', enabled: false }), 'utf8');
    assert.equal(loadWorkflowState(wfStatePath, {}).flags.artex, false);

    const homeCmds = [];
    registerWorkflowCommands({ register: (d) => homeCmds.push(d) }, { stateFile: wfStatePath });
    const homeWf = homeCmds.find((c) => c.name === 'workflow');
    homeWf.handler({ rawInput: '--persistent --artex' });
    assert.equal(JSON.parse(fs.readFileSync(packPath, 'utf8')).enabled, true, 'persistent --artex syncs artex/pack.json');
    homeWf.handler({ rawInput: '--persistent --no-artex' });
    assert.equal(JSON.parse(fs.readFileSync(packPath, 'utf8')).enabled, false, 'persistent --no-artex syncs artex/pack.json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
