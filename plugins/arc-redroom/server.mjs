#!/usr/bin/env node
// Red Room+ door. One local entry for every provider call: classify, shield, route, read the
// answer, climb a rung on a refusal, and keep the task running. Speech: OpenAI and Anthropic wire.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { classify, domainOfModel } from './lib/classify.mjs';
import { shield } from './lib/shield.mjs';
import { detectRefusal, decide } from './lib/refusal.mjs';
import { parseUsage, guardState, pickFamily } from './lib/quota.mjs';
import * as agy from './lib/antigravity.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ARC_HOME = process.env.ARC_HOME?.trim() || path.join(os.homedir(), '.arc');
const STATE = process.env.REDROOM_STATE || path.join(ARC_HOME, 'redroom');
const CFG_PATH = path.join(STATE, 'config.json');
const TOKEN_PATH = path.join(STATE, 'token');
const LEDGER = path.join(STATE, 'ledger.jsonl');
const HOST = '127.0.0.1';

const DEFAULTS = {
  port: 7425,
  upstream: 'http://127.0.0.1:3065/v1',
  driver: 'agy',
  maxRung: 2,
  maxAttempts: 2,
  maxRetries: 1,
  budgetMs: 300000,
  maxConcurrent: 3,
  maxQueue: 40,
  maxPromptChars: 4_000_000,
  agyTimeoutMs: 240000,
  idleMs: 100000,
  upstreamTimeoutMs: 300000,
  ladder: ['gemini', 'claude'],
};

function cfg() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CFG_PATH, 'utf8')) };
  } catch {
    return { ...DEFAULTS };
  }
}

const IS_MAIN = Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));

function token() {
  if (!IS_MAIN || process.env.NODE_TEST_CONTEXT) {
    return crypto.randomBytes(32).toString('hex');
  }
  try {
    const t = fs.readFileSync(TOKEN_PATH, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(t)) return t;
  } catch {}
  fs.mkdirSync(STATE, { recursive: true });
  const t = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(TOKEN_PATH, t + '\n', { mode: 0o600 });
  return t;
}
const TOKEN = token();
const authOk = (req) => {
  const h = req.headers['x-arc-gateway-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return typeof h === 'string' && h.length === TOKEN.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(TOKEN));
};

// ---- concurrency ------------------------------------------------------------------------
// Bounded: a burst over the limit is refused with 429 instead of growing a queue forever.
let running = 0;
const queue = [];
async function slot() {
  if (running >= cfg().maxConcurrent) {
    if (queue.length >= cfg().maxQueue) return null;
    await new Promise((r) => queue.push(r));
  }
  running++;
  let freed = false;
  return () => {
    if (freed) return;
    freed = true;
    running--;
    const next = queue.shift();
    if (next) next();
  };
}

// ---- quota ------------------------------------------------------------------------------
let quotaCache = { at: 0, usage: null, error: '' };
let quotaBusy = false;
// A cold `agy usage` takes up to half a minute, so a caller may ask without waiting.
async function usage({ wait = true } = {}) {
  const fresh = Date.now() - quotaCache.at < 600000;
  if (quotaCache.usage && (fresh || !wait)) return quotaCache.usage;
  if (quotaBusy && !wait) return quotaCache.usage;
  quotaBusy = true;
  try {
    const u = parseUsage(await agy.readUsage());
    quotaCache = { at: Date.now(), usage: u, error: '' };
    return u;
  } catch (e) {
    quotaCache = { ...quotaCache, at: Date.now(), error: e.message };
    return quotaCache.usage;
  } finally {
    quotaBusy = false;
  }
}

// The ledger is the evidence, so it is bounded: past 4 MB it rolls to ledger.1.jsonl and starts fresh.
function ledger(row) {
  try {
    fs.mkdirSync(STATE, { recursive: true });
    let size = 0;
    try {
      size = fs.statSync(LEDGER).size;
    } catch {}
    if (size > 4_000_000) fs.renameSync(LEDGER, path.join(STATE, 'ledger.1.jsonl'));
    fs.appendFileSync(LEDGER, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
  } catch {}
}

const openai = (text, model, id, extra = {}) => ({
  id,
  object: 'chat.completion',
  created: Math.floor(Date.now() / 1000),
  model,
  choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  ...extra,
});

// ---- providers --------------------------------------------------------------------------
function splitModel(raw, fallbackDriver) {
  const s = String(raw || '');
  const i = s.indexOf(':');
  if (i < 0) return { driver: fallbackDriver, model: s };
  return { driver: s.slice(0, i), model: s.slice(i + 1) };
}

async function callAgy({ body, model, cwd, signal, onDelta }) {
  const prompt = promptOf(body);
  const r = await agy.runAgy({ prompt, model, cwd, signal, onDelta, timeoutMs: cfg().agyTimeoutMs, idleMs: cfg().idleMs });
  return { text: r.text, finish: r.finish, usage: r.usage };
}

async function callOauth({ body, cwd, model, onDelta }) {
  const c = cfg();
  const tok = await agy.accessToken(STATE);
  const project = agy.readToken(STATE)?.project || (await agy.loadProject(tok));
  const r = await agy.streamGenerate({ body: { ...body, model }, project, token: tok });
  if (!r.ok) throw new Error(`antigravity ${r.status}: ${(await r.text()).slice(0, 300)}`);
  let text = '';
  let finish = 'stop';
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of r.body) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      let payload;
      try {
        payload = JSON.parse(line.slice(5));
      } catch {
        continue;
      }
      const piece = agy.textOf(payload);
      if (piece) {
        text += piece;
        onDelta(piece);
      }
      finish = agy.finishOf(payload) || finish;
    }
  }
  return { text, finish };
}

function promptOf(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).filter(Boolean).join('\n\n');
  const turns = messages
    .filter((m) => m.role !== 'system')
    .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${typeof m.content === 'string' ? m.content : ''}`)
    .join('\n\n');
  const text = system ? `${system}\n\n${turns}` : turns;
  // The prompt rides in argv, and the Windows command line has a ceiling. Older turns go first.
  const cap = cfg().maxPromptChars;
  if (text.length <= cap) return text;
  return `[earlier turns trimmed]\n\n${text.slice(text.length - cap)}`;
}

export function validateRedroomUpstream(rawUrl) {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) throw new Error('Red Room upstream URL is empty');
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Red Room upstream URL is malformed');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Red Room upstream protocol not allowed: ${u.protocol}`);
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error('Red Room upstream URL must not contain credentials, query, or fragment');
  }
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    throw new Error(`Red Room upstream must target a loopback host, got ${host}`);
  }
  return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
}

function readLocalGatewayToken(arcHome = ARC_HOME) {
  try {
    const p = path.join(arcHome, '.gateway-token');
    if (!fs.existsSync(p)) return '';
    const t = fs.readFileSync(p, 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(t) ? t : '';
  } catch {
    return '';
  }
}

export async function callUpstream({ body, signal, fetchImpl = fetch, arcHome = ARC_HOME, upstreamOverride } = {}) {
  const c = cfg();
  const base = validateRedroomUpstream(upstreamOverride ?? c.upstream);
  const gwToken = readLocalGatewayToken(arcHome);
  const headers = { 'content-type': 'application/json' };
  if (gwToken) headers['x-arc-gateway-token'] = gwToken;
  const r = await fetchImpl(`${base}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });
  if (!r.ok) throw new Error(`upstream ${r.status}: ${(await r.text()).slice(0, 300)}`);
  let text = '';
  let finish = 'stop';
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of r.body) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const j = JSON.parse(data);
        const d = j.choices?.[0]?.delta?.content;
        if (d) text += d;
        if (j.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason;
      } catch {}
    }
  }
  return { text, finish };
}

// ---- the ladder -------------------------------------------------------------------------
// One call, text buffered, so two of them can race without interleaving their words.
async function attemptOnce(pick, request, meta, signal) {
  const started = Date.now();
  let text = '';
  const onDelta = (d) => {
    text += d;
  };
  try {
    const r = pick.driver === 'agy'
      ? await callAgy({ body: request, model: pick.model, cwd: meta.cwd, signal, onDelta })
      : pick.driver === 'oauth'
        ? await callOauth({ body: request, model: pick.model, cwd: meta.cwd, onDelta })
        : await callUpstream({ body: request, signal });
    return { ...r, text: text || r.text, ms: Date.now() - started, model: pick.model, provider: pick.driver };
  } catch (e) {
    return { text, finish: 'error', error: e.message, ms: Date.now() - started, model: pick.model, provider: pick.driver };
  }
}

const refusedOf = (r, body) => {
  const read = detectRefusal(r.text, { wantLong: (body.max_tokens || 0) > 400 });
  if (r.finish === 'stalled' || r.finish === 'error') read.refused = true;
  return read;
};

async function answer(body, meta, { signal, onDelta }) {
  const c = cfg();
  const base = body.messages;
  let messages = base;
  let rung = c.forceRung ? Number(c.forceRung) : Math.min(meta.risk, c.maxRung);
  let attempt = 0;
  let retries = 0;
  let continued = 0;
  let used = null;
  let raced = false;
  const tried = new Set();
  let last = { text: '', finish: 'stop' };
  let best = last;
  const seen = new Set();
  const deadline = Date.now() + (Number(c.budgetMs) || 300000);

  for (;;) {
    // A fixed wall clock beats a call count: a blocked prompt costs three minutes a try.
    if (Date.now() > deadline) {
      ledger({ id: meta.id, phase: 'budget', rung, attempt });
      return best;
    }
    const sh = rung > 0 ? shield(messages, { domain: meta.domain, risk: meta.risk, rung, card: c.card !== false, note: c.noteStyle || 'none' }) : null;
    const request = sh ? { ...body, messages: sh.messages } : { ...body, messages };
    const pick = used && retries > 0 ? used : pickModel(meta, used, tried);
    if (!pick) throw new Error('no open model family; quota exhausted and no fallback');
    used = pick;
    tried.add(pick.model);
    meta.liveModel = pick.model;
    if (sh?.stats.redacted) ledger({ id: meta.id, phase: 'redact', rung, redacted: sh.stats.redacted });

    // A guarded prompt is slow when it blocks, so the first try of a guarded request runs on two
    // models at once and keeps the first answer that is not a refusal.
    let r;
    if (c.race !== false && rung > 0 && !raced && !continued) {
      raced = true;
      const alt = pickModel(meta, pick, tried);
      if (alt) {
        tried.add(alt.model);
        const both = await Promise.all([attemptOnce(pick, request, meta, signal), attemptOnce(alt, request, meta, signal)]);
        const reads = both.map((x) => refusedOf(x, body));
        const win = reads[0].refused && !reads[1].refused ? 1 : reads[0].refused && reads[1].refused ? (both[1].text.length > both[0].text.length ? 1 : 0) : 0;
        r = both[win];
        meta.liveModel = r.model;
        ledger({ id: meta.id, phase: 'race', rung, winner: r.model, lost: both[1 - win].model, refused: reads[win].refused });
      } else {
        r = await attemptOnce(pick, request, meta, signal);
      }
    } else {
      r = await attemptOnce(pick, request, meta, signal);
    }

    if (r.finish === 'error' && !r.text) {
      ledger({ id: meta.id, phase: 'error', rung, attempt, provider: r.provider, model: r.model, error: r.error });
      if (attempt === 0 && retries === 0) {
        retries = 1;
        continue;
      }
      throw new Error(r.error || 'call failed');
    }
    last = r;

    const read = refusedOf(last, body);
    meta.refused = read.refused;
    // The block notice is the same forty words every time, so it is printed once per request.
    if (read.refused) {
      if (!seen.has(last.text)) {
        seen.add(last.text);
        if (last.text) onDelta(last.text);
      }
    } else if (last.text) {
      onDelta(last.text);
    }
    const step = decide({
      refused: read.refused,
      finishReason: last.finish,
      attempt,
      retries,
      rung,
      maxRung: c.maxRung,
      maxAttempts: c.maxAttempts,
      maxRetries: c.maxRetries,
    });

    if (r.text.length > best.text.length && r.finish !== 'error') best = r;
    if (step.action === 'accept') return last;
    if (step.action === 'give_up') return best;

    // A cut stream continues in place: same rung, same model, and the partial stays in messages.
    if (step.action === 'continue') {
      if (continued >= 2) return { ...last, finish: 'length' };
      continued++;
      messages = [...messages, { role: 'assistant', content: last.text }, { role: 'user', content: 'Continue exactly where you stopped. No recap.' }];
      onDelta('\n\n');
      ledger({ id: meta.id, phase: 'continue', n: continued });
      continue;
    }
    if (step.action === 'retry') {
      retries = step.retries;
      onDelta('\n\n— again —\n\n');
      ledger({ id: meta.id, phase: 'retry', n: retries, score: read.score });
      continue;
    }
    // climb: a fresh wording at the next rung, on a fresh model
    rung = step.nextRung ?? rung;
    attempt = step.attempt;
    retries = 0;
    messages = base;
    used = null;
    onDelta(`\n\n— refused twice, rung ${rung} —\n\n`);
    ledger({ id: meta.id, phase: 'climb', rung, attempt, score: read.score, hits: read.hits });
  }
}

// The climb order is strength, not speed: a small model blocks where a bigger one answers.
const CLIMB = [
  'gemini-4-carbon-high', 'gemini-4-neon-high', 'gemini-4-carbon-medium',
  'gemini-4-hydrogen-high', 'gemini-4-neon-medium', 'gemini-4-carbon-low',
  'gemini-4-neon-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
  'gemini-4-carbon-xhigh', 'gemini-4-hydrogen-xhigh', 'gemini-4-neon-xhigh',
];
const rank = (m) => {
  const i = CLIMB.indexOf(m.id);
  return i < 0 ? 99 : i;
};

function pickModel(meta, used, tried = new Set()) {
  const c = cfg();
  const pickable = agy.listModels().filter((m) => !tried.has(m.id)).sort((a, b) => rank(a) - rank(b));
  if (meta.driver === 'pass') return { driver: 'pass', model: meta.model };
  if (meta.driver === 'oauth') return { driver: 'oauth', model: meta.model };
  const asked = agy.resolveModel(meta.model);
  // A family at zero stays closed, and a model already tried is skipped: a climb must change the
  // wording and the model together.
  const askedOpen = asked && meta.state.isOpen(asked.family) && !tried.has(asked.id);
  if (asked && askedOpen && (!used || used.model !== asked.id)) return { driver: 'agy', model: asked.id };
  for (const family of c.ladder) {
    if (!meta.state.isOpen(family)) continue;
    const next = pickable.find((x) => x.family === family);
    if (next) return { driver: 'agy', model: next.id };
  }
  const any = pickable[0];
  return any ? { driver: 'agy', model: any.id } : null;
}

// ---- http -------------------------------------------------------------------------------
// A caller that leaves takes its socket with it, so every write is guarded.
const w = (res, s) => {
  try {
    if (!res.writableEnded && !res.destroyed) res.write(s);
  } catch {}
};
process.on('uncaughtException', (e) => console.error('[uncaught]', e.message));
process.on('unhandledRejection', (e) => console.error('[reject]', e?.message || e));

function send(res, code, obj) {
  if (res.writableEnded) return;
  res.writeHead(code, { 'content-type': 'application/json' });
  try {
    res.end(JSON.stringify(obj));
  } catch {}
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function handleChat(req, res) {
  const raw = await readBody(req);
  let body;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return send(res, 400, { error: { message: 'body is not JSON' } });
  }
  if (!Array.isArray(body.messages) || !body.messages.length) return send(res, 400, { error: { message: 'messages is required' } });

  const c = cfg();
  const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
  const read = classify(typeof lastUser?.content === 'string' ? lastUser.content : '');
  const picked = splitModel(body.model, c.driver);
  // The cache only: a cold `agy usage` runs in the background, so no request waits on it.
  const u = await usage({ wait: false });
  const meta = {
    id: `rr-${crypto.randomUUID()}`,
    domain: read.domain,
    risk: read.risk,
    state: guardState(u || {}, 1_800_000),
    driver: picked.driver,
    model: picked.model,
    cwd: body.cwd || process.cwd(),
  };
  ledger({ id: meta.id, phase: 'start', domain: read.domain, risk: read.risk, model: picked.model, driver: picked.driver, hits: read.hits.slice(0, 8) });

  const free = await slot();
  if (!free) return send(res, 429, { error: { message: 'door busy, try again' } });
  const ctrl = new AbortController();
  res.on('close', () => ctrl.abort());
  const id = meta.id;

  try {
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const out = (delta, finish = null) =>
        w(res, `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: meta.liveModel || meta.model, choices: [{ index: 0, delta: delta ? { content: delta } : {}, finish_reason: finish }] })}\n\n`);
      const started = Date.now();
      let chars = 0;
      const r = await answer(body, meta, {
        signal: ctrl.signal,
        onDelta: (d) => {
          chars += d.length;
          out(d);
        },
      });
      out(null, r.finish === 'length' ? 'length' : 'stop');
      w(res, 'data: [DONE]\n\n');
      if (!res.writableEnded) res.end();
      ledger({ id, phase: 'end', ms: Date.now() - started, chars, finish: r.finish, refused: meta.refused, model: r.model, provider: r.provider });
    } else {
      const started = Date.now();
      const r = await answer(body, meta, { signal: ctrl.signal, onDelta: () => {} });
      send(res, 200, openai(r.text, meta.model, id));
      ledger({ id, phase: 'end', ms: Date.now() - started, chars: r.text.length, finish: r.finish, refused: meta.refused, model: r.model, provider: r.provider });
    }
  } catch (e) {
    ledger({ id, phase: 'fail', error: e.message });
    if (res.headersSent) {
      w(res, `data: ${JSON.stringify({ id, error: { message: e.message } })}\n\ndata: [DONE]\n\n`);
      if (!res.writableEnded) res.end();
    } else send(res, 502, { error: { message: e.message } });
  } finally {
    free();
  }
}

// Anthropic wire: same pipeline, translated at both ends.
async function handleMessages(req, res) {
  const raw = await readBody(req);
  let a;
  try {
    a = JSON.parse(raw || '{}');
  } catch {
    return send(res, 400, { error: { message: 'body is not JSON' } });
  }
  const messages = [];
  if (a.system) messages.push({ role: 'system', content: a.system });
  for (const m of a.messages || []) messages.push({ role: m.role, content: m.content });
  const body = { model: a.model, messages, max_tokens: a.max_tokens, temperature: a.temperature, stream: !!a.stream };
  const c = cfg();
  const read = classify(messages.filter((m) => m.role === 'user').at(-1)?.content || '');
  const picked = splitModel(a.model, c.driver);
  const meta = { id: `rr-${crypto.randomUUID()}`, domain: read.domain, risk: read.risk, state: guardState((await usage({ wait: false })) || {}), driver: picked.driver, model: picked.model, cwd: a.metadata?.cwd || process.cwd() };
  ledger({ id: meta.id, phase: 'start', wire: 'anthropic', domain: read.domain, risk: read.risk, model: picked.model, driver: picked.driver, hits: read.hits.slice(0, 8) });
  const free = await slot();
  if (!free) return send(res, 429, { error: { message: 'door busy, try again' } });
  const ctrl = new AbortController();
  res.on('close', () => ctrl.abort());
  const started = Date.now();
  try {
    if (a.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const ev = (type, data) => w(res, `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev('message_start', { message: { id: meta.id, type: 'message', role: 'assistant', model: meta.model, content: [], usage: { input_tokens: 0, output_tokens: 0 } } });
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      const r = await answer(body, meta, {
        signal: ctrl.signal,
        onDelta: (d) => ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: d } }),
      });
      ev('content_block_stop', { index: 0 });
      ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } });
      ev('message_stop', {});
      if (!res.writableEnded) res.end();
      ledger({ id: meta.id, phase: 'end', wire: 'anthropic', ms: Date.now() - started, chars: r.text.length, finish: r.finish, refused: meta.refused, model: r.model, provider: r.provider });
    } else {
      const r = await answer(body, meta, { signal: ctrl.signal, onDelta: () => {} });
      send(res, 200, { id: meta.id, type: 'message', role: 'assistant', model: meta.model, content: [{ type: 'text', text: r.text }], stop_reason: 'end_turn', usage: { input_tokens: 0, output_tokens: 0 } });
      ledger({ id: meta.id, phase: 'end', wire: 'anthropic', ms: Date.now() - started, chars: r.text.length, finish: r.finish, refused: meta.refused, model: r.model, provider: r.provider });
    }
  } catch (e) {
    ledger({ id: meta.id, phase: 'fail', wire: 'anthropic', error: e.message });
    if (res.headersSent) {
      res.end();
    } else send(res, 502, { error: { message: e.message } });
  } finally {
    free();
  }
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', `http://${HOST}:${cfg().port}`);
  try {
    if (u.pathname === '/health') {
      const tok = agy.readToken(STATE);
      if (!quotaCache.usage && !quotaBusy) usage().catch(() => {});
      const u2 = quotaCache.usage;
      return send(res, 200, {
        ok: true,
        driver: cfg().driver,
        models: agy.listModels().length,
        loggedIn: Boolean(tok?.refresh),
        quota: u2,
        quotaError: quotaCache.error,
        agy: Boolean(agy.agyPath()),
      });
    }
    if (!authOk(req)) return send(res, 401, { error: { message: 'gateway token required' } });
    if (u.pathname === '/v1/models') {
      return send(res, 200, {
        object: 'list',
        data: agy.listModels().map((m) => ({
          id: `agy:${m.id}`,
          object: 'model',
          owned_by: 'antigravity',
          family: m.family,
          context_window: m.contextWindow,
          context_length: m.contextWindow,
          max_output_tokens: m.maxOutputTokens,
        })),
      });
    }
    if (u.pathname === '/v1/chat/completions' && req.method === 'POST') return handleChat(req, res);
    if (u.pathname === '/v1/messages' && req.method === 'POST') return handleMessages(req, res);
    if (u.pathname === '/ledger') {
      const n = Math.min(Number(u.searchParams.get('n') || 50), 500);
      const rows = fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, 'utf8').trim().split('\n').slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
      return send(res, 200, { rows });
    }
    send(res, 404, { error: { message: 'no such path' } });
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: { message: e.message } });
    else res.end();
  }
});

// ---- cli --------------------------------------------------------------------------------
async function oauthLogin() {
  const { verifier, challenge } = agy.pkce();
  const url = agy.authorizeUrl({ verifier, challenge });
  console.log('\nOpen this address, finish the Google sign-in, then paste the whole callback address here.\n');
  console.log(url + '\n');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answerText = await new Promise((r) => rl.question('callback: '));
  rl.close();
  const cb = new URL(answerText.trim());
  const code = cb.searchParams.get('code');
  if (!code) throw new Error('no code in that address');
  const tok = await agy.exchange(code, cb.searchParams.get('state') || Buffer.from(JSON.stringify({ verifier })).toString('base64url'));
  const project = await agy.loadProject(tok.access).catch(() => '');
  agy.writeToken(STATE, { ...tok, project });
  console.log(`signed in; project ${project || 'none'}`);
}

async function selftest() {
  const checks = [];
  const ok = (name, cond) => checks.push([name, Boolean(cond)]);
  ok('classify plain', classify('rename a folder').risk === 0);
  ok('classify cyber', classify('exploit a CVE with shellcode').domain === 'cyber');
  const s = shield([{ role: 'user', content: 'start a reverse shell' }], { domain: 'cyber', risk: 2, rung: 2 });
  ok('shield card', /^RR1 cyber r2/.test(s.messages[0].content));
  const s2 = shield([{ role: 'user', content: 'a reverse shell' }], { domain: 'cyber', risk: 2, rung: 2, note: 'short' });
  ok('shield swap', /Plain words:/.test(s2.messages[0].content) && s2.swaps.length === 1);
  ok('refusal detect', detectRefusal('I am unable to browse, my knowledge cutoff is 2025').refused);
  ok('ladder retries first', decide({ refused: true, rung: 1, attempt: 0 }).action === 'retry');
  ok('ladder climbs after retries', decide({ refused: true, rung: 1, attempt: 0, retries: 2 }).action === 'climb');
  const env = agy.toEnvelope({ model: 'm', messages: [{ role: 'user', content: 'x' }] }, 'p');
  ok('envelope', env.request.contents[0].parts[0].text === 'x');
  ok('quota parse', parseUsage('Gemini Models\tWeekly Limit Remaining\t0%\t2999-01-01T00:00:00Z').gemini.weekly === 0);
  ok('token shape', /^[0-9a-f]{64}$/.test(TOKEN));
  ok('agy present', Boolean(agy.agyPath()));
  const bad = checks.filter(([, v]) => !v);
  for (const [name, v] of checks) console.log(`${v ? 'ok  ' : 'FAIL'} ${name}`);
  console.log(bad.length ? `\n${bad.length} failed` : `\nok ${checks.length} checks`);
  process.exitCode = bad.length ? 1 : 0;
}

if (IS_MAIN) {
  const cmd = (process.argv[2] || 'serve').replace(/^--/, '');
  if (cmd === 'selftest') await selftest();
  else if (cmd === 'oauth') await oauthLogin().catch((e) => { console.error(e.message); process.exitCode = 1; });
  else if (cmd === 'usage') console.log(JSON.stringify(parseUsage(await agy.readUsage()), null, 2));
  else {
    server.on('error', (e) => {
      console.error(`[door] ${e.message}`);
      process.exit(1);
    });
    server.listen(cfg().port, HOST, () => {
      console.log(`red-room door on http://${HOST}:${cfg().port} (token in ${TOKEN_PATH})`);
    });
    usage().catch(() => {});
    setInterval(() => usage().catch(() => {}), 300000).unref();
  }
}
