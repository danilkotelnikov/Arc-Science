// Cordis plugin entry for arc-a2api: starts the local Gemini App gateway inside Arc Harness
// and registers same-origin /api/arc-a2api/admin-rpc + /api/arc-a2api/admin-session for loopback Settings -> Models UI.
import {
  ensureGatewayKey, findAccount, loadStore, publicStore, saveStore, setDefaultAccount, withStoreLock,
} from './accounts.mjs';
import { importCookiesIntoStore, parseCurlInput, readElectronCookieHeader } from './account-import.mjs';
import { startGateway } from './server.mjs';

export const name = 'arc-a2api';
export const version = '0.8.0';
export const inject = [];

function isAllowedSessionOrigin(req) {
  const rawOrigin = req?.headers?.get?.('origin');
  if (!rawOrigin) return true;
  if (rawOrigin === 'null') return false;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol === 'app:' || parsed.protocol === 'file:') return true;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

// Reference-counted in-process gateway registry keyed by host:port so base + profile bundle
// double-mounts share one listener and dispose only stops the listener when the last consumer disposes.
const gatewayRegistry = new Map();

function activeBaseUrl(host, port) {
  const entry = gatewayRegistry.get(`${host}:${port}`);
  return entry?.instance?.url || `http://${host}:${port}`;
}

async function handleAdminRpc(req, { host, port }) {
  if (!isAllowedSessionOrigin(req)) {
    return jsonRes({ ok: false, error: { message: 'Cross-origin A2API admin request blocked.' } }, 403);
  }
  let body = {};
  try {
    body = (await req.json()) || {};
  } catch {
    body = {};
  }
  const baseUrl = activeBaseUrl(host, port);
  const action = String(body.action || 'list');

  try {
    if (action === 'list') {
      const store = withStoreLock(() => publicStore(loadStore()));
      return jsonRes({ ok: true, baseUrl, store });
    }
    if (action === 'add') {
      const cookie = body.cookie || body.cookies || (body.curl ? parseCurlInput(body.curl).cookie : '');
      const authUser = body.authUser ?? (body.curl ? parseCurlInput(body.curl).authUser : undefined);
      if (!cookie) {
        return jsonRes({ ok: false, error: { message: 'Provide a cookie header or a Copy as cURL text.' } }, 400);
      }
      const authUsers = Array.isArray(body.authUsers)
        ? body.authUsers.map(Number)
        : Number.isInteger(authUser) ? [authUser] : body.probeAll ? undefined : [0];
      const payload = await withStoreLock(async () => {
        const store = loadStore();
        const imported = await importCookiesIntoStore(store, cookie, {
          authUsers,
          probeAll: body.probeAll === true,
          defaultEmail: body.defaultEmail || '',
        });
        if (body.makeDefault && imported.imported[0]) setDefaultAccount(store, imported.imported[0].id);
        ensureGatewayKey(store);
        saveStore(store);
        return { ok: true, baseUrl, imported: imported.imported, errors: imported.errors, store: publicStore(store) };
      });
      return jsonRes(payload, 200);
    }
    if (action === 'import-electron') {
      if (body.dbPath !== undefined || body.localStatePath !== undefined) {
        return jsonRes({ ok: false, error: { message: 'Custom cookie database paths are not permitted over HTTP.' } }, 400);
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
        return { ok: true, baseUrl, imported: imported.imported, errors: imported.errors, store: publicStore(store) };
      });
      return jsonRes(payload, 200);
    }
    if (action === 'default' || action === 'toggle' || action === 'remove') {
      const id = String(body.id || '');
      const outcome = withStoreLock(() => {
        const store = loadStore();
        const account = findAccount(store, id);
        if (!account) return { status: 404, body: { ok: false, error: { message: 'Account not found.' } } };
        if (action === 'default') {
          setDefaultAccount(store, account.id);
        } else if (action === 'toggle') {
          account.enabled = typeof body.enabled === 'boolean' ? body.enabled : account.enabled === false;
        } else {
          store.accounts = store.accounts.filter((a) => a.id !== account.id);
          if (store.defaultAccountId === account.id) store.defaultAccountId = store.accounts[0]?.id || null;
        }
        saveStore(store);
        return { status: 200, body: { ok: true, baseUrl, store: publicStore(store) } };
      });
      return jsonRes(outcome.body, outcome.status);
    }
    return jsonRes({ ok: false, error: { message: `Unsupported A2API admin action "${action}".` } }, 400);
  } catch (error) {
    const status = Number(error?.status) || 500;
    return jsonRes({ ok: false, error: { message: error?.message || 'A2API admin request failed.' } }, status);
  }
}

export function registerA2apiRoutes(ctx, { host = '127.0.0.1', port = 3065 } = {}) {
  if (!ctx || typeof ctx.inject !== 'function') return;
  ctx.inject(['connection'], (c) => {
    const conn = typeof c.get === 'function' ? c.get('connection') : c?.connection;
    const fallbackHost = typeof c.get === 'function' ? c.get() : c;
    const fetchSvc = (conn && conn.fetch) || (fallbackHost && fallbackHost.fetch);
    if (!fetchSvc || typeof fetchSvc.register !== 'function') return;

    const mountRpc = () => fetchSvc.register.call(fetchSvc, {
      path: '/api/arc-a2api/admin-rpc',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (req) => handleAdminRpc(req, { host, port }),
    });
    const mountSession = () => fetchSvc.register.call(fetchSvc, {
      path: '/api/arc-a2api/admin-session',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (req) => {
        if (!isAllowedSessionOrigin(req)) {
          return jsonRes({ ok: false, error: 'Cross-origin A2API admin session request blocked.' }, 403);
        }
        const token = withStoreLock(() => {
          const store = loadStore();
          const hadKey = Boolean(store.gateway?.key);
          const key = ensureGatewayKey(store);
          if (!hadKey) saveStore(store);
          return key;
        });
        return jsonRes({
          ok: true,
          baseUrl: activeBaseUrl(host, port),
          token,
        });
      },
    });

    if (typeof c.effect === 'function') {
      c.effect(mountRpc, 'arc-a2api: /api/arc-a2api/admin-rpc');
      c.effect(mountSession, 'arc-a2api: /api/arc-a2api/admin-session');
    } else {
      mountRpc();
      mountSession();
    }
  });
}

export function apply(ctx, config = {}) {
  const port = Number(config.port) > 0 ? Number(config.port) : 3065;
  const host = config.host || '127.0.0.1';
  registerA2apiRoutes(ctx, { host, port });
  if (config.autoStart === false) return;

  const key = `${host}:${port}`;
  let entry = gatewayRegistry.get(key);
  if (!entry) {
    entry = { refs: 1, instance: null, promise: null };
    gatewayRegistry.set(key, entry);
    entry.promise = startGateway({ port, host }).then((started) => {
      if (gatewayRegistry.get(key) !== entry || entry.refs <= 0) {
        started.stop().catch(() => {});
        return null;
      }
      entry.instance = started;
      console.log(`[arc-a2api] listening on ${started.url}`);
      return started;
    }).catch((error) => {
      if (gatewayRegistry.get(key) === entry) gatewayRegistry.delete(key);
      // A port clash with an external CLI gateway must not stop the host app.
      console.warn(`[arc-a2api] gateway did not start on ${host}:${port}: ${error.message}`);
      return null;
    });
  } else {
    entry.refs += 1;
  }

  let disposed = false;
  if (typeof ctx?.on === 'function') {
    ctx.on('dispose', async () => {
      if (disposed) return;
      disposed = true;
      entry.refs = Math.max(0, entry.refs - 1);
      if (entry.refs === 0) {
        if (gatewayRegistry.get(key) === entry) gatewayRegistry.delete(key);
        const inst = entry.instance || await entry.promise;
        await inst?.stop?.();
      }
    });
  }
}
