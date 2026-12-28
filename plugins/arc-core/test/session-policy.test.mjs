import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PROTECTED_POLICY_SECTION_IDS,
  applyPolicySearchPrefix,
  buildPolicyToolDefinitions,
  composeArcMainSystemPrompt,
  inspectSessionPolicyState,
} from '../lib/session-policy.js';

test('composeArcMainSystemPrompt preserves shared prefix-cache digest across new, existing, resumed, and compacted sessions', () => {
  const tmpArc = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-pol-cache-'));
  try {
    fs.mkdirSync(path.join(tmpArc, 'hoh'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpArc, 'hoh', 'ledger.jsonl'),
      JSON.stringify({ seq: 12, event: 'gate', goal: 'D-20261222-02', verdict: 'accepted', candidate: 'sha256:abcd1234' }) + '\n',
    );
    fs.mkdirSync(path.join(tmpArc, 'workflow'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpArc, 'workflow', 'state.json'),
      JSON.stringify({ persistent: true, flags: { science: true, preqa: true, plan: true } }),
    );

    const modes = ['new', 'existing', 'resumed', 'compacted'];
    const results = modes.map((sessionMode, idx) =>
      composeArcMainSystemPrompt({
        arcHome: tmpArc,
        sessionId: `sess_${sessionMode}_${idx}`,
        sessionMode,
        model: idx % 2 === 0 ? 'muse-wonder-full-1.0' : 'muse-wonder-1.0',
        effort: 'high',
      }),
    );

    const baseDigest = results[0].cachePrefixDigest;
    assert.match(baseDigest, /^sha256:[0-9a-f]{64}$/);

    for (const res of results) {
      assert.equal(res.ok, true);
      assert.equal(res.cachePrefixDigest, baseDigest, `prefix cache drifted on mode ${res.sessionMode}`);
      // Every shared section must precede every session section
      let sawSession = false;
      for (const sec of res.sections) {
        if (sec.scope === 'session') sawSession = true;
        if (sec.scope === 'shared') {
          assert.equal(sawSession, false, `shared section ${sec.id} appeared after session boundary`);
        }
      }
      // Typography & prose hygiene
      assert.equal(res.prompt.includes('\u2014'), false, 'zero U+2014 em-dashes in main system prompt');
      assert.equal(res.prompt.includes('\u00b7'), false, 'zero U+00B7 middle-dots in main system prompt');
      assert.equal(/\brather than\b|\binstead of\b/i.test(res.prompt), false, 'zero negative antithesis');
    }

    assert.ok(results[1].prompt.includes('Mid-flight steering'));
    assert.ok(results[2].prompt.includes('D-20261222-02'));
    assert.ok(results[3].prompt.includes('Compaction continuity'));
  } finally {
    fs.rmSync(tmpArc, { recursive: true, force: true });
  }
});

test('Main System Prompt covers all 7 enterprise tool planes and refuses to drop protected safety/routing sections', () => {
  const tmpArc = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-pol-planes-'));
  try {
    const polDir = path.join(tmpArc, 'policy');
    fs.mkdirSync(polDir, { recursive: true });
    const sampleSecret = 'sk-' + 'proj-1234567890abcdefghijklmnop';
    // Include UTF-8 BOM + accidental secret in custom prompt to verify BOM strip + R007 scrub
    fs.writeFileSync(
      path.join(polDir, 'prompt.md'),
      `\uFEFFCustom workspace note: prioritize cryo-EM density validation. Token=${sampleSecret}\n`,
    );
    fs.writeFileSync(path.join(polDir, 'append.md'), 'Custom tail note: report exact file paths.\n');
    // Attempt to drop protected sections + one optional section
    fs.writeFileSync(
      path.join(polDir, 'drop-sections'),
      '# comment\narc:operating-policy\narc:tool-dispatch\narc:optional-notes\n',
    );
    fs.writeFileSync(path.join(polDir, 'websearch.md'), 'Prefer primary peer-reviewed and archival endpoints.');

    const composed = composeArcMainSystemPrompt({
      arcHome: tmpArc,
      sessionId: 'sess_audit_01',
      sessionMode: 'existing',
      extraSections: [{ id: 'arc:optional-notes', scope: 'shared', text: 'Optional notes block.' }],
    });

    assert.equal(composed.ok, true);
    // Protected sections stay intact!
    for (const pid of PROTECTED_POLICY_SECTION_IDS) {
      assert.ok(composed.sections.some((s) => s.id === pid), `protected section ${pid} must remain present`);
    }
    assert.equal(composed.sections.some((s) => s.id === 'arc:optional-notes'), false);
    assert.deepEqual(composed.protectedDropsIgnored, ['arc:operating-policy', 'arc:tool-dispatch']);
    assert.equal(composed.prompt.includes('sk-proj-'), false, 'R007 secret scrubbed from custom prompt.md');
    assert.equal(composed.prompt.includes('\uFEFF'), false, 'UTF-8 BOM stripped');
    // Layer 3 custom prompt and append must precede Layer 4 session-state so live runtime flags hold final tail authority
    const appendIdx = composed.sectionIds.indexOf('arc:custom-append');
    const stateIdx = composed.sectionIds.indexOf('arc:session-state');
    assert.ok(appendIdx > 0 && appendIdx < stateIdx, `expected arc:custom-append (${appendIdx}) before arc:session-state (${stateIdx})`);

    // Verify all 7 capability planes are explicitly routed
    const requiredCapabilities = [
      'https://www.offsitedark.com/tools',
      'https://darkwebinformer.com/ioc-feed/',
      'https://darkwebinformer.com/rss/',
      'http://127.0.0.1:29483',
      'redteam_catalog',
      'redteam_ioc_feed',
      'redteam_blue_triage',
      'macho_ipa_triage',
      'tlv_crc16_audit',
      'web_fuzz_config_audit',
      'redteam_trust_boundary_gate',
      'web_metasearch',
      'web_analyze',
      'science_deliver',
      'science_appraise_source',
      'science_analyze_gates',
      'skydive_observe',
      'donut_observe',
      'mcp__cammut__cammut_call',
      'hoh_propose',
      'hoh_gate',
      'arc_session_policy',
    ];
    for (const token of requiredCapabilities) {
      assert.ok(composed.prompt.includes(token), `Main System Prompt missing capability token: ${token}`);
    }

    // websearch.md prefix helper is idempotent and respects policy/off kill-switch
    const q1 = applyPolicySearchPrefix('spike glycoprotein pLDDT', { arcHome: tmpArc });
    assert.equal(q1, 'Prefer primary peer-reviewed and archival endpoints.\n\nspike glycoprotein pLDDT');
    assert.equal(applyPolicySearchPrefix(q1, { arcHome: tmpArc }), q1);

    // Activate policy/off kill-switch: custom overrides turn off while core prompt remains active
    fs.writeFileSync(path.join(polDir, 'off'), 'disabled\n');
    assert.equal(applyPolicySearchPrefix('spike glycoprotein pLDDT', { arcHome: tmpArc }), 'spike glycoprotein pLDDT');
    const offComposed = composeArcMainSystemPrompt({ arcHome: tmpArc, sessionMode: 'new' });
    assert.equal(offComposed.customPolicyStatus, 'off');
    assert.equal(offComposed.prompt.includes('cryo-EM density validation'), false);
    assert.ok(offComposed.prompt.includes('redteam_catalog'));

    // Unsafe traversal sessionId never writes outside policy/sessions
    const traversal = composeArcMainSystemPrompt({
      arcHome: tmpArc,
      sessionId: '../../escape',
      sessionMode: 'new',
      persistRecord: true,
    });
    assert.equal(traversal.recordWritten, false);
  } finally {
    fs.rmSync(tmpArc, { recursive: true, force: true });
  }
});

test('arc_session_policy tool generates, refreshes, and inspects session policy on demand', async () => {
  const tmpArc = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-pol-tool-'));
  try {
    const defs = buildPolicyToolDefinitions({ arcHome: tmpArc });
    assert.equal(defs.length, 1);
    const tool = defs[0];
    assert.equal(tool.name, 'arc_session_policy');

    const sampleKey = 'sk-' + 'proj-1234567890abcdefghijklmnop';
    const gen = await tool.execute({
      action: 'generate',
      sessionId: 'live_session_42',
      sessionMode: 'existing',
      domain: 'defsec',
      model: `muse-wonder-full-1.0-${sampleKey}`,
      effort: 'high',
      flags: { preqa: true, plan: true },
    });
    assert.equal(gen.ok, true);
    assert.equal(gen.sessionMode, 'existing');
    assert.equal(gen.recordWritten, true);
    assert.ok(gen.prompt.includes('DefSec'));
    assert.ok(gen.prompt.includes('--preqa'));
    assert.equal(JSON.stringify(gen).includes('sk-proj-'), false);

    const inspected = inspectSessionPolicyState({ arcHome: tmpArc, sessionId: 'live_session_42' });
    assert.equal(inspected.ok, true);
    assert.equal(inspected.lastRecord.sessionMode, 'existing');
    assert.equal(JSON.stringify(inspected).includes('sk-proj-'), false);
  } finally {
    fs.rmSync(tmpArc, { recursive: true, force: true });
  }
});

test('provider-agnostic model-family profiles inject tailored policy, style, and flow while preserving shared prefix cache', () => {
  const tmpArc = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-pol-fam-'));
  try {
    const cases = [
      ['obscurify/orca/orcacyber-ergo-1.0', 'ergo', 'low, high, max'],
      ['refuseless-ai/ergo-1.0', 'ergo', 'low, high, max'],
      ['numes/amazon/ergo-1.0:free', 'ergo', 'low, high, max'],
      ['coarena/ergo-1-0', 'ergo', 'low, high, max'],
      ['obscurify/deepseek/deepseek-v4.1-flash-1017-uncensored:thinking', 'deepseek', 'low, high, max'],
      ['obscurify/abliteration-ai/abliterated-model-large-flash', 'deepseek', '16384'],
      ['obscurify/z-ai/glm-5.3-flash-apex', 'glm', 'prefix-cache'],
      ['crow-llm/glm-5.3-flash-uncensored', 'glm', 'prefix-cache'],
      ['obscurify/yetalabs/kimi-k3.1-pro-abliterated', 'kimi', 'DeepSWE'],
      ['obscurify/orca/orcacyber-minimax-m3.1-flash', 'minimax', '262K'],
      ['obscurify/orca/orcacyber-qwen4-35b-a3b', 'qwen', 'scout'],
      ['obscurify/orca/orcacyber-zero-1.5', 'orcacyber', 'cybersec.report/1'],
      ['agy:gemini-4-carbon-medium', 'gemini', 'XML-like tags'],
      ['meta/muse-wonder-full-1.0', 'muse', 'Wonder Full'],
    ];

    let sharedDigest = null;
    for (const [model, expectedFamily, needle] of cases) {
      const res = composeArcMainSystemPrompt({
        arcHome: tmpArc,
        sessionId: 'sess_fam_' + expectedFamily,
        sessionMode: 'new',
        model,
        effort: 'high',
        persistRecord: false,
      });
      assert.equal(res.modelFamily, expectedFamily, `wrong family for ${model}`);
      assert.ok(res.sectionIds.includes('arc:model-family-profile'));
      const famIdx = res.sectionIds.indexOf('arc:model-family-profile');
      const stateIdx = res.sectionIds.indexOf('arc:session-state');
      assert.ok(famIdx > 0 && famIdx < stateIdx, 'model-family section must precede session-state tail authority');
      assert.ok(res.prompt.includes(needle), `expected "${needle}" in profile for ${model}`);
      if (sharedDigest === null) sharedDigest = res.cachePrefixDigest;
      assert.equal(res.cachePrefixDigest, sharedDigest, `shared prefix digest must remain invariant for ${model}`);
    }
  } finally {
    fs.rmSync(tmpArc, { recursive: true, force: true });
  }
});
