// Multi-account store for A2API. Tokens stay local, mode 0600, never printed whole.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { listModelSpecs } from './gemini-web.mjs';

export const STORE_VERSION = 1;
export const DEFAULT_PORT = 3065;
export const DEFAULT_HOST = '127.0.0.1';

export function arcHome() {
  return process.env.ARC_HOME || path.join(os.homedir(), '.arc');
}

export function dataDir() {
  return path.join(arcHome(), 'a2api');
}

export function storePath() {
  return path.join(dataDir(), 'accounts.json');
}

export function storeLockPath() {
  return `${storePath()}.lock`;
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
let lockDepth = 0;

function sleepMs(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.max(1, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireStoreLock({ timeoutMs = 4000, staleMs = 15000 } = {}) {
  if (lockDepth > 0) {
    lockDepth += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        lockDepth = Math.max(0, lockDepth - 1);
      }
    };
  }
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const lockFile = storeLockPath();
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
      fs.closeSync(fd);
      lockDepth = 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        lockDepth = Math.max(0, lockDepth - 1);
        try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
      };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      try {
        const raw = fs.readFileSync(lockFile, 'utf8');
        const info = JSON.parse(raw);
        const age = Date.now() - (Number(info?.at) || 0);
        if (age > staleMs || (info?.pid && !isPidAlive(Number(info.pid)))) {
          try { fs.unlinkSync(lockFile); continue; } catch { /* retry */ }
        }
      } catch {
        try {
          const stat = fs.statSync(lockFile);
          if (Date.now() - stat.mtimeMs > staleMs) {
            fs.unlinkSync(lockFile);
            continue;
          }
        } catch { /* retry */ }
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring A2API store lock at ${lockFile}.`);
      }
      sleepMs(15);
    }
  }
}

export function withStoreLock(fn, options) {
  const release = acquireStoreLock(options);
  let isAsync = false;
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      isAsync = true;
      return out.finally(release);
    }
    return out;
  } finally {
    if (!isAsync) release();
  }
}

export function emptyStore() {
  return {
    version: STORE_VERSION,
    defaultAccountId: null,
    gateway: { host: DEFAULT_HOST, port: DEFAULT_PORT, key: '' },
    accounts: [],
  };
}

export function ensureGatewayKey(store) {
  store.gateway = store.gateway || { host: DEFAULT_HOST, port: DEFAULT_PORT, key: '' };
  if (!store.gateway.key) store.gateway.key = `sk-a2api-${crypto.randomBytes(24).toString('hex')}`;
  if (!store.gateway.host) store.gateway.host = DEFAULT_HOST;
  if (!store.gateway.port) store.gateway.port = DEFAULT_PORT;
  return store.gateway.key;
}

export function loadStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(), 'utf8'));
    const store = { ...emptyStore(), ...parsed };
    store.accounts = Array.isArray(store.accounts) ? store.accounts : [];
    store.gateway = { ...emptyStore().gateway, ...(store.gateway || {}) };
    return store;
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyStore();
    throw new Error(`Cannot read A2API store at ${storePath()}: ${error.message}`);
  }
}

export function saveStore(store) {
  return withStoreLock(() => {
    fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
    const file = storePath();
    const temp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* Windows accepts mode on create */ }
    return file;
  });
}

export function accountIdFor(email, authUser) {
  const safe = String(email || 'account').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `${safe || 'account'}-u${Number(authUser) || 0}`;
}

export function accountLabel(account) {
  if (!account || typeof account !== 'object') return 'Account';
  const cleanName = typeof account.name === 'string' ? account.name.trim() : '';
  const cleanEmail = typeof account.email === 'string' ? account.email.trim() : '';
  const cleanId = typeof account.id === 'string' ? account.id.trim() : '';
  return ((cleanName && cleanName !== cleanEmail) ? cleanName : (cleanEmail || cleanName)) || cleanId || 'Account';
}

export function addOrUpdateAccount(store, input, { makeDefault = false } = {}) {
  const authUser = Number.isInteger(input.authUser) ? input.authUser : 0;
  const email = String(input.email || '').trim();
  const customName = typeof input.name === 'string' ? input.name.trim() : '';
  const id = input.id || accountIdFor(email, authUser);
  const existing = store.accounts.find((a) => a.id === id) ||
    store.accounts.find((a) => a.email && email && a.email.toLowerCase() === email.toLowerCase() && a.authUser === authUser);
  const now = new Date().toISOString();
  const record = existing || {
    id,
    name: customName || email || `Account ${authUser + 1}`,
    email,
    authUser,
    cookies: '',
    enabled: true,
    priority: store.accounts.length,
    addedAt: now,
    lastUsedAt: null,
    lastError: null,
    cooldownUntil: null,
    models: [],
  };
  if (customName) record.name = customName;
  if (email) record.email = email;
  record.authUser = authUser;
  if (input.cookies) record.cookies = input.cookies;
  if (Array.isArray(input.models)) record.models = input.models;
  if (typeof input.enabled === 'boolean') record.enabled = input.enabled;
  if (typeof input.priority === 'number') record.priority = input.priority;
  if (input.lastError !== undefined) record.lastError = input.lastError;
  if (input.cooldownUntil !== undefined) record.cooldownUntil = input.cooldownUntil;
  if (!existing) store.accounts.push(record);
  if (makeDefault || !store.defaultAccountId || !store.accounts.some((a) => a.id === store.defaultAccountId)) {
    store.defaultAccountId = record.id;
  }
  return record;
}

export function setDefaultAccount(store, idOrEmail) {
  const needle = String(idOrEmail || '').trim().toLowerCase();
  if (!needle) throw new Error('Account id or email is required.');
  const account = store.accounts.find((a) => a.id.toLowerCase() === needle || (a.email || '').toLowerCase() === needle);
  if (!account) throw new Error(`No A2API account matches "${idOrEmail}".`);
  store.defaultAccountId = account.id;
  return account;
}

export function findAccount(store, idOrEmail) {
  const needle = String(idOrEmail || '').trim().toLowerCase();
  if (!needle) return undefined;
  if (store.defaultAccountId && store.defaultAccountId.toLowerCase() === needle) return store.accounts.find((a) => a.id === store.defaultAccountId);
  return store.accounts.find((a) => a.id.toLowerCase() === needle || (a.email || '').toLowerCase() === needle);
}

export function accountModelTitles(account) {
  const titles = new Set();
  for (const model of account.models || []) {
    const title = String(model.title || '').toLowerCase();
    if (!title) continue;
    if (title === 'auto') titles.add('auto');
    else titles.add(title.replace(/\s+/g, ' ').trim());
  }
  return titles;
}

export function accountSupportsModel(account, modelName) {
  const raw = String(modelName || '').toLowerCase().replace(/-thinking$/, '');
  const spec = listModelSpecs().find((s) => s.id === raw);
  if (!spec) return false;
  const titles = accountModelTitles(account);
  if (titles.has(spec.title.toLowerCase())) return true;
  // The live picker sometimes uses the short name ("Carbon", "Neon"); older caches used 3.1 Pro or 3.8 Flash.
  if (spec.id === 'gemini-4-neon' && (titles.has('neon') || titles.has('3.1 pro'))) return true;
  if (spec.id === 'gemini-4-hydrogen' && (titles.has('4 hydrogen') || titles.has('hydrogen') || titles.has('3.8 flash'))) return true;
  if (spec.id === 'gemini-4-carbon' && (titles.has('carbon') || titles.has('4 carbon') || titles.has('4 argon'))) return true;
  return false;
}

export function pickAccount(store, { modelName = 'gemini-4-hydrogen', exclude = new Set() } = {}) {
  const now = Date.now();
  const candidates = store.accounts.filter((account) => {
    if (!account.enabled) return false;
    if (exclude.has(account.id)) return false;
    if (account.cooldownUntil && Date.parse(account.cooldownUntil) > now) return false;
    if (modelName && !accountSupportsModel(account, modelName)) return false;
    return Boolean(account.cookies);
  });
  candidates.sort((a, b) => {
    const ad = a.id === store.defaultAccountId ? -1 : 0;
    const bd = b.id === store.defaultAccountId ? -1 : 0;
    if (ad !== bd) return ad - bd;
    if ((a.priority ?? 0) !== (b.priority ?? 0)) return (a.priority ?? 0) - (b.priority ?? 0);
    return String(a.lastUsedAt || '').localeCompare(String(b.lastUsedAt || ''));
  });
  return candidates[0];
}

export function markAccountSuccess(store, accountId) {
  const account = store.accounts.find((a) => a.id === accountId);
  if (!account) return;
  account.lastUsedAt = new Date().toISOString();
  account.lastError = null;
  account.cooldownUntil = null;
}

export function markAccountFailure(store, accountId, message, { cooldownMs = 0 } = {}) {
  const account = store.accounts.find((a) => a.id === accountId);
  if (!account) return;
  account.lastError = String(message || 'request failed').slice(0, 300);
  if (cooldownMs > 0) account.cooldownUntil = new Date(Date.now() + cooldownMs).toISOString();
}

export function updateAccountCookies(store, accountId, cookieHeader) {
  const account = store.accounts.find((a) => a.id === accountId);
  if (!account) return;
  account.cookies = cookieHeader;
}

export function publicAccount(account, store) {
  const cookieKeys = account.cookies ? account.cookies.split(';').filter((p) => p.includes('=')).length : 0;
  const tail = account.cookies && /SAPISID=([^;]+)/.test(account.cookies)
    ? crypto.createHash('sha256').update(account.cookies).digest('hex').slice(0, 8)
    : null;
  return {
    id: account.id,
    name: account.name,
    email: account.email,
    authUser: account.authUser,
    enabled: account.enabled !== false,
    isDefault: account.id === store.defaultAccountId,
    priority: account.priority ?? 0,
    cookieCount: cookieKeys,
    cookieFingerprint: tail,
    models: (account.models || []).map((m) => ({ id: m.id, title: m.title, description: m.description || '' })),
    modelTitles: [...accountModelTitles(account)],
    addedAt: account.addedAt || null,
    lastUsedAt: account.lastUsedAt || null,
    lastError: account.lastError || null,
    cooldownUntil: account.cooldownUntil || null,
  };
}

export function publicAccounts(store) {
  return store.accounts.map((account) => publicAccount(account, store));
}

export function publicStore(store) {
  const def = store.accounts.find((a) => a.id === store.defaultAccountId);
  const label = def ? accountLabel(def) : null;
  return {
    version: STORE_VERSION,
    defaultAccountId: store.defaultAccountId,
    defaultAccount: label,
    defaultEmail: label,
    gateway: { host: store.gateway.host, port: store.gateway.port, keyConfigured: Boolean(store.gateway.key) },
    accounts: publicAccounts(store),
  };
}

export function modelCatalog(store) {
  const specs = listModelSpecs();
  const accounts = store.accounts.filter((a) => a.enabled !== false && a.cookies);
  const out = [];
  for (const spec of specs) {
    const supported = accounts.some((a) => accountSupportsModel(a, spec.id));
    if (!supported) continue;
    const base = {
      id: spec.id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'a2api',
      display_name: spec.name,
      context_window: 1048576,
      max_tokens: 65536,
      reasoning: true,
      reasoning_efforts: ['low', 'medium', 'high'],
      input: ['text', 'image'],
      tools: true,
    };
    out.push(base);
    out.push({ ...base, id: `${spec.id}-thinking`, display_name: `${spec.name} Thinking` });
  }
  return out;
}
