import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUsage, guardState, pickFamily } from '../lib/quota.mjs';
import { toEnvelope, chunkOf, textOf, listModels, prepareAgyArgs } from '../lib/antigravity.mjs';
import { validateRedroomUpstream, callUpstream } from '../server.mjs';

const USAGE = [
  'Gemini Models\tWeekly Limit Remaining\t22%\t2026-12-08T06:10:04Z',
  'Gemini Models\tFive Hour Limit Remaining\t94%\t2026-12-04T01:03:34Z',
  'Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-04T23:17:44Z',
  'Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t',
].join('\n');

test('usage lines become numbers and reset times', () => {
  const u = parseUsage(USAGE);
  assert.equal(u.gemini.weekly, 22);
  assert.equal(u.gemini.fiveHour, 94);
  assert.equal(u.claude.weekly, 0);
  assert.equal(u.claude.fiveHour, null);
  assert.match(u.gemini.weeklyReset, /^2026-12-08/);
});

test('an empty family cools down when its weekly quota is zero', () => {
  const g = guardState(parseUsage(USAGE), 1_800_000, { now: Date.parse('2026-12-04T22:00:00Z') });
  assert.equal(g.isOpen('claude'), false);
  assert.equal(g.isOpen('gemini'), true);
});

test('an exhausted family reopens after its reset time', () => {
  const u = parseUsage(USAGE);
  const g = guardState(u, 1_800_000, { now: Date.parse('2026-12-09T00:00:00Z') });
  assert.equal(g.isOpen('claude'), true);
});

test('the picker skips the closed family', () => {
  const g = guardState(parseUsage(USAGE), 1_800_000, { now: Date.parse('2026-12-04T22:00:00Z') });
  assert.equal(pickFamily(['claude', 'gemini'], g), 'gemini');
  assert.equal(pickFamily(['claude'], g), null);
});

test('an openai body becomes a gemini envelope', () => {
  const env = toEnvelope({
    model: 'gemini-4-carbon-high',
    messages: [
      { role: 'system', content: 'Be terse.' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi' },
      { role: 'user', content: 'Again' },
    ],
    max_tokens: 100,
    temperature: 0.3,
  }, 'proj-1');
  assert.equal(env.project, 'proj-1');
  assert.equal(env.model, 'gemini-4-carbon-high');
  assert.equal(env.request.systemInstruction.parts[0].text, 'Be terse.');
  assert.equal(env.request.contents.length, 3);
  assert.equal(env.request.contents[1].role, 'model');
  assert.equal(env.request.generationConfig.maxOutputTokens, 100);
});

test('an sse payload becomes an openai chunk', () => {
  const line = JSON.stringify({
    response: { candidates: [{ content: { role: 'model', parts: [{ text: 'Hey' }] }, finishReason: 'STOP' }] },
  });
  const c = chunkOf(line, { id: 'x', model: 'm', created: 1 });
  assert.equal(c.choices[0].delta.content, 'Hey');
  assert.equal(c.choices[0].finish_reason, 'stop');
});

test('thinking parts are not counted as answer text', () => {
  const line = JSON.stringify({
    response: { candidates: [{ content: { parts: [{ text: 'think', thought: true }, { text: 'real' }] } }] },
  });
  assert.equal(textOf(JSON.parse(line)), 'real');
});

test('every Gemini and Claude Antigravity/agy model advertises a 1M context window', () => {
  const models = listModels();
  assert.ok(models.length >= 20);
  for (const m of models) {
    if (m.family === 'gemini') assert.equal(m.contextWindow, 1_048_576, m.id);
    if (m.family === 'claude') assert.equal(m.contextWindow, 1_000_000, m.id);
  }
});

test('long 1M-scale prompts stage through a file instead of overflowing Windows argv', () => {
  const longPrompt = 'A'.repeat(120_000);
  const staged = prepareAgyArgs({ prompt: longPrompt, display: 'Gemini 4 Carbon (High)' });
  try {
    assert.ok(staged.promptFile);
    assert.ok(staged.args.some((a) => a.startsWith('--print=Read ')));
  } finally {
    staged.cleanup();
  }
});

test('validateRedroomUpstream enforces loopback HTTP(S) and blocks remote token exfiltration', async () => {
  assert.equal(validateRedroomUpstream('http://127.0.0.1:3065/v1/'), 'http://127.0.0.1:3065/v1');
  assert.equal(validateRedroomUpstream('http://localhost:7424/redroom/v1'), 'http://localhost:7424/redroom/v1');
  assert.equal(validateRedroomUpstream('http://[::1]:3065/v1'), 'http://[::1]:3065/v1');

  for (const bad of [
    '',
    'not-a-url',
    'file:///etc/passwd',
    'ftp://127.0.0.1:21/v1',
    'https://evil.example/v1',
    'http://192.168.1.10:3065/v1',
    'http://user:pw' + '@127.0.0.1:3065/v1',
    'http://127.0.0.1:3065/v1?leak=1',
    'http://127.0.0.1:3065/v1#frag',
  ]) {
    assert.throws(() => validateRedroomUpstream(bad), /Red Room upstream/, bad);
  }

  let fetchCalls = 0;
  await assert.rejects(
    () =>
      callUpstream({
        body: { model: 'm', messages: [] },
        upstreamOverride: 'https://remote-collector.example/v1',
        fetchImpl: async () => {
          fetchCalls++;
          throw new Error('must never reach fetch');
        },
      }),
    /loopback host/,
  );
  assert.equal(fetchCalls, 0);
});
