// Local OpenAI-compatible A2API gateway bound to 127.0.0.1.
import http from 'node:http';
import crypto from 'node:crypto';
import {
  loadStore, saveStore, ensureGatewayKey, publicStore, modelCatalog, pickAccount,
  markAccountSuccess, markAccountFailure, updateAccountCookies, setDefaultAccount, findAccount,
} from './accounts.mjs';
import { importCookiesIntoStore, readCookiesFromCdp, readElectronCookieHeader, parseCurlInput } from './account-import.mjs';
import { mergeSetCookie, streamGeminiChat, fetchGeminiModels, resolveModelSpec } from './gemini-web.mjs';
import { messagesToPrompt, parseToolCalls, toOpenAiToolCalls, estimateTokens, contentToText } from './tools.mjs';

const LOOPBACK_ORIGIN = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i;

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

  async function completeWithRotation(store, { modelName, effort, prompt, onEvent, attachments = [] }) {
    const exclude = new Set();
    const failures = [];
    while (true) {
      const account = pickAccount(store, { modelName, exclude });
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
        if (result.setCookies && result.setCookies.length) {
          updateAccountCookies(store, account.id, mergeSetCookie(account.cookies, result.setCookies));
        }
        if (Array.isArray(result.models) && result.models.length) account.models = result.models;
        markAccountSuccess(store, account.id);
        saveStore(store);
        return { account, result };
      } catch (error) {
        const status = Number(error.status) || 0;
        const cooldownMs = status === 429 ? 60000 : status === 401 || status === 403 ? 1800000 : 0;
        markAccountFailure(store, account.id, error.message, { cooldownMs });
        saveStore(store);
        failures.push(`${account.email}: ${error.message}`);
        exclude.add(account.id);
      }
    }
    if (failures.length === 0) {
      const kinds = [...new Set((store.accounts || []).map((a) => (a.models || []).map((m) => m.title).join('/')).filter(Boolean))];
      throw Object.assign(new Error(`No A2API account supports model "${modelName}" or every account is cooling down. Available: ${kinds.join('; ') || 'none'}.`), { status: 503 });
    }
    throw Object.assign(new Error(`All A2API accounts failed for "${modelName}". ${failures.join(' | ')}`), { status: 503 });
  }

  function toolRepairPrompt(prompt, invalid, offeredNames) {
    const reasons = invalid.map((item) => `${item.name}: ${item.reason}`).join('; ');
    return `${prompt}\n\n[REPAIR] Your previous reply did not contain a valid tool call (${reasons || 'no tool call found'}). Reply now with ONE \`\`\`tool_call\`\`\` block and nothing else, using one of these exact tool names: ${offeredNames.slice(0, 60).join(', ')}.`;
  }

  async function resolveRequestBody(reqBody) {
    const messages = Array.isArray(reqBody.messages) ? reqBody.messages : null;
    if (!messages) throw Object.assign(new Error('messages must be an array.'), { status: 400 });
    const modelName = String(reqBody.model || 'gemini-4-hydrogen').replace(/^a2api\//, '');
    try { resolveModelSpec(modelName, []); } catch (error) { throw Object.assign(error, { status: 404 }); }
    const effort = String(reqBody.reasoning_effort || reqBody.reasoning?.effort || 'normal');
    const tools = Array.isArray(reqBody.tools) ? reqBody.tools : [];
    const rendered = messagesToPrompt(messages, tools, { toolChoice: reqBody.tool_choice });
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
          data = Buffer.from(part.source.data, 'base64');
          mime = part.source.media_type || mime;
        } else if (typeof url === 'string' && url.startsWith('data:')) {
          const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(url);
          if (!match) continue;
          mime = match[1] || mime;
          data = Buffer.from(match[2], 'base64');
        } else if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
          const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
          if (!response.ok) throw Object.assign(new Error(`Could not download image attachment (HTTP ${response.status}).`), { status: 400 });
          data = Buffer.from(await response.arrayBuffer());
          mime = response.headers.get('content-type')?.split(';')[0] || mime;
        }
        if (!data || data.length === 0) continue;
        if (data.length > 10 * 1024 * 1024) throw Object.assign(new Error('Image attachment exceeds 10 MB.'), { status: 413 });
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
    const store = loadStore();
    ensureGatewayKey(store);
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
        const parsed = parseToolCalls(content, rendered.offeredNames, rendered.toolCatalog.entries);
        if (parsed.calls.length === 0 && parsed.invalid.length > 0) {
          const repaired = await completeWithRotation(store, { modelName, effort: callEffort, prompt: toolRepairPrompt(rendered.prompt, parsed.invalid, rendered.offeredNames), attachments });
          account = repaired.account; result = repaired.result;
          content = result.text || ''; reasoning = result.reasoning || '';
          const parsed2 = parseToolCalls(content, rendered.offeredNames, rendered.toolCatalog.entries);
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
      remember({ ...baseLog, account: account.email, stream: false, toolCalls: toolCalls.length, ms: Date.now() - started, upstream: result.model || modelName });
      json(res, 200, {
        id: `chatcmpl-${crypto.randomBytes(10).toString('hex')}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: modelName,
        choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
        a2api: { account: account.email, auth_user: account.authUser, upstream_model: result.model || null },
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
      const parsed = parseToolCalls(content, rendered.offeredNames, rendered.toolCatalog.entries);
      let finalContent = parsed.content;
      if (parsed.calls.length === 0 && parsed.invalid.length > 0) {
        const repaired = await completeWithRotation(store, { modelName, effort: callEffort, prompt: toolRepairPrompt(rendered.prompt, parsed.invalid, rendered.offeredNames), attachments });
        account = repaired.account; result = repaired.result;
        content = result.text || ''; reasoning = result.reasoning || '';
        const parsed2 = parseToolCalls(content, rendered.offeredNames, rendered.toolCatalog.entries);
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
      remember({ model: modelName, tools: tools.length, promptBytes: Buffer.byteLength(rendered.prompt), effort, account: account.email, stream: true, toolCalls: toolCalls.length, ms: Date.now() - started, upstream: result.model || modelName });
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
        if (streamResult.setCookies?.length) updateAccountCookies(current, liveAccount.id, mergeSetCookie(liveAccount.cookies, streamResult.setCookies));
        markAccountSuccess(current, liveAccount.id);
        saveStore(current);
        account = liveAccount; result = streamResult;
        const usage = usageChunk(id, created, modelName, estimateTokens(rendered.prompt), estimateTokens(`${streamResult.text}${streamResult.reasoning}`), body);
        if (usage) send(usage);
        send(chunk({}, 'stop'));
        res.write('data: [DONE]\n\n');
        res.end();
        remember({ model: modelName, tools: tools.length, promptBytes: Buffer.byteLength(rendered.prompt), effort, account: account.email, stream: true, toolCalls: 0, ms: Date.now() - started, upstream: result.model || modelName });
        return;
      } catch (error) {
        const status = Number(error.status) || 0;
        const cooldownMs = status === 429 ? 60000 : status === 401 || status === 403 ? 1800000 : 0;
        markAccountFailure(current, liveAccount.id, error.message, { cooldownMs });
        saveStore(current);
        failures.push(`${liveAccount.email}: ${error.message}`);
        exclude.add(liveAccount.id);
        if (anyEvent) {
          send(chunk({}, 'stop'));
          res.write('data: [DONE]\n\n');
          res.end();
          remember({ model: modelName, account: liveAccount.email, stream: true, toolCalls: 0, ms: Date.now() - started, error: error.message });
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
    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Vary', 'Origin');
    }
    if (!hostAllowed(req) || !loopbackOrigin(req)) return json(res, 403, errorBody('Admin access is limited to the local Arc Harness loopback origin.', 'forbidden', 'origin_denied'));
    const path = url.pathname;
    if (req.method === 'GET' && path === '/admin/accounts') {
      return json(res, 200, publicStore(loadStore()));
    }
    if (req.method === 'GET' && path === '/admin/status') {
      const store = loadStore();
      return json(res, 200, {
        ok: true,
        defaultEmail: store.accounts.find((a) => a.id === store.defaultAccountId)?.email || null,
        accounts: store.accounts.length,
        recent,
      });
    }
    if (req.method === 'POST' && path === '/admin/accounts') {
      const body = await readJson(req);
      const store = loadStore();
      const cookie = body.cookie || body.cookies || (body.curl ? parseCurlInput(body.curl).cookie : '');
      const authUser = body.authUser ?? (body.curl ? parseCurlInput(body.curl).authUser : undefined);
      if (!cookie) return json(res, 400, errorBody('Provide a cookie header or a Copy as cURL text.', 'invalid_request', 'missing_cookie'));
      const authUsers = Array.isArray(body.authUsers)
        ? body.authUsers.map(Number)
        : Number.isInteger(authUser) ? [authUser] : body.probeAll ? undefined : [0];
      const imported = await importCookiesIntoStore(store, cookie, {
        authUsers, probeAll: body.probeAll === true,
        defaultEmail: body.defaultEmail || '',
      });
      if (body.makeDefault && imported.imported[0]) setDefaultAccount(store, imported.imported[0].id);
      ensureGatewayKey(store); saveStore(store);
      return json(res, 200, { ok: true, imported: imported.imported, errors: imported.errors, store: publicStore(store) });
    }
    if (req.method === 'POST' && path === '/admin/accounts/import-electron') {
      const body = await readJson(req);
      const store = loadStore();
      const cookie = readElectronCookieHeader(body.dbPath ? { dbPath: body.dbPath } : {});
      const preferredEmail = body.defaultEmail || process.env.ARC_A2API_DEFAULT_EMAIL || '';
      const imported = await importCookiesIntoStore(store, cookie, {
        authUsers: Array.isArray(body.authUsers) ? body.authUsers.map(Number) : undefined,
        probeAll: body.probeAll !== false,
        defaultEmail: preferredEmail,
      });
      if (preferredEmail && !store.accounts.some((a) => a.email.toLowerCase() === preferredEmail.toLowerCase())) {
        if (imported.imported[0]) store.defaultAccountId = imported.imported[0].id;
      }
      ensureGatewayKey(store); saveStore(store);
      return json(res, 200, { ok: true, imported: imported.imported, errors: imported.errors, store: publicStore(store) });
    }
    if (req.method === 'POST' && path === '/admin/accounts/import-cdp') {
      const body = await readJson(req);
      const store = loadStore();
      const cookie = await readCookiesFromCdp(body.cdpUrl || 'http://127.0.0.1:9222');
      const imported = await importCookiesIntoStore(store, cookie, {
        authUsers: Array.isArray(body.authUsers) ? body.authUsers.map(Number) : undefined,
        probeAll: body.probeAll !== false, defaultEmail: body.defaultEmail || '',
      });
      ensureGatewayKey(store); saveStore(store);
      return json(res, 200, { ok: true, imported: imported.imported, errors: imported.errors, store: publicStore(store) });
    }
    const match = /^\/admin\/accounts\/([^/]+)(?:\/(default|toggle|remove))?$/.exec(path);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const action = match[2] || '';
      const store = loadStore();
      const account = findAccount(store, id);
      if (!account) return json(res, 404, errorBody('Account not found.', 'not_found', 'missing_account'));
      if (req.method === 'POST' && action === 'default') { setDefaultAccount(store, account.id); saveStore(store); return json(res, 200, { ok: true, store: publicStore(store) }); }
      if (req.method === 'POST' && action === 'toggle') { const body = await readJson(req); account.enabled = typeof body.enabled === 'boolean' ? body.enabled : account.enabled === false; saveStore(store); return json(res, 200, { ok: true, store: publicStore(store) }); }
      if ((req.method === 'DELETE' || req.method === 'POST') && (action === 'remove' || req.method === 'DELETE')) {
        store.accounts = store.accounts.filter((a) => a.id !== account.id);
        if (store.defaultAccountId === account.id) store.defaultAccountId = store.accounts[0]?.id || null;
        saveStore(store);
        return json(res, 200, { ok: true, store: publicStore(store) });
      }
    }
    return json(res, 404, errorBody('Unknown admin route.', 'not_found', 'unknown_route'));
  }

  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      if (!hostAllowed(req)) return json(res, 403, errorBody('Host is not loopback.', 'forbidden', 'host_denied'));
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': req.headers.origin || '*',
          'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-API-Key',
          'Access-Control-Allow-Credentials': 'false',
          Vary: 'Origin',
        });
        return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/') {
        const store = loadStore();
        return json(res, 200, { service: 'arc-a2api', ok: true, defaultAccount: store.accounts.find((a) => a.id === store.defaultAccountId)?.email || null, accounts: store.accounts.length });
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        const store = loadStore();
        return json(res, 200, { ok: true, service: 'arc-a2api', defaultAccount: store.accounts.find((a) => a.id === store.defaultAccountId)?.email || null, accounts: store.accounts.filter((a) => a.enabled !== false).length });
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
