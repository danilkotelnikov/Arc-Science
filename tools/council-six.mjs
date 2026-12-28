// Six-model R007-safe design and security council runner (28.XII.2026).
//   node tools/council-six.mjs --dry-run [--brief <path>] [--out <path>]
//   node tools/council-six.mjs --run [--brief <path>] [--timeout-ms 90000] [--only hinoki,laser-blue] [--out <path>]
//
// Reuses the credential resolution pattern from tools/model-setup.mjs:
// reads provider baseURL and apiKeyEnv from ~/.arc/profiles/desktop/cordis.patch.yml,
// resolves credentials in-memory from process.env or ~/.arc/.credentials.yaml refs/records,
// never prints, logs, or persists any key, token, or Authorization header,
// and scrubs every output through redactSecrets from plugins/arc-core/lib/memory-policy.js.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from '../plugins/arc-core/lib/memory-policy.js';

const require = createRequire(import.meta.url);

export const DEFAULT_TIMEOUT_MS = 90_000;
export const DEFAULT_CORDIS_PATH = path.join(os.homedir(), '.arc', 'profiles', 'desktop', 'cordis.patch.yml');
export const DEFAULT_CREDENTIALS_PATH = path.join(os.homedir(), '.arc', '.credentials.yaml');
export const DEFAULT_MUSE_RUNNER = path.join(os.homedir(), 'arc-harness', 'surfaces', 'muse', 'muse-agents.mjs');
export const DEFAULT_ASTRA_RUNNER = path.join(os.homedir(), 'arc-harness', 'surfaces', 'agentrun', 'astra-agents.mjs');

export const COUNCIL_SIX = Object.freeze([
  Object.freeze({
    id: 'hinoki',
    name: 'Hinoki',
    family: 'hinoki',
    provider: 'hinoki',
    model: 'hinoki-offensive',
    fallbackProviders: Object.freeze([]),
    track: 'Security and trust-boundary audit',
    focus: 'Audit trust boundaries, authentication, secret redaction (R007/6+4 PAN), gateway relay access control, path traversal, and privilege escalation risks. Return ranked Must/Should/Nice findings based strictly on the supplied brief (you have no filesystem tools in this stateless review) plus exact file names and smallest fixes.',
    transport: 'openai-sse',
    reasoningEffort: 'medium',
  }),
  Object.freeze({
    id: 'laser-blue',
    name: 'Laser Blue',
    family: 'fortytwo',
    provider: 'fortytwo',
    model: 'fortytwo/laser-blue',
    fallbackProviders: Object.freeze([]),
    track: 'Rust/JS parity and 0.8.1 to 1.0.0 runtime audit',
    focus: 'Audit Rust and JavaScript contract parity across updater binaries (10), builtin plugins (11), release targets (5), Roam relay endpoints, worker/terminal supervisors, StartupCover, and ReviewBatcher. Flag silent drift or error-handling gaps.',
    transport: 'openai-sse',
    reasoningEffort: 'medium',
  }),
  Object.freeze({
    id: 'kimi',
    name: 'Kimi',
    family: 'moonshot',
    provider: 'boundless',
    model: 'moonshotai/kimi-k3.1-pro',
    fallbackProviders: Object.freeze([]),
    track: 'Memory evolution, compaction, and subagent routing',
    focus: 'Audit memory scoring (I, V, C = I * V), Ebbinghaus decay, quarantine from false-green runs, context compaction invariants, prefix stripping with duplicate-prefix rejection, and monotonic control_epoch reminder fencing.',
    transport: 'openai-sse',
    reasoningEffort: 'medium',
  }),
  Object.freeze({
    id: 'ergo',
    name: 'Ergo',
    family: 'amazon',
    provider: 'boundless',
    model: 'amazon/ergo',
    fallbackProviders: Object.freeze([]),
    track: 'OffSec preflight, Docker Sandbox classifier, and replay',
    focus: 'Audit Windows drive-letter and Cyrillic path scope preflight, typed resource identities, exit-0 false-green semantic classification (402/401/apt lock/unknown agent/placeholder stubs), workspace readiness, and replay coverage.',
    transport: 'openai-sse',
    reasoningEffort: 'medium',
  }),
  Object.freeze({
    id: 'astra',
    name: 'Astra',
    family: 'openai',
    provider: 'obscurify',
    model: 'openai/gpt-6.3-astra',
    fallbackProviders: Object.freeze([
      Object.freeze({ provider: 'boundless', model: 'openai/gpt-6.3-astra' }),
    ]),
    track: 'HoH formal gates, PACE, and COS/MASH distillation',
    focus: 'Audit HoH propose/freeze/gate cross-family attestation, PACE benchmark fairness under equal budgets, COS/MASH 13-state transition validation, cammut.sim/1 retention thresholds, and R009 non-escalation invariants.',
    transport: 'openai-sse-or-cli',
    cliRunner: DEFAULT_ASTRA_RUNNER,
    reasoningEffort: 'high',
  }),
  Object.freeze({
    id: 'muse',
    name: 'Muse',
    family: 'meta',
    provider: 'meta',
    model: 'muse-wonder-full-1.0',
    fallbackProviders: Object.freeze([]),
    track: 'Prose gates, UI calmness, and release readiness',
    focus: 'Audit bilingual EN/RU prose and narrative-consistency gates, UI calmness and truthful failure badges, archive truncation handling, doctor D-CAMPAIGN-07/D-RELEASE-08 readiness, and honest release limits.',
    transport: 'muse-cli',
    cliRunner: DEFAULT_MUSE_RUNNER,
    reasoningEffort: 'max',
  }),
]);

function stripYamlComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\' && inDouble) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && raw[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquoteYamlKey(rawKey) {
  const s = rawKey.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function splitYamlKeyVal(str) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '\\' && inDouble) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && str[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === ':' && !inSingle && !inDouble && (i + 1 === str.length || /\s/.test(str[i + 1]))) {
      const key = unquoteYamlKey(str.slice(0, i));
      if (!key) return null;
      return { key, val: stripYamlComment(str.slice(i + 1)) };
    }
  }
  return null;
}

function parseYamlScalar(raw) {
  const s = stripYamlComment(raw);
  if (!s || s === 'null' || s === '~') return null;
  if (s === '{}') return {};
  if (s === '[]') return [];
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

export function parseMinimalYaml(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const trimmedDoc = stripYamlComment(normalized.trim());
  if (!trimmedDoc) return {};
  if (trimmedDoc === '{}') return {};
  if (trimmedDoc === '[]') return [];

  const lines = [];
  for (const rawLine of normalized.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.match(/^ */)[0].length;
    lines.push({ indent, content: rawLine.slice(indent).trimEnd() });
  }
  if (lines.length === 0) return {};

  const isSeq = (c) => c === '-' || c.startsWith('- ');

  function parseBlock(startIdx, minIndent) {
    if (startIdx >= lines.length || lines[startIdx].indent < minIndent) {
      return [null, startIdx];
    }
    const baseIndent = lines[startIdx].indent;
    if (isSeq(lines[startIdx].content)) {
      const arr = [];
      let idx = startIdx;
      while (idx < lines.length && lines[idx].indent === baseIndent && isSeq(lines[idx].content)) {
        const rest = lines[idx].content.slice(1).trim();
        if (!rest || rest.startsWith('#')) {
          const [child, nextIdx] = parseBlock(idx + 1, baseIndent + 1);
          arr.push(child);
          idx = nextIdx;
          continue;
        }
        const kv = splitYamlKeyVal(rest);
        if (kv) {
          const item = {};
          if (kv.val !== '') {
            item[kv.key] = parseYamlScalar(kv.val);
            idx += 1;
          } else {
            const [child, nextIdx] = parseBlock(idx + 1, baseIndent + 1);
            item[kv.key] = child;
            idx = nextIdx;
          }
          if (idx < lines.length && lines[idx].indent > baseIndent) {
            const [more, nextIdx2] = parseBlock(idx, lines[idx].indent);
            if (more && typeof more === 'object' && !Array.isArray(more)) {
              Object.assign(item, more);
            }
            idx = nextIdx2;
          }
          arr.push(item);
        } else {
          arr.push(parseYamlScalar(rest));
          idx += 1;
        }
      }
      return [arr, idx];
    }

    const obj = {};
    let idx = startIdx;
    while (idx < lines.length && lines[idx].indent === baseIndent && !isSeq(lines[idx].content)) {
      const kv = splitYamlKeyVal(lines[idx].content);
      if (!kv) {
        idx += 1;
        continue;
      }
      if (kv.val !== '') {
        obj[kv.key] = parseYamlScalar(kv.val);
        idx += 1;
      } else if (
        idx + 1 < lines.length
        && (lines[idx + 1].indent > baseIndent || (lines[idx + 1].indent === baseIndent && isSeq(lines[idx + 1].content)))
      ) {
        const [child, nextIdx] = parseBlock(idx + 1, lines[idx + 1].indent);
        obj[kv.key] = child;
        idx = nextIdx;
      } else {
        obj[kv.key] = null;
        idx += 1;
      }
    }
    return [obj, idx];
  }

  const [doc] = parseBlock(0, 0);
  return doc ?? {};
}

function loadYamlModule() {
  try {
    return require('yaml');
  } catch {
    try {
      const installed = path.join(os.homedir(), '.arc', 'profiles', 'desktop', 'node_modules', 'yaml');
      return require(installed);
    } catch {
      return { parse: parseMinimalYaml };
    }
  }
}

export function scrubText(text, extraSecrets = []) {
  const input = typeof text === 'string' ? text : String(text ?? '');
  let working = input;
  let extraCount = 0;
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 6 && working.includes(secret)) {
      const parts = working.split(secret);
      extraCount += parts.length - 1;
      working = parts.join('[REDACTED]');
    }
  }
  const res = redactSecrets(working);
  return {
    clean: res.clean,
    redacted: res.redacted || extraCount > 0,
    count: res.count + extraCount,
  };
}

function findProvidersObject(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.providers && typeof node.providers === 'object' && !Array.isArray(node.providers)) {
    return node.providers;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findProvidersObject(item);
      if (found) return found;
    }
    return null;
  }
  for (const val of Object.values(node)) {
    const found = findProvidersObject(val);
    if (found) return found;
  }
  return null;
}

export function loadProviderRegistry(cordisPath = DEFAULT_CORDIS_PATH) {
  if (!cordisPath || !fs.existsSync(cordisPath)) return {};
  try {
    const { parse } = loadYamlModule();
    const doc = parse(fs.readFileSync(cordisPath, 'utf8'));
    const providers = findProvidersObject(doc);
    if (!providers) return {};
    const out = {};
    for (const [id, entry] of Object.entries(providers)) {
      if (!entry || typeof entry !== 'object') continue;
      out[id] = {
        id,
        baseURL: typeof entry.baseURL === 'string' ? entry.baseURL.replace(/\/+$/, '') : null,
        apiKeyEnv: typeof entry.apiKeyEnv === 'string' ? entry.apiKeyEnv : null,
        api: typeof entry.api === 'string' ? entry.api : null,
        models: Array.isArray(entry.models)
          ? entry.models.map((m) => (typeof m === 'string' ? m : m?.id)).filter((m) => typeof m === 'string')
          : [],
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function resolveCredential(keyEnv, credentialsPath = DEFAULT_CREDENTIALS_PATH, env = process.env) {
  if (!keyEnv || typeof keyEnv !== 'string') return undefined;
  const fromEnv = env?.[keyEnv];
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  if (!credentialsPath || !fs.existsSync(credentialsPath)) return undefined;
  let store;
  try {
    const { parse } = loadYamlModule();
    store = parse(fs.readFileSync(credentialsPath, 'utf8'));
  } catch {
    return undefined;
  }
  const ref = store?.refs?.[keyEnv];
  if (typeof ref === 'string' && ref.length > 0) return ref;
  const record = store?.records?.[keyEnv];
  const secret = record?.payload?.value ?? record?.payload?.secret ?? record?.payload?.token ?? record?.value;
  return typeof secret === 'string' && secret.length > 0 ? secret : undefined;
}

function selectMembers(only) {
  if (!only || (Array.isArray(only) && only.length === 0)) return [...COUNCIL_SIX];
  const allow = new Set((Array.isArray(only) ? only : String(only).split(',')).map((s) => s.trim().toLowerCase()).filter(Boolean));
  return COUNCIL_SIX.filter((m) => allow.has(m.id.toLowerCase()) || allow.has(m.family.toLowerCase()));
}

export function parseSseOrJsonResponse(rawText, fallbackModel = '') {
  const raw = String(rawText ?? '').trim();
  if (!raw) return { ok: false, model: fallbackModel, finishReason: null, content: '', error: 'empty response body' };

  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const obj = JSON.parse(raw);
      const choice = obj?.choices?.[0];
      const content = typeof choice?.message?.content === 'string'
        ? choice.message.content
        : typeof choice?.text === 'string'
          ? choice.text
          : typeof obj?.output_text === 'string'
            ? obj.output_text
            : '';
      return {
        ok: content.trim().length > 0,
        model: typeof obj?.model === 'string' && obj.model ? obj.model : fallbackModel,
        finishReason: choice?.finish_reason ?? null,
        content: content.trim(),
        error: content.trim().length > 0 ? null : 'json response contained no content',
      };
    } catch {
      // fall through to SSE line parser
    }
  }

  const parts = [];
  let model = fallbackModel;
  let finishReason = null;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const obj = JSON.parse(payload);
      if (typeof obj?.model === 'string' && obj.model) model = obj.model;
      const choice = obj?.choices?.[0];
      if (typeof choice?.delta?.content === 'string') parts.push(choice.delta.content);
      else if (typeof choice?.message?.content === 'string') parts.push(choice.message.content);
      if (choice?.finish_reason) finishReason = choice.finish_reason;
    } catch {
      // ignore malformed keepalive chunk
    }
  }
  const content = parts.join('').trim();
  return {
    ok: content.length > 0,
    model,
    finishReason,
    content,
    error: content.length > 0 ? null : 'empty SSE response',
  };
}

function buildMemberPrompt(member, scrubbedBrief) {
  return [
    `Council seat: ${member.name} (family: ${member.family}).`,
    `Assigned track: ${member.track}.`,
    member.focus,
      'Hard style rules: use Roman date 28.XII.2026. Omit U+2014 em-dashes, U+00B7 middle-dots, and "X, not Y" antithesis. Work strictly from the supplied brief without asking for files or calling tools. Keep output concise, structured as Must/Should/Nice plus one Priority Risk line.',
    '',
    'R007-scrubbed brief:',
    scrubbedBrief,
  ].join('\n');
}

function sanitizeBrief(brief, extraSecrets) {
  const res = scrubText(brief || 'Arc Harness 1.0.0 offline council check (28.XII.2026).', extraSecrets);
  return res;
}

export function buildDryRunReport({
  brief = '',
  cordisPath = DEFAULT_CORDIS_PATH,
  credentialsPath = DEFAULT_CREDENTIALS_PATH,
  env = process.env,
  only = null,
} = {}) {
  const registry = loadProviderRegistry(cordisPath);
  const members = selectMembers(only);
  const secretValues = [];
  const rows = [];
  const families = new Set();

  for (const member of members) {
    families.add(member.family);
    const providerCfg = registry[member.provider] ?? null;
    const keyEnv = providerCfg?.apiKeyEnv ?? null;
    const secret = keyEnv ? resolveCredential(keyEnv, credentialsPath, env) : undefined;
    if (secret) secretValues.push(secret);
    const fallbackStatus = member.fallbackProviders.map((fb) => {
      const fbCfg = registry[fb.provider] ?? null;
      const fbKey = fbCfg?.apiKeyEnv ? resolveCredential(fbCfg.apiKeyEnv, credentialsPath, env) : undefined;
      if (fbKey) secretValues.push(fbKey);
      return {
        provider: fb.provider,
        model: fb.model,
        hasBaseUrl: Boolean(fbCfg?.baseURL),
        keyEnv: fbCfg?.apiKeyEnv ?? null,
        credentialConfigured: Boolean(fbKey),
      };
    });
    const cliAvailable = member.cliRunner ? fs.existsSync(member.cliRunner) : false;
    rows.push({
      id: member.id,
      name: member.name,
      family: member.family,
      provider: member.provider,
      model: member.model,
      transport: member.transport,
      track: member.track,
      hasBaseUrl: Boolean(providerCfg?.baseURL),
      keyEnv,
      credentialConfigured: member.transport === 'muse-cli' ? cliAvailable : Boolean(secret),
      cliAvailable,
      fallbacks: fallbackStatus,
      ready: member.transport === 'muse-cli'
        ? cliAvailable
        : Boolean(providerCfg?.baseURL && secret) || fallbackStatus.some((fb) => fb.hasBaseUrl && fb.credentialConfigured) || cliAvailable,
    });
  }

  const scrubbed = sanitizeBrief(brief, secretValues);
  const rawReport = {
    schema: 'arc.council_six/1',
    mode: 'dry-run',
    date: '28.XII.2026',
    seatCount: rows.length,
    distinctFamilies: [...families],
    familyDiversityOk: families.size === rows.length,
    readyCount: rows.filter((r) => r.ready).length,
    r007Scrub: {
      briefRedacted: scrubbed.redacted,
      redactionCount: scrubbed.count,
      zeroSecretsLeaked: secretValues.every((s) => s.length < 6 || !JSON.stringify(rows).includes(s)),
    },
    seats: rows,
  };
  return rawReport;
}

function defaultSpawnRunner(command, args, { timeoutMs = DEFAULT_TIMEOUT_MS, cwd } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, durationMs: Date.now() - started });
    };
    const timer = setTimeout(() => {
      try { child?.kill('SIGTERM'); } catch {}
      finish({ ok: false, exitCode: null, timedOut: true, stdout, stderr, error: `CLI timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    try {
      child = spawn(command, args, {
        cwd: cwd || process.cwd(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ ok: false, exitCode: null, timedOut: false, stdout: '', stderr: '', error: String(err?.message || err) });
      return;
    }
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 512_000) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 128_000) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      finish({ ok: false, exitCode: null, timedOut: false, stdout, stderr, error: String(err?.message || err) });
    });
    child.on('close', (code) => {
      finish({ ok: code === 0, exitCode: code, timedOut: false, stdout, stderr, error: code === 0 ? null : `CLI exited ${code}` });
    });
  });
}

async function callOpenAiSse({ baseURL, apiKey, model, prompt, systemPrompt, reasoningEffort, timeoutMs, fetchFn, extraSecrets }) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const url = `${String(baseURL).replace(/\/+$/, '')}/chat/completions`;
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        stream: true,
        reasoning_effort: reasoningEffort || 'medium',
        max_tokens: 24576,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const scrubbedErr = scrubText(errBody.slice(0, 320), extraSecrets);
      return {
        ok: false,
        status: res.status,
        durationMs: Date.now() - started,
        model,
        finishReason: null,
        answer: '',
        error: `HTTP ${res.status}: ${scrubbedErr.clean}`,
        redactedCount: scrubbedErr.count,
      };
    }
    const raw = await res.text();
    const parsed = parseSseOrJsonResponse(raw, model);
    const scrubbedAns = scrubText(parsed.content, extraSecrets);
    const scrubbedErr = parsed.error ? scrubText(parsed.error, extraSecrets) : { clean: null, count: 0 };
    return {
      ok: parsed.ok,
      status: res.status,
      durationMs: Date.now() - started,
      model: parsed.model,
      finishReason: parsed.finishReason,
      answer: scrubbedAns.clean,
      error: scrubbedErr.clean,
      redactedCount: scrubbedAns.count + scrubbedErr.count,
    };
  } catch (err) {
    const scrubbedErr = scrubText(err?.name === 'AbortError' ? `request timed out after ${timeoutMs} ms` : String(err?.message || err), extraSecrets);
    return {
      ok: false,
      status: null,
      durationMs: Date.now() - started,
      model,
      finishReason: null,
      answer: '',
      error: scrubbedErr.clean,
      redactedCount: scrubbedErr.count,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function callCliAgent({ runner, args, timeoutMs, spawnFn, extraSecrets, fallbackModel }) {
  const res = await spawnFn(runner, args, { timeoutMs });
  let parsed = null;
  if (res.stdout) {
    try { parsed = JSON.parse(res.stdout.trim()); } catch { parsed = null; }
  }
  const rawAnswer = typeof parsed?.answer === 'string' ? parsed.answer : '';
  const ok = Boolean(parsed?.ok === true && rawAnswer.trim().length > 0);
  const scrubbedAns = scrubText(rawAnswer, extraSecrets);
  const rawErr = parsed?.error || res.error || (res.stderr ? res.stderr.slice(0, 300) : null);
  const scrubbedErr = rawErr ? scrubText(String(rawErr), extraSecrets) : { clean: null, count: 0 };
  return {
    ok,
    status: res.exitCode,
    durationMs: res.durationMs,
    model: typeof parsed?.model === 'string' && parsed.model ? parsed.model : fallbackModel,
    source: typeof parsed?.activePool === 'string' && parsed.activePool ? `cli:${parsed.activePool}` : 'cli',
    finishReason: ok ? 'stop' : res.timedOut ? 'timeout' : 'error',
    answer: scrubbedAns.clean,
    error: ok ? null : (scrubbedErr.clean || 'CLI returned no answer'),
    redactedCount: scrubbedAns.count + scrubbedErr.count,
  };
}

export async function runCouncilMember(member, brief, {
  registry = null,
  cordisPath = DEFAULT_CORDIS_PATH,
  credentialsPath = DEFAULT_CREDENTIALS_PATH,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchFn = globalThis.fetch,
  spawnFn = defaultSpawnRunner,
  briefFilePath = null,
} = {}) {
  const reg = registry || loadProviderRegistry(cordisPath);
  const extraSecrets = [];
  const scrubbedBrief = sanitizeBrief(brief, extraSecrets);
  const prompt = buildMemberPrompt(member, scrubbedBrief.clean);
  const systemPrompt = `You are ${member.name} (${member.family}) executing a read-only defensive engineering review for Arc Harness 1.0.0 on 28.XII.2026. Omit U+2014, U+00B7, and "X, not Y" antithesis.`;
  const attempts = [];
  let totalRedacted = scrubbedBrief.count;

  if (member.transport === 'muse-cli') {
    const cliArgs = [
      member.cliRunner,
      'run',
      '--effort', member.reasoningEffort || 'max',
      '--mode', 'read-only',
      '--domain', 'code_review',
      '--soft-exit',
      ...(briefFilePath ? ['--files', briefFilePath] : []),
      '--query', prompt.slice(0, 6000),
    ];
    const r = await callCliAgent({
      runner: process.execPath,
      args: cliArgs,
      timeoutMs,
      spawnFn,
      extraSecrets,
      fallbackModel: member.model,
    });
    totalRedacted += r.redactedCount;
    attempts.push({ source: r.source, ok: r.ok, status: r.status, durationMs: r.durationMs, error: r.error });
    return {
      id: member.id,
      name: member.name,
      family: member.family,
      provider: member.provider,
      model: r.model,
      track: member.track,
      ok: r.ok,
      source: r.source,
      status: r.status,
      durationMs: r.durationMs,
      finishReason: r.finishReason,
      answer: r.answer,
      error: r.error,
      redactedCount: totalRedacted,
      attempts,
    };
  }

  const sseTargets = [
    { provider: member.provider, model: member.model },
    ...member.fallbackProviders,
  ];
  let lastResult = null;
  for (const target of sseTargets) {
    const cfg = reg[target.provider];
    const key = cfg?.apiKeyEnv ? resolveCredential(cfg.apiKeyEnv, credentialsPath, env) : undefined;
    if (key) extraSecrets.push(key);
    if (!cfg?.baseURL || !key) {
      const reason = !cfg?.baseURL ? `missing baseURL for provider ${target.provider}` : `missing credential ${cfg.apiKeyEnv || 'unknown'}`;
      attempts.push({ source: target.provider, ok: false, status: null, durationMs: 0, error: reason });
      lastResult = { ok: false, source: target.provider, status: null, durationMs: 0, model: target.model, finishReason: null, answer: '', error: reason, redactedCount: 0 };
      continue;
    }
    const r = await callOpenAiSse({
      baseURL: cfg.baseURL,
      apiKey: key,
      model: target.model,
      prompt,
      systemPrompt,
      reasoningEffort: member.reasoningEffort,
      timeoutMs,
      fetchFn,
      extraSecrets,
    });
    totalRedacted += r.redactedCount;
    attempts.push({ source: target.provider, ok: r.ok, status: r.status, durationMs: r.durationMs, error: r.error });
    lastResult = { ...r, source: target.provider };
    if (r.ok) break;
  }

  if (!lastResult?.ok && member.transport === 'openai-sse-or-cli' && member.cliRunner) {
    const cliArgs = [
      member.cliRunner,
      'run',
      '--effort', 'extra',
      '--mode', 'read-only',
      '--domain', 'code_review',
      '--soft-exit',
      ...(briefFilePath ? ['--files', briefFilePath] : []),
      '--query', prompt.slice(0, 6000),
    ];
    const r = await callCliAgent({
      runner: process.execPath,
      args: cliArgs,
      timeoutMs,
      spawnFn,
      extraSecrets,
      fallbackModel: member.model,
    });
    totalRedacted += r.redactedCount;
    attempts.push({ source: r.source, ok: r.ok, status: r.status, durationMs: r.durationMs, error: r.error });
    lastResult = r;
  }

  const final = lastResult || { ok: false, source: member.provider, status: null, durationMs: 0, model: member.model, finishReason: null, answer: '', error: 'no transport configured' };
  const scrubbedFinalAnswer = scrubText(final.answer, extraSecrets);
  const scrubbedFinalError = final.error ? scrubText(final.error, extraSecrets) : { clean: null, count: 0 };
  return {
    id: member.id,
    name: member.name,
    family: member.family,
    provider: member.provider,
    model: final.model,
    track: member.track,
    ok: Boolean(final.ok),
    source: final.source,
    status: final.status,
    durationMs: final.durationMs,
    finishReason: final.finishReason,
    answer: scrubbedFinalAnswer.clean,
    error: scrubbedFinalError.clean,
    redactedCount: totalRedacted + scrubbedFinalAnswer.count + scrubbedFinalError.count,
    attempts,
  };
}

export async function runCouncil({
  brief = '',
  briefFilePath = null,
  cordisPath = DEFAULT_CORDIS_PATH,
  credentialsPath = DEFAULT_CREDENTIALS_PATH,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  only = null,
  fetchFn = globalThis.fetch,
  spawnFn = defaultSpawnRunner,
} = {}) {
  const started = Date.now();
  const registry = loadProviderRegistry(cordisPath);
  const members = selectMembers(only);
  const results = await Promise.all(
    members.map((member) => runCouncilMember(member, brief, {
      registry,
      cordisPath,
      credentialsPath,
      env,
      timeoutMs,
      fetchFn,
      spawnFn,
      briefFilePath,
    })),
  );
  const families = [...new Set(results.map((r) => r.family))];
  return {
    schema: 'arc.council_six/1',
    mode: 'run',
    date: '28.XII.2026',
    timeoutMs,
    durationMs: Date.now() - started,
    seatCount: results.length,
    okCount: results.filter((r) => r.ok).length,
    distinctFamilies: families,
    familyDiversityOk: families.length === results.length,
    r007Redacted: true,
    totalRedactions: results.reduce((acc, r) => acc + (r.redactedCount || 0), 0),
    results,
  };
}

function parseArgs(argv) {
  const opts = { mode: null, timeoutMs: DEFAULT_TIMEOUT_MS, only: null, briefPath: null, outPath: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--dry-run') opts.mode = 'dry-run';
    else if (flag === '--run') opts.mode = 'run';
    else if (flag === '--brief') opts.briefPath = argv[++i];
    else if (flag === '--out') opts.outPath = argv[++i];
    else if (flag === '--only') opts.only = argv[++i];
    else if (flag === '--timeout-ms') opts.timeoutMs = Math.max(1000, Number(argv[++i]) || DEFAULT_TIMEOUT_MS);
    else if (flag === '--help' || flag === '-h') opts.help = true;
    else throw new Error(`unknown option: ${flag}`);
  }
  return opts;
}

function printHelp() {
  console.log(`Six-model R007-safe council runner (28.XII.2026)

  node tools/council-six.mjs --dry-run [--brief <path>] [--only <csv>] [--out <path>]
  node tools/council-six.mjs --run [--brief <path>] [--timeout-ms 90000] [--only <csv>] [--out <path>]
`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  const mode = opts.mode || 'dry-run';
  const brief = opts.briefPath && fs.existsSync(opts.briefPath)
    ? fs.readFileSync(opts.briefPath, 'utf8')
    : 'Arc Harness 1.0.0 live change brief (28.XII.2026). Review six tracks with zero secret leakage.';
  const receipt = mode === 'run'
    ? await runCouncil({ brief, briefFilePath: opts.briefPath, timeoutMs: opts.timeoutMs, only: opts.only })
    : buildDryRunReport({ brief, only: opts.only });
  const outJson = JSON.stringify(receipt, null, 2);
  if (opts.outPath) {
    fs.mkdirSync(path.dirname(path.resolve(opts.outPath)), { recursive: true });
    fs.writeFileSync(opts.outPath, outJson + '\n', 'utf8');
  }
  console.log(outJson);
  process.exit(0);
}
