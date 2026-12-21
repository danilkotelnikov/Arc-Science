// Account import helpers: cURL / cookie header, Electron Gemini app cookies, and a Chrome CDP session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  MAX_AUTHUSER, fetchAppPage, fetchGeminiModels, mergeSetCookie, normalizeCookieHeader,
} from './gemini-web.mjs';
import { addOrUpdateAccount } from './accounts.mjs';

export function parseCurlInput(text) {
  const raw = String(text || '');
  let cookie = '';
  const headerMatch = /(?:^|\s)-H\s+(['"])cookie:\s*([^'"]+)\1/i.exec(raw);
  if (headerMatch) cookie = headerMatch[2];
  if (!cookie) {
    const bMatch = /(?:^|\s)(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/i.exec(raw);
    if (bMatch) cookie = bMatch[2];
  }
  if (!cookie) {
    const loose = /(?:^|[\s'"])cookie:\s*([^\r\n'"]+)/i.exec(raw);
    if (loose) cookie = loose[1];
  }
  const urlMatch = /https?:\/\/[^\s'"]+/.exec(raw);
  const accountMatch = urlMatch ? /\/u\/(\d+)\//.exec(urlMatch[0]) : null;
  const authUserMatch = /X-Goog-AuthUser:\s*(\d+)/i.exec(raw);
  const authUser = accountMatch ? Number(accountMatch[1]) : authUserMatch ? Number(authUserMatch[1]) : 0;
  return { cookie: normalizeCookieHeader(cookie), authUser, url: urlMatch ? urlMatch[0] : null };
}

export function parseAccountsFromElectronCookies(rows) {
  const jar = {};
  for (const row of rows) {
    jar[row.name] = row.value;
  }
  return jar;
}

export function buildGeminiCookieHeader(jar) {
  const pairs = [];
  for (const [name, value] of Object.entries(jar)) pairs.push(`${name}=${value}`);
  return normalizeCookieHeader(pairs.join('; '));
}

function dpapiUnprotect(encryptedBase64) {
  if (process.platform !== 'win32') throw new Error('DPAPI cookie decryption is available on Windows only.');
  const script = [
    'Add-Type -AssemblyName System.Security;',
    '$raw=[Convert]::FromBase64String($env:ARC_DPAPI_B64);',
    '$data=$raw[5..($raw.Length-1)];',
    '$key=[System.Security.Cryptography.ProtectedData]::Unprotect($data,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Convert]::ToBase64String($key)',
  ].join(' ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, ARC_DPAPI_B64: encryptedBase64 },
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`DPAPI key decrypt failed: ${(result.stderr || result.stdout || '').trim().slice(0, 300)}`);
  }
  return Buffer.from(result.stdout.trim(), 'base64');
}

export function decryptChromiumV10Cookie(encrypted, key, hostKey) {
  if (!encrypted || encrypted.length < 3 + 12 + 16) return '';
  const prefix = Buffer.from(encrypted.subarray(0, 3)).toString('ascii');
  if (prefix !== 'v10') return '';
  const nonce = Buffer.from(encrypted.subarray(3, 15));
  const tag = Buffer.from(encrypted.subarray(encrypted.length - 16));
  const ciphertext = Buffer.from(encrypted.subarray(15, encrypted.length - 16));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const hostHash = crypto.createHash('sha256').update(String(hostKey)).digest();
  const value = plain.length >= 32 && plain.subarray(0, 32).equals(hostHash) ? plain.subarray(32) : plain;
  return value.toString('utf8');
}

export function electronPaths() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const base = path.join(appData, 'Gemini');
  return { base, cookies: path.join(base, 'Network', 'Cookies'), localState: path.join(base, 'Local State') };
}

function readCookieDatabase(target) {
  const db = new DatabaseSync(target, { readOnly: true });
  const rows = db.prepare('select host_key, name, value, encrypted_value from cookies').all();
  db.close();
  return rows.map((row) => ({
    host: String(row.host_key),
    name: String(row.name),
    value: row.value ? String(row.value) : '',
    encrypted: row.encrypted_value ? Buffer.from(row.encrypted_value) : null,
  }));
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, Math.max(1, ms));
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

export function assertLoopbackCdpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw Object.assign(new Error('CDP URL is not a valid URL.'), { status: 400 });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('CDP URL must use http: or https:.'), { status: 400 });
  }
  if (parsed.username || parsed.password || !isLoopbackHost(parsed.hostname)) {
    throw Object.assign(new Error('CDP URL must target a local loopback address (127.0.0.1, localhost, or ::1).'), { status: 400 });
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function assertLoopbackWsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw Object.assign(new Error('CDP WebSocket target URL is invalid.'), { status: 400 });
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw Object.assign(new Error('CDP WebSocket target must use ws: or wss:.'), { status: 400 });
  }
  if (parsed.username || parsed.password || !isLoopbackHost(parsed.hostname)) {
    throw Object.assign(new Error('CDP WebSocket target must remain on loopback.'), { status: 400 });
  }
  return parsed.toString();
}

export function readElectronCookieRows({ dbPath, allowCustomDbPath = false } = {}) {
  if (dbPath !== undefined && allowCustomDbPath !== true) {
    throw Object.assign(new Error('Custom cookie database paths are disabled.'), { status: 400 });
  }
  const paths = electronPaths();
  const source = allowCustomDbPath && dbPath ? dbPath : paths.cookies;
  if (!fs.existsSync(source)) throw new Error(`Gemini app cookie DB not found at ${source}. Open the Gemini desktop app once.`);
  try { return readCookieDatabase(source); } catch { /* the Gemini app may hold a lock; try a non-destructive snapshot copy */ }
  const temp = path.join(os.tmpdir(), `arc-a2api-cookies-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`);
  try {
    let copied = false;
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.copyFileSync(source, temp);
        copied = true;
        break;
      } catch (error) {
        lastError = error;
        sleepMs(80);
      }
    }
    if (!copied) {
      throw new Error(`Gemini desktop cookie database is locked (${lastError?.code || 'EBUSY'}). Close the Gemini desktop app or import via Copy as cURL.`);
    }
    return readCookieDatabase(temp);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* ignore */ }
  }
}

export function decryptElectronCookies(rows, { localStatePath, allowCustomDbPath = false } = {}) {
  if (localStatePath !== undefined && allowCustomDbPath !== true) {
    throw Object.assign(new Error('Custom Local State paths are disabled.'), { status: 400 });
  }
  const paths = electronPaths();
  const state = JSON.parse(fs.readFileSync(allowCustomDbPath && localStatePath ? localStatePath : paths.localState, 'utf8'));
  const encryptedKey = state?.os_crypt?.encrypted_key;
  if (!encryptedKey) throw new Error('Gemini Local State has no os_crypt.encrypted_key.');
  const key = dpapiUnprotect(encryptedKey);
  const jar = {};
  for (const row of rows) {
    if (!/^(\.?google\.com|\.?gemini\.google\.com)$/.test(row.host)) continue;
    let value = row.value || '';
    if (!value && row.encrypted) {
      try { value = decryptChromiumV10Cookie(row.encrypted, key, row.host); } catch { continue; }
    }
    if (!value) continue;
    // gemini.google.com cookies take precedence over the parent domain.
    if (row.host.endsWith('gemini.google.com') || !(row.name in jar)) jar[row.name] = value;
    else if (row.host === 'gemini.google.com') jar[row.name] = value;
  }
  return jar;
}

export function readElectronCookieHeader(options = {}) {
  const rows = readElectronCookieRows(options);
  let jar;
  if (rows.some((row) => row.encrypted && row.encrypted.length > 3 && Buffer.from(row.encrypted.subarray(0, 3)).toString('ascii') === 'v20')) {
    throw new Error('This Chrome/Electron build uses v20 app-bound cookies. Use the Gemini desktop app, or paste a cURL cookie header.');
  }
  jar = decryptElectronCookies(rows, options);
  const header = buildGeminiCookieHeader(jar);
  if (!header.includes('__Secure-1PSID') || !header.includes('SAPISID')) {
    throw new Error('Gemini app cookie DB did not decrypt into a Google session. Sign in inside the Gemini desktop app.');
  }
  return header;
}

export async function readCookiesFromCdp(cdpUrl = 'http://127.0.0.1:9222') {
  const base = assertLoopbackCdpUrl(cdpUrl);
  const listRes = await fetch(`${base}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!listRes.ok) throw new Error(`CDP /json/list returned HTTP ${listRes.status}`);
  const targets = await listRes.json();
  const page = targets.find((t) => t.type === 'page' && /gemini\.google\.com/.test(t.url || '')) || targets.find((t) => t.type === 'page') || targets[0];
  if (!page?.webSocketDebuggerUrl) throw new Error('No CDP page target found.');
  const wsUrl = assertLoopbackWsUrl(page.webSocketDebuggerUrl);
  const ws = new WebSocket(wsUrl);
  const cookies = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { ws.close(); } catch { /* ignore */ } reject(new Error('CDP cookie read timed out')); }, 12000);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Network.getAllCookies' }));
    });
    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.id === 1) {
          clearTimeout(timer);
          ws.close();
          if (msg.error) reject(new Error(`CDP error: ${msg.error.message}`));
          else resolve(msg.result?.cookies || []);
        }
      } catch { /* ignore */ }
    });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket connection failed')); });
  });
  const jar = {};
  for (const cookie of cookies) {
    const domain = String(cookie.domain || '');
    if (!/^(\.?google\.com|\.?gemini\.google\.com)$/.test(domain)) continue;
    if (domain.includes('gemini.google.com') || !(cookie.name in jar)) jar[cookie.name] = cookie.value;
  }
  const header = buildGeminiCookieHeader(jar);
  if (!header.includes('__Secure-1PSID') || !header.includes('SAPISID')) throw new Error('CDP browser has no Gemini App Google session.');
  return header;
}

export function extractEmailFromPage(html) {
  const match = /[A-Za-z0-9._%+-]+@(?:gmail|googlemail)\.com/.exec(String(html || ''));
  return match ? match[0].toLowerCase() : null;
}

export async function probeAccount(cookie, authUser = 0) {
  const normalized = normalizeCookieHeader(cookie);
  const page = await fetchAppPage(normalized, authUser);
  const email = extractEmailFromPage(page.html);
  if (!email) {
    // A logged-in page always carries an account e-mail. If it does not, the session is anonymous.
    throw new Error(`Account slot /u/${authUser} is not signed in (no Google account e-mail found on the Gemini page).`);
  }
  let currentCookie = normalized;
  if (page.setCookies.length) currentCookie = mergeSetCookie(currentCookie, page.setCookies);
  const modelResult = await fetchGeminiModels(currentCookie, authUser);
  currentCookie = mergeSetCookie(currentCookie, modelResult.setCookies);
  return {
    email,
    authUser,
    cookie: currentCookie,
    models: modelResult.models,
    titles: modelResult.models.map((m) => m.title).filter(Boolean),
  };
}

export async function importCookiesIntoStore(store, cookie, {
  authUsers, probeAll = false, makeDefault = false, defaultEmail = '', probe = probeAccount,
} = {}) {
  const normalized = normalizeCookieHeader(cookie);
  if (!normalized.includes('__Secure-1PSID')) throw new Error('The cookie header has no __Secure-1PSID entry.');
  const slots = Array.isArray(authUsers) && authUsers.length > 0
    ? authUsers.map(Number)
    : probeAll ? Array.from({ length: MAX_AUTHUSER }, (_, i) => i) : [0];
  const imported = [];
  const errors = [];
  for (const authUser of slots) {
    try {
      const found = await probe(normalized, authUser);
      const account = addOrUpdateAccount(store, {
        email: found.email,
        authUser,
        cookies: found.cookie || normalized,
        models: found.models || [],
        enabled: true,
      }, { makeDefault: makeDefault && (!defaultEmail || found.email.toLowerCase() === defaultEmail.toLowerCase()) });
      imported.push({ id: account.id, email: account.email, authUser, models: account.models });
    } catch (error) {
      errors.push({ authUser, message: error.message });
    }
  }
  if (imported.length === 0) {
    throw new Error(`No signed-in Gemini account found in the cookie. ${errors.map((e) => `/u/${e.authUser}: ${e.message}`).join(' | ')}`);
  }
  if (defaultEmail) {
    const wanted = store.accounts.find((a) => a.email.toLowerCase() === defaultEmail.toLowerCase());
    if (wanted) store.defaultAccountId = wanted.id;
  }
  return { imported, errors };
}
