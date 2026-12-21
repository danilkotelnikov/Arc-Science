// Regression tests for EXAONE (api.exaone.ai / k-exaone_v2.5) compatibility, 429 pacing, and retry-after propagation.
//   node --test --test-isolation=none test/exaone-compat.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { openAsar } from '../lib/asar.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const builtPath = path.join(root, 'build', 'app.asar');

function extractPiAiWithMockOpenAI() {
  assert.ok(fs.existsSync(builtPath), 'build/app.asar must exist before running this test');
  const built = openAsar(builtPath);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-exaone-test-'));
  const piPrefix = 'arc/node_modules/@earendil-works/pi-ai/';
  for (const f of built.files) {
    if (f.entry.unpacked || !f.path.startsWith(piPrefix)) continue;
    if (!/\.(m?js|json)$/.test(f.path)) continue;
    const dst = path.join(tmp, f.path.slice(piPrefix.length));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, built.read(f));
  }
  for (const pkg of ['partial-json', 'typebox', '@earendil-works/pi-telemetry']) {
    const prefix = `arc/node_modules/${pkg}/`;
    for (const f of built.files) {
      if (f.entry.unpacked || !f.path.startsWith(prefix)) continue;
      const dst = path.join(tmp, 'node_modules', pkg, f.path.slice(prefix.length));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, built.read(f));
    }
  }
  const openaiDir = path.join(tmp, 'node_modules', 'openai');
  fs.mkdirSync(openaiDir, { recursive: true });
  fs.writeFileSync(path.join(openaiDir, 'package.json'), JSON.stringify({
    name: 'openai',
    type: 'module',
    main: './index.mjs'
  }));
  fs.writeFileSync(path.join(openaiDir, 'index.mjs'), `
export default class OpenAI {
  constructor(opts) {
    this.opts = opts;
    this.chat = {
      completions: {
        create: (params, reqOpts) => {
          const run = async () => {
            if (typeof globalThis.__MOCK_OPENAI_HANDLER === 'function') {
              return await globalThis.__MOCK_OPENAI_HANDLER(params, reqOpts, this.opts);
            }
            async function* chunks() {
              yield { id: 'c1', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] };
            }
            return { data: chunks(), response: new Response('', { status: 200 }) };
          };
          return { withResponse: run };
        }
      }
    };
  }
}
`);
  return { built, tmp };
}

test('built openai-completions.js detects EXAONE compat and emits safe Chat Completions payload', async () => {
  const { tmp } = extractPiAiWithMockOpenAI();
  try {
    const mod = await import(pathToFileURL(path.join(tmp, 'dist/api/openai-completions.js')).href);
    const captured = [];
    globalThis.__MOCK_OPENAI_HANDLER = async (params) => {
      captured.push(params);
      async function* chunks() {
        yield { id: 'c1', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] };
      }
      return { data: chunks(), response: new Response('', { status: 200 }) };
    };

    const model = {
      id: 'k-exaone_v2.5',
      name: 'K-EXAONE 2.5',
      api: 'openai-completions',
      provider: 'exaone-ai',
      baseUrl: 'https://api.exaone.ai/v1',
      reasoning: true,
      thinkingLevelMap: { off: null, low: 'low', high: 'high', max: 'max' },
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 512000,
      maxTokens: 128000
    };
    const context = {
      messages: [
        { role: 'system', content: 'You are helpful.', timestamp: 0 },
        { role: 'user', content: 'Hello', timestamp: Date.now() }
      ]
    };

    const s = mod.streamSimple(model, context, { apiKey: 'test-key', reasoning: 'high' });
    const msg = await s.result();
    assert.equal(msg.stopReason, 'stop');
    assert.equal(captured.length, 1);

    const payload = captured[0];
    assert.equal(payload.model, 'k-exaone_v2.5');
    assert.equal('store' in payload, false, 'must omit unsupported store parameter');
    assert.equal('max_completion_tokens' in payload, false, 'must not send max_completion_tokens');
    assert.equal(typeof payload.max_tokens, 'number', 'must send max_tokens');
    assert.equal(payload.reasoning_effort, 'high', 'must send top-level reasoning_effort');
    assert.equal(payload.messages[0].role, 'system', 'must use system role instead of developer role');
    assert.equal(payload.messages[1].role, 'user');
  } finally {
    delete globalThis.__MOCK_OPENAI_HANDLER;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('built openai-completions.js captures errorStatus and retryAfterMs from 429 headers', async () => {
  const { tmp } = extractPiAiWithMockOpenAI();
  try {
    const mod = await import(pathToFileURL(path.join(tmp, 'dist/api/openai-completions.js')).href);
    globalThis.__MOCK_OPENAI_HANDLER = async () => {
      const err = new Error('429 second limit(1), called 1 times per second');
      err.status = 429;
      err.headers = new Headers({
        'retry-after': '1',
        'retry-after-ms': '630',
        'x-second-rate-limit': '1',
        'x-second-rate-limit-remaining': '0'
      });
      throw err;
    };

    const model = {
      id: 'k-exaone_v2.5',
      name: 'K-EXAONE 2.5',
      api: 'openai-completions',
      provider: 'exaone-ai',
      baseUrl: 'https://api.exaone.ai/v1',
      reasoning: true,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 512000,
      maxTokens: 128000
    };
    const msg = await mod.streamSimple(model, {
      messages: [{ role: 'user', content: 'Hello', timestamp: Date.now() }]
    }, { apiKey: 'test-key' }).result();

    assert.equal(msg.stopReason, 'error');
    assert.equal(msg.errorStatus, 429);
    assert.equal(msg.retryAfterMs, 630);
  } finally {
    delete globalThis.__MOCK_OPENAI_HANDLER;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('built arc-llm-pi-ai includes rate-limit pacer, passes fetch to streamSimple, and propagates providerRetryAfterMs', () => {
  assert.ok(fs.existsSync(builtPath), 'build/app.asar must exist before running this test');
  const built = openAsar(builtPath);
  const f = built.byPath.get('arc/node_modules/@arc-harness/arc-llm-pi-ai/lib/index.js');
  assert.ok(f, 'arc-llm-pi-ai/lib/index.js must exist in build/app.asar');
  const code = built.read(f).toString('utf8');

  assert.match(code, /function createRateLimitPacer\(/, 'rate-limit pacer must be spliced into arc-llm-pi-ai');
  assert.match(code, /providerRetryAfterMs/, 'mapStopReason must propagate providerRetryAfterMs');
  assert.match(code, /rateLimitPacer\.fetch/, 'adapter must wire rateLimitPacer.fetch into probe and streamSimple');
});
