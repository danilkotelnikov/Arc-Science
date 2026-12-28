// Rate-limit pacing and retry-after header parsing for strict per-second endpoints.
//   node --test --test-isolation=none test/rate-limit-pacer.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRetryAfterMs,
  parseRateLimitPolicy,
  parseRateLimit,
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

test('parseRateLimitPolicy and parseRateLimit parse Boundless IETF structured headers', () => {
  const policy = parseRateLimitPolicy(new Headers({
    'ratelimit-policy': '"requests";q=6;w=60, "throughput";q=30000;w=60, "concurrency";q=2'
  }));
  assert.deepEqual(policy, {
    requests: { q: 6, w: 60 },
    throughput: { q: 30000, w: 60 },
    concurrency: { q: 2 }
  });

  const rl = parseRateLimit({
    RateLimit: '"requests";r=5;t=60, "throughput";r=0;t=4, "concurrency";r=1'
  });
  assert.deepEqual(rl, {
    requests: { r: 5, t: 60 },
    throughput: { r: 0, t: 4 },
    concurrency: { r: 1 }
  });
});

test('Boundless pacer allows burst of 5 then spaces at 2 req/s (500ms)', async () => {
  let clock = 10000;
  const starts = [];
  const pacer = createRateLimitPacer({
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    baseFetch: async () => {
      starts.push(clock);
      return new Response('{}', { status: 200 });
    }
  });

  for (let i = 0; i < 7; i++) {
    await pacer.fetch('https://api.inference.boundless.network/v1/chat/completions', { method: 'POST' });
  }
  assert.equal(starts.length, 7);
  assert.equal(starts[4], 10000, 'first 5 burst requests should start immediately');
  assert.ok(starts[5] - starts[4] >= 500, `expected >= 500ms gap on 6th request, got ${starts[5] - starts[4]}`);
  assert.ok(starts[6] - starts[5] >= 500, `expected >= 500ms gap on 7th request, got ${starts[6] - starts[5]}`);
});

test('Boundless pacer gates concurrency and narrows when RateLimit-Policy lowers cap', async () => {
  let active = 0;
  let peak = 0;
  const resolvers = [];
  const pacer = createRateLimitPacer({
    now: () => 1000,
    sleep: async () => {},
    baseFetch: () => new Promise((resolve) => {
      active++;
      if (active > peak) peak = active;
      resolvers.push(() => {
        active--;
        resolve(new Response('{}', {
          status: 200,
          headers: { 'ratelimit-policy': '"concurrency";q=2' }
        }));
      });
    })
  });

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  const batch1 = Array.from({ length: 6 }, () =>
    pacer.fetch('https://api.inference.boundless.network/v1/chat/completions', { method: 'POST' })
  );
  await flush();
  assert.equal(peak, 5, 'default Max Unlimited concurrency should cap at 5');
  assert.equal(resolvers.length, 5);
  while (resolvers.length > 0) resolvers.shift()();
  await flush();
  while (resolvers.length > 0) resolvers.shift()();
  await Promise.all(batch1);

  peak = 0;
  const batch2 = Array.from({ length: 4 }, () =>
    pacer.fetch('https://api.inference.boundless.network/v1/chat/completions', { method: 'POST' })
  );
  await flush();
  assert.equal(peak, 2, 'RateLimit-Policy concurrency;q=2 must narrow active cap');
  for (let round = 0; round < 3; round++) {
    while (resolvers.length > 0) resolvers.shift()();
    await flush();
  }
  await Promise.all(batch2);
});

test('Boundless pacer pauses on throughput r=0 and skips backoff on 402 budget_exceeded', async () => {
  let clock = 2000;
  const starts = [];
  let step = 0;
  const pacer = createRateLimitPacer({
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    baseFetch: async () => {
      starts.push(clock);
      step++;
      if (step === 1) {
        return new Response('rate limit', {
          status: 429,
          headers: {
            'ratelimit': '"throughput";r=0;t=4',
            'x-ratelimit-remaining-tokens': '0',
            'retry-after': '4'
          }
        });
      }
      if (step === 2) {
        return new Response(JSON.stringify({ error: { code: 'budget_exceeded' } }), { status: 402 });
      }
      return new Response('{}', { status: 200 });
    }
  });

  await pacer.fetch('https://api.inference.boundless.network/v1/chat/completions', { method: 'POST' });
  await pacer.fetch('https://api.inference.boundless.network/v1/chat/completions', { method: 'POST' });
  await pacer.fetch('https://api.inference.boundless.network/v1/chat/completions', { method: 'POST' });

  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 4100, `expected >= 4100ms pause after Retry-After: 4, got ${starts[1] - starts[0]}`);
  assert.equal(starts[2] - starts[1], 0, '402 budget_exceeded must not pause subsequent requests');
});

test('Boundless pacer aborts a queued concurrency waiter cleanly', async () => {
  const resolvers = [];
  const pacer = createRateLimitPacer({
    now: () => 1000,
    sleep: async () => {},
    originPaces: {
      'api.inference.boundless.network': { maxConcurrency: 1, burst: 2, minIntervalMs: 100 }
    },
    baseFetch: () => new Promise((resolve) => {
      resolvers.push(() => resolve(new Response('{}', { status: 200 })));
    })
  });

  const first = pacer.fetch('https://api.inference.boundless.network/v1/chat/completions', { method: 'POST' });
  await Promise.resolve();
  const ac = new AbortController();
  const queued = pacer.fetch('https://api.inference.boundless.network/v1/chat/completions', { method: 'POST', signal: ac.signal });
  ac.abort();
  await assert.rejects(() => queued, (err) => err && err.name === 'AbortError');
  resolvers.shift()();
  await first;
});
