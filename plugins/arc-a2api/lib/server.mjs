// Local OpenAI-compatible A2API gateway bound to 127.0.0.1.
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import {
  loadStore, saveStore, withStoreLock, ensureGatewayKey, publicStore, modelCatalog, pickAccount,
  markAccountSuccess, markAccountFailure, updateAccountCookies, setDefaultAccount, findAccount, accountLabel,
} from './accounts.mjs';
import { importCookiesIntoStore, readCookiesFromCdp, readElectronCookieHeader, parseCurlInput } from './account-import.mjs';
import { mergeSetCookie, streamGeminiChat, resolveModelSpec } from './gemini-web.mjs';
import { createToolNonce, messagesToPrompt, parseToolCalls, toOpenAiToolCalls, estimateTokens, contentToText } from './tools.mjs';

const LOOPBACK_ORIGIN = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export function isLoopbackSocket(remoteAddress) {
  const addr = String(remoteAddress || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1') return true;
  const g = parseIpv6Groups(addr);
  if (!g) return false;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) return true;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff && g[6] === 0x7f00 && g[7] === 1) return true;
  return false;
}

function isPrivateIpv4Octets(a, b, c) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && (b & 0xc0) === 64) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(raw) {
  let s = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIP(s) !== 6) return null;
  const v4Tail = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4Tail) {
    const o0 = Number(v4Tail[2]), o1 = Number(v4Tail[3]), o2 = Number(v4Tail[4]), o3 = Number(v4Tail[5]);
    s = `${v4Tail[1]}${((o0 << 8) | o1).toString(16)}:${((o2 << 8) | o3).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if ((halves.length === 1 && left.length !== 8) || fill < 0) return null;
  const words = [...left, ...Array(fill).fill('0'), ...right];
  if (words.length !== 8) return null;
  const out = new Uint16Array(8);
  for (let i = 0; i < 8; i++) {
    const v = parseInt(words[i], 16);
    if (!Number.isInteger(v) || v < 0 || v > 0xffff) return null;
    out[i] = v;
  }
  return out;
}

export function isPrivateOrReservedIp(rawIp) {
  const cleaned = String(rawIp || '').trim().replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(cleaned);
  if (family === 4) {
    const [a, b, c] = cleaned.split('.').map(Number);
    return isPrivateIpv4Octets(a, b, c);
  }
  if (family === 6) {
    const g = parseIpv6Groups(cleaned);
    if (!g) return true;
    const z04 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
    if (z04 && g[4] === 0 && g[5] === 0) return true; // ::/96 (includes ::, ::1, and deprecated IPv4-compatible)
    if (z04 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff);
    }
    if (z04 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 1) return true;
      if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        return isPrivateIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff);
      }
    }
    if (g[0] === 0x2002) {
      return isPrivateIpv4Octets((g[1] >> 8) & 0xff, g[1] & 0xff, (g[2] >> 8) & 0xff, g[2] & 0xff);
    }
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64
    if (g[0] === 0x2001) {
      if (g[1] === 0x0db8) return true; // 2001:db8::/32
      if (g[1] === 0x0002 && g[2] === 0) return true; // 2001:2::/48
      if (g[1] === 0x0000) {
        const inv6 = (~g[6]) & 0xffff, inv7 = (~g[7]) & 0xffff;
        return isPrivateIpv4Octets((inv6 >> 8) & 0xff, inv6 & 0xff, (inv7 >> 8) & 0xff, inv7 & 0xff);
      }
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8
    return false;
  }
  return true;
}

function requestPinnedStream(parsed, { pinnedAddress, pinnedFamily, maxBytes, timeoutMs = 15000, requestImpl = null }) {
  const isHttps = parsed.protocol === 'https:';
  const reqFn = requestImpl || (isHttps ? https.request : http.request);
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const lookup = (_hostname, opts, cb) => {
    if (opts && opts.all) return cb(null, [{ address: pinnedAddress, family: pinnedFamily }]);
    return cb(null, pinnedAddress, pinnedFamily);
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    const req = reqFn(parsed, {
      method: 'GET',
      agent: false,
      lookup,
      ...(isHttps && !net.isIP(bareHost) ? { servername: bareHost } : {}),
    }, (res) => {
      const status = res.statusCode || 0;
      const location = typeof res.headers.location === 'string' ? res.headers.location : '';
      if ([301, 302, 303, 307, 308].includes(status)) {
        res.resume();
        settled = true;
        return resolve({ redirect: true, status, location });
      }
      if (status < 200 || status >= 300) {
        res.resume();
        return fail(Object.assign(new Error(`Could not download image attachment (HTTP ${status}).`), { status: 400 }));
      }
      const declaredLength = Number(res.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        res.destroy();
        return fail(Object.assign(new Error('Image attachment exceeds 10 MB.'), { status: 413 }));
      }
      const mime = String(res.headers['content-type'] || '').split(';')[0].trim() || 'image/png';
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          res.destroy();
          fail(Object.assign(new Error('Image attachment exceeds 10 MB.'), { status: 413 }));
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        if (!settled) {
          settled = true;
          resolve({ redirect: false, data: Buffer.concat(chunks), mime });
        }
      });
      res.on('error', fail);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error('Image attachment download timed out.'), { status: 400 }));
    });
    req.on('error', fail);
    req.end();
  });
}

export async function downloadBoundedPublicImage(rawUrl, {
  maxBytes = MAX_ATTACHMENT_BYTES,
  maxRedirects = 3,
  lookupFn = (host) => dns.promises.lookup(host, { all: true, verbatim: true }),
  fetchFn = null,
  requestImpl = null,
} = {}) {
  let currentUrl = String(rawUrl || '').trim();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw Object.assign(new Error('Image attachment URL is invalid.'), { status: 400 });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw Object.assign(new Error('Image attachment URL must use http: or https:.'), { status: 400 });
    }
    if (parsed.username || parsed.password) {
      throw Object.assign(new Error('Image attachment URL must not include credentials.'), { status: 400 });
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      throw Object.assign(new Error('Image attachment URL targets a local or private host.'), { status: 400 });
    }
    let pinnedAddress = host;
    let pinnedFamily = net.isIP(host);
    if (pinnedFamily) {
      if (isPrivateOrReservedIp(host)) {
        throw Object.assign(new Error('Image attachment URL targets a private or reserved IP address.'), { status: 400 });
      }
    } else {
      let records;
      try {
        records = await lookupFn(host);
      } catch {
        throw Object.assign(new Error(`Could not resolve image host "${host}".`), { status: 400 });
      }
      const list = Array.isArray(records) ? records : records ? [records] : [];
      if (list.length === 0 || list.some((entry) => isPrivateOrReservedIp(entry?.address || entry))) {
        throw Object.assign(new Error('Image attachment host resolves to a private or reserved IP address.'), { status: 400 });
      }
      const first = list[0];
      pinnedAddress = String(first?.address || first);
      pinnedFamily = Number(first?.family) || net.isIP(pinnedAddress) || 4;
    }
    if (!fetchFn) {
      const outcome = await requestPinnedStream(parsed, { pinnedAddress, pinnedFamily, maxBytes, requestImpl });
      if (outcome.redirect) {
        if (hop >= maxRedirects) {
          throw Object.assign(new Error('Image attachment exceeded redirect limit.'), { status: 400 });
        }
        if (!outcome.location) {
          throw Object.assign(new Error('Image attachment redirect had no Location header.'), { status: 400 });
        }
        currentUrl = new URL(outcome.location, parsed).toString();
        continue;
      }
      return { data: outcome.data, mime: outcome.mime };
    }
    const response = await fetchFn(parsed.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      if (hop >= maxRedirects) {
        throw Object.assign(new Error('Image attachment exceeded redirect limit.'), { status: 400 });
      }
      const location = response.headers.get('location');
      if (!location) {
        throw Object.assign(new Error('Image attachment redirect had no Location header.'), { status: 400 });
      }
      currentUrl = new URL(location, parsed).toString();
      continue;
    }
    if (!response.ok) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      throw Object.assign(new Error(`Could not download image attachment (HTTP ${response.status}).`), { status: 400 });
    }
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      throw Object.assign(new Error('Image attachment exceeds 10 MB.'), { status: 413 });
    }
    const mime = response.headers.get('content-type')?.split(';')[0]?.trim() || 'image/png';
    const chunks = [];
    let total = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          try { await response.body.cancel?.(); } catch { /* ignore */ }
          throw Object.assign(new Error('Image attachment exceeds 10 MB.'), { status: 413 });
        }
        chunks.push(buf);
      }
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.length > maxBytes) throw Object.assign(new Error('Image attachment exceeds 10 MB.'), { status: 413 });
      chunks.push(buf);
    }
    return { data: Buffer.concat(chunks), mime };
  }
  throw Object.assign(new Error('Image attachment exceeded redirect limit.'), { status: 400 });
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
  res.end(text);
}

function errorBody(message, type = 'api_error', code = 'a2api_error') {
  return { error: { message, type, code } };
}

async function readJson(req, limit = 64 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error(`Request body is too large (${size} bytes; limit ${limit} bytes).`), { status: 413 });
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Request body is not valid JSON.'), { status: 400 }); }
}

function loopbackOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  return LOOPBACK_ORIGIN.test(String(origin));
}

function hostAllowed(req) {
  const host = String(req.headers.host || '');
  return /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host) || /^\[::1\](?::\d+)?$/.test(host);
}

export function createGateway(options = {}) {
  const tokens = new Map();
  const log = options.logger || (() => {});
  const recent = [];
  let server;
  let actualPort = options.port || 0;
  const host = options.host || '127.0.0.1';

  function remember(entry) {
    recent.push({ at: new Date().toISOString(), ...entry });
    if (recent.length > 60) recent.splice(0, recent.length - 60);
  }

  function authorize(req) {
    const store = loadStore();
    const key = ensureGatewayKey(store);
    const header = String(req.headers.authorization || '');
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const supplied = match ? match[1].trim() : String(req.headers['x-api-key'] || '').trim();
    if (!supplied) return false;
    const a = Buffer.from(supplied);
    const b = Buffer.from(key);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  async function commitAccountMutation(fn) {
    return withStoreLock(async () => {
      const fresh = loadStore();
      const changed = await fn(fresh);
      if (changed !== false) saveStore(fresh);
      return fresh;
    });
  }

  async function completeWithRotation(_initialStore, { modelName, effort, prompt, onEvent, attachments = [] }) {
    const exclude = new Set();
    const failures = [];
    while (true) {
      const snapshot = loadStore();
      const account = pickAccount(snapshot, { modelName, exclude });
      if (!account) break;
      const cache = {
        get: () => tokens.get(account.id),
        set: (value) => tokens.set(account.id, value),
      };
      try {
        const result = await streamGeminiChat({
          cookieHeader: account.cookies, authUser: account.authUser, prompt, modelName,
          reasoningEffort: effort, tokenCache: cache, onEvent, attachments,
          availableModels: account.models || [],
        });
        await commitAccountMutation((fresh) => {
          const target = findAccount(fresh, account.id);
          if (!target) return false;
          if (result.setCookies && result.setCookies.length) {
            updateAccountCookies(fresh, account.id, mergeSetCookie(target.cookies || account.cookies, result.setCookies));
          }
          if (Array.isArray(result.models) && result.models.length) target.models = result.models;
          markAccountSuccess(fresh, account.id);
          return true;
        });
        return { account, result };
      } catch (error) {
        const status = Number(error.status) || 0;
        const cooldownMs = status === 429 ? 60000 : status === 401 || status === 403 ? 1800000 : 0;
        await commitAccountMutation((fresh) => {
          if (!findAccount(fresh, account.id)) return false;
          markAccountFailure(fresh, account.id, error.message, { cooldownMs });
          return true;
        });
        failures.push(`${accountLabel(account)}: ${error.message}`);
        exclude.add(account.id);
      }
    }
    if (failures.length === 0) {
      const latest = loadStore();
      const kinds = [...new Set((latest.accounts || []).map((a) => (a.models || []).map((m) => m.title).join('/')).filter(Boolean))];
      throw Object.assign(new Error(`No A2API account supports model "${modelName}" or every account is cooling down. Available: ${kinds.join('; ') || 'none'}.`), { status: 503 });
    }
    throw Object.assign(new Error(`All A2API accounts failed for "${modelName}". ${failures.join(' | ')}`), { status: 503 });
  }

  function toolRepairPrompt(prompt, invalid, offeredNames, nonce = '') {
    const reasons = invalid.map((item) => `${item.name}: ${item.reason}`).join('; ');
    const fenceTag = nonce ? `tool_call:${nonce}` : 'tool_call';
    return `${prompt}\n\n[REPAIR] Your previous reply did not contain a valid tool call (${reasons || 'no tool call found'}). Reply now with ONE \`\`\`${fenceTag}\`\`\` block and nothing else, using one of these exact tool names: ${offeredNames.slice(0, 60).join(', ')}.`;
  }

  async function resolveRequestBody(reqBody) {
    const messages = Array.isArray(reqBody.messages) ? reqBody.messages : null;
    if (!messages) throw Object.assign(new Error('messages must be an array.'), { status: 400 });
    const modelName = String(reqBody.model || 'gemini-4-hydrogen').replace(/^a2api\//, '');
    try { resolveModelSpec(modelName, []); } catch (error) { throw Object.assign(error, { status: 404 }); }
    const effort = String(reqBody.reasoning_effort || reqBody.reasoning?.effort || 'normal');
    const tools = Array.isArray(reqBody.tools) ? reqBody.tools : [];
    const toolNonce = tools.length > 0 ? createToolNonce() : '';
    const rendered = messagesToPrompt(messages, tools, { toolChoice: reqBody.tool_choice, nonce: toolNonce });
    return { messages, modelName, effort, tools, rendered };
  }

  async function collectAttachments(messages) {
    const out = [];
    for (const message of messages) {
      if (message?.role !== 'user') continue;
      const content = Array.isArray(message.content) ? message.content : [];
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type !== 'image_url' && part.type !== 'image' && part.type !== 'input_image') continue;
        let url = part.image_url?.url || part.image_url || part.url || '';
        let data;
        let mime = 'image/png';
        if (part.source?.type === 'base64' && part.source.data) {
          if (part.source.data.length > Math.ceil(MAX_ATTACHMENT_BYTES * 1.4)) {
            throw Object.assign(new Error('Image attachment exceeds 10 MB.'), { status: 413 });
          }
          data = Buffer.from(part.source.data, 'base64');
          mime = part.source.media_type || mime;
        } else if (typeof url === 'string' && url.startsWith('data:')) {
          const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(url);
          if (!match) continue;
          if (match[2].length > Math.ceil(MAX_ATTACHMENT_BYTES * 1.4)) {
            throw Object.assign(new Error('Image attachment exceeds 10 MB.'), { status: 413 });
          }
          mime = match[1] || mime;
          data = Buffer.from(match[2], 'base64');
        } else if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
          const downloaded = await downloadBoundedPublicImage(url, {
            maxBytes: MAX_ATTACHMENT_BYTES,
            lookupFn: options.dnsLookup,
            fetchFn: options.imageFetch,
          });
          data = downloaded.data;
          mime = downloaded.mime || mime;
        }
        if (!data || data.length === 0) continue;
        if (data.length > MAX_ATTACHMENT_BYTES) throw Object.assign(new Error('Image attachment exceeds 10 MB.'), { status: 413 });
        const ext = mime.includes('jpeg') ? 'jpg' : mime.includes('webp') ? 'webp' : mime.includes('gif') ? 'gif' : 'png';
        out.push({ data, mime, name: `image-${out.length + 1}.${ext}` });
        if (out.length >= 6) return out;
      }
    }
    return out;
  }

  async function handleChat(req, res) {
    const body = await readJson(req);
    const { messages, modelName, effort, tools, rendered } = await resolveRequestBody(body);
    const stream = body.stream === true;
    const toolMode = tools.length > 0 && String(body.tool_choice || '').toLowerCase() !== 'none';
    // Gemini's extended thinking path is less reliable at following the prompt tool bridge; keep tool turns on the normal tier.
    const callEffort = toolMode ? 'normal' : effort;
    let store = loadStore();
    if (!store.gateway?.key) {
      store = await withStoreLock(() => {
        const fresh = loadStore();
        ensureGatewayKey(fresh);
        return fresh;
      });
    }
    const started = Date.now();
    const attachments = await collectAttachments(messages);
    let account;
    let result;
    let parsedCalls = [];
    let invalidCalls = [];
    let content = '';
    let reasoning = '';

    if (!stream) {
      const baseLog = { model: modelName, tools: tools.length, promptBytes: Buffer.byteLength(rendered.prompt), effort };
      const first = await completeWithRotation(store, { modelName, effort: callEffort, prompt: rendered.prompt, attachments });
      account = first.account; result = first.result;
      content = result.text || ''; reasoning = result.reasoning || '';
      if (toolMode) {
        const parsed = parseToolCalls(content, rendered.offeredNames, rendered.toolCatalog.entries, { nonce: rendered.toolNonce });
        if (parsed.calls.length === 0 && parsed.invalid.length > 0) {
          const repaired = await completeWithRotation(store, { modelName, effort: callEffort, prompt: toolRepairPrompt(rendered.prompt, parsed.invalid, rendered.offeredNames, rendered.toolNonce), attachments });
          account = repaired.account; result = repaired.result;
          content = result.text || ''; reasoning = result.reasoning || '';
          const parsed2 = parseToolCalls(content, rendered.offeredNames, rendered.toolCatalog.entries, { nonce: rendered.toolNonce });
          parsedCalls = parsed2.calls; invalidCalls = parsed2.invalid;
          content = parsed2.content;
        } else {
          parsedCalls = parsed.calls; invalidCalls = parsed.invalid; content = parsed.content;
        }
      }
      const toolCalls = toOpenAiToolCalls(parsedCalls);
      const message = { role: 'assistant', content: parsedCalls.length > 0 ? (content || null) : content };
      if (reasoning) message.reasoning_content = reasoning;
      if (toolCalls.length) message.tool_calls = toolCalls;
      const promptTokens = estimateTokens(messagesToPromptText(messages));
      const completionTokens = estimateTokens(`${content}${reasoning}`);
      remember({ ...baseLog, account: accountLabel(account), stream: false, toolCalls: toolCalls.length, ms: Date.now() - started, upstream: result.model || modelName });
      json(res, 200, {
        id: `chatcmpl-${crypto.randomBytes(10).toString('hex')}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: modelName,
        choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
        a2api: { account: accountLabel(account), auth_user: account.authUser, upstream_model: result.model || null },
      });
      return;
    }

    // Streaming path.
    const id = `chatcmpl-${crypto.randomBytes(10).toString('hex')}`;
    const created = Math.floor(Date.now() / 1000);
    const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    const chunk = (delta, finishReason = null) => ({
      id, object: 'chat.completion.chunk', created, model: modelName,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });

    if (toolMode) {
      // Tool turns stream prose live while holding any ```tool_call fence until the end for parsing.
      let startedStream = false;
      let streamedText = '';
      let streamedReasoning = '';
      let rawText = '';
      const ensureStream = () => {
        if (startedStream) return;
        startedStream = true;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache',
          Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
        });
        send(chunk({ role: 'assistant' }));
      };
      const safeContent = (text) => {
        const fence = text.indexOf('```');
        if (fence >= 0) return text.slice(0, fence);
        const trailing = /`{1,2}$/.exec(text);
        return trailing ? text.slice(0, text.length - trailing[0].length) : text;
      };
      const onEvent = (event) => {
        if (event.type === 'reasoning') {
          ensureStream();
          streamedReasoning += event.text;
          send(chunk({ reasoning_content: event.text }));
          return;
        }
        if (event.type !== 'text') return;
        rawText += event.text;
        const safe = safeContent(rawText);
        if (safe.length > streamedText.length && safe.startsWith(streamedText)) {
          ensureStream();
          const delta = safe.slice(streamedText.length);
          streamedText = safe;
          send(chunk({ content: delta }));
        }
      };
      const first = await completeWithRotation(store, { modelName, effort: callEffort, prompt: rendered.prompt, attachments, onEvent });
      account = first.account; result = first.result;
      content = result.text || rawText; reasoning = result.reasoning || '';
      const parsed = parseToolCalls(content, rendered.offeredNames, rendered.toolCatalog.entries, { nonce: rendered.toolNonce });
      let finalContent = parsed.content;
      if (parsed.calls.length === 0 && parsed.invalid.length > 0) {
        const repaired = await completeWithRotation(store, { modelName, effort: callEffort, prompt: toolRepairPrompt(rendered.prompt, parsed.invalid, rendered.offeredNames, rendered.toolNonce), attachments });
        account = repaired.account; result = repaired.result;
        content = result.text || ''; reasoning = result.reasoning || '';
        const parsed2 = parseToolCalls(content, rendered.offeredNames, rendered.toolCatalog.entries, { nonce: rendered.toolNonce });
        parsedCalls = parsed2.calls; invalidCalls = parsed2.invalid; finalContent = parsed2.content;
      } else { parsedCalls = parsed.calls; invalidCalls = parsed.invalid; }
      ensureStream();
      if (finalContent && finalContent.startsWith(streamedText) && finalContent.length > streamedText.length) {
        send(chunk({ content: finalContent.slice(streamedText.length) }));
        streamedText = finalContent;
      } else if (finalContent && !streamedText) {
        send(chunk({ content: finalContent }));
        streamedText = finalContent;
      }
      if (reasoning && !streamedReasoning) send(chunk({ reasoning_content: reasoning }));
      const toolCalls = toOpenAiToolCalls(parsedCalls);
      if (toolCalls.length) {
        send(chunk({ tool_calls: toolCalls.map((call, index) => ({ index, ...call })) }));
        const usage = usageChunk(id, created, modelName, estimateTokens(rendered.prompt), estimateTokens(`${content}${reasoning}`), body);
        if (usage) send(usage);
        send(chunk({}, 'tool_calls'));
      } else {
        const usage = usageChunk(id, created, modelName, estimateTokens(rendered.prompt), estimateTokens(`${content}${reasoning}`), body);
        if (usage) send(usage);
        send(chunk({}, 'stop'));
      }
      res.write('data: [DONE]\n\n');
      res.end();
      remember({ model: modelName, tools: tools.length, promptBytes: Buffer.byteLength(rendered.prompt), effort, account: accountLabel(account), stream: true, toolCalls: toolCalls.length, ms: Date.now() - started, upstream: result.model || modelName });
      return;
    }

    // Plain streaming with account rotation until the first token is sent.
    const exclude = new Set();
    const failures = [];
    let startedStream = false;
    while (true) {
      const candidate = pickAccount(loadStore(), { modelName, exclude });
      if (!candidate) break;
      const current = loadStore();
      const liveAccount = findAccount(current, candidate.id) || candidate;
      let pendingEvents = [];
      let anyEvent = false;
      const cache = { get: () => tokens.get(liveAccount.id), set: (value) => tokens.set(liveAccount.id, value) };
      try {
        const streamResult = await streamGeminiChat({
          cookieHeader: liveAccount.cookies, authUser: liveAccount.authUser, prompt: rendered.prompt,
          modelName, reasoningEffort: effort, tokenCache: cache, attachments,
          onEvent: (event) => {
            if (!startedStream) {
              startedStream = true;
              res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
              send(chunk({ role: 'assistant' }));
            }
            anyEvent = true;
            if (event.type === 'text') send(chunk({ content: event.text }));
            else if (event.type === 'reasoning') send(chunk({ reasoning_content: event.text }));
          },
        });
        if (!startedStream) {
          startedStream = true;
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
          send(chunk({ role: 'assistant' }));
          if (streamResult.text) send(chunk({ content: streamResult.text }));
        }
        await commitAccountMutation((fresh) => {
          const target = findAccount(fresh, liveAccount.id);
          if (!target) return false;
          if (streamResult.setCookies?.length) {
            updateAccountCookies(fresh, liveAccount.id, mergeSetCookie(target.cookies || liveAccount.cookies, streamResult.setCookies));
          }
          markAccountSuccess(fresh, liveAccount.id);
          return true;
        });
        account = liveAccount; result = streamResult;
        const usage = usageChunk(id, created, modelName, estimateTokens(rendered.prompt), estimateTokens(`${streamResult.text}${streamResult.reasoning}`), body);
        if (usage) send(usage);
        send(chunk({}, 'stop'));
        res.write('data: [DONE]\n\n');
        res.end();
        remember({ model: modelName, tools: tools.length, promptBytes: Buffer.byteLength(rendered.prompt), effort, account: accountLabel(account), stream: true, toolCalls: 0, ms: Date.now() - started, upstream: result.model || modelName });
        return;
      } catch (error) {
        const status = Number(error.status) || 0;
        const cooldownMs = status === 429 ? 60000 : status === 401 || status === 403 ? 1800000 : 0;
        await commitAccountMutation((fresh) => {
          if (!findAccount(fresh, liveAccount.id)) return false;
          markAccountFailure(fresh, liveAccount.id, error.message, { cooldownMs });
          return true;
        });
        failures.push(`${accountLabel(liveAccount)}: ${error.message}`);
        exclude.add(liveAccount.id);
        if (anyEvent) {
          send(chunk({}, 'stop'));
          res.write('data: [DONE]\n\n');
          res.end();
          remember({ model: modelName, account: accountLabel(liveAccount), stream: true, toolCalls: 0, ms: Date.now() - started, error: error.message });
          return;
        }
      }
    }
    throw Object.assign(new Error(`All A2API accounts failed for "${modelName}". ${failures.join(' | ')}`), { status: 503 });
  }

  function messagesToPromptText(messages) {
    return (messages || []).map((m) => `${m.role}: ${contentToText(m.content)}`).join('\n');
  }

  function usageChunk(id, created, model, promptTokens, completionTokens, body) {
    if (!body?.stream_options?.include_usage) return null;
    return {
      id, object: 'chat.completion.chunk', created, model,
      choices: [],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
    };
  }

  async function handleAdmin(req, res, url) {
    if (!isLoopbackSocket(req.socket?.remoteAddress)) {
      return json(res, 403, errorBody('Admin access requires a local loopback socket.', 'forbidden', 'socket_denied'));
    }
    if (!hostAllowed(req) || !loopbackOrigin(req)) {
      return json(res, 403, errorBody('Admin access is limited to the local Arc Harness loopback origin.', 'forbidden', 'origin_denied'));
    }
    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Vary', 'Origin');
    }
    if (!authorize(req)) {
      return json(res, 401, errorBody('Missing or invalid A2API admin bearer key.', 'authentication_error', 'invalid_api_key'));
    }
    const path = url.pathname;
    if (req.method === 'GET' && path === '/admin/accounts') {
      return json(res, 200, publicStore(loadStore()));
    }
    if (req.method === 'GET' && path === '/admin/status') {
      const store = loadStore();
      const def = store.accounts.find((a) => a.id === store.defaultAccountId);
      const label = def ? accountLabel(def) : null;
      return json(res, 200, {
        ok: true,
        defaultAccount: label,
        defaultEmail: label,
        accounts: store.accounts.length,
        recent,
      });
    }
    if (req.method === 'POST' && path === '/admin/accounts') {
      const body = await readJson(req);
      const cookie = body.cookie || body.cookies || (body.curl ? parseCurlInput(body.curl).cookie : '');
      const authUser = body.authUser ?? (body.curl ? parseCurlInput(body.curl).authUser : undefined);
      if (!cookie) return json(res, 400, errorBody('Provide a cookie header or a Copy as cURL text.', 'invalid_request', 'missing_cookie'));
      const authUsers = Array.isArray(body.authUsers)
        ? body.authUsers.map(Number)
        : Number.isInteger(authUser) ? [authUser] : body.probeAll ? undefined : [0];
      const payload = await withStoreLock(async () => {
        const store = loadStore();
        const imported = await importCookiesIntoStore(store, cookie, {
          authUsers, probeAll: body.probeAll === true,
          defaultEmail: body.defaultEmail || '',
        });
        if (body.makeDefault && imported.imported[0]) setDefaultAccount(store, imported.imported[0].id);
        ensureGatewayKey(store);
        saveStore(store);
        return { ok: true, imported: imported.imported, errors: imported.errors, store: publicStore(store) };
      });
      return json(res, 200, payload);
    }
    if (req.method === 'POST' && path === '/admin/accounts/import-electron') {
      const body = await readJson(req);
      if (body.dbPath !== undefined || body.localStatePath !== undefined) {
        return json(res, 400, errorBody('Custom cookie database paths are not permitted over HTTP.', 'invalid_request', 'db_path_forbidden'));
      }
      const cookie = readElectronCookieHeader({});
      const preferredEmail = body.defaultEmail || process.env.ARC_A2API_DEFAULT_EMAIL || '';
      const payload = await withStoreLock(async () => {
        const store = loadStore();
        const imported = await importCookiesIntoStore(store, cookie, {
          authUsers: Array.isArray(body.authUsers) ? body.authUsers.map(Number) : undefined,
          probeAll: body.probeAll !== false,
          defaultEmail: preferredEmail,
        });
        if (preferredEmail && !store.accounts.some((a) => a.email.toLowerCase() === preferredEmail.toLowerCase())) {
          if (imported.imported[0]) store.defaultAccountId = imported.imported[0].id;
        }
        ensureGatewayKey(store);
        saveStore(store);
        return { ok: true, imported: imported.imported, errors: imported.errors, store: publicStore(store) };
      });
      return json(res, 200, payload);
    }
    if (req.method === 'POST' && path === '/admin/accounts/import-cdp') {
      const body = await readJson(req);
      const cookie = await readCookiesFromCdp(body.cdpUrl || 'http://127.0.0.1:9222');
      const payload = await withStoreLock(async () => {
        const store = loadStore();
        const imported = await importCookiesIntoStore(store, cookie, {
          authUsers: Array.isArray(body.authUsers) ? body.authUsers.map(Number) : undefined,
          probeAll: body.probeAll !== false, defaultEmail: body.defaultEmail || '',
        });
        ensureGatewayKey(store);
        saveStore(store);
        return { ok: true, imported: imported.imported, errors: imported.errors, store: publicStore(store) };
      });
      return json(res, 200, payload);
    }
    const match = /^\/admin\/accounts\/([^/]+)(?:\/(default|toggle|remove))?$/.exec(path);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const action = match[2] || '';
      const toggleBody = req.method === 'POST' && action === 'toggle' ? await readJson(req) : null;
      const outcome = withStoreLock(() => {
        const store = loadStore();
        const account = findAccount(store, id);
        if (!account) return { status: 404, body: errorBody('Account not found.', 'not_found', 'missing_account') };
        if (req.method === 'POST' && action === 'default') {
          setDefaultAccount(store, account.id);
          saveStore(store);
          return { status: 200, body: { ok: true, store: publicStore(store) } };
        }
        if (req.method === 'POST' && action === 'toggle') {
          account.enabled = typeof toggleBody?.enabled === 'boolean' ? toggleBody.enabled : account.enabled === false;
          saveStore(store);
          return { status: 200, body: { ok: true, store: publicStore(store) } };
        }
        if ((req.method === 'DELETE' || req.method === 'POST') && (action === 'remove' || req.method === 'DELETE')) {
          store.accounts = store.accounts.filter((a) => a.id !== account.id);
          if (store.defaultAccountId === account.id) store.defaultAccountId = store.accounts[0]?.id || null;
          saveStore(store);
          return { status: 200, body: { ok: true, store: publicStore(store) } };
        }
        return null;
      });
      if (outcome) return json(res, outcome.status, outcome.body);
    }
    return json(res, 404, errorBody('Unknown admin route.', 'not_found', 'unknown_route'));
  }

  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      if (!hostAllowed(req)) return json(res, 403, errorBody('Host is not loopback.', 'forbidden', 'host_denied'));
      if (req.method === 'OPTIONS') {
        if (!isLoopbackSocket(req.socket?.remoteAddress) || !loopbackOrigin(req)) {
          return json(res, 403, errorBody('Cross-origin preflight rejected.', 'forbidden', 'origin_denied'));
        }
        const headers = {
          'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-API-Key,X-A2API-Admin',
          'Access-Control-Allow-Credentials': 'false',
          Vary: 'Origin',
        };
        if (req.headers.origin) headers['Access-Control-Allow-Origin'] = req.headers.origin;
        res.writeHead(204, headers);
        return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/') {
        if (!isLoopbackSocket(req.socket?.remoteAddress) || !loopbackOrigin(req)) {
          return json(res, 403, errorBody('Loopback access required.', 'forbidden', 'origin_denied'));
        }
        const store = loadStore();
        const def = store.accounts.find((a) => a.id === store.defaultAccountId);
        return json(res, 200, { service: 'arc-a2api', ok: true, defaultAccount: def ? accountLabel(def) : null, accounts: store.accounts.length });
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        if (!isLoopbackSocket(req.socket?.remoteAddress) || !loopbackOrigin(req)) {
          return json(res, 403, errorBody('Loopback access required.', 'forbidden', 'origin_denied'));
        }
        const store = loadStore();
        const def = store.accounts.find((a) => a.id === store.defaultAccountId);
        return json(res, 200, { ok: true, service: 'arc-a2api', defaultAccount: def ? accountLabel(def) : null, accounts: store.accounts.filter((a) => a.enabled !== false).length });
      }
      if (url.pathname.startsWith('/admin/')) return await handleAdmin(req, res, url);
      if (url.pathname.startsWith('/v1/')) {
        if (!authorize(req)) return json(res, 401, errorBody('Missing or invalid A2API gateway key.', 'authentication_error', 'invalid_api_key'));
        if (req.method === 'GET' && url.pathname === '/v1/models') {
          return json(res, 200, { object: 'list', data: modelCatalog(loadStore()) });
        }
        if (req.method === 'GET' && /^\/v1\/models\/[^/]+$/.test(url.pathname)) {
          const id = decodeURIComponent(url.pathname.slice('/v1/models/'.length));
          const model = modelCatalog(loadStore()).find((m) => m.id === id);
          if (!model) return json(res, 404, errorBody('Model not found.', 'not_found', 'model_not_found'));
          return json(res, 200, model);
        }
        if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
          return await handleChat(req, res);
        }
        return json(res, 404, errorBody(`Unknown A2API route ${req.method} ${url.pathname}.`, 'not_found', 'unknown_route'));
      }
      return json(res, 404, errorBody('Not found.', 'not_found', 'not_found'));
    } catch (error) {
      if (!res.headersSent) {
        const status = Number(error.status) || 500;
        json(res, status, errorBody(error.message || 'A2API request failed.', status >= 500 ? 'api_error' : 'invalid_request_error'));
      } else {
        try { res.write('data: [DONE]\n\n'); res.end(); } catch { /* ignore */ }
      }
    }
  });

  return {
    server,
    tokens,
    recent,
    get port() { return actualPort; },
    get url() { return `http://${host}:${actualPort}`; },
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port ?? 0, host, () => {
          actualPort = server.address().port;
          const store = loadStore();
          ensureGatewayKey(store);
          saveStore(store);
          resolve({ url: `http://${host}:${actualPort}`, port: actualPort });
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      });
    },
  };
}

export async function startGateway(options = {}) {
  const gateway = createGateway(options);
  await gateway.start();
  return gateway;
}
