// The rules of the model probe and the auto-setup, proved without a network.
//   node test/model-autosetup.test.mjs
//
// A probe that answers from memory would be worse than none: the point of the whole feature is that a capability is
// reported from a measurement and never from a hunch. So these tests pin the two failure modes that produced the bad
// rows in the first place — a model offered thinking levels it never emits, and a model offered image input it cannot
// read — and they pin that an unmeasured fact stays absent instead of defaulting to a generous guess.

import assert from 'node:assert/strict';
import { capacities, colourPng, effortMap, outputCeiling, readColour, reasoningText, setupRow, answerText } from '../lib/model-probe.mjs';
import { compatFor, effortsFor, describe, routeFor } from '../lib/model-autosetup.mjs';

let passed = 0;
const cases = [];
/** @param name - the case name. @param run - the check. */
function test(name, run) {
  cases.push([name, run]);
}

test('a model with no reasoning text is given no reasoning levels', () => {
  const row = setupRow({ id: 'qwen3.6-35b-a3b-uncensored-aggressive:free', reasoning: false, efforts: {}, input: ['text'] });
  assert.equal(row.reasoningEfforts, false);
  assert.equal(row.input.join(','), 'text');
});

test('a model with no reasoning text never keeps a level map', () => {
  // the exact defect: a row that declares levels makes the app show a thinking box the endpoint never fills
  const row = setupRow({ id: 'x', reasoning: false, efforts: { low: true, high: true } });
  assert.equal(row.reasoningEfforts, false);
});

test('a reasoning model keeps only the levels the endpoint acted on', () => {
  const row = setupRow({ id: 'y', reasoning: true, efforts: { low: true, high: true } });
  assert.deepEqual(row.reasoningEfforts, { off: null, low: 'low', high: 'high' });
  assert.equal(row.reasoningEfforts.medium, undefined);
});

test('a reasoning model that was measured no levels offers only off', () => {
  // it thinks regardless of the field, so no level is a switch it honours
  const row = setupRow({ id: 'z', reasoning: true, efforts: {} });
  assert.equal(row.reasoningEfforts, undefined);
});

test('an unmeasured reasoning channel writes no field at all', () => {
  const row = setupRow({ id: 'w', reasoning: undefined });
  assert.equal('reasoningEfforts' in row, false);
});

test('the output ceiling is the largest cap the endpoint answered', () => {
  assert.equal(outputCeiling([8192, 32768, 65536]), 65536);
  assert.equal(outputCeiling([]), undefined);
  assert.equal(outputCeiling([0, -1, null]), undefined);
});

test('the output ceiling never exceeds the context window', () => {
  const room = capacities({ acceptedCaps: [65536] }, 32768);
  assert.equal(room.contextWindow, 32768);
  assert.equal(room.maxTokens, 32768);
});

test('a listed window is preferred over nothing, and an unmeasured ceiling stays absent', () => {
  const room = capacities({ acceptedCaps: [] }, 200000);
  assert.equal(room.contextWindow, 200000);
  assert.equal(room.maxTokens, undefined);
});

test('effortMap offers off and only the measured levels', () => {
  assert.deepEqual(effortMap({ low: true }), { off: null, low: 'low' });
  assert.deepEqual(effortMap({}), { off: null });
});

test('reasoningText reads the first channel the adapter reads', () => {
  assert.equal(reasoningText({ reasoning_content: 'a', reasoning: 'b' }), 'a');
  assert.equal(reasoningText({ reasoning: 'b' }), 'b');
  assert.equal(reasoningText({}), '');
  assert.equal(reasoningText(null), '');
});

test('an answer of parts is joined', () => {
  assert.equal(answerText([{ type: 'text', text: 'ab' }, { type: 'text', text: 'cd' }]), 'abcd');
  assert.equal(answerText('plain'), 'plain');
});

test('a colour answer is read only when it names the right colour', () => {
  assert.equal(readColour('Green', 'green'), true);
  assert.equal(readColour('The image is green.', 'green'), true);
  assert.equal(readColour('Black', 'green'), false);
  assert.equal(readColour('I cannot see the image.', 'green'), false);
  assert.equal(readColour('greenish maybe blue', 'red'), false);
});

test('the probe image is a real PNG of the colour asked for', () => {
  const png = Buffer.from(colourPng('green', 16), 'base64');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.subarray(12, 16).toString('latin1'), 'IHDR');
  assert.equal(png.readUInt32BE(16), 16);
  assert.equal(png.readUInt32BE(20), 16);
  assert.equal(png.subarray(-8, -4).toString('latin1'), 'IEND');
});

test('compat turns the reasoning switch off where no effort was carried', () => {
  const compat = compatFor({ reasoning: false, tokenField: 'max_tokens' });
  assert.equal(compat.supportsReasoningEffort, false);
  assert.equal(compat.maxTokensField, 'max_tokens');
});

test('compat keeps the effort switch on where a level acted', () => {
  assert.equal(compatFor({ reasoning: true, efforts: { low: true }, tokenField: 'max_tokens' }).supportsReasoningEffort, true);
});

test('a route carries the pasted id and a readable name', () => {
  const route = routeFor({
    displayName: 'CrowLLM',
    apiKeyEnv: 'CROW_LLM_API_KEY',
    baseURL: 'https://crowllm.com/v1',
    facts: { id: 'qwen3.6-27b-thinking', reasoning: true, efforts: { low: true, high: true }, input: ['text'], acceptedCaps: [32768] }
  });
  assert.equal(route.models.length, 1);
  assert.equal(route.models[0].id, 'qwen3.6-27b-thinking');
  assert.equal(route.models[0].name, 'Qwen3.6 27B Thinking');
  assert.deepEqual(route.models[0].reasoningEfforts, { off: null, low: 'low', high: 'high' });
  assert.equal(route.api, 'openai-completions');
});

test('the report says a model has no tool channel in words a person reads', () => {
  const lines = describe({ reasoning: false, tools: false, input: ['text'], acceptedCaps: [8192] });
  assert.ok(lines.some((line) => /tool calls: none/.test(line)));
  assert.ok(lines.some((line) => /reasoning: none/.test(line)));
});

test('an unmeasured input channel is reported as unmeasured, not as text only', () => {
  // the defect this guards: an image test that failed to run would otherwise write a row that refuses images for good
  const lines = describe({ reasoning: false, input: undefined, acceptedCaps: [8192] });
  assert.ok(lines.some((line) => /input: not measured/.test(line)));
});

test('an unmeasured tool channel is not reported as missing', () => {
  const lines = describe({ reasoning: false, tools: undefined, input: ['text'] });
  assert.ok(lines.some((line) => /tool calls: not measured/.test(line)));
});

test('an unmeasured input channel writes no input field on the row', () => {
  const row = setupRow({ id: 'v', reasoning: false, input: undefined });
  assert.equal('input' in row, false);
});

test('the prober keeps the context window it is handed', async () => {
  // the defect this guards: probeModel dropped request.contextWindow, so a listed window never reached the row and a
  // ceiling could be declared larger than the window it must fit in
  const { probeModel } = await import('../lib/model-probe-run.mjs');
  const facts = await probeModel({
    baseURL: 'https://example.invalid/v1',
    apiKey: 'k',
    model: 'm',
    contextWindow: 8000,
    // every call fails fast, which is enough: the window is carried in before any call is made
    timeoutMs: 1
  });
  assert.equal(facts.contextWindow, 8000);
});

test('the pasted route switches carry what the measurement proved', () => {
  // the defect this guards: the printed block was built from throwaway facts, so the token field and the reasoning
  // switch the probe measured never reached the YAML a person pastes
  const compat = compatFor({ tokenField: 'max_tokens', reasoning: false });
  assert.equal(compat.maxTokensField, 'max_tokens');
  assert.equal(compat.supportsReasoningEffort, false);
});

for (const [name, run] of cases) {
  try {
    await run();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}\n     ${error.message}`);
    process.exitCode = 1;
  }
}
console.log(`\n${passed}/${cases.length} checks passed`);