// Rate-limit pacing and retry-after header parsing for strict per-second endpoints.
//   node --test --test-isolation=none test/rate-limit-pacer.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRetryAfterMs,
  detectMinRequestIntervalMs,
  createRateLimitPacer
} from '../lib/rate-limit-pacer.mjs';

test('parseRetryAfterMs prefers retry-after-ms over retry-after and parses both Headers and plain objects', () => {
  const h1 = new Headers({ 'retry-after-ms': '630', 'retry-after': '2' });
  assert.equal(parseRetryAfterMs(h1, 1000), 630);

  const h2 = { 'Retry-After': '1.5' };
  assert.equal(parseRetryAfterMs(h2, 1000), 1500);

  const future = new Date(5000).toUTCString();
  assert.equal(parseRetryAfterMs({ 'retry-after': future }, 2000), 3000);

  assert.equal(parseRetryAfterMs(new Headers(), 1000), undefined);
  assert.equal(parseRetryAfterMs({ 'retry-after-ms': '0' }, 1000), undefined);
});

test('detectMinRequestIntervalMs detects strict per-second rate limits', () => {
  assert.equal(detectMinRequestIntervalMs(new Headers({ 'x-second-rate-limit': '1' })), 1150);
  assert.equal(detectMinRequestIntervalMs({ 'X-Second-Rate-Limit': '2' }), 575);
  assert.equal(detectMinRequestIntervalMs(new Headers({ 'x-second-rate-limit': '100' })), 0);
  assert.equal(detectMinRequestIntervalMs(new Headers()), 0);
});

test('pacer spaces GET /models and POST /chat/completions on api.exaone.ai by at least 1150ms', async () => {
  let clock = 1000;
  const calls = [];
  const pacer = createRateLimitPacer({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    baseFetch: async (url, init) => {
      calls.push({ url: String(url), method: init?.method || 'GET', at: clock });
      clock += 20;
      return new Response('{}', {
        status: 200,
        headers: {
          'x-second-rate-limit': '1',
          'x-second-rate-limit-remaining': '0'
        }
      });
    }
  });

  await pacer.fetch('https://api.exaone.ai/v1/models', { method: 'GET' });
  await pacer.fetch('https://api.exaone.ai/v1/chat/completions', { method: 'POST' });

  assert.equal(calls.length, 2);
  assert.ok(calls[1].at - calls[0].at >= 1150, `expected >= 1150ms gap, got ${calls[1].at - calls[0].at}`);
});

test('pacer serializes concurrent calls on strict endpoints and learns retry-after-ms from 429', async () => {
  let clock = 5000;
  const starts = [];
  let count = 0;
  const pacer = createRateLimitPacer({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    baseFetch: async (url) => {
      starts.push({ url: String(url), at: clock });
      count++;
      if (count === 1 || count === 3) {
        return new Response('rate limit', {
          status: 429,
          headers: {
            'x-second-rate-limit': '1',
            'x-second-rate-limit-remaining': '0',
            'retry-after-ms': '1400'
          }
        });
      }
      return new Response('{}', { status: 200, headers: { 'x-second-rate-limit': '1' } });
    }
  });

  await Promise.all([
    pacer.fetch('https://api.exaone.ai/v1/chat/completions', { method: 'POST' }),
    pacer.fetch('https://api.exaone.ai/v1/chat/completions', { method: 'POST' })
  ]);

  assert.equal(starts.length, 2);
  assert.ok(starts[1].at - starts[0].at >= 1400, `expected >= 1400ms after 429, got ${starts[1].at - starts[0].at}`);

  await pacer.fetch('https://example.invalid/v1/chat/completions', { method: 'POST' });
  await pacer.fetch('https://example.invalid/v1/chat/completions', { method: 'POST' });
  assert.equal(starts.length, 4);
  assert.ok(starts[3].at - starts[2].at >= 1400, `expected >= 1400ms after learned 429, got ${starts[3].at - starts[2].at}`);
});

test('pacer does not delay unthrottled local origins and aborts cleanly when signal fires during wait', async () => {
  let clock = 100;
  let slept = 0;
  const pacer = createRateLimitPacer({
    now: () => clock,
    sleep: async (ms, signal) => {
      slept += ms;
      if (signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      clock += ms;
    },
    baseFetch: async () => new Response('{}', { status: 200 })
  });

  await pacer.fetch('http://127.0.0.1:7424/vertex/v1/chat/completions', { method: 'POST' });
  await pacer.fetch('http://127.0.0.1:7424/vertex/v1/chat/completions', { method: 'POST' });
  assert.equal(slept, 0);

  await pacer.fetch('https://api.exaone.ai/v1/models', { method: 'GET' });
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => pacer.fetch('https://api.exaone.ai/v1/chat/completions', { method: 'POST', signal: ac.signal }),
    (err) => err && err.name === 'AbortError'
  );
});
