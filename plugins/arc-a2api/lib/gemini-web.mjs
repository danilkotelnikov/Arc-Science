// Gemini App (gemini.google.com) web protocol core for A2API.
// Speaks the browser StreamGenerate / batchexecute protocol directly. No Chinese strings.
import https from 'node:https';
import crypto from 'node:crypto';

export const ORIGIN = 'https://gemini.google.com';
export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36'; // privacy-scan: allow
export const MAX_AUTHUSER = 8;
const KEEPALIVE_AGENT = new https.Agent({ keepAlive: true, maxSockets: 12, keepAliveMsecs: 60000 });

const MODEL_SPECS = {
  'gemini-auto': { title: 'Auto', mode: 6, fallbackHex: '1d44b34bcaa1c04d', name: 'Gemini Auto' },
  'gemini-4-hydrogen': { title: '4 Hydrogen', mode: 1, fallbackHex: '56fdd199312815e2', name: 'Gemini 4 Hydrogen' },
  'gemini-4-neon': { title: '4 Neon', mode: 3, fallbackHex: '797f3d0293f288ad', name: 'Gemini 4 Neon' },
  'gemini-4-carbon': { title: '4 Carbon', mode: 8, fallbackHex: '95a4c0abcba24364', name: 'Gemini 4 Carbon' },
};

export function listModelSpecs() {
  return Object.entries(MODEL_SPECS).map(([id, spec]) => ({ id, ...spec }));
}

export function parseCookieHeader(header) {
  const jar = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) jar[name] = value;
  }
  return jar;
}

export function cookieHeaderFromJar(jar) {
  return Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; ');
}

export function normalizeCookieHeader(raw) {
  const pairs = [];
  const seen = new Map();
  const text = String(raw || '').replace(/^\s*cookie\s*:\s*/i, '');
  for (const part of text.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name || /[\r\n]/.test(name) || /[\r\n]/.test(value)) continue;
    if (seen.has(name)) pairs[seen.get(name)] = `${name}=${value}`;
    else { seen.set(name, pairs.length); pairs.push(`${name}=${value}`); }
  }
  return pairs.join('; ');
}

export function hasGeminiSession(cookieHeader) {
  const jar = parseCookieHeader(cookieHeader);
  return Boolean(jar['__Secure-1PSID'] && jar.SAPISID);
}

export function mergeSetCookie(cookieHeader, setCookies) {
  if (!Array.isArray(setCookies) || setCookies.length === 0) return cookieHeader;
  const jar = parseCookieHeader(cookieHeader);
  for (const line of setCookies) {
    const first = String(line).split(';')[0];
    const index = first.indexOf('=');
    if (index <= 0) continue;
    const name = first.slice(0, index).trim();
    const value = first.slice(index + 1).trim();
    if (!name) continue;
    if (/max-age=0/i.test(line) || value === '') delete jar[name];
    else jar[name] = value;
  }
  return cookieHeaderFromJar(jar);
}

export function sapisidHash(cookieHeader, origin = ORIGIN, timestamp = Math.floor(Date.now() / 1000)) {
  const jar = parseCookieHeader(cookieHeader);
  const sig = jar.SAPISID || jar['__Secure-3PAPISID'] || '';
  if (!sig) return '';
  const digest = crypto.createHash('sha1').update(`${timestamp} ${sig} ${origin}`).digest('hex');
  return `SAPISIDHASH ${timestamp}_${digest}`;
}

export function geminiBase(authUser = 0) {
  return Number(authUser) > 0 ? `${ORIGIN}/u/${Number(authUser)}` : ORIGIN;
}

export function request(url, { method = 'GET', headers = {}, body, timeoutMs = 60000, onResponse, onChunk } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const reqHeaders = { 'User-Agent': USER_AGENT, ...headers };
    if (payload) reqHeaders['Content-Length'] = String(payload.length);
    const req = https.request(url, { method, headers: reqHeaders, maxHeaderSize: 4 * 1024 * 1024, agent: KEEPALIVE_AGENT }, (res) => {
      onResponse?.(res);
      const chunks = [];
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        chunks.push(chunk);
        text += chunk;
        onChunk?.(chunk);
      });
      res.on('end', () => {
        const buf = Buffer.byteLength(text) === Buffer.concat(chunks.map((c) => Buffer.from(c, 'utf8'))).length
          ? Buffer.concat(chunks.map((c) => Buffer.from(c, 'utf8'))) : Buffer.from(text, 'utf8');
        resolve({ status: res.statusCode, headers: res.headers, body: text, raw: buf });
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`Gemini request timed out after ${timeoutMs} ms`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export class GeminiWebError extends Error {
  constructor(message, { status = 0, code = 'GEMINI_WEB_ERROR', detail } = {}) {
    super(message);
    this.name = 'GeminiWebError';
    this.status = status;
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

export function parseWizGlobalData(html) {
  const match = /window\.WIZ_global_data\s*=\s*/.exec(html);
  if (!match) return {};
  const start = html.indexOf('{', match.index + match[0].length);
  if (start < 0) return {};
  let depth = 0, inString = false, escaped = false, end = -1;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  if (end < 0) return {};
  try { return JSON.parse(html.slice(start, end)); } catch { return {}; }
}

export function extractPageTokens(html) {
  const wiz = parseWizGlobalData(html);
  const escaped = /"SNlM0e":"((?:[^"\\]|\\.)*)"/.exec(html);
  let at = typeof wiz.SNlM0e === 'string' ? wiz.SNlM0e : '';
  if (!at && escaped) { try { at = JSON.parse(`"${escaped[1]}"`); } catch { at = ''; } }
  const bl = (typeof wiz.cfb2h === 'string' && wiz.cfb2h) || (/"(?:cfb2h|bl)":"([^"]+)"/.exec(html)?.[1]) || '';
  const pushId = (typeof wiz.qKIAYe === 'string' && wiz.qKIAYe) || '';
  const pctx = (typeof wiz.Ylro7b === 'string' && wiz.Ylro7b) || '';
  return { at, bl, pushId, pctx, wiz };
}

export async function fetchAppPage(cookieHeader, authUser = 0) {
  const url = `${geminiBase(authUser)}/app`;
  const headers = { Cookie: cookieHeader, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' };
  const res = await request(url, { headers, timeoutMs: 45000 });
  const location = res.headers.location || '';
  if (res.status >= 300 && res.status < 400) {
    const missingOsid = String(location).includes('accounts.google.com') && !parseCookieHeader(cookieHeader).OSID;
    throw new GeminiWebError(
      missingOsid
        ? 'Gemini App redirected to Google sign-in and the cookie has no OSID. Re-import the full cookie header from a signed-in gemini.google.com request.'
        : `Gemini App redirected (HTTP ${res.status}) to ${String(location).split('?')[0]}. Sign in again and re-import the cookie.`,
      { status: res.status, code: missingOsid ? 'MISSING_OSID' : 'REDIRECTED', detail: location },
    );
  }
  if (res.status !== 200) {
    throw new GeminiWebError(`Gemini App page returned HTTP ${res.status}.`, { status: res.status, code: 'APP_PAGE_ERROR' });
  }
  return { html: res.body, setCookies: toSetCookieArray(res.headers['set-cookie']), tokens: extractPageTokens(res.body) };
}

function toSetCookieArray(value) {
  if (Array.isArray(value)) return value;
  return typeof value === 'string' ? [value] : [];
}

export async function fetchPageTokens(cookieHeader, authUser = 0) {
  const page = await fetchAppPage(cookieHeader, authUser);
  if (!page.tokens.at) {
    throw new GeminiWebError('Gemini App page has no SNlM0e token. The Google session is expired or not signed in.', { code: 'NO_XSRF' });
  }
  return page;
}

export function parseBatchExecute(body) {
  const entries = [];
  const cleaned = String(body || '').replace(/^\)\]\}'?\s*\n?/, '');
  for (const line of cleaned.split('\n')) {
    const s = line.trim();
    if (!s.startsWith('[')) continue;
    try {
      const row = JSON.parse(s);
      if (!Array.isArray(row)) continue;
      const walk = (items) => {
        for (const item of items) {
          if (Array.isArray(item)) {
            if (typeof item[0] === 'string' && typeof item[1] === 'string' && '2' in item) entries.push(item);
            else walk(item);
          }
        }
      };
      walk(row);
    } catch { /* skip framing lines */ }
  }
  return entries;
}

export async function fetchGeminiModels(cookieHeader, authUser = 0) {
  const page = await fetchPageTokens(cookieHeader, authUser);
  const { at, bl, wiz } = page.tokens;
  const rpcid = 'otAQ7b';
  const reqid = String((Date.now() % 900000) + 100000);
  const fsid = typeof wiz.FdrFJd === 'string' ? wiz.FdrFJd : '';
  const params = new URLSearchParams({
    rpcids: rpcid, 'source-path': '/app', bl, hl: 'en-US', _reqid: reqid, rt: 'c',
  });
  if (fsid) params.set('f.sid', fsid);
  const url = `${geminiBase(authUser)}/_/BardChatUi/data/batchexecute?${params.toString()}`;
  const body = new URLSearchParams({ 'f.req': JSON.stringify([[[rpcid, '[]', null, 'generic']]]), at }).toString();
  const res = await request(url, {
    method: 'POST', body, timeoutMs: 45000,
    headers: {
      Cookie: cookieHeader, 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      Origin: ORIGIN, Referer: `${geminiBase(authUser)}/app`, 'X-Same-Domain': '1',
      'X-Goog-AuthUser': String(authUser),
    },
  });
  if (res.status !== 200) throw new GeminiWebError(`Gemini model list returned HTTP ${res.status}.`, { status: res.status, code: 'MODELS_ERROR' });
  const models = [];
  for (const entry of parseBatchExecute(res.body)) {
    if (entry[0] !== 'wrb.fr' || entry[1] !== rpcid || !entry[2]) continue;
    let data;
    try { data = JSON.parse(entry[2]); } catch { continue; }
    if (!Array.isArray(data) || !Array.isArray(data[15])) continue;
    for (const item of data[15]) {
      if (!Array.isArray(item) || item.length < 3) continue;
      const id = String(item[0] || '').trim();
      if (!id) continue;
      models.push({
        id,
        title: String(item[1] || '').trim(),
        description: String(item[2] || '').trim(),
      });
    }
  }
  return { models, at, bl, setCookies: toSetCookieArray(res.headers['set-cookie']) };
}

export function resolveModelSpec(modelName, availableModels = []) {
  const raw = String(modelName || 'gemini-4-hydrogen').trim().toLowerCase();
  const thinking = raw.endsWith('-thinking');
  const baseName = thinking ? raw.slice(0, -'-thinking'.length) : raw;
  const spec = MODEL_SPECS[baseName];
  if (!spec) {
    const available = availableModels.map((m) => m.title).join(', ') || 'none';
    throw new GeminiWebError(`Unknown A2API model "${modelName}". Available on this account: ${available}.`, { status: 404, code: 'UNKNOWN_MODEL' });
  }
  const live = availableModels.find((m) => {
    const title = String(m.title).toLowerCase();
    return title === spec.title.toLowerCase() ||
      (baseName === 'gemini-4-carbon' && title === 'carbon') ||
      (baseName === 'gemini-4-neon' && title === 'neon');
  });
  const hexId = live?.id || spec.fallbackHex;
  return {
    id: thinking ? `${baseName}-thinking` : baseName,
    baseId: baseName,
    name: spec.name,
    hexId,
    mode: spec.mode,
    think: thinking ? 2 : 1,
    title: spec.title,
  };
}

export function buildStreamInner({ prompt, ids = {}, mode = 1, think = 1, uuid, files = [] }) {
  const inner = new Array(99).fill(null);
  if (Array.isArray(files) && files.length > 0) {
    const refs = files.map((file) => [
      [file.ref, file.kind ?? 1, null, file.mime || 'image/png'], file.name || 'image.png',
      null, null, null, null, null, null, [0],
    ]);
    inner[0] = [prompt, 0, null, refs, null, null, 0];
  } else {
    inner[0] = [prompt, 0, null, null, null, null, 0];
  }
  inner[1] = ['en'];
  inner[2] = ids.cid
    ? [ids.cid, ids.rid || '', ids.rcid || '', null, null, null, null, null, null, '']
    : ['', '', '', null, null, null, null, null, null, ''];
  inner[6] = [0]; inner[7] = 1; inner[10] = 1; inner[11] = 0;
  inner[17] = [[Number(ids.turn) || 0]]; inner[18] = 0; inner[27] = 1; inner[30] = [4]; inner[41] = [1];
  inner[45] = 1; inner[53] = 0; inner[59] = uuid; inner[61] = []; inner[68] = 1;
  inner[79] = mode; inner[80] = think; inner[91] = 0;
  inner[96] = think !== 1 ? 1 : 0;
  if (mode === 8) {
    inner[6] = [1]; inner[30] = []; inner[49] = 40; inner[68] = 2;
    inner[83] = 1; inner[91] = 1; inner[96] = 1; inner[98] = 1;
  } else if (mode === 3) {
    // 4 Neon hangs on paid accounts without the no-hang tool slot.
    inner[49] = 40;
  } else if (mode === 6 && think === 1) {
    // Auto on paid accounts also hangs intermittently without this slot.
    inner[49] = 40;
  }
  return inner;
}

export function buildStreamRequest({ prompt, authUser = 0, bl, hexId, mode = 1, think = 1, at, sid, cookieHeader, ids = {}, files = [] }) {
  const uuid = crypto.randomUUID();
  const inner = buildStreamInner({ prompt, ids, mode, think, uuid, files });
  const fReq = JSON.stringify([null, JSON.stringify(inner)]);
  const body = new URLSearchParams({ 'f.req': fReq, at }).toString();
  const endpoint = `${geminiBase(authUser)}/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?bl=${encodeURIComponent(bl)}&hl=en&_reqid=${(Date.now() % 1000000)}&rt=c`;
  const modelHeader = `[1,null,null,null,"${hexId}",null,null,0,[4,5,6,8],null,null,1,null,null,${mode},${think},"${uuid}"]`;
  const headers = {
    Cookie: cookieHeader,
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    Origin: ORIGIN,
    Referer: `${geminiBase(authUser)}/app`,
    'X-Same-Domain': '1',
    'X-Goog-AuthUser': String(authUser),
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'x-goog-ext-73010989-jspb': '[0]',
    'x-goog-ext-73010990-jspb': '[0,0,0]',
    'x-goog-ext-525001261-jspb': modelHeader,
    'x-goog-ext-525005358-jspb': `["${uuid}",1]`,
  };
  const auth = sapisidHash(cookieHeader);
  if (auth) headers.Authorization = auth;
  return { url: endpoint, body, headers, uuid };
}

function lastTextFromInner(inner) {
  const parts = inner?.[4];
  if (!Array.isArray(parts)) return '';
  let last = '';
  for (const part of parts) {
    const texts = Array.isArray(part) ? part[1] : null;
    if (Array.isArray(texts)) {
      for (const text of texts) if (typeof text === 'string' && text) last = text;
    }
  }
  return last;
}

function reasoningFromInner(inner) {
  try {
    const value = inner?.[4]?.[0]?.[37]?.[0]?.[0];
    return typeof value === 'string' ? value : '';
  } catch { return ''; }
}

export function parseStreamLine(line) {
  const s = String(line || '').trim();
  if (!s || !s.includes('"wrb.fr"') || s.length < 20) return null;
  let parsed;
  try { parsed = JSON.parse(s); } catch { return null; }
  const rows = [];
  const walk = (node) => {
    if (Array.isArray(node)) {
      if (typeof node[0] === 'string' && node[0] === 'wrb.fr') rows.push(node);
      else for (const item of node) walk(item);
    }
  };
  walk(parsed);
  let out = null;
  for (const row of rows) {
    const innerStr = row[2];
    if (typeof innerStr !== 'string' || innerStr.length < 2) continue;
    let inner;
    try { inner = JSON.parse(innerStr); } catch { continue; }
    const text = lastTextFromInner(inner);
    const reasoning = reasoningFromInner(inner);
    const model = typeof inner?.[42] === 'string' ? inner[42] : undefined;
    const failure = Boolean(inner?.[31]);
    const ids = {
      cid: typeof inner?.[1]?.[0] === 'string' ? inner[1][0] : undefined,
      rid: typeof inner?.[1]?.[1] === 'string' ? inner[1][1] : undefined,
    };
    if (!out) out = { text: '', reasoning: '', model: undefined, failure: false, ids: {} };
    if (text) out.text = text;
    if (reasoning) out.reasoning = reasoning;
    if (model) out.model = model;
    if (failure) out.failure = true;
    if (ids.cid) out.ids.cid = ids.cid;
    if (ids.rid) out.ids.rid = ids.rid;
  }
  return out;
}

export function createStreamParser() {
  let buffer = '';
  let fullText = '';
  let fullReasoning = '';
  let model;
  let cancelled = false;
  const state = { text: '', reasoning: '', model: undefined, failure: false, ids: {} };
  const emitDelta = (prev, next) => {
    if (!next) return '';
    if (next.startsWith(prev)) return next.slice(prev.length);
    if (prev.startsWith(next)) return '';
    // Fall back to the longest common prefix and send the tail only.
    let common = 0;
    while (common < prev.length && common < next.length && prev[common] === next[common]) common++;
    return next.slice(common);
  };
  return {
    get cancelled() { return cancelled; },
    cancel() { cancelled = true; },
    push(chunk, onEvent) {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const item = parseStreamLine(line);
        if (!item) continue;
        if (item.ids?.cid) state.ids.cid = item.ids.cid;
        if (item.ids?.rid) state.ids.rid = item.ids.rid;
        if (item.model) { state.model = item.model; model = item.model; }
        if (item.failure) state.failure = true;
        if (item.text) {
          const delta = emitDelta(fullText, item.text);
          fullText = item.text;
          if (delta) { state.text = fullText; onEvent?.({ type: 'text', text: delta }); }
        }
        if (item.reasoning) {
          const delta = emitDelta(fullReasoning, item.reasoning);
          fullReasoning = item.reasoning;
          if (delta) { state.reasoning = fullReasoning; onEvent?.({ type: 'reasoning', text: delta }); }
        }
      }
    },
    finish(onEvent) {
      const item = parseStreamLine(buffer);
      if (item) {
        if (item.ids?.cid) state.ids.cid = item.ids.cid;
        if (item.ids?.rid) state.ids.rid = item.ids.rid;
        if (item.model) state.model = item.model;
        if (item.failure) state.failure = true;
        if (item.text && item.text.length > fullText.length) {
          const delta = emitDelta(fullText, item.text);
          fullText = item.text;
          state.text = fullText;
          if (delta) onEvent?.({ type: 'text', text: delta });
        }
        if (item.reasoning && item.reasoning.length > fullReasoning.length) {
          const delta = emitDelta(fullReasoning, item.reasoning);
          fullReasoning = item.reasoning;
          state.reasoning = fullReasoning;
          if (delta) onEvent?.({ type: 'reasoning', text: delta });
        }
      }
      buffer = '';
      state.text = fullText;
      state.reasoning = fullReasoning;
      state.model = model || state.model;
      return state;
    },
  };
}

export function isXsrfError(status, body) {
  if (Number(status) !== 400) return false;
  const text = String(body || '');
  if (/XsrfException|XSRF token/i.test(text)) return true;
  if (/"xsrf"/.test(text)) return true;
  return false;
}

export async function uploadGeminiFile({ cookieHeader, authUser = 0, tokens, data, mime = 'image/png', name = 'image.png' }) {
  if (!tokens?.pushId) throw new GeminiWebError('Gemini page tokens lack the upload id (Push-ID). Re-import the account cookie.', { code: 'NO_UPLOAD_TOKEN' });
  const startUrl = `https://push.clients6.google.com/upload/${Number(authUser) > 0 ? `?authuser=${Number(authUser)}` : ''}`;
  const baseHeaders = {
    Origin: ORIGIN, Referer: `${ORIGIN}/`, Accept: '*/*',
    'X-Tenant-Id': 'bard-storage', 'Push-ID': tokens.pushId,
    Cookie: cookieHeader,
    ...(tokens.pctx ? { 'X-Client-Pctx': tokens.pctx } : {}),
  };
  const start = await request(startUrl, {
    method: 'POST', timeoutMs: 45000, body: `File name: ${name}`,
    headers: {
      ...baseHeaders,
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Header-Content-Length': String(data.length),
      'X-Goog-Upload-Header-Content-Type': mime,
    },
  });
  const uploadUrl = start.headers['x-goog-upload-url'];
  if (start.status !== 200 || !uploadUrl) {
    throw new GeminiWebError(`Gemini file upload start failed (HTTP ${start.status}).`, { status: start.status, code: 'UPLOAD_START', detail: start.body.slice(0, 200) });
  }
  const finish = await request(uploadUrl, {
    method: 'POST', timeoutMs: 90000, body: data,
    headers: {
      ...baseHeaders,
      'Content-Type': mime,
      'X-Goog-Upload-Command': 'upload, finalize',
      'X-Goog-Upload-Offset': '0',
    },
  });
  const ref = String(finish.body || '').trim();
  if (finish.status !== 200 || !ref.startsWith('/')) {
    throw new GeminiWebError(`Gemini file upload finalize failed (HTTP ${finish.status}).`, { status: finish.status, code: 'UPLOAD_FINALIZE', detail: ref.slice(0, 200) });
  }
  return ref;
}

export async function streamGeminiChat({
  cookieHeader, authUser = 0, prompt, modelName, reasoningEffort = 'high',
  tokenCache, onEvent, signal, timeoutMs = 300000, ids = {}, attachments = [], availableModels = [],
}) {
  let tokens = tokenCache?.get?.();
  if (!tokens?.at || !tokens?.bl) tokens = (await fetchPageTokens(cookieHeader, authUser)).tokens;
  if (tokenCache?.set) tokenCache.set(tokens);
  let available = Array.isArray(availableModels) ? availableModels : [];
  let fetchedModels;
  if (available.length === 0) {
    try {
      const modelList = await fetchGeminiModels(cookieHeader, authUser);
      available = modelList.models;
      fetchedModels = available;
      if (modelList.at || modelList.bl) {
        tokens = { ...tokens, at: modelList.at || tokens.at, bl: modelList.bl || tokens.bl };
        tokenCache?.set?.(tokens);
      }
    } catch { /* model discovery is best-effort; fall back to the built-in ids */ }
  }
  const spec = resolveModelSpec(modelName, available);
  const hasExplicitThinkingModel = String(modelName).toLowerCase().endsWith('-thinking');
  const effort = String(reasoningEffort || '').toLowerCase();
  let think = spec.think;
  if (!hasExplicitThinkingModel && !spec.id.endsWith('-thinking')) {
    if (effort === 'high' || effort === 'xhigh') think = 2;
    else if (effort === 'medium') think = 4;
    else think = 1;
  }
  const files = [];
  for (const attachment of Array.isArray(attachments) ? attachments : []) {
    const ref = await uploadGeminiFile({
      cookieHeader, authUser, tokens, data: attachment.data, mime: attachment.mime, name: attachment.name,
    });
    files.push({ ref, kind: 1, mime: attachment.mime, name: attachment.name });
  }
  const built = buildStreamRequest({
    prompt, authUser, bl: tokens.bl, hexId: spec.hexId, mode: spec.mode, think,
    at: tokens.at, sid: tokens.sid, cookieHeader, ids, files,
  });
  const parser = createStreamParser();
  let aborted = false;
  const exec = async () => {
    const res = await request(built.url, {
      method: 'POST', body: built.body, headers: built.headers, timeoutMs,
      onResponse: (response) => {
        if (signal) signal.addEventListener('abort', () => { parser.cancel(); response.destroy(new Error('aborted')); }, { once: true });
      },
      onChunk: (chunk) => { if (!aborted) parser.push(chunk, onEvent); },
    });
    const state = parser.finish(onEvent);
    return { ...state, raw: res.body, status: res.status, setCookies: toSetCookieArray(res.headers['set-cookie']), spec, think, ...(fetchedModels ? { models: fetchedModels } : {}) };
  };
  let result;
  try { result = await exec(); }
  catch (error) {
    if (signal?.aborted) return { text: parser.finish().text, reasoning: parser.finish().reasoning, model: spec.title, ids: {}, spec, think, aborted: true };
    throw error;
  }
  if (result.status === 400 && isXsrfError(result.status, result.raw)) {
    tokens = (await fetchPageTokens(cookieHeader, authUser)).tokens;
    tokenCache?.set?.(tokens);
    const retryBuilt = buildStreamRequest({
      prompt, authUser, bl: tokens.bl, hexId: spec.hexId, mode: spec.mode, think,
      at: tokens.at, sid: tokens.sid, cookieHeader, ids, files,
    });
    const res = await request(retryBuilt.url, {
      method: 'POST', body: retryBuilt.body, headers: retryBuilt.headers, timeoutMs,
      onChunk: (chunk) => parser.push(chunk, onEvent),
    });
    const state = parser.finish(onEvent);
    result = { ...state, raw: res.body, status: res.status, setCookies: toSetCookieArray(res.headers['set-cookie']), spec, think };
  }
  if (result.status === 401 || result.status === 403) {
    throw new GeminiWebError(`Gemini App rejected the session (HTTP ${result.status}). Re-import the cookie.`, { status: result.status, code: 'AUTH' });
  }
  if (result.status === 429) {
    throw new GeminiWebError('Gemini App rate limited the account (HTTP 429).', { status: 429, code: 'RATE_LIMIT' });
  }
  if (result.status !== 200) {
    throw new GeminiWebError(`Gemini App StreamGenerate returned HTTP ${result.status}.`, { status: result.status, code: 'STREAM_ERROR', detail: result.raw?.slice(0, 400) });
  }
  if (result.failure) {
    throw new GeminiWebError('Gemini App returned a failure reply.', { status: 502, code: 'UPSTREAM_FAILURE_REPLY' });
  }
  if (!result.text && !result.reasoning && onEvent) {
    // Some empty turns still carry the model name; surface a useful error.
    throw new GeminiWebError('Gemini App returned an empty response.', { status: 502, code: 'EMPTY_RESPONSE' });
  }
  return result;
}
