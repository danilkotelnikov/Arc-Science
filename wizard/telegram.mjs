// Arc Harness Mobile Telegram Mini App, Bot Command Bridge, and Bidirectional Workspace Sync Engine.
// Pure Node.js (>=20) stdlib only so the Wizard bundle stays 100% self-contained.
// Enforces WebAppData HMAC-SHA256 initData validation, constant-time webhook secret verification,
// allowlisted Telegram user IDs fail-closed, R007 secret & Telegram token scrubbing, and 6+4 Luhn PAN masking.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const R007_RULES = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\bAQAAANCMnd8BFdERjHoAwE[A-Za-z0-9+/=_-]{16,}/g,
  /\b((?:Set-)?Cookie[ \t]*:[ \t]*)[^\r\n]+/gi,
  /\b(__Secure-1PSID(?:TS|CC)?|__Secure-3PSID|SAPISID|HSID|SSID|APISID|SID|OSID|cf_clearance|sessionid|connect\.sid)[ \t]*=[ \t]*[^;\s"']+/gi,
  /\b\d{8,11}:AA[A-Za-z0-9_-]{31,39}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:cmt_[0-9a-f]{16,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,})/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/gi,
  /\b[\w.-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|apikey|private[_-]?key|credential)[\w.-]*[ \t]*[:=][ \t]*(?:"[^\s"']{4,}"|'[^\s"']{4,}'|[^\s"']{4,})/gi,
];

const PAN_RE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;

export function luhnValid(digits) {
  if (typeof digits !== 'string' || digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits)) {
    return false;
  }
  if (/^0+$/.test(digits)) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export function maskPAN64(digits) {
  const clean = String(digits || '').replace(/\D+/g, '');
  if (clean.length < 12) return '[REDACTED:PAN]';
  return clean.slice(0, 6) + '*'.repeat(clean.length - 10) + clean.slice(-4);
}

export function scrubRemoteText(input) {
  if (typeof input !== 'string') return '';
  let out = input;
  for (const re of R007_RULES) {
    out = out.replace(re, '[REDACTED]');
  }
  out = out.replace(PAN_RE, (match) => {
    const digits = match.replace(/\D+/g, '');
    return luhnValid(digits) ? maskPAN64(digits) : match;
  });
  return out;
}

export function scrubRemoteObject(val) {
  if (typeof val === 'string') return scrubRemoteText(val);
  if (Array.isArray(val)) return val.map(scrubRemoteObject);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = scrubRemoteObject(v);
    }
    return out;
  }
  return val;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function writeAtomicJson(filePath, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode });
  fs.renameSync(tmp, filePath);
}

const HOME_LOCKS = new Map();

/**
 * Per-home async mutex serializing concurrent sync, command, and Bot webhook mutations.
 */
export function withHomeLock(home, fn) {
  const key = path.resolve(String(home || '.'));
  const prev = HOME_LOCKS.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const settled = run.then(() => undefined, () => undefined);
  HOME_LOCKS.set(key, settled);
  settled.then(() => {
    if (HOME_LOCKS.get(key) === settled) HOME_LOCKS.delete(key);
  });
  return run;
}

/**
 * Deterministic helper to sign Telegram Mini App `initData` payloads in unit tests.
 */
export function buildTelegramWebAppInitData(fields = {}, botToken = '') {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || k === 'hash') continue;
    params.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const pairs = [];
  for (const [k, v] of params.entries()) {
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(String(botToken)).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString, 'utf8').digest('hex');
  params.set('hash', hash);
  return params.toString();
}

/**
 * Official Telegram Mini App `WebAppData` HMAC-SHA256 `initData` validator.
 */
export function validateTelegramWebAppInitData(
  initData,
  botToken,
  {
    maxAgeSec = 86400,
    nowSec = Math.floor(Date.now() / 1000),
    allowedUserIds = [],
    requireAllowlist = true,
  } = {},
) {
  if (typeof initData !== 'string' || !initData.trim() || initData.length > 16384) {
    return { ok: false, error: 'missing or oversized Telegram WebApp initData' };
  }
  if (typeof botToken !== 'string' || !botToken.trim()) {
    return { ok: false, error: 'Telegram bot token is not configured on this host' };
  }
  let params;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return { ok: false, error: 'malformed initData query string' };
  }

  const suppliedHex = String(params.get('hash') || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(suppliedHex)) {
    return { ok: false, error: 'missing or malformed 64-hex initData hash' };
  }

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k === 'hash') continue;
    pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken.trim()).digest();
  const expectedBuf = crypto.createHmac('sha256', secretKey).update(dataCheckString, 'utf8').digest();
  const suppliedBuf = Buffer.from(suppliedHex, 'hex');
  if (suppliedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(suppliedBuf, expectedBuf)) {
    return { ok: false, error: 'Telegram WebAppData HMAC-SHA256 signature mismatch' };
  }

  const authDate = Number.parseInt(String(params.get('auth_date') || ''), 10);
  if (!Number.isFinite(authDate) || authDate <= 0) {
    return { ok: false, error: 'missing or invalid auth_date in initData' };
  }
  if (authDate > nowSec + 60) {
    return { ok: false, error: 'initData auth_date lies in the future' };
  }
  if (nowSec - authDate > maxAgeSec) {
    return { ok: false, error: 'Telegram WebApp initData expired' };
  }

  let user = null;
  const rawUser = params.get('user');
  if (rawUser) {
    try {
      const parsedUser = JSON.parse(rawUser);
      if (parsedUser && Number.isInteger(parsedUser.id)) {
        user = {
          id: parsedUser.id,
          username: typeof parsedUser.username === 'string' ? scrubRemoteText(parsedUser.username.slice(0, 64)) : '',
          firstName: typeof parsedUser.first_name === 'string' ? scrubRemoteText(parsedUser.first_name.slice(0, 64)) : '',
        };
      }
    } catch {
      return { ok: false, error: 'malformed user JSON in initData' };
    }
  }
  if (!user) {
    return { ok: false, error: 'Telegram user object missing from initData' };
  }

  const allowSet = new Set(
    (Array.isArray(allowedUserIds) ? allowedUserIds : [])
      .map((n) => Number.parseInt(String(n), 10))
      .filter((n) => Number.isInteger(n) && n > 0),
  );
  if (requireAllowlist && (allowSet.size === 0 || !allowSet.has(user.id))) {
    return { ok: false, error: 'Telegram user ID is not in host allowlist (unauthorized)' };
  }

  return {
    ok: true,
    authDate,
    queryId: params.get('query_id') || null,
    user,
  };
}

export function verifyWebhookSecretHeader(suppliedHeader, configuredSecret) {
  const sup = typeof suppliedHeader === 'string' ? suppliedHeader.trim() : '';
  const cfg = typeof configuredSecret === 'string' ? configuredSecret.trim() : '';
  if (!sup || !cfg) return false;
  const a = Buffer.from(sup, 'utf8');
  const b = Buffer.from(cfg, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseUserIdList(val) {
  if (Array.isArray(val)) {
    return [...new Set(val.map((x) => Number.parseInt(String(x), 10)).filter((n) => Number.isInteger(n) && n > 0))];
  }
  if (typeof val === 'string' && val.trim()) {
    return [
      ...new Set(
        val
          .split(/[\s,;]+/)
          .map((x) => Number.parseInt(x, 10))
          .filter((n) => Number.isInteger(n) && n > 0),
      ),
    ];
  }
  return [];
}

export function loadTelegramConfig(home, env = process.env) {
  const cfgFile = path.join(home, 'telegram', 'config.json');
  let disk = {};
  try {
    disk = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) || {};
  } catch {
    disk = {};
  }
  const botToken = String(env.ARC_TELEGRAM_BOT_TOKEN || disk.botToken || '').trim();
  const webhookSecret = String(env.ARC_TELEGRAM_WEBHOOK_SECRET || disk.webhookSecret || '').trim();
  const envUsers = parseUserIdList(env.ARC_TELEGRAM_ALLOWED_USERS);
  const diskUsers = parseUserIdList(disk.allowedUserIds);
  const allowedUserIds = [...new Set([...diskUsers, ...envUsers])];
  const rawPub = String(env.ARC_TELEGRAM_PUBLIC_URL || disk.publicUrl || '').trim();
  let publicUrl = '';
  if (rawPub) {
    try {
      const parsed = new URL(rawPub);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
        publicUrl = parsed.toString().replace(/\/+$/, '');
      }
    } catch {
      publicUrl = '';
    }
  }
  const arcUiUrl = String(env.ARC_UI_LOOPBACK_URL || disk.arcUiUrl || '').trim();
  const gatewayUrl = String(env.ARC_GATEWAY_URL || disk.gatewayUrl || '').trim();
  return {
    botToken,
    webhookSecret,
    allowedUserIds,
    publicUrl,
    arcUiUrl,
    gatewayUrl,
  };
}

export function saveTelegramConfig(home, patch = {}, env = process.env) {
  const cfgFile = path.join(home, 'telegram', 'config.json');
  let disk = {};
  try {
    disk = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) || {};
  } catch {
    disk = {};
  }
  const next = { ...disk };
  if (typeof patch.botToken === 'string' && patch.botToken.trim()) {
    next.botToken = patch.botToken.trim();
  } else if (patch.clearBotToken === true) {
    delete next.botToken;
  }
  if (typeof patch.webhookSecret === 'string' && patch.webhookSecret.trim()) {
    next.webhookSecret = patch.webhookSecret.trim();
  } else if (patch.clearWebhookSecret === true) {
    delete next.webhookSecret;
  }
  if (patch.allowedUserIds !== undefined) {
    next.allowedUserIds = parseUserIdList(patch.allowedUserIds);
  }
  if (typeof patch.publicUrl === 'string') {
    const raw = patch.publicUrl.trim();
    if (!raw) {
      next.publicUrl = '';
    } else {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        throw Object.assign(new Error('Telegram Mini App publicUrl must be an HTTPS URL without credentials'), { status: 400 });
      }
      next.publicUrl = parsed.toString().replace(/\/+$/, '');
    }
  }
  if (typeof patch.arcUiUrl === 'string') {
    next.arcUiUrl = patch.arcUiUrl.trim();
  }
  writeAtomicJson(cfgFile, next, 0o600);
  return publicTelegramStatus(home, { env });
}

export function publicTelegramStatus(home, { env = process.env, pollingActive = false, fallbackPublicUrl = '' } = {}) {
  const cfg = loadTelegramConfig(home, env);
  const pub = cfg.publicUrl || (fallbackPublicUrl.startsWith('https://') ? fallbackPublicUrl.replace(/\/+$/, '') : '');
  return {
    configured: Boolean(cfg.botToken && cfg.allowedUserIds.length > 0),
    hasBotToken: Boolean(cfg.botToken),
    hasWebhookSecret: Boolean(cfg.webhookSecret),
    allowedUserCount: cfg.allowedUserIds.length,
    allowedUserIds: cfg.allowedUserIds,
    publicUrl: pub || null,
    pollingActive: Boolean(pollingActive),
  };
}

const DEFAULT_FLAGS = Object.freeze({
  persistent: false,
  swarm: false,
  preqa: false,
  plan: false,
  free: false,
  artex: true,
  defsec: false,
  offsec: false,
  science: false,
});

function normalizeFlags(rawFlags = {}, baseFlags = DEFAULT_FLAGS) {
  const out = { ...DEFAULT_FLAGS, ...(baseFlags || {}) };
  for (const key of Object.keys(DEFAULT_FLAGS)) {
    if (Object.prototype.hasOwnProperty.call(rawFlags || {}, key)) {
      out[key] = Boolean(rawFlags[key]);
    }
  }
  if (out.swarm) out.preqa = true;
  const domains = ['defsec', 'offsec', 'science'].filter((k) => out[k]);
  if (domains.length > 1) {
    throw Object.assign(
      new Error(`${domains.map((k) => `--${k}`).join(' and ')} contradict each other; choose one domain scope.`),
      { status: 400 },
    );
  }
  return out;
}

const ARTEX_PLATFORM_DESCRIPTOR = Object.freeze({
  name: 'artex-platform',
  version: 'V0.6.5',
  role: 'autonomous-red-team-execution',
  runtime: 'linux-amd64-postgresql-docker-worker',
  enabledByDefault: true,
  flags: ['--artex', '--no-artex'],
  llmBridge: Object.freeze({
    baseUrl: 'http://127.0.0.1:7425/v1',
    model: 'agy:gemini-4-neon-high',
    authRef: 'redroom-door-token',
  }),
});

function readArtexPack(home, wfFlags) {
  const packFile = path.join(home, 'artex', 'pack.json');
  let enabled = typeof wfFlags?.artex === 'boolean' ? wfFlags.artex : true;
  try {
    const parsed = JSON.parse(fs.readFileSync(packFile, 'utf8'));
    if (typeof parsed?.enabled === 'boolean') enabled = parsed.enabled;
  } catch {
    // default true
  }
  return {
    ...ARTEX_PLATFORM_DESCRIPTOR,
    enabled,
    llmBridge: { ...ARTEX_PLATFORM_DESCRIPTOR.llmBridge },
  };
}

function writeArtexPack(home, enabled) {
  const descriptor = {
    ...ARTEX_PLATFORM_DESCRIPTOR,
    enabled: Boolean(enabled),
    llmBridge: { ...ARTEX_PLATFORM_DESCRIPTOR.llmBridge },
  };
  writeAtomicJson(path.join(home, 'artex', 'pack.json'), descriptor, 0o600);
  return descriptor;
}

function readWorkflowState(home) {
  const wfFile = path.join(home, 'workflow', 'state.json');
  let state = { persistent: false, flags: { ...DEFAULT_FLAGS } };
  let explicitPersistedArtex = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(wfFile, 'utf8'));
    explicitPersistedArtex = parsed?.persistent === true && typeof parsed?.flags?.artex === 'boolean';
    state = {
      persistent: parsed?.persistent === true,
      flags: normalizeFlags(parsed?.flags || {}, DEFAULT_FLAGS),
    };
  } catch {
    // default
  }
  // Fall back to artex/pack.json when workflow/state.json has not locked an explicit persistent artex flag
  if (!explicitPersistedArtex) {
    try {
      const pack = JSON.parse(fs.readFileSync(path.join(home, 'artex', 'pack.json'), 'utf8'));
      if (typeof pack?.enabled === 'boolean') {
        state.flags.artex = pack.enabled;
      }
    } catch {
      // ignore
    }
  }
  return state;
}

function writeWorkflowState(home, persistent, flags) {
  const checked = normalizeFlags(flags, DEFAULT_FLAGS);
  const doc = { persistent: Boolean(persistent), flags: checked };
  writeAtomicJson(path.join(home, 'workflow', 'state.json'), doc, 0o600);
  writeArtexPack(home, checked.artex);
  const boostFile = path.join(home, 'workflow', 'boost.json');
  if (!checked.swarm && fs.existsSync(boostFile)) {
    writeBoostState(home, false);
  }
  return doc;
}

function readGoalContract(home) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, 'workflow', 'goal.json'), 'utf8'));
    if (parsed && parsed.active === true && typeof parsed.goalId === 'string') {
      return scrubRemoteObject(parsed);
    }
  } catch {
    // absent
  }
  return null;
}

function lockGoalContract(home, rawObjective, artexOn = true) {
  const cleanObjective = scrubRemoteText(String(rawObjective || '').trim());
  if (!cleanObjective) {
    throw Object.assign(new Error('goal objective is required'), { status: 400 });
  }
  const now = new Date();
  const ymd = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
  const goalId = `G-${ymd}-${sha256Hex(cleanObjective).slice(0, 8)}`;
  const clauses = cleanObjective
    .split(/[;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4)
    .slice(0, 6);
  const acceptanceCriteria = clauses.length >= 2
    ? [
        ...clauses.map((c) => `Verify requirement with deterministic check: ${c}`),
        'Pass automated repository tests and R007 secret/PAN redaction checks.',
      ]
    : [
        `Deliver and verify primary objective: ${cleanObjective}`,
        'Pass automated repository tests and R007 secret/PAN redaction checks.',
      ];
  const nonGoals = [
    'Out-of-scope live third-party probing or unapproved external side effects.',
    'Unrequested refactors, duplicate sibling files, or weakened test assertions.',
    artexOn
      ? 'Running ARTEX tasks against targets outside explicit scope or without arc-mode; unpacking or executing the Linux ARTEX binary on Windows; exposing the ARTEX gate or public listener.'
      : 'Bypassing R007 secret and 6+4 Luhn PAN redaction.',
  ];
  const doc = {
    active: true,
    goalId,
    objective: cleanObjective,
    acceptanceCriteria,
    nonGoals,
    artexPlatform: Boolean(artexOn),
    lockedAt: now.toISOString(),
  };
  writeAtomicJson(path.join(home, 'workflow', 'goal.json'), doc, 0o600);
  return doc;
}

function clearGoalContract(home) {
  try {
    const f = path.join(home, 'workflow', 'goal.json');
    if (fs.existsSync(f)) fs.unlinkSync(f);
  } catch {
    // ignore
  }
}

function readBoostState(home, wfFlags) {
  const swarmOn = Boolean(wfFlags?.swarm && wfFlags?.preqa);
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, 'workflow', 'boost.json'), 'utf8'));
    if (parsed && typeof parsed.active === 'boolean') {
      const active = parsed.active || swarmOn;
      return scrubRemoteObject({
        ...parsed,
        active,
        reasoningEffort: active ? 'max' : 'xhigh',
        parallelVerificationProbes: active,
      });
    }
  } catch {
    // derive from flags
  }
  return {
    active: swarmOn,
    reasoningEffort: swarmOn ? 'max' : 'xhigh',
    builderModel: 'muse-wonder-full-1.0',
    checkerModel: 'gpt-6.3-astra',
    crossFamily: 'muse-wonder-full-1.0+gpt-6.3-astra',
    parallelVerificationProbes: swarmOn,
  };
}

function writeBoostState(home, enabled) {
  const active = Boolean(enabled);
  const doc = {
    active,
    reasoningEffort: active ? 'max' : 'xhigh',
    builderModel: 'muse-wonder-full-1.0',
    checkerModel: 'gpt-6.3-astra',
    crossFamily: 'muse-wonder-full-1.0+gpt-6.3-astra',
    parallelVerificationProbes: active,
    updatedAt: new Date().toISOString(),
  };
  writeAtomicJson(path.join(home, 'workflow', 'boost.json'), doc, 0o600);
  return doc;
}

function scanRuntimeJsonSessions(home, limit = 50) {
  const dir = path.join(home, 'sessions');
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const full = path.join(dir, entry.name);
    try {
      const st = fs.statSync(full);
      if (st.size > 2 * 1024 * 1024) continue;
      const doc = JSON.parse(fs.readFileSync(full, 'utf8'));
      const id = typeof doc?.sessionId === 'string' ? doc.sessionId : path.basename(entry.name, '.json');
      out.push({
        id: scrubRemoteText(id.slice(0, 128)),
        project: scrubRemoteText(String(doc?.title || 'Arc Session').slice(0, 80)),
        model: scrubRemoteText(String(doc?.model || 'muse-wonder-full-1.0').slice(0, 64)),
        messageCount: Array.isArray(doc?.messages) ? doc.messages.length : 0,
        createdAt: doc?.createdAt ? new Date(Number(doc.createdAt) * 1000).toISOString() : null,
        updatedAt: st.mtime.toISOString(),
        sizeBytes: st.size,
      });
    } catch {
      // skip unreadable
    }
    if (out.length >= limit) break;
  }
  return out;
}

function readHohLedgerTail(home, count = 10) {
  const ledgerFile = path.join(home, 'hoh', 'ledger.jsonl');
  try {
    const st = fs.statSync(ledgerFile);
    if (!st.isFile()) return [];
    const readSize = Math.min(st.size, 128 * 1024);
    const fd = fs.openSync(ledgerFile, 'r');
    let chunk = '';
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, Math.max(0, st.size - readSize));
      chunk = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = chunk.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
    return lines.slice(-count).map((l) => {
      try {
        const row = JSON.parse(l);
        return {
          seq: row.seq ?? null,
          event: scrubRemoteText(String(row.event || row.type || 'record')),
          goal: scrubRemoteText(String(row.goal || row.task || '')),
          verdict: row.verdict ? scrubRemoteText(String(row.verdict)) : null,
        };
      } catch {
        return null;
      }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function readRemoteQueue(home, limit = 20) {
  const qFile = path.join(home, 'telegram', 'remote-queue.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(qFile, 'utf8'));
    if (Array.isArray(parsed?.items)) {
      return parsed.items.slice(-limit).map(scrubRemoteObject);
    }
  } catch {
    // empty
  }
  return [];
}

function appendRemoteQueueEntry(home, entry) {
  const qFile = path.join(home, 'telegram', 'remote-queue.json');
  const existing = readRemoteQueue(home, 100);
  const scrubbed = scrubRemoteObject(entry);
  const items = [...existing, scrubbed].slice(-100);
  writeAtomicJson(qFile, { items }, 0o600);
  return scrubbed;
}

function isValidRemoteSessionId(sessionId) {
  return (
    typeof sessionId === 'string' &&
    /^[A-Za-z0-9._-]{4,128}$/.test(sessionId) &&
    !sessionId.includes('..') &&
    !sessionId.startsWith('.')
  );
}

function cleanArchiveProjectName(name) {
  return String(name || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80) || 'local';
}

function isZstdStandardMagic(buf, offset = 0) {
  return (
    Buffer.isBuffer(buf) &&
    offset + 4 <= buf.length &&
    buf[offset] === 0x28 &&
    buf[offset + 1] === 0xb5 &&
    buf[offset + 2] === 0x2f &&
    buf[offset + 3] === 0xfd
  );
}

function isZstdSkippableMagic(buf, offset = 0) {
  return (
    Buffer.isBuffer(buf) &&
    offset + 4 <= buf.length &&
    (buf[offset] & 0xf0) === 0x50 &&
    buf[offset + 1] === 0x2a &&
    buf[offset + 2] === 0x4d &&
    buf[offset + 3] === 0x18
  );
}

function isZstdBuffer(buf) {
  return isZstdStandardMagic(buf, 0) || isZstdSkippableMagic(buf, 0);
}

// RFC 8878 Section 3.1.1 header + block walker: measures exact byte length of one
// standard Zstandard frame at `offset`, returning -1 if truncated or malformed.
function measureZstdStandardFrameLength(buf, offset = 0) {
  if (!isZstdStandardMagic(buf, offset) || offset + 5 > buf.length) return -1;
  const fhd = buf[offset + 4];
  const fcsFlag = (fhd >>> 6) & 3;
  const singleSegment = (fhd >>> 5) & 1;
  const checksumFlag = (fhd >>> 2) & 1;
  const dictIdFlag = fhd & 3;
  const windowBytes = singleSegment === 0 ? 1 : 0;
  const dictIdBytes = [0, 1, 2, 4][dictIdFlag];
  const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : (1 << fcsFlag);
  let pos = offset + 5 + windowBytes + dictIdBytes + fcsBytes;
  if (pos > buf.length) return -1;
  while (true) {
    if (pos + 3 > buf.length) return -1;
    const bh = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
    const lastBlock = bh & 1;
    const blockType = (bh >>> 1) & 3;
    if (blockType === 3) return -1;
    const blockSize = bh >>> 3;
    const wireBytes = blockType === 1 ? 1 : blockSize;
    pos += 3 + wireBytes;
    if (pos > buf.length) return -1;
    if (lastBlock === 1) break;
  }
  if (checksumFlag === 1) {
    if (pos + 4 > buf.length) return -1;
    pos += 4;
  }
  return pos - offset;
}

export const ARCHIVE_LIMIT_EXCEEDED = 'ARCHIVE_LIMIT_EXCEEDED';
export const DEFAULT_MAX_ARCHIVE_OUTPUT_BYTES = 256 * 1024 * 1024; // 268,435,456 bytes (256 MiB)

function makeArchiveLimitError(maxOutputBytes, offset, totalBytes, decodedBytes) {
  const err = new Error(
    `${ARCHIVE_LIMIT_EXCEEDED}: session archive exceeded ${maxOutputBytes} byte decode limit at offset ${offset}/${totalBytes} (decoded ${decodedBytes} bytes)`,
  );
  err.code = ARCHIVE_LIMIT_EXCEEDED;
  err.status = 413;
  err.offset = offset;
  err.totalBytes = totalBytes;
  err.decodedBytes = decodedBytes;
  err.maxOutputBytes = maxOutputBytes;
  return err;
}

export function decompressSessionArchiveBuffer(
  buf,
  { firstFrameOnly = false, maxOutputBytes = DEFAULT_MAX_ARCHIVE_OUTPUT_BYTES } = {},
) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  if (!isZstdBuffer(buf)) {
    if (!firstFrameOnly && buf.length > maxOutputBytes) {
      throw makeArchiveLimitError(maxOutputBytes, 0, buf.length, 0);
    }
    return buf.toString('utf8');
  }
  if (typeof zlib.zstdDecompressSync !== 'function') return '';
  const chunks = [];
  let offset = 0;
  let totalOut = 0;
  while (offset < buf.length) {
    if (isZstdSkippableMagic(buf, offset)) {
      if (offset + 8 > buf.length) break;
      const skipBytes = buf.readUInt32LE(offset + 4);
      if (offset + 8 + skipBytes > buf.length) break;
      offset += 8 + skipBytes;
      continue;
    }
    if (!isZstdStandardMagic(buf, offset)) break;
    const frameLen = measureZstdStandardFrameLength(buf, offset);
    if (frameLen <= 0) break;
    const remainingBudget = maxOutputBytes - totalOut;
    if (remainingBudget <= 0) {
      if (firstFrameOnly) break;
      throw makeArchiveLimitError(maxOutputBytes, offset, buf.length, totalOut);
    }
    let outBuf;
    try {
      outBuf = zlib.zstdDecompressSync(buf.subarray(offset, offset + frameLen), {
        maxOutputLength: Math.max(1, remainingBudget),
      });
    } catch (err) {
      const msg = String(err?.message || '');
      const hitLimit = err?.code === 'ERR_BUFFER_TOO_LARGE'
        || /maxOutputLength|output length|buffer.*large|cannot create a buffer/i.test(msg);
      if (hitLimit && !firstFrameOnly) {
        throw makeArchiveLimitError(maxOutputBytes, offset, buf.length, totalOut);
      }
      break;
    }
    if (Buffer.isBuffer(outBuf) && outBuf.length > 0) {
      chunks.push(outBuf);
      totalOut += outBuf.length;
    }
    offset += frameLen;
    if (!firstFrameOnly && totalOut > maxOutputBytes) {
      throw makeArchiveLimitError(maxOutputBytes, offset, buf.length, totalOut);
    }
    if (firstFrameOnly && totalOut > 0) break;
  }
  return chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
}

export function findArchiveSessionFiles(root) {
  const out = [];
  const stack = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (stack.length && visited < 4000 && out.length < 2000) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited++;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && (entry.name.endsWith('.jsonl.zstd') || entry.name.endsWith('.jsonl'))) {
        out.push(full);
      } else if (entry.isDirectory() && depth < 2) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return out;
}

function readArchiveHeadMeta(file, sizeBytes) {
  try {
    const cap = Math.min(sizeBytes, 256 * 1024);
    if (cap <= 0) return null;
    let buf;
    if (sizeBytes <= 256 * 1024) {
      buf = fs.readFileSync(file);
    } else {
      const fd = fs.openSync(file, 'r');
      try {
        buf = Buffer.alloc(cap);
        const bytesRead = fs.readSync(fd, buf, 0, cap, 0);
        buf = buf.subarray(0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
    }
    const text = decompressSessionArchiveBuffer(buf, { firstFrameOnly: true, maxOutputBytes: 512 * 1024 });
    const line = text.split(/\r?\n/).find((l) => l.trim());
    if (!line) return null;
    const meta = JSON.parse(line);
    if (meta && meta.type === 'session') return meta;
  } catch {
    // Metadata is optional; broken or custom sessions still list by directory/file stem.
  }
  return null;
}

function fallbackSessionIdForArchiveFile(file) {
  const base = path.basename(file);
  if (/^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/i.test(base)) {
    return path.basename(path.dirname(file)) || base.replace(/\.jsonl(?:\.zstd)?$/i, '');
  }
  return base.replace(/\.jsonl(?:\.zstd)?$/i, '');
}

export function scanArchiveSessions(home, limit = 50, maxSessions = 200) {
  const root = path.join(home, 'sessions');
  let stat;
  try {
    stat = fs.statSync(root);
  } catch {
    return { items: [], revision: sha256Hex('[]').slice(0, 16), generatedAt: new Date().toISOString() };
  }
  if (!stat.isDirectory()) {
    return { items: [], revision: sha256Hex('[]').slice(0, 16), generatedAt: new Date().toISOString() };
  }
  const files = findArchiveSessionFiles(root);
  const byId = new Map();
  for (const file of files) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    const meta = readArchiveHeadMeta(file, st.size);
    const fallbackId = fallbackSessionIdForArchiveFile(file);
    const id = meta && typeof meta.id === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(meta.id)
      ? meta.id
      : fallbackId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128);
    if (!id) continue;
    const cwd = meta && typeof meta.cwd === 'string' ? meta.cwd : '';
    const project = cleanArchiveProjectName(cwd ? path.basename(cwd) : 'local');
    const createdAt = meta && Number.isFinite(meta.createdAt) ? new Date(meta.createdAt).toISOString() : null;
    const candidate = {
      id,
      project,
      createdAt,
      updatedAt: st.mtime.toISOString(),
      sizeBytes: st.size,
    };
    const existing = byId.get(id);
    if (!existing || candidate.updatedAt >= existing.updatedAt) {
      byId.set(id, candidate);
    }
    if (byId.size >= maxSessions) break;
  }
  const items = [...byId.values()].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  const limited = items.slice(0, Math.max(1, Math.min(limit, maxSessions)));
  return {
    items: limited,
    revision: sha256Hex(JSON.stringify(limited)).slice(0, 16),
    generatedAt: new Date().toISOString(),
  };
}

function normalizeEpochSec(rawTs) {
  const n = Number(rawTs);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

function extractArchiveContentText(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const visibleParts = [];
    const toolNames = [];
    for (const part of content) {
      if (typeof part === 'string') {
        if (part.trim()) visibleParts.push(part.trim());
        continue;
      }
      if (!part || typeof part !== 'object') continue;
      const t = String(part.type || '').toLowerCase();
      if ((t === 'text' || t === 'output_text' || t === 'input_text' || !t) && typeof part.text === 'string') {
        if (part.text.trim()) visibleParts.push(part.text.trim());
      } else if ((t === 'tool-call' || t === 'tool_use') && typeof part.name === 'string' && part.name.trim()) {
        toolNames.push(part.name.trim());
      }
    }
    if (visibleParts.length > 0) return visibleParts.join('\n').trim();
    return toolNames.length > 0 ? { toolSummary: toolNames.map((n) => `[tool: ${n}]`).join(' ') } : '';
  }
  if (content && typeof content === 'object') {
    return extractArchiveContentText(content.content ?? content.text ?? content.parts ?? '');
  }
  return '';
}

function findMatchingArchiveFile(home, sessionId) {
  const root = path.join(home, 'sessions');
  let stat;
  try {
    stat = fs.statSync(root);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;
  const files = findArchiveSessionFiles(root);
  let best = null;
  let bestMtime = -1;
  for (const file of files) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    const fallbackId = fallbackSessionIdForArchiveFile(file);
    let matched = fallbackId === sessionId;
    if (!matched) {
      const meta = readArchiveHeadMeta(file, st.size);
      if (meta && meta.id === sessionId) matched = true;
    }
    if (matched && st.mtimeMs >= bestMtime) {
      best = { file, stat: st };
      bestMtime = st.mtimeMs;
    }
  }
  return best;
}

function parseArchiveSessionTranscript(file, stat, sessionId) {
  if (stat.size > 16 * 1024 * 1024) {
    return { ok: false, status: 413, error: 'session archive exceeds 16 MiB remote read cap' };
  }
  const buf = fs.readFileSync(file);
  let rawText;
  try {
    rawText = decompressSessionArchiveBuffer(buf, { firstFrameOnly: false, maxOutputBytes: DEFAULT_MAX_ARCHIVE_OUTPUT_BYTES });
  } catch (err) {
    if (err?.code === ARCHIVE_LIMIT_EXCEEDED) {
      return { ok: false, status: 413, code: ARCHIVE_LIMIT_EXCEEDED, error: err.message };
    }
    throw err;
  }
  const lines = rawText.split(/\r?\n/).filter((l) => l.trim());
  let project = '';
  let title = '';
  let model = 'muse-wonder-full-1.0';
  const messages = [];
  const toolFallbackMessages = [];

  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    const type = String(row.type || '');
    if (type === 'session') {
      if (typeof row.cwd === 'string' && row.cwd.trim()) {
        project = cleanArchiveProjectName(path.basename(row.cwd.trim()));
      }
      continue;
    }
    if (type === 'session/title') {
      const rawTitle = row.data?.title ?? row.title;
      if (typeof rawTitle === 'string' && rawTitle.trim()) {
        title = cleanArchiveProjectName(rawTitle);
      }
      continue;
    }
    if (type === 'model/selection') {
      const rawModel = row.data?.model ?? row.model;
      if (typeof rawModel === 'string' && rawModel.trim()) {
        model = rawModel.trim().slice(0, 64);
      }
      continue;
    }
    if (type === 'user/message') {
      const extracted = extractArchiveContentText(
        row.data?.content ?? row.data?.message?.content ?? row.data?.text ?? row.content ?? row.text ?? '',
      );
      const txt = typeof extracted === 'string' ? extracted : '';
      if (txt) {
        messages.push({
          role: 'user',
          text: scrubRemoteText(txt),
          ts: normalizeEpochSec(row.time ?? row.ts),
        });
      }
      continue;
    }
    if (type === 'assistant/message') {
      const extracted = extractArchiveContentText(
        row.data?.message?.content ?? row.data?.content ?? row.data?.text ?? row.message?.content ?? row.content ?? row.text ?? '',
      );
      if (typeof extracted === 'string' && extracted) {
        messages.push({
          role: 'assistant',
          text: scrubRemoteText(extracted),
          ts: normalizeEpochSec(row.time ?? row.ts),
        });
      } else if (extracted && typeof extracted === 'object' && extracted.toolSummary) {
        toolFallbackMessages.push({
          role: 'assistant',
          text: scrubRemoteText(extracted.toolSummary),
          ts: normalizeEpochSec(row.time ?? row.ts),
        });
      }
      continue;
    }
    if (!type || type === 'message' || type === 'chat') {
      const rawRole = String(row.role ?? row.message?.role ?? '').toLowerCase();
      if (rawRole === 'user' || rawRole === 'assistant') {
        const extracted = extractArchiveContentText(
          row.content ?? row.text ?? row.message?.content ?? row.message?.text ?? '',
        );
        const txt = typeof extracted === 'string' ? extracted : '';
        if (txt) {
          messages.push({
            role: rawRole,
            text: scrubRemoteText(txt),
            ts: normalizeEpochSec(row.time ?? row.ts),
          });
        }
      }
    }
  }

  const finalMessages = messages.length > 0 ? messages : toolFallbackMessages;
  return {
    ok: true,
    session: {
      id: sessionId,
      project: scrubRemoteText((title || project || 'Arc Session').slice(0, 80)),
      model: scrubRemoteText(model),
      status: 'active',
      updatedAt: stat.mtime.toISOString(),
      flags: null,
      activeGoal: null,
      messages: finalMessages,
    },
  };
}

export function readRemoteSessionTranscript(home, rawSessionId, { messageLimit = 50 } = {}) {
  const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
  if (!isValidRemoteSessionId(sessionId)) {
    return { ok: false, status: 400, error: 'invalid session id' };
  }
  const archiveHit = findMatchingArchiveFile(home, sessionId);
  let archiveParsed = null;
  if (archiveHit) {
    try {
      const res = parseArchiveSessionTranscript(archiveHit.file, archiveHit.stat, sessionId);
      if (!res.ok) return res;
      archiveParsed = res.session;
    } catch {
      return { ok: false, status: 500, error: 'corrupt session archive' };
    }
  }

  const directJson = path.join(home, 'sessions', `${sessionId}.json`);
  if (fs.existsSync(directJson)) {
    try {
      const doc = JSON.parse(fs.readFileSync(directJson, 'utf8'));
      const jsonMsgs = Array.isArray(doc?.messages)
        ? doc.messages.map((m) => ({
            role: scrubRemoteText(String(m?.role || 'assistant')),
            text: scrubRemoteText(String(m?.text || '')),
            ts: Number(m?.ts || 0) || null,
          }))
        : [];
      const combinedMsgs = archiveParsed && !doc?.seededFromArchive
        ? [...archiveParsed.messages, ...jsonMsgs]
        : jsonMsgs;
      return {
        ok: true,
        session: {
          id: sessionId,
          project: scrubRemoteText(String(doc?.title || archiveParsed?.project || 'Arc Session').slice(0, 80)),
          model: scrubRemoteText(String(doc?.model || archiveParsed?.model || 'muse-wonder-full-1.0').slice(0, 64)),
          status: scrubRemoteText(String(doc?.status || 'active')),
          updatedAt: doc?.updatedAt
            ? new Date(Number(doc.updatedAt) * 1000).toISOString()
            : archiveParsed?.updatedAt || null,
          flags: doc?.flags ? scrubRemoteObject(doc.flags) : null,
          activeGoal: doc?.activeGoal ? scrubRemoteObject(doc.activeGoal) : null,
          messages: combinedMsgs.slice(-messageLimit),
        },
      };
    } catch {
      return { ok: false, status: 500, error: 'corrupt session file' };
    }
  }

  if (archiveParsed) {
    return {
      ok: true,
      session: {
        ...archiveParsed,
        messages: archiveParsed.messages.slice(-messageLimit),
      },
    };
  }
  return { ok: false, status: 404, error: 'session transcript not found' };
}

export function readRemoteWorkspaceState(
  home,
  { scanSessionsFn = null, sessionLimit = 50, allDeviceNotes = {} } = {},
) {
  const effectiveScanFn = typeof scanSessionsFn === 'function' ? scanSessionsFn : scanArchiveSessions;
  const zstdSnap = effectiveScanFn(home, sessionLimit);
  const jsonSessions = scanRuntimeJsonSessions(home, sessionLimit);
  const byId = new Map();
  for (const s of [...(zstdSnap.items || []), ...jsonSessions]) {
    if (s && s.id) byId.set(s.id, s);
  }
  const mergedSessions = [...byId.values()]
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, sessionLimit);

  const workflow = readWorkflowState(home);
  const artex = readArtexPack(home, workflow.flags);
  const activeGoal = readGoalContract(home);
  const boost = readBoostState(home, workflow.flags);
  const hohLedgerTail = readHohLedgerTail(home, 10);
  const remoteQueue = readRemoteQueue(home, 20);
  const scrubbedNotes = scrubRemoteObject(allDeviceNotes);

  const revision = sha256Hex(
    JSON.stringify({
      s: mergedSessions.map((x) => [x.id, x.updatedAt]),
      w: workflow,
      g: activeGoal?.goalId || null,
      b: boost.active,
      a: artex.enabled,
      q: remoteQueue.length,
      n: Object.keys(scrubbedNotes).length,
    }),
  ).slice(0, 16);

  return {
    ok: true,
    revision,
    generatedAt: new Date().toISOString(),
    sessions: {
      items: mergedSessions,
      count: mergedSessions.length,
    },
    notes: scrubbedNotes,
    workflow,
    activeGoal,
    boost,
    artex,
    hohLedgerTail,
    remoteQueue,
  };
}

export function readGatewayToken(home) {
  const candidates = [
    path.join(home, 'gateway', 'gateway.token'),
    path.join(home, '.gateway-token'),
  ];
  for (const file of candidates) {
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (raw && !/[\x00-\x1f\x7f]/.test(raw)) return raw;
    } catch {
      // check next candidate path
    }
  }
  return '';
}

function isLoopbackHttpUrl(parsed) {
  if (!parsed || parsed.protocol !== 'http:' || parsed.username || parsed.password) return false;
  const host = String(parsed.hostname || '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

function readGatewayRouteFallbacks(home, baseOrigin) {
  const out = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'gateway.json'), 'utf8'));
    if (Array.isArray(cfg?.routes)) {
      for (const r of cfg.routes) {
        if (!r || r.anthropic === true || typeof r.prefix !== 'string') continue;
        const pfx = r.prefix.trim().replace(/\/+$/, '');
        if (!pfx.startsWith('/')) continue;
        out.push(`${baseOrigin}${pfx}/chat/completions`);
      }
    }
  } catch {
    // optional gateway.json route hints
  }
  return out;
}

function resolveLoopbackGatewayEndpoints(home, explicitGatewayUrl, env, hasGatewayFetch, hasToken) {
  const dedup = (arr) => [...new Set(arr)];
  const rawExplicit = String(explicitGatewayUrl || env?.ARC_GATEWAY_URL || loadTelegramConfig(home, env).gatewayUrl || '').trim();
  if (rawExplicit) {
    let parsed;
    try {
      parsed = new URL(rawExplicit);
    } catch {
      return [];
    }
    if (!isLoopbackHttpUrl(parsed)) return [];
    const baseOrigin = `${parsed.protocol}//${parsed.host}`;
    if (!parsed.pathname || parsed.pathname === '/') {
      return dedup([`${baseOrigin}/v1/chat/completions`, ...readGatewayRouteFallbacks(home, baseOrigin)]);
    }
    return dedup([parsed.toString(), ...readGatewayRouteFallbacks(home, baseOrigin)]);
  }

  if (process.env.NODE_TEST_CONTEXT && !hasGatewayFetch && !hasToken) {
    return [];
  }

  let port = 7424;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'gateway.json'), 'utf8'));
    const p = Number(cfg?.port);
    if (Number.isInteger(p) && p > 0 && p <= 65535) port = p;
  } catch {
    // default 7424
  }
  const baseOrigin = `http://127.0.0.1:${port}`;
  return dedup([`${baseOrigin}/v1/chat/completions`, ...readGatewayRouteFallbacks(home, baseOrigin)]);
}

function extractGatewayCompletionText(rawBody) {
  if (!rawBody) return '';
  let data = rawBody;
  if (typeof rawBody === 'string') {
    const trimmed = rawBody.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{')) {
      try {
        data = JSON.parse(trimmed);
      } catch {
        return '';
      }
    } else if (trimmed.includes('data:')) {
      const deltas = [];
      let completedFallback = '';
      for (const line of trimmed.split(/\r?\n/)) {
        const clean = line.trim();
        if (!clean.startsWith('data:')) continue;
        const payload = clean.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const evt = JSON.parse(payload);
          const rawDelta = evt?.choices?.[0]?.delta?.content
            ?? (typeof evt?.delta === 'string' ? evt.delta : evt?.delta?.text)
            ?? '';
          if (typeof rawDelta === 'string' && rawDelta) {
            deltas.push(rawDelta);
          } else if (Array.isArray(rawDelta)) {
            const partTxt = extractArchiveContentText(rawDelta);
            if (typeof partTxt === 'string' && partTxt) deltas.push(partTxt);
          }
          const fullMsg = extractGatewayCompletionText(evt?.response ?? evt);
          if (fullMsg) completedFallback = fullMsg;
        } catch {
          // skip malformed SSE frame
        }
      }
      return deltas.join('').trim() || completedFallback;
    } else {
      return '';
    }
  }

  if (!data || typeof data !== 'object') return '';
  const choiceMsg = data?.choices?.[0]?.message?.content;
  if (typeof choiceMsg === 'string' && choiceMsg.trim()) return choiceMsg.trim();
  if (Array.isArray(choiceMsg)) {
    const txt = extractArchiveContentText(choiceMsg);
    if (typeof txt === 'string' && txt.trim()) return txt.trim();
  }
  if (typeof data?.choices?.[0]?.text === 'string' && data.choices[0].text.trim()) {
    return data.choices[0].text.trim();
  }
  if (typeof data?.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  if (Array.isArray(data?.output)) {
    const parts = [];
    for (const item of data.output) {
      const txt = extractArchiveContentText(item?.content ?? '');
      if (typeof txt === 'string' && txt) parts.push(txt);
    }
    if (parts.length > 0) return parts.join('\n').trim();
  }
  const topContent = extractArchiveContentText(data?.content ?? '');
  return typeof topContent === 'string' ? topContent.trim() : '';
}

async function invokeLoopbackGatewayCompletion({
  home,
  model,
  models = null,
  systemPrompt,
  historyMessages = [],
  userTask,
  effort = 'xhigh',
  env = process.env,
  gatewayUrl = '',
  gatewayFetch = null,
  gatewayTimeoutMs = 20000,
} = {}) {
  const fetchFn = typeof gatewayFetch === 'function' ? gatewayFetch : globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, reason: 'fetch_unavailable' };
  }
  const token = readGatewayToken(home);
  const endpoints = resolveLoopbackGatewayEndpoints(
    home,
    gatewayUrl,
    env,
    typeof gatewayFetch === 'function',
    Boolean(token),
  );
  if (endpoints.length === 0) {
    return { ok: false, reason: 'gateway_unconfigured_or_non_loopback' };
  }

  const candidateModels = Array.isArray(models) && models.length > 0
    ? [...new Set(models.filter((m) => typeof m === 'string' && m.trim()))]
    : [model || 'muse-wonder-full-1.0'];

  const messages = [{ role: 'system', content: scrubRemoteText(systemPrompt) }];
  for (const m of historyMessages.slice(-10)) {
    const role = m?.role === 'user' ? 'user' : 'assistant';
    const text = scrubRemoteText(String(m?.text || '').trim());
    if (text) messages.push({ role, content: text });
  }
  messages.push({ role: 'user', content: scrubRemoteText(userTask) });

  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers['X-Arc-Gateway-Token'] = token;
  }
  const timeout = Math.max(250, Math.min(Number(gatewayTimeoutMs) || 20000, 120000));
  const RETRYABLE_UPSTREAM_STATUSES = new Set([404, 502, 503, 504]);

  let lastReason = 'offline';
  let abortAll = false;
  for (let mIdx = 0; mIdx < candidateModels.length && !abortAll; mIdx++) {
    const activeModel = candidateModels[mIdx];
    const body = JSON.stringify({
      model: activeModel,
      messages,
      reasoning_effort: effort,
      stream: false,
    });
    for (let i = 0; i < endpoints.length; i++) {
      const url = endpoints[i];
      const hasMoreAttempts = i + 1 < endpoints.length || mIdx + 1 < candidateModels.length;
      try {
        const res = await fetchFn(url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(timeout),
        });
        if (!res) {
          lastReason = 'empty_response';
          abortAll = true;
          break;
        }
        if (RETRYABLE_UPSTREAM_STATUSES.has(res.status) && hasMoreAttempts) {
          lastReason = `http_${res.status}`;
          continue;
        }
        if (!res.ok) {
          lastReason = `http_${res.status}`;
          abortAll = true;
          break;
        }
        const rawText = typeof res.text === 'function'
          ? await res.text()
          : JSON.stringify(await res.json());
        const answer = scrubRemoteText(extractGatewayCompletionText(rawText));
        if (answer) {
          return { ok: true, text: answer, endpoint: url, model: activeModel };
        }
        lastReason = 'empty_completion';
        if (!hasMoreAttempts) abortAll = true;
      } catch (err) {
        lastReason = scrubRemoteText(String(err?.name || err?.code || 'offline').slice(0, 48));
        abortAll = true;
        break;
      }
    }
  }
  return { ok: false, reason: lastReason };
}

export async function executeRemoteArcCommand(
  home,
  payload = {},
  {
    source = 'mobile-app',
    env = process.env,
    gatewayUrl = '',
    gatewayFetch = null,
    gatewayTimeoutMs = 20000,
  } = {},
) {
  const action = String(payload?.action || '').trim().toLowerCase();
  const wf = readWorkflowState(home);

  if (action === 'goal_set') {
    const artexOn = typeof payload.artex === 'boolean' ? payload.artex : wf.flags.artex;
    const goal = lockGoalContract(home, payload.objective || '', artexOn);
    appendRemoteQueueEntry(home, {
      id: `cmd-${Date.now()}`,
      action: 'goal_set',
      source,
      summary: `Locked ${goal.goalId}: ${goal.objective}`,
      at: new Date().toISOString(),
    });
    return { ok: true, action, goal };
  }

  if (action === 'goal_status') {
    return { ok: true, action, goal: readGoalContract(home) };
  }

  if (action === 'goal_clear') {
    clearGoalContract(home);
    appendRemoteQueueEntry(home, {
      id: `cmd-${Date.now()}`,
      action: 'goal_clear',
      source,
      summary: 'Cleared active Goal Contract',
      at: new Date().toISOString(),
    });
    return { ok: true, action, goal: null };
  }

  if (action === 'boost_toggle') {
    const enabled = payload.enabled !== false;
    const nextFlags = normalizeFlags(
      enabled ? { ...wf.flags, swarm: true, preqa: true } : { ...wf.flags, swarm: false },
      DEFAULT_FLAGS,
    );
    const savedWf = writeWorkflowState(home, true, nextFlags);
    const boost = writeBoostState(home, enabled);
    appendRemoteQueueEntry(home, {
      id: `cmd-${Date.now()}`,
      action: 'boost_toggle',
      source,
      summary: enabled
        ? 'Enabled /boost (effort=max, muse-wonder-full-1.0 + gpt-6.3-astra, parallel probes)'
        : 'Disabled /boost swarm escalation',
      at: new Date().toISOString(),
    });
    return { ok: true, action, boost, workflow: savedWf };
  }

  if (action === 'artex_toggle') {
    const enabled = payload.enabled !== false;
    const nextFlags = normalizeFlags({ ...wf.flags, artex: enabled }, DEFAULT_FLAGS);
    const savedWf = writeWorkflowState(home, wf.persistent || !enabled, nextFlags);
    const artex = writeArtexPack(home, enabled);
    appendRemoteQueueEntry(home, {
      id: `cmd-${Date.now()}`,
      action: 'artex_toggle',
      source,
      summary: `ARTEX V0.6.5 OffSec platform ${enabled ? 'enabled (--artex)' : 'disabled (--no-artex)'}`,
      at: new Date().toISOString(),
    });
    return { ok: true, action, artex, workflow: savedWf };
  }

  if (action === 'flags_update') {
    const incomingFlags = payload.flags && typeof payload.flags === 'object' ? payload.flags : {};
    const incomingDomains = ['defsec', 'offsec', 'science'].filter((k) => incomingFlags[k] === true);
    const baseFlags = incomingDomains.length === 1
      ? { ...wf.flags, defsec: false, offsec: false, science: false }
      : wf.flags;
    const savedWf = writeWorkflowState(
      home,
      payload.persistent !== undefined ? Boolean(payload.persistent) : true,
      { ...baseFlags, ...incomingFlags },
    );
    return { ok: true, action, workflow: savedWf, artex: readArtexPack(home, savedWf.flags) };
  }

  if (action === 'prompt_dispatch') {
    const cleanPrompt = scrubRemoteText(String(payload.prompt || '').trim());
    if (!cleanPrompt) {
      throw Object.assign(new Error('prompt text is required'), { status: 400 });
    }
    const tokens = cleanPrompt.split(/\s+/);
    let idx = 0;
    const slashOrder = [];
    const slashSet = new Set();
    const flagOverrides = {};
    let clearFlagsRequested = false;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok === '--') { idx += 1; break; }
      if (tok === '--clear') {
        clearFlagsRequested = true;
        idx += 1;
        continue;
      }
      if (tok.startsWith('/') && tok.length > 1) {
        const cleanSlash = tok.slice(1).replace(/[,;]+$/u, '').toLowerCase();
        slashSet.add(cleanSlash);
        if (!slashOrder.includes(cleanSlash)) slashOrder.push(cleanSlash);
        if (Object.prototype.hasOwnProperty.call(DEFAULT_FLAGS, cleanSlash) && flagOverrides[cleanSlash] === undefined) {
          flagOverrides[cleanSlash] = true;
        }
        idx += 1;
        continue;
      }
      if (tok.startsWith('--') && tok.length > 2) {
        const rawFlag = tok.slice(2);
        const negated = rawFlag.startsWith('no-');
        const stripped = negated ? rawFlag.slice(3) : rawFlag;
        const key = stripped === 'persist' ? 'persistent' : stripped;
        if (Object.prototype.hasOwnProperty.call(DEFAULT_FLAGS, key)) {
          flagOverrides[key] = !negated;
          idx += 1;
          continue;
        }
      }
      break;
    }
    const rawTaskBody = tokens.slice(idx).join(' ').trim();
    const explicitDomains = ['defsec', 'offsec', 'science'].filter((k) => flagOverrides[k] === true);
    if (explicitDomains.length > 1) {
      throw Object.assign(
        new Error(`${explicitDomains.map((k) => `--${k}`).join(' and ')} contradict each other; choose one domain scope.`),
        { status: 400 },
      );
    }
    const baseWfFlags = clearFlagsRequested
      ? { ...DEFAULT_FLAGS }
      : explicitDomains.length === 1
        ? { ...wf.flags, defsec: false, offsec: false, science: false }
        : wf.flags;
    if (
      flagOverrides.preqa === false &&
      (slashSet.has('boost') || flagOverrides.swarm === true || (baseWfFlags.swarm && flagOverrides.swarm !== false))
    ) {
      throw Object.assign(
        new Error('--no-preqa contradicts --swarm; swarm requires the pre-QA gate.'),
        { status: 400 },
      );
    }
    let curFlags = normalizeFlags({ ...baseWfFlags, ...flagOverrides }, DEFAULT_FLAGS);
    if (slashSet.has('boost')) {
      curFlags = normalizeFlags({ ...curFlags, swarm: true, preqa: true }, DEFAULT_FLAGS);
      writeBoostState(home, true);
    } else if (clearFlagsRequested) {
      writeBoostState(home, false);
    }
    const shouldPersistFlags = clearFlagsRequested
      ? false
      : Boolean(wf.persistent || Object.keys(flagOverrides).length > 0 || slashSet.has('boost'));
    writeWorkflowState(home, shouldPersistFlags, curFlags);

    let lockedGoal = readGoalContract(home);
    let goalActionNote = '';
    const lowerBody = rawTaskBody.toLowerCase();
    const isMetaGoalControl = slashSet.has('goal') && (!rawTaskBody || lowerBody === 'clear' || lowerBody === 'status');
    if (slashSet.has('goal')) {
      if (lowerBody === 'clear') {
        clearGoalContract(home);
        lockedGoal = null;
        goalActionNote = 'Cleared active Goal Contract.';
      } else if (!rawTaskBody || lowerBody === 'status') {
        goalActionNote = lockedGoal
          ? `Active Goal ${lockedGoal.goalId}: ${lockedGoal.objective}.`
          : 'No active Goal Contract locked.';
      } else {
        lockedGoal = lockGoalContract(home, rawTaskBody, curFlags.artex);
        goalActionNote = `Locked ${lockedGoal.goalId}: ${lockedGoal.objective}.`;
      }
    }

    const boostActive = slashSet.has('boost') || Boolean(curFlags.swarm && curFlags.preqa);
    const gptOrder = slashOrder.indexOf('gpt');
    const museOrder = slashOrder.indexOf('muse');
    const primaryIsGpt = gptOrder >= 0 && (museOrder < 0 || gptOrder < museOrder);
    const dualFamily = boostActive || (slashSet.has('gpt') && slashSet.has('muse'));
    const targetModels = dualFamily
      ? (primaryIsGpt ? ['gpt-6.3-astra', 'muse-wonder-full-1.0'] : ['muse-wonder-full-1.0', 'gpt-6.3-astra'])
      : primaryIsGpt
        ? ['gpt-6.3-astra']
        : ['muse-wonder-full-1.0'];

    const requestedSessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    const sessionId = isValidRemoteSessionId(requestedSessionId)
      ? requestedSessionId
      : 'arc-mobile-telegram';
    const sessionFile = path.join(home, 'sessions', `${sessionId}.json`);
    let sessionDoc = {
      sessionId,
      version: '0.8.0',
      title: 'Mobile Telegram Workspace',
      model: targetModels[0],
      status: 'active',
      createdAt: Math.floor(Date.now() / 1000),
      updatedAt: Math.floor(Date.now() / 1000),
      flags: curFlags,
      messages: [],
    };
    let loadedExistingJson = false;
    try {
      if (fs.existsSync(sessionFile)) {
        sessionDoc = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
        loadedExistingJson = true;
      }
    } catch {
      // start clean doc
    }
    if (!loadedExistingJson) {
      const archiveHit = findMatchingArchiveFile(home, sessionId);
      if (archiveHit) {
        try {
          const parsedArchive = parseArchiveSessionTranscript(archiveHit.file, archiveHit.stat, sessionId);
          if (parsedArchive.ok && parsedArchive.session) {
            sessionDoc.title = parsedArchive.session.project || sessionDoc.title;
            sessionDoc.model = parsedArchive.session.model || sessionDoc.model;
            sessionDoc.messages = parsedArchive.session.messages.slice(-48);
            sessionDoc.seededFromArchive = true;
          }
        } catch {
          // continue without archive seed
        }
      }
    }

    const summaryParts = [
      goalActionNote || (lockedGoal ? `Goal ${lockedGoal.goalId} active.` : ''),
      boostActive ? 'Boost max-effort cross-family routing (muse-wonder-full-1.0 + gpt-6.3-astra).' : `Routed to ${targetModels.join(' + ')}.`,
      `ARTEX V0.6.5 OffSec platform ${curFlags.artex ? 'on (--artex)' : 'off (--no-artex)'}.`,
    ].filter(Boolean);
    let responseText = summaryParts.join(' ');
    let llmExecuted = false;
    let gatewayStatus = 'skipped';

    if (rawTaskBody && !isMetaGoalControl) {
      const domainScope = ['defsec', 'offsec', 'science'].find((k) => curFlags[k]) || 'general';
      const systemLines = [
        'Arc Harness Mobile Telegram execution bridge (0.8.0). Answer concisely in plain English with zero unredacted secrets or PANs.',
        `ARTEX V0.6.5 OffSec platform: ${curFlags.artex ? 'enabled (--artex)' : 'disabled (--no-artex)'} | domain: ${domainScope} | effort: ${boostActive ? 'max' : 'xhigh'}.`,
        lockedGoal ? `Active Goal Contract (${lockedGoal.goalId}): ${lockedGoal.objective}` : '',
      ].filter(Boolean);
      const gwOutcome = await invokeLoopbackGatewayCompletion({
        home,
        model: targetModels[0],
        models: targetModels,
        systemPrompt: systemLines.join('\n'),
        historyMessages: Array.isArray(sessionDoc.messages) ? sessionDoc.messages : [],
        userTask: rawTaskBody,
        effort: boostActive ? 'max' : 'xhigh',
        env,
        gatewayUrl,
        gatewayFetch,
        gatewayTimeoutMs,
      });
      if (gwOutcome.ok && gwOutcome.text) {
        llmExecuted = true;
        gatewayStatus = 'ok';
        responseText = goalActionNote ? `${goalActionNote}\n\n${gwOutcome.text}` : gwOutcome.text;
      } else {
        gatewayStatus = gwOutcome.reason || 'offline';
      }
    }

    const ts = Math.floor(Date.now() / 1000);
    sessionDoc.updatedAt = ts;
    sessionDoc.flags = curFlags;
    sessionDoc.activeGoal = lockedGoal;
    sessionDoc.messages = Array.isArray(sessionDoc.messages) ? sessionDoc.messages.slice(-98) : [];
    sessionDoc.messages.push({ role: 'user', text: cleanPrompt, ts });
    sessionDoc.messages.push({ role: 'assistant', text: responseText, ts });
    writeAtomicJson(sessionFile, sessionDoc, 0o600);

    const record = appendRemoteQueueEntry(home, {
      id: `cmd-${Date.now()}`,
      action: 'prompt_dispatch',
      source,
      sessionId,
      prompt: cleanPrompt,
      targetModels,
      effort: boostActive ? 'max' : 'xhigh',
      goalId: lockedGoal?.goalId || null,
      llmExecuted,
      gatewayStatus,
      summary: responseText.slice(0, 600),
      at: new Date().toISOString(),
    });
    return {
      ok: true,
      action,
      sessionId,
      record,
      goal: lockedGoal,
      targetModels,
      llmExecuted,
      gatewayStatus,
      response: responseText,
    };
  }

  throw Object.assign(
    new Error(`unsupported remote command action '${scrubRemoteText(action)}'`),
    { status: 400 },
  );
}

export function splitTelegramMessageChunks(text, maxChars = 4000) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return [str];
  const chunks = [];
  let pos = 0;
  while (pos < str.length) {
    if (str.length - pos <= maxChars) {
      chunks.push(str.slice(pos));
      break;
    }
    const windowSlice = str.slice(pos, pos + maxChars);
    let cut = windowSlice.lastIndexOf('\n');
    if (cut < Math.floor(maxChars * 0.4)) {
      cut = windowSlice.lastIndexOf(' ');
    }
    if (cut < Math.floor(maxChars * 0.4)) {
      cut = maxChars;
    } else {
      cut += 1;
    }
    chunks.push(str.slice(pos, pos + cut));
    pos += cut;
  }
  return chunks;
}

async function sendTelegramApiMessage(botToken, payload, fetchImpl = globalThis.fetch) {
  if (!botToken || typeof fetchImpl !== 'function') return { ok: false };
  const chunks = splitTelegramMessageChunks(payload?.text ?? '', 4000);
  let lastResult = { ok: false };
  for (let i = 0; i < chunks.length; i++) {
    const chunkPayload = { ...payload, text: chunks[i] };
    if (i + 1 < chunks.length && chunkPayload.reply_markup) {
      delete chunkPayload.reply_markup;
    }
    const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(chunkPayload),
      signal: AbortSignal.timeout(10000),
    });
    lastResult = await res.json().catch(() => ({ ok: res.ok }));
  }
  return lastResult;
}

export async function handleTelegramBotUpdate(
  update = {},
  {
    home,
    env = process.env,
    fetchImpl = globalThis.fetch,
    gatewayUrl = '',
    gatewayFetch = null,
    gatewayTimeoutMs = 20000,
    sendReply = null,
  } = {},
) {
  const cfg = loadTelegramConfig(home, env);
  const cmdOpts = { source: 'telegram-bot', env, gatewayUrl, gatewayFetch, gatewayTimeoutMs };
  const msg = update?.message || update?.edited_message || null;
  if (!msg || !msg.chat || msg.chat.id === undefined) {
    return { ok: true, ignored: true };
  }
  const chatId = msg.chat.id;
  const fromId = Number.parseInt(String(msg.from?.id ?? ''), 10);
  const rawDeliver = typeof sendReply === 'function'
    ? sendReply
    : (replyPayload) => sendTelegramApiMessage(cfg.botToken, replyPayload, fetchImpl);
  const deliver = async (replyPayload) => {
    const parts = splitTelegramMessageChunks(replyPayload?.text ?? '', 4000);
    let out;
    for (let i = 0; i < parts.length; i++) {
      const p = { ...replyPayload, text: parts[i] };
      if (i + 1 < parts.length && p.reply_markup) delete p.reply_markup;
      out = await rawDeliver(p);
    }
    return out;
  };

  if (!Number.isInteger(fromId) || cfg.allowedUserIds.length === 0 || !cfg.allowedUserIds.includes(fromId)) {
    await deliver({
      chat_id: chatId,
      text: 'Access denied. Pair your Telegram user ID in Arc Harness host settings.',
    });
    return { ok: true, authorized: false };
  }

  const rawText = scrubRemoteText(String(msg.text || '').trim());
  const [firstWord, ...restTokens] = rawText.split(/\s+/);
  const cmd = firstWord.startsWith('/') ? firstWord.split('@')[0].toLowerCase() : '';
  const argText = restTokens.join(' ').trim();

  if (cmd === '/start' || cmd === '/menu') {
    const snap = readRemoteWorkspaceState(home);
    const lines = [
      'Arc Harness Mobile 0.8.0 connected.',
      `ARTEX V0.6.5 OffSec platform: ${snap.artex.enabled ? 'on (--artex)' : 'off (--no-artex)'}`,
      `Active goal: ${snap.activeGoal ? `${snap.activeGoal.goalId} (${snap.activeGoal.objective})` : 'none'}`,
      `Boost escalation: ${snap.boost.active ? 'active (max effort, cross-family)' : 'standby'}`,
      `Synced sessions: ${snap.sessions.count} (revision ${snap.revision})`,
      'Commands: /status, /goal <objective|status|clear>, /boost <on|off>, /artex <on|off>, /sessions, /session <id>, /sync, /prompt <task>',
    ];
    const reply = { chat_id: chatId, text: lines.join('\n') };
    if (cfg.publicUrl) {
      reply.reply_markup = {
        inline_keyboard: [[{ text: 'Open Arc Harness Mobile', web_app: { url: cfg.publicUrl } }]],
      };
    }
    await deliver(reply);
    return { ok: true, authorized: true, command: cmd };
  }

  if (cmd === '/status') {
    const snap = readRemoteWorkspaceState(home);
    const activeFlags = Object.entries(snap.workflow.flags)
      .flatMap(([k, v]) => (k === 'artex' ? [v ? '--artex' : '--no-artex'] : v ? [`--${k}`] : []))
      .join(' ');
    const lastSeq = snap.hohLedgerTail.at(-1)?.seq ?? 'none';
    await deliver({
      chat_id: chatId,
      text: [
        `Arc Harness status (rev ${snap.revision}):`,
        `Flags: ${activeFlags}`,
        `ARTEX platform: ${snap.artex.enabled ? 'enabled' : 'disabled'}`,
        `Boost: ${snap.boost.active ? `on (${snap.boost.crossFamily}, effort=max)` : 'off'}`,
        `Goal: ${snap.activeGoal ? `${snap.activeGoal.goalId} - ${snap.activeGoal.objective}` : 'none'}`,
        `Sessions: ${snap.sessions.count}, latest HoH seq: ${lastSeq}`,
      ].join('\n'),
    });
    return { ok: true, authorized: true, command: cmd };
  }

  if (cmd === '/goal') {
    if (argText.toLowerCase() === 'clear') {
      await withHomeLock(home, () => executeRemoteArcCommand(home, { action: 'goal_clear' }, cmdOpts));
      await deliver({ chat_id: chatId, text: 'Cleared active Goal Contract.' });
    } else if (!argText || argText.toLowerCase() === 'status') {
      const g = readGoalContract(home);
      await deliver({
        chat_id: chatId,
        text: g ? `Active Goal ${g.goalId}: ${g.objective}` : 'No active Goal Contract locked.',
      });
    } else {
      const res = await withHomeLock(home, () =>
        executeRemoteArcCommand(
          home,
          { action: 'goal_set', objective: argText },
          cmdOpts,
        ),
      );
      await deliver({
        chat_id: chatId,
        text: `Locked ${res.goal.goalId}: ${res.goal.objective} (${res.goal.acceptanceCriteria.length} checks).`,
      });
    }
    return { ok: true, authorized: true, command: cmd };
  }

  if (cmd === '/boost') {
    const turnOff = argText.toLowerCase() === 'off' || argText === '0';
    if (!argText || argText.toLowerCase() === 'on' || turnOff) {
      const res = await withHomeLock(home, () =>
        executeRemoteArcCommand(
          home,
          { action: 'boost_toggle', enabled: !turnOff },
          cmdOpts,
        ),
      );
      await deliver({
        chat_id: chatId,
        text: res.boost.active
          ? `Boost enabled: effort=${res.boost.reasoningEffort}, models=${res.boost.crossFamily}.`
          : 'Boost disabled.',
      });
    } else {
      const res = await withHomeLock(home, () =>
        executeRemoteArcCommand(
          home,
          { action: 'prompt_dispatch', prompt: `/boost ${argText}` },
          cmdOpts,
        ),
      );
      await deliver({ chat_id: chatId, text: res.response });
    }
    return { ok: true, authorized: true, command: cmd };
  }

  if (cmd === '/artex') {
    const lower = argText.toLowerCase();
    if (lower === 'off' || lower === 'false' || lower === '0') {
      await withHomeLock(home, () => executeRemoteArcCommand(home, { action: 'artex_toggle', enabled: false }, cmdOpts));
      await deliver({ chat_id: chatId, text: 'ARTEX V0.6.5 OffSec platform set to --no-artex.' });
    } else if (lower === 'on' || lower === 'true' || lower === '1') {
      await withHomeLock(home, () => executeRemoteArcCommand(home, { action: 'artex_toggle', enabled: true }, cmdOpts));
      await deliver({ chat_id: chatId, text: 'ARTEX V0.6.5 OffSec platform enabled (--artex).' });
    } else {
      const snap = readRemoteWorkspaceState(home);
      await deliver({
        chat_id: chatId,
        text: `ARTEX V0.6.5 OffSec platform: ${snap.artex.enabled ? 'enabled by default (--artex)' : 'disabled (--no-artex)'}.`,
      });
    }
    return { ok: true, authorized: true, command: cmd };
  }

  if (cmd === '/session') {
    const tr = readRemoteSessionTranscript(home, argText || 'arc-mobile-telegram', { messageLimit: 6 });
    if (!tr.ok) {
      await deliver({ chat_id: chatId, text: `Session lookup: ${tr.error}.` });
    } else {
      const lines = tr.session.messages.map((m) => `[${m.role}] ${m.text.slice(0, 220)}`);
      await deliver({
        chat_id: chatId,
        text: [`Session ${tr.session.id} (${tr.session.project}):`, ...(lines.length ? lines : ['(no messages yet)'])].join('\n'),
      });
    }
    return { ok: true, authorized: true, command: cmd };
  }

  if (cmd === '/sessions') {
    const snap = readRemoteWorkspaceState(home, { sessionLimit: 5 });
    const lines = snap.sessions.items.length
      ? snap.sessions.items.map((s, i) => `${i + 1}. ${s.project} (${s.id})`)
      : ['No local sessions recorded yet.'];
    await deliver({ chat_id: chatId, text: `Recent sessions:\n${lines.join('\n')}` });
    return { ok: true, authorized: true, command: cmd };
  }

  if (cmd === '/sync') {
    const snap = readRemoteWorkspaceState(home);
    await deliver({
      chat_id: chatId,
      text: `Workspace sync revision ${snap.revision}, ${snap.sessions.count} sessions, ${snap.remoteQueue.length} remote events.`,
    });
    return { ok: true, authorized: true, command: cmd };
  }

  const promptBody = cmd === '/prompt' ? argText : rawText;
  if (promptBody) {
    try {
      const res = await withHomeLock(home, () =>
        executeRemoteArcCommand(
          home,
          { action: 'prompt_dispatch', prompt: promptBody },
          cmdOpts,
        ),
      );
      await deliver({ chat_id: chatId, text: res.response });
      return { ok: true, authorized: true, command: cmd || 'text' };
    } catch (err) {
      if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
        const cleanErr = scrubRemoteText(String(err.message || 'invalid command'));
        await deliver({ chat_id: chatId, text: `Command rejected: ${cleanErr}` });
        return { ok: true, authorized: true, command: cmd || 'text', rejected: cleanErr };
      }
      throw err;
    }
  }

  return { ok: true, authorized: true };
}

export function createTelegramPoller({
  home,
  env = process.env,
  fetchImpl = globalThis.fetch,
  gatewayUrl = '',
  gatewayFetch = null,
  gatewayTimeoutMs = 20000,
  intervalMs = 2500,
} = {}) {
  let stopped = false;
  let timer = null;
  let offset = 0;

  const tick = async () => {
    if (stopped) return;
    const cfg = loadTelegramConfig(home, env);
    if (cfg.botToken && cfg.allowedUserIds.length > 0 && typeof fetchImpl === 'function') {
      try {
        const res = await fetchImpl(
          `https://api.telegram.org/bot${cfg.botToken}/getUpdates?timeout=1&offset=${offset}`,
          { method: 'GET', signal: AbortSignal.timeout(8000) },
        );
        if (res && res.ok) {
          const data = await res.json();
          if (data?.ok && Array.isArray(data.result)) {
            for (const upd of data.result) {
              if (Number.isInteger(upd?.update_id) && upd.update_id >= offset) {
                offset = upd.update_id + 1;
              }
              await handleTelegramBotUpdate(upd, {
                home,
                env,
                fetchImpl,
                gatewayUrl,
                gatewayFetch,
                gatewayTimeoutMs,
              });
            }
          }
        }
      } catch {
        // retry on next interval
      }
    }
    if (!stopped) {
      timer = setTimeout(tick, intervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
  };

  timer = setTimeout(tick, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();

  return {
    isActive: () => !stopped,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
