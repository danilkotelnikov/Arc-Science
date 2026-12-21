// Per-origin HTTP rate-limit pacing and retry-after header helpers.
//   test/rate-limit-pacer.test.mjs proves this file, and tools/build.mjs splices it into the model adapter.
//
// Endpoints that enforce a 1 req/s burst limit (such as api.exaone.ai) reject back-to-back calls inside the same
// 1-second window, including a client-hint GET /models probe immediately followed by POST /chat/completions.
// This helper paces request starts per origin using x-second-rate-limit, retry-after-ms, and retry-after headers.

const SEEDED_SECOND_INTERVALS_MS = Object.freeze({
  'api.exaone.ai': 1150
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
 * Create a per-origin fetch wrapper that spaces request starts on strict per-second endpoints
 * and records retry-after windows from 429 or zero-remaining responses.
 * @param options - optional baseFetch, clock, and sleep overrides for deterministic testing.
 */
export function createRateLimitPacer(options = {}) {
  const baseFetch = options.baseFetch ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? abortableWait;
  const origins = new Map();

  function getState(info) {
    let state = origins.get(info.origin);
    if (!state) {
      state = {
        minIntervalMs: SEEDED_SECOND_INTERVALS_MS[info.hostname] ?? 0,
        nextStartAt: 0,
        tail: Promise.resolve()
      };
      origins.set(info.origin, state);
    }
    return state;
  }

  function observe(state, status, headers) {
    const detected = detectMinRequestIntervalMs(headers);
    if (detected > state.minIntervalMs) state.minIntervalMs = detected;
    const retryAfter = parseRetryAfterMs(headers, now());
    const secRemaining = readHeader(headers, 'x-second-rate-limit-remaining');
    if (status === 429 || secRemaining === '0') {
      const waitMs = retryAfter !== undefined
        ? Math.min(retryAfter + 100, MAX_PACER_WAIT_MS)
        : Math.max(state.minIntervalMs, 1150);
      state.nextStartAt = Math.max(state.nextStartAt, now() + waitMs);
    } else if (state.minIntervalMs > 0) {
      state.nextStartAt = Math.max(state.nextStartAt, now() + state.minIntervalMs);
    }
  }

  async function pacedFetch(input, init) {
    const info = parseOrigin(input);
    if (!info) return baseFetch(input, init);
    const state = getState(info);
    const signal = init?.signal ?? (typeof input === 'object' && input !== null && 'signal' in input ? input.signal : undefined);

    if (state.minIntervalMs === 0 && state.nextStartAt <= now()) {
      const response = await baseFetch(input, init);
      observe(state, response.status, response.headers);
      return response;
    }

    const previous = state.tail;
    let release;
    state.tail = new Promise((resolve) => { release = resolve; });
    try {
      await previous;
      if (signal?.aborted) throw defaultAbortError();
      const waitMs = state.nextStartAt - now();
      if (waitMs > 0) await sleep(Math.min(waitMs, MAX_PACER_WAIT_MS), signal);
      if (signal?.aborted) throw defaultAbortError();
      if (state.minIntervalMs > 0) state.nextStartAt = Math.max(state.nextStartAt, now() + state.minIntervalMs);
      const response = await baseFetch(input, init);
      observe(state, response.status, response.headers);
      return response;
    } finally {
      release();
    }
  }

  return { fetch: pacedFetch };
}
