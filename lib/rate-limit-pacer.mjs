// Per-origin HTTP rate-limit pacing, concurrency gating, and retry-after header helpers.
//   test/rate-limit-pacer.test.mjs proves this file, and tools/build.mjs splices it into the model adapter.
//
// Endpoints enforce different pacing models:
//   - Strict per-second APIs (such as api.exaone.ai) reject back-to-back calls inside 1 second.
//   - Boundless Inference (api.inference.boundless.network) enforces rolling 60s admission caps
//     via IETF RateLimit-Policy / RateLimit and x-ratelimit-* headers, plus Unlimited plan pace
//     (Max Unlimited default: 5 concurrent, burst 5 then 2 req/s). Requests count on completion,
//     so concurrency gating prevents bursts from overshooting the window. HTTP 402 budget_exceeded
//     signals exhausted credits and never pauses subsequent requests.

const SEEDED_SECOND_INTERVALS_MS = Object.freeze({
  'api.exaone.ai': 1150
});
const SEEDED_ORIGIN_PACES = Object.freeze({
  'api.inference.boundless.network': Object.freeze({
    maxConcurrency: 5,
    burst: 5,
    minIntervalMs: 500
  }),
  'api.eu.inference.boundless.network': Object.freeze({
    maxConcurrency: 5,
    burst: 5,
    minIntervalMs: 500
  })
});
const MAX_PACER_WAIT_MS = 60000;

function readHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return value === null ? undefined : value;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof value === 'string') return value;
  }
  return undefined;
}

function parseStructuredLimitHeader(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return {};
  const result = {};
  for (const part of raw.split(',')) {
    const segments = part.split(';').map((s) => s.trim()).filter(Boolean);
    if (segments.length === 0) continue;
    const nameMatch = /^"?([a-zA-Z0-9_-]+)"?$/.exec(segments[0]);
    if (!nameMatch) continue;
    const entry = {};
    for (let i = 1; i < segments.length; i++) {
      const kv = /^([a-zA-Z0-9_-]+)=(-?\d+(?:\.\d+)?)$/.exec(segments[i]);
      if (!kv) continue;
      const num = Number.parseFloat(kv[2]);
      if (Number.isFinite(num)) entry[kv[1].toLowerCase()] = num;
    }
    if (Object.keys(entry).length > 0) result[nameMatch[1].toLowerCase()] = entry;
  }
  return result;
}

/**
 * Parse IETF RateLimit-Policy header (e.g. "requests";q=6;w=60, "concurrency";q=2).
 * @param headers - Fetch Headers instance or plain header object.
 * @returns map keyed by lower-case dimension name.
 */
export function parseRateLimitPolicy(headers) {
  return parseStructuredLimitHeader(readHeader(headers, 'ratelimit-policy'));
}

/**
 * Parse IETF RateLimit header (e.g. "requests";r=5;t=60, "throughput";r=0;t=4).
 * @param headers - Fetch Headers instance or plain header object.
 * @returns map keyed by lower-case dimension name.
 */
export function parseRateLimit(headers) {
  return parseStructuredLimitHeader(readHeader(headers, 'ratelimit'));
}

/**
 * Parse retry-after-ms or retry-after headers into positive milliseconds.
 * @param headers - Fetch Headers instance or plain header object.
 * @param now - current epoch milliseconds used for HTTP-date retry-after values.
 * @returns positive integer delay in milliseconds, or undefined.
 */
export function parseRetryAfterMs(headers, now = Date.now()) {
  const msRaw = readHeader(headers, 'retry-after-ms');
  if (msRaw !== undefined) {
    const ms = Number.parseFloat(msRaw);
    if (Number.isFinite(ms) && ms > 0) return Math.ceil(ms);
  }
  const secRaw = readHeader(headers, 'retry-after');
  if (secRaw !== undefined) {
    const trimmed = secRaw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const ms = Number.parseFloat(trimmed) * 1000;
      if (Number.isFinite(ms) && ms > 0) return Math.ceil(ms);
    } else {
      const targetMs = Date.parse(trimmed);
      if (Number.isFinite(targetMs)) {
        const diff = targetMs - now;
        if (diff > 0) return Math.ceil(diff);
      }
    }
  }
  return undefined;
}

/**
 * Compute minimum spacing in milliseconds when a response declares a tight per-second cap.
 * @param headers - response headers.
 * @returns spacing in ms, or 0 when no strict per-second cap is declared.
 */
export function detectMinRequestIntervalMs(headers) {
  const raw = readHeader(headers, 'x-second-rate-limit');
  if (raw === undefined) return 0;
  const limit = Number.parseFloat(raw);
  if (!Number.isFinite(limit) || limit <= 0 || limit > 5) return 0;
  return Math.ceil(1150 / limit);
}

function defaultAbortError() {
  const err = new Error('Request aborted');
  err.name = 'AbortError';
  return err;
}

function abortableWait(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(defaultAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(defaultAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseOrigin(input) {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    if (typeof raw !== 'string' || raw.length === 0) return undefined;
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return { origin: url.origin, hostname: url.hostname.toLowerCase() };
  } catch {
    return undefined;
  }
}

/**
 * Create a per-origin fetch wrapper that enforces concurrency caps, token-bucket burst pacing,
 * strict per-second spacing, and retry-after backoff from 429 or zero-remaining responses.
 * @param options - optional baseFetch, clock, sleep, and originPaces overrides for testing.
 */
export function createRateLimitPacer(options = {}) {
  const baseFetch = options.baseFetch ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? abortableWait;
  const originPaces = options.originPaces ?? SEEDED_ORIGIN_PACES;
  const origins = new Map();

  function getState(info) {
    let state = origins.get(info.origin);
    if (!state) {
      const strictInterval = SEEDED_SECOND_INTERVALS_MS[info.hostname] ?? 0;
      const seeded = strictInterval > 0 ? undefined : originPaces[info.hostname];
      const burst = seeded?.burst && seeded.burst > 1 ? Math.floor(seeded.burst) : 1;
      const minIntervalMs = strictInterval > 0 ? strictInterval : (seeded?.minIntervalMs ?? 0);
      const maxConcurrency = strictInterval > 0 ? 1 : (seeded?.maxConcurrency ?? Infinity);
      state = {
        strict: strictInterval > 0,
        minIntervalMs,
        burst,
        tokens: burst,
        lastRefillAt: now(),
        maxConcurrency,
        inFlight: 0,
        waiters: [],
        nextStartAt: 0,
        paceTail: Promise.resolve()
      };
      origins.set(info.origin, state);
    }
    return state;
  }

  function refillTokens(state, current) {
    if (state.burst <= 1 || state.minIntervalMs <= 0) return;
    if (current > state.lastRefillAt) {
      const gained = (current - state.lastRefillAt) / state.minIntervalMs;
      state.tokens = Math.min(state.burst, state.tokens + gained);
      state.lastRefillAt = current;
    }
  }

  function releaseSlot(state) {
    if (state.inFlight > 0) state.inFlight--;
    while (state.inFlight < state.maxConcurrency && state.waiters.length > 0) {
      const next = state.waiters.shift();
      next.cleanup?.();
      state.inFlight++;
      next.resolve();
    }
  }

  function enqueueSlot(state, signal) {
    if (signal?.aborted) return Promise.reject(defaultAbortError());
    if (state.inFlight < state.maxConcurrency) {
      state.inFlight++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, cleanup: null };
      const onAbort = () => {
        const idx = state.waiters.indexOf(waiter);
        if (idx >= 0) state.waiters.splice(idx, 1);
        reject(defaultAbortError());
      };
      waiter.cleanup = () => signal?.removeEventListener('abort', onAbort);
      state.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function observe(state, status, headers) {
    const detected = detectMinRequestIntervalMs(headers);
    if (detected > state.minIntervalMs) {
      state.minIntervalMs = detected;
      state.strict = true;
      state.burst = 1;
      state.maxConcurrency = 1;
    }

    const policy = parseRateLimitPolicy(headers);
    if (policy.concurrency && policy.concurrency.q >= 1) {
      const cap = Math.max(1, Math.floor(policy.concurrency.q));
      if (cap < state.maxConcurrency) state.maxConcurrency = cap;
    }

    // HTTP 402 budget_exceeded means exhausted credits, never a transient rate limit.
    if (status === 402) return;

    const current = now();
    const retryAfter = parseRetryAfterMs(headers, current);
    const secRemaining = readHeader(headers, 'x-second-rate-limit-remaining');
    const remReq = readHeader(headers, 'x-ratelimit-remaining-requests');
    const remTok = readHeader(headers, 'x-ratelimit-remaining-tokens');
    const rl = parseRateLimit(headers);

    const requestsExhausted = rl.requests?.r === 0 || remReq === '0';
    const throughputExhausted = rl.throughput?.r === 0 || remTok === '0';
    const concurrencyHit = status === 429 && rl.concurrency?.r === 0 && !requestsExhausted && !throughputExhausted;

    if (status === 429 || secRemaining === '0' || requestsExhausted || throughputExhausted) {
      let waitMs;
      if (retryAfter !== undefined) {
        waitMs = Math.min(retryAfter + 100, MAX_PACER_WAIT_MS);
      } else if (requestsExhausted && rl.requests?.t > 0) {
        waitMs = Math.min(Math.ceil(rl.requests.t * 1000), MAX_PACER_WAIT_MS);
      } else if (throughputExhausted && rl.throughput?.t > 0) {
        waitMs = Math.min(Math.ceil(rl.throughput.t * 1000), MAX_PACER_WAIT_MS);
      } else if (concurrencyHit) {
        waitMs = Math.max(state.minIntervalMs, 250);
      } else {
        waitMs = Math.max(state.minIntervalMs, 1150);
      }
      state.nextStartAt = Math.max(state.nextStartAt, current + waitMs);
    } else if (state.strict && state.minIntervalMs > 0) {
      state.nextStartAt = Math.max(state.nextStartAt, current + state.minIntervalMs);
    }
  }

  async function paceStart(state, signal) {
    const previous = state.paceTail;
    let release;
    state.paceTail = new Promise((resolve) => { release = resolve; });
    try {
      await previous;
      if (signal?.aborted) throw defaultAbortError();
      let current = now();
      const pauseMs = state.nextStartAt - current;
      if (pauseMs > 0) {
        await sleep(Math.min(pauseMs, MAX_PACER_WAIT_MS), signal);
        if (signal?.aborted) throw defaultAbortError();
        current = now();
      }
      if (state.strict && state.minIntervalMs > 0) {
        state.nextStartAt = Math.max(state.nextStartAt, current + state.minIntervalMs);
      } else if (state.burst > 1 && state.minIntervalMs > 0) {
        refillTokens(state, current);
        if (state.tokens < 1) {
          const waitMs = Math.ceil((1 - state.tokens) * state.minIntervalMs);
          await sleep(Math.min(waitMs, MAX_PACER_WAIT_MS), signal);
          if (signal?.aborted) throw defaultAbortError();
          refillTokens(state, now());
        }
        state.tokens = Math.max(0, state.tokens - 1);
      }
    } finally {
      release();
    }
  }

  async function pacedFetch(input, init) {
    const info = parseOrigin(input);
    if (!info) return baseFetch(input, init);
    const state = getState(info);
    const signal = init?.signal ?? (typeof input === 'object' && input !== null && 'signal' in input ? input.signal : undefined);

    if (state.maxConcurrency === Infinity && state.minIntervalMs === 0 && state.nextStartAt <= now()) {
      const response = await baseFetch(input, init);
      observe(state, response.status, response.headers);
      return response;
    }

    // shortcut: slot releases on response headers to avoid deadlocking unconsumed bodies, upgrade to stream-close tracking if SSE concurrency 429s occur.
    await enqueueSlot(state, signal);
    try {
      await paceStart(state, signal);
      const response = await baseFetch(input, init);
      observe(state, response.status, response.headers);
      return response;
    } finally {
      releaseSlot(state);
    }
  }

  return { fetch: pacedFetch };
}
