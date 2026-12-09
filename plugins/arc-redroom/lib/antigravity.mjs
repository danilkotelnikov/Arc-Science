// Antigravity (Google Cloud Code Assist) driver. Two ways to reach the Ultra subscription quota
// over OAuth: the official CLI binary, and our own token. Both spend subscription quota, so no
// API token is billed. The CLI path is the default because Google sees its own client.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLIENT_ID = process.env.ARC_REDROOM_GOOGLE_CLIENT_ID || process.env.GOOGLE_OAUTH_CLIENT_ID || '';
const CLIENT_SECRET = process.env.ARC_REDROOM_GOOGLE_CLIENT_SECRET || process.env.GOOGLE_OAUTH_CLIENT_SECRET || '';
const SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
];
const REDIRECT = 'http://localhost:51121/oauth-callback';
const DAILY = 'https://daily-cloudcode-pa.googleapis.com';
const VERSION = '2.24.0';
const CHANGELIST = '1000335682';
const UA = `antigravity/hub/${VERSION} (aidev_client; os_type=windows; arch=x64; cl=${CHANGELIST})`;

export const HUB_UA = UA;
export const HUB_ENDPOINT = DAILY;

export function agyPath() {
  const p = process.env.ARGY_PATH || path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
  return fs.existsSync(p) ? p : null;
}

export const GEMINI_CONTEXT_1M = 1_048_576;
export const CLAUDE_CONTEXT_1M = 1_000_000;
export const GEMINI_MAX_OUTPUT = 65_536;
export const CLAUDE_MAX_OUTPUT = 128_000;
export const INLINE_PROMPT_LIMIT = 16_000;

const MODELS = [];
for (const tier of ['neon', 'carbon', 'hydrogen']) {
  for (const effort of ['low', 'medium', 'high', 'xhigh']) {
    if (tier === 'carbon' && effort === 'xhigh') continue;
    MODELS.push({
      id: `gemini-4-${tier}-${effort}`,
      family: 'gemini',
      contextWindow: GEMINI_CONTEXT_1M,
      maxOutputTokens: GEMINI_MAX_OUTPUT,
      display: `Gemini 4 ${tier[0].toUpperCase()}${tier.slice(1)} (${effort === 'xhigh' ? 'XHigh' : effort[0].toUpperCase() + effort.slice(1)})`,
    });
  }
}
for (const effort of ['low', 'medium', 'high']) {
  MODELS.push({
    id: `gemini-4-argon-${effort}`,
    family: 'gemini',
    contextWindow: GEMINI_CONTEXT_1M,
    maxOutputTokens: GEMINI_MAX_OUTPUT,
    display: `Gemini 4 Argon (${effort[0].toUpperCase() + effort.slice(1)})`,
  });
}
for (const [id, display] of [
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'],
  ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)'],
]) {
  MODELS.push({
    id,
    family: 'gemini',
    contextWindow: GEMINI_CONTEXT_1M,
    maxOutputTokens: GEMINI_MAX_OUTPUT,
    display,
  });
}
for (const model of ['opus', 'sonnet']) {
  for (const effort of ['low', 'medium', 'high']) {
    MODELS.push({
      id: `claude-${model}-5-5-${effort}`,
      family: 'claude',
      contextWindow: CLAUDE_CONTEXT_1M,
      maxOutputTokens: CLAUDE_MAX_OUTPUT,
      display: `Claude ${model[0].toUpperCase()}${model.slice(1)} 5.5 (${effort[0].toUpperCase() + effort.slice(1)})`,
    });
  }
}

export function listModels() {
  return MODELS.map((m) => ({ ...m }));
}

export function resolveModel(id) {
  const key = String(id || '').trim();
  return MODELS.find((m) => m.id === key) || MODELS.find((m) => m.display.toLowerCase() === key.toLowerCase()) || null;
}

export function textOf(payload) {
  const parts = payload?.response?.candidates?.[0]?.content?.parts || payload?.candidates?.[0]?.content?.parts || [];
  return parts.filter((p) => p && p.text && !p.thought).map((p) => p.text).join('');
}

const FINISH = { STOP: 'stop', MAX_TOKENS: 'length', SAFETY: 'stop', RECITATION: 'stop', OTHER: 'stop' };

export function finishOf(payload) {
  const reason = payload?.response?.candidates?.[0]?.finishReason || payload?.candidates?.[0]?.finishReason;
  if (!reason) return null;
  if (reason === 'STOP' && payload?.response?.candidates?.[0]?.content?.parts?.some((p) => p.functionCall)) return 'tool_calls';
  return FINISH[reason] || 'stop';
}

export function chunkOf(line, { id, model, created = Math.floor(Date.now() / 1000) }) {
  let payload;
  try {
    payload = JSON.parse(String(line).replace(/^data:\s*/, ''));
  } catch {
    return null;
  }
  const finish = finishOf(payload);
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: textOf(payload) ? { content: textOf(payload) } : {}, finish_reason: finish }],
  };
}

export function toEnvelope(body, project) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = messages.filter((m) => m.role === 'system').map((m) => String(m.content ?? '')).join('\n\n').trim();
  const contents = [];
  for (const m of messages) {
    if (!m || m.role === 'system') continue;
    const role = m.role === 'assistant' ? 'model' : 'user';
    const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content)
      ? m.content.filter((p) => p?.type === 'text').map((p) => p.text).join('')
      : '';
    if (!text.trim()) continue;
    const last = contents.at(-1);
    if (last && last.role === role) last.parts.push({ text });
    else contents.push({ role, parts: [{ text }] });
  }
  const generationConfig = {};
  if (Number.isFinite(body?.max_tokens)) generationConfig.maxOutputTokens = Math.floor(body.max_tokens);
  if (Number.isFinite(body?.temperature)) generationConfig.temperature = body.temperature;
  if (Number.isFinite(body?.top_p)) generationConfig.topP = body.top_p;
  if (Array.isArray(body?.stop) && body.stop.length) generationConfig.stopSequences = body.stop.slice(0, 5);
  const env = { model: body?.model, request: { contents } };
  if (system) env.request.systemInstruction = { parts: [{ text: system }] };
  if (Object.keys(generationConfig).length) env.request.generationConfig = generationConfig;
  env.project = project || '';
  env.userAgent = 'antigravity';
  env.requestType = 'agent';
  env.requestId = `agent-${crypto.randomUUID()}`;
  return env;
}

// ---- OAuth ------------------------------------------------------------------------------

export function tokenPath(stateDir) {
  return path.join(stateDir, 'antigravity-oauth.json');
}

export function readToken(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(tokenPath(stateDir), 'utf8'));
  } catch {
    return null;
  }
}

export function writeToken(stateDir, token) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(tokenPath(stateDir), JSON.stringify(token, null, 2), { mode: 0o600 });
  return token;
}

export function pkce() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function authorizeUrl({ verifier, challenge }) {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', CLIENT_ID);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', REDIRECT);
  url.searchParams.set('scope', SCOPES.join(' '));
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', Buffer.from(JSON.stringify({ verifier }), 'utf8').toString('base64url'));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  return url.toString();
}

function stateVerifier(state) {
  return JSON.parse(Buffer.from(String(state), 'base64url').toString('utf8')).verifier;
}

export async function exchange(code, state, fetchImpl = fetch) {
  const r = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8', 'user-agent': 'google-api-nodejs-client/9.15.1' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
      code_verifier: stateVerifier(state),
    }),
  });
  if (!r.ok) throw new Error(`token exchange refused: ${r.status} ${await r.text()}`);
  const j = await r.json();
  return { access: j.access_token, refresh: j.refresh_token, expires: Date.now() + (j.expires_in - 120) * 1000 };
}

export async function refreshToken(token, fetchImpl = fetch) {
  const r = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: token.refresh, grant_type: 'refresh_token' }),
  });
  if (!r.ok) throw new Error(`token refresh refused: ${r.status}`);
  const j = await r.json();
  return { ...token, access: j.access_token, expires: Date.now() + (j.expires_in - 120) * 1000 };
}

export async function accessToken(stateDir, fetchImpl = fetch) {
  const token = readToken(stateDir);
  if (!token?.refresh) throw new Error('no Antigravity login: run `node server.mjs oauth` once');
  if (token.access && Date.now() < token.expires) return token.access;
  const next = await refreshToken(token, fetchImpl);
  writeToken(stateDir, next);
  return next.access;
}

export async function loadProject(token, fetchImpl = fetch) {
  const r = await fetchImpl(`${DAILY}/v1internal:loadCodeAssist`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
  });
  if (!r.ok) throw new Error(`loadCodeAssist ${r.status}`);
  const j = await r.json();
  const project = typeof j.cloudaicompanionProject === 'string' ? j.cloudaicompanionProject : j.cloudaicompanionProject?.id;
  return project || '';
}

export async function streamGenerate({ body, project, token, fetchImpl = fetch }) {
  const env = toEnvelope(body, project);
  return fetchImpl(`${DAILY}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream', 'user-agent': UA },
    body: JSON.stringify(env),
  });
}

// ---- official CLI driver ----------------------------------------------------------------

// Runs one turn through the official binary. Deltas arrive through onDelta; the full text and the
// usage come back at the end. A stop() from the caller kills the child.
export function prepareAgyArgs({ prompt, display, cwd, tempRoot = os.tmpdir() }) {
  const args = ['--output-format', 'stream-json', '--disable-slash-commands', ...(cwd ? ['--add-dir', cwd] : [])];
  if (display) args.push('--model', display);
  const text = String(prompt ?? '');
  if (text.length <= INLINE_PROMPT_LIMIT) {
    args.push(`--print=${text}`);
    return { args, cleanup: () => {} };
  }
  const stageDir = fs.mkdtempSync(path.join(tempRoot, 'agy-1m-'));
  const promptFile = path.join(stageDir, 'prompt.md');
  fs.writeFileSync(promptFile, text, { encoding: 'utf8', mode: 0o600 });
  args.push('--add-dir', stageDir);
  args.push(`--print=Read ${promptFile} in full and follow it.`);
  const cleanup = () => {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
  };
  return { args, promptFile, cleanup };
}

export function runAgy({ prompt, model, cwd, timeoutMs = 240000, idleMs = 150000, onDelta = () => {}, agy = agyPath(), signal }) {
  if (!agy) return Promise.reject(new Error('agy.exe not found'));
  const display = resolveModel(model)?.display || model;
  const { args, cleanup } = prepareAgyArgs({ prompt, display, cwd });

  return new Promise((resolve, reject) => {
    const child = spawn(agy, args, { cwd: cwd || process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    let text = '';
    let usage = null;
    let finished = null;
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`agy gave no answer within ${timeoutMs} ms`));
    }, timeoutMs);
    // A blocked prompt sits silent for about three minutes before it prints the block notice,
    // while a passing one starts in under a minute. Silence is the signal.
    let idle = setTimeout(() => {
      child.kill();
      resolve({ text, usage: null, finish: 'stalled', stalled: true });
    }, idleMs);
    const kick = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        child.kill();
        resolve({ text, usage, finish: 'stalled', stalled: true });
      }, idleMs);
    };

    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.event === 'step_update' && ev.step_update?.text_delta) {
          kick();
          text += ev.step_update.text_delta;
          onDelta(ev.step_update.text_delta);
        }
        if (ev.event === 'result') {
          usage = ev.result?.usage || null;
          finished = ev.result?.status === 'SUCCESS' ? 'stop' : 'error';
          if (ev.result?.response && !text) text = ev.result.response;
          if (ev.result?.error) err = ev.result.error;
        }
      }
    });
    child.stderr.on('data', (c) => {
      err += c.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      cleanup();
      reject(e);
    });
    if (signal) {
      const stop = () => {
        child.kill();
        cleanup();
        resolve({ text, usage, finish: 'aborted', aborted: true });
      };
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }
    child.on('close', () => {
      clearTimeout(timer);
      clearTimeout(idle);
      cleanup();
      if (finished === 'stop') return resolve({ text, usage, finish: /MAX_TOKENS/.test(err) ? 'length' : 'stop' });
      reject(new Error((err || 'agy failed').trim().slice(0, 600)));
    });
    return { kill: () => child.kill() };
  });
}

export async function readUsage(agy = agyPath()) {
  if (!agy) throw new Error('agy.exe not found');
  return new Promise((resolve, reject) => {
    const child = spawn(agy, ['usage'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('agy usage timed out'));
    }, 60000);
    child.stdout.on('data', (c) => (out += c.toString('utf8')));
    child.stderr.on('data', (c) => (err += c.toString('utf8')));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out);
      reject(new Error((err || `agy usage exited ${code}`).trim().slice(0, 400)));
    });
  });
}
