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
  fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const file = storePath();
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows accepts mode on create */ }
  return file;
}

export function accountIdFor(email, authUser) {
  const safe = String(email || 'account').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `${safe || 'account'}-u${Number(authUser) || 0}`;
}

export function addOrUpdateAccount(store, input, { makeDefault = false } = {}) {
  const authUser = Number.isInteger(input.authUser) ? input.authUser : 0;
  const email = String(input.email || '').trim();
  const id = input.id || accountIdFor(email, authUser);
  const existing = store.accounts.find((a) => a.id === id) ||
    store.accounts.find((a) => a.email && email && a.email.toLowerCase() === email.toLowerCase() && a.authUser === authUser);
  const now = new Date().toISOString();
  const record = existing || {
    id,
    name: input.name || email || `Account ${authUser + 1}`,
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
  if (input.name) record.name = input.name;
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
  return {
    version: STORE_VERSION,
    defaultAccountId: store.defaultAccountId,
    defaultEmail: store.accounts.find((a) => a.id === store.defaultAccountId)?.email || null,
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
