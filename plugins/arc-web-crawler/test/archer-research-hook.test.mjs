import test from 'node:test';
import assert from 'node:assert/strict';
import { createArcherResearchHook, normalizeUrl, SCHEMA } from '../lib/archer-research-hook.mjs';

test('normalizes URLs and rejects private hosts', () => {
  assert.equal(normalizeUrl('https://Example.com/a#frag'), 'https://example.com/a');
  assert.throws(() => normalizeUrl('http://127.0.0.1:8080/'));
  assert.throws(() => normalizeUrl('file:///etc/passwd'));
});

test('executes concurrent search and fetch through Arc Crawler runner', async () => {
  let active = 0;
  let peak = 0;
  const calls = [];
  const runner = async (command, payload) => {
    calls.push([command, payload]);
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 10));
    active -= 1;
    if (command === 'search') {
      return { content: 'summary', sources: [{ url: 'https://example.com/a', title: 'A', snippet: 's' }, { url: 'https://example.com/a#dup', title: 'dup' }] };
    }
    if (command === 'fetch') {
      return { final_url: payload.url, status_code: 200, metadata: { title: 'Fetched' }, markdown: '# Fetched body', tier: 'http_impersonate' };
    }
    throw new Error('unexpected command');
  };
  const hook = createArcherResearchHook({ runner });
  const out = await hook.execute({
    queries: ['alpha', 'beta'],
    urls: ['https://example.com/a', 'https://example.com/a#dup', 'http://localhost/'],
    concurrency: 2,
    max_results: 5,
  });
  assert.equal(out.ok, true);
  assert.equal(out.schema, SCHEMA);
  assert.equal(out.queries.length, 2);
  assert.equal(out.urls.length, 1);
  assert.equal(out.errors.length, 1);
  assert.ok(peak <= 2);
  assert.equal(out.results.length, 2); // deduplicated search source + one fetch
  assert.ok(out.results.some((r) => r.markdown === '# Fetched body'));
  assert.ok(calls.every(([cmd]) => cmd === 'search' || cmd === 'fetch'));
});

test('records runner errors without crashing the batch', async () => {
  const runner = async (command) => {
    if (command === 'search') throw new Error('engine offline');
    return { final_url: 'https://example.com/x', status_code: 200, markdown: 'ok' };
  };
  const hook = createArcherResearchHook({ runner });
  const out = await hook.execute({ queries: ['q'], urls: ['https://example.com/x'] });
  assert.equal(out.ok, true);
  assert.equal(out.errors.length, 1);
  assert.equal(out.results.length, 1);
});

test('rejects malformed payload', async () => {
  const hook = createArcherResearchHook({ runner: async () => ({}) });
  await assert.rejects(() => hook.execute([]), /payload must be an object/);
});
