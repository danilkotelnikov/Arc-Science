import test from 'node:test';
import assert from 'node:assert/strict';
import { createArcherResearchHook, normalizeUrl, SCHEMA } from '../lib/archer-research-hook.mjs';

test('normalizes URLs, strips default ports, and rejects private hosts', () => {
  assert.equal(normalizeUrl('https://Example.com:443/a#frag'), 'https://example.com/a');
  assert.equal(normalizeUrl('http://Example.com:80/path'), 'http://example.com/path');
  assert.throws(() => normalizeUrl('http://127.0.0.1:8080/'));
  assert.throws(() => normalizeUrl('http://[::1]:8080/'));
  assert.throws(() => normalizeUrl('http://[0:0:0:0:0:0:0:1]:8080/'));
  assert.throws(() => normalizeUrl('http://[::ffff:127.0.0.1]:8080/'));
  assert.throws(() => normalizeUrl('http://[::7f00:1]:8080/'));
  assert.throws(() => normalizeUrl('http://[64:ff9b::127.0.0.1]:8080/'));
  assert.throws(() => normalizeUrl('http://[2002:7f00:1::]:8080/'));
  assert.throws(() => normalizeUrl('http://100.64.1.2/')); // privacy-scan: allow
  assert.throws(() => normalizeUrl('file:///etc/passwd'));
});

test('executes concurrent search and fetch through Arc Crawler runner and deduplicates across search + fetch', async () => {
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
      return {
        content: 'summary',
        sources: [
          { url: 'https://example.com/a', title: 'A', snippet: 's' },
          { url: 'https://example.com/a#dup', title: 'dup' },
          { url: 'https://example.com/b', title: 'B', snippet: 'b-snip' },
        ],
      };
    }
    if (command === 'fetch') {
      return { final_url: 'https://EXAMPLE.COM:443/a#top', status_code: 200, metadata: { title: 'Fetched A' }, markdown: '# Fetched body', tier: 'http_impersonate' };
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
  assert.equal(out.results.length, 2); // canonical /a merged (search + fetch) + /b
  const mergedA = out.results.find((r) => r.url === 'https://example.com/a');
  assert.ok(mergedA);
  assert.equal(mergedA.snippet, 's');
  assert.equal(mergedA.markdown, '# Fetched body');
  assert.ok(calls.every(([cmd]) => cmd === 'search' || cmd === 'fetch'));
});

test('records partial runner errors without crashing the batch, and fails closed (ok: false) when all tasks fail', async () => {
  const partialRunner = async (command) => {
    if (command === 'search') throw new Error('engine offline');
    return { final_url: 'https://example.com/x', status_code: 200, markdown: 'ok' };
  };
  const hook = createArcherResearchHook({ runner: partialRunner });
  const partial = await hook.execute({ queries: ['q'], urls: ['https://example.com/x'] });
  assert.equal(partial.ok, true);
  assert.equal(partial.errors.length, 1);
  assert.equal(partial.results.length, 1);

  const failingHook = createArcherResearchHook({
    runner: async () => { throw new Error('engine offline'); },
  });
  const totalFail = await failingHook.execute({ queries: ['q'] });
  assert.equal(totalFail.ok, false);
  assert.equal(totalFail.results.length, 0);
  assert.equal(totalFail.errors.length, 1);

  const emptyQueryOnly = await failingHook.execute({ queries: ['   '] });
  assert.equal(emptyQueryOnly.ok, false);
  assert.equal(emptyQueryOnly.errors.length, 1);

  const rejectedUrlsOnly = await failingHook.execute({ urls: ['http://127.0.0.1:9000/'] });
  assert.equal(rejectedUrlsOnly.ok, false);
  assert.equal(rejectedUrlsOnly.results.length, 0);
  assert.equal(rejectedUrlsOnly.errors.length, 1);

  const redirectToPrivateHook = createArcherResearchHook({
    runner: async () => ({ final_url: 'http://127.0.0.1/internal', status_code: 200, markdown: 'leak' }),
  });
  const redirectOut = await redirectToPrivateHook.execute({ urls: ['https://example.com/start'] });
  assert.equal(redirectOut.ok, false);
  assert.equal(redirectOut.results.length, 0);
  assert.equal(redirectOut.errors.length, 1);
});

test('rejects malformed payload', async () => {
  const hook = createArcherResearchHook({ runner: async () => ({}) });
  await assert.rejects(() => hook.execute([]), /payload must be an object/);
});
