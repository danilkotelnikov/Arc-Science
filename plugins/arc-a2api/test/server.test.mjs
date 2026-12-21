import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('gateway health, bearer auth on /v1 and /admin, dbPath/CDP guards, and image SSRF/byte cap', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-a2api-server-'));
  const previous = process.env.ARC_HOME;
  process.env.ARC_HOME = home;
  try {
    fs.mkdirSync(path.join(home, 'a2api'), { recursive: true });
    fs.writeFileSync(path.join(home, 'a2api', 'accounts.json'), JSON.stringify({
      version: 1,
      defaultAccountId: 'primary-example-com-u2',
      gateway: { host: '127.0.0.1', port: 0, key: 'sk-a2api-test-key' },
      accounts: [{
        id: 'primary-example-com-u2', name: 'primary@example.com', email: 'primary@example.com', authUser: 2,
        cookies: '__Secure-1PSID=x; SAPISID=y', enabled: true, priority: 0,
        models: [{ id: 'h', title: 'Auto' }, { id: 'i', title: '4 Hydrogen' }, { id: 'n', title: 'Neon' }, { id: 'c', title: 'Carbon' }],
      }],
    }));
    const serverMod = await import('../lib/server.mjs?t=' + Date.now());
    const indexMod = await import('../lib/index.js?t=' + Date.now());
    const { startGateway, isLoopbackSocket, isPrivateOrReservedIp, downloadBoundedPublicImage } = serverMod;

    assert.equal(isLoopbackSocket('127.0.0.1'), true);
    assert.equal(isLoopbackSocket('::1'), true);
    assert.equal(isLoopbackSocket('::ffff:127.0.0.1'), true);
    assert.equal(isLoopbackSocket('192.168.1.25'), false);

    assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('10.1.2.3'), true);
    assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
    assert.equal(isPrivateOrReservedIp('100.64.1.1'), true); // privacy-scan: allow
    assert.equal(isPrivateOrReservedIp('::1'), true);
    assert.equal(isPrivateOrReservedIp('0:0:0:0:0:0:0:1'), true);
    assert.equal(isPrivateOrReservedIp('0:0:0:0:0:0:0:0'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:7f00:1'), true);
    assert.equal(isPrivateOrReservedIp('::7f00:1'), true);
    assert.equal(isPrivateOrReservedIp('64:ff9b::7f00:1'), true);
    assert.equal(isPrivateOrReservedIp('2002:7f00:1::'), true);
    assert.equal(isPrivateOrReservedIp('fec0::1'), true);
    assert.equal(isPrivateOrReservedIp('fc00::1'), true);
    assert.equal(isPrivateOrReservedIp('fe80::1'), true);
    assert.equal(isPrivateOrReservedIp('8.8.8.8'), false); // privacy-scan: allow
    assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false); // privacy-scan: allow

    await assert.rejects(
      () => downloadBoundedPublicImage('http://127.0.0.1:8080/secret.png'),
      (err) => err.status === 400
    );
    await assert.rejects(
      () => downloadBoundedPublicImage('https://internal.example/img.png', {
        lookupFn: async () => [{ address: '10.0.0.12', family: 4 }],
      }),
      (err) => err.status === 400
    );
    await assert.rejects(
      () => downloadBoundedPublicImage('https://cdn.example/img.png', {
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }], // privacy-scan: allow
        fetchFn: async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }),
      }),
      (err) => err.status === 400
    );
    await assert.rejects(
      () => downloadBoundedPublicImage('https://cdn.example/huge.png', {
        maxBytes: 32,
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }], // privacy-scan: allow
        fetchFn: async () => new Response(Buffer.alloc(128, 1), { status: 200, headers: { 'content-type': 'image/png' } }),
      }),
      (err) => err.status === 413
    );

    // DNS rebinding guard: default pinned transport resolves DNS once and pins lookup to the validated IP
    {
      let lookupCalls = 0;
      let pinnedLookupResult = null;
      const { EventEmitter } = await import('node:events');
      const pinnedRes = await downloadBoundedPublicImage('https://rebind.example/ok.png', {
        lookupFn: async () => {
          lookupCalls += 1;
          return lookupCalls === 1
            ? [{ address: '93.184.216.34', family: 4 }] // privacy-scan: allow
            : [{ address: '127.0.0.1', family: 4 }];
        },
        requestImpl: (_url, opts, cb) => {
          opts.lookup('rebind.example', { all: true }, (_err, list) => { pinnedLookupResult = list; });
          const req = new EventEmitter();
          req.setTimeout = () => {};
          req.destroy = () => {};
          req.end = () => {
            const res = new EventEmitter();
            res.statusCode = 200;
            res.headers = { 'content-type': 'image/png' };
            res.resume = () => {};
            res.destroy = () => {};
            cb(res);
            res.emit('data', Buffer.from('PNG'));
            res.emit('end');
          };
          return req;
        },
      });
      assert.equal(lookupCalls, 1);
      assert.deepEqual(pinnedLookupResult, [{ address: '93.184.216.34', family: 4 }]); // privacy-scan: allow
      assert.equal(pinnedRes.data.toString(), 'PNG');
    }

    const gateway = await startGateway({ port: 0, host: '127.0.0.1' });
    try {
      const health = await (await fetch(`${gateway.url}/health`)).json();
      assert.equal(health.ok, true);
      assert.equal(health.defaultAccount, 'primary@example.com');
      const crossOriginHealth = await fetch(`${gateway.url}/health`, { headers: { Origin: 'https://evil.example' } });
      assert.equal(crossOriginHealth.status, 403);
      const crossOriginPreflight = await fetch(`${gateway.url}/v1/models`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
      assert.equal(crossOriginPreflight.status, 403);
      const noKey = await fetch(`${gateway.url}/v1/models`);
      assert.equal(noKey.status, 401);
      const models = await (await fetch(`${gateway.url}/v1/models`, { headers: { Authorization: 'Bearer sk-a2api-test-key' } })).json();
      const ids = models.data.map((m) => m.id);
      assert.ok(ids.includes('gemini-4-hydrogen'));
      assert.ok(ids.includes('gemini-4-carbon-thinking'));

      const badOrigin = await fetch(`${gateway.url}/admin/accounts`, {
        headers: { Origin: 'https://evil.example', Authorization: 'Bearer sk-a2api-test-key' },
      });
      assert.equal(badOrigin.status, 403);

      const unauthAdmin = await fetch(`${gateway.url}/admin/accounts`, {
        headers: { Origin: 'http://127.0.0.1:59983' },
      });
      assert.equal(unauthAdmin.status, 401);

      const authHeaders = { Origin: 'http://127.0.0.1:59983', Authorization: 'Bearer sk-a2api-test-key' };
      const goodOrigin = await fetch(`${gateway.url}/admin/accounts`, { headers: authHeaders });
      assert.equal(goodOrigin.status, 200);
      const store = await goodOrigin.json();
      assert.equal(store.accounts.length, 1);
      assert.equal(store.accounts[0].isDefault, true);
      assert.equal('cookies' in store.accounts[0], false);

      const healthDb = await fetch(`${gateway.url}/admin/status`, { headers: authHeaders });
      assert.equal(healthDb.status, 200);
      assert.equal((await healthDb.json()).defaultEmail, 'primary@example.com');

      // Custom non-email account.name suppresses raw email on unauthenticated /health, /, and /admin/status
      fs.writeFileSync(path.join(home, 'a2api', 'accounts.json'), JSON.stringify({
        version: 1,
        defaultAccountId: 'primary-example-com-u2',
        gateway: { host: '127.0.0.1', port: 0, key: 'sk-a2api-test-key' },
        accounts: [{
          id: 'primary-example-com-u2', name: 'Gemini App Quota Pool', email: 'primary@example.com', authUser: 2,
          cookies: '__Secure-1PSID=x; SAPISID=y', enabled: true, priority: 0,
          models: [{ id: 'c', title: 'Carbon' }],
        }],
      }));
      const customHealth = await (await fetch(`${gateway.url}/health`)).json();
      assert.equal(customHealth.defaultAccount, 'Gemini App Quota Pool');
      const customRoot = await (await fetch(`${gateway.url}/`)).json();
      assert.equal(customRoot.defaultAccount, 'Gemini App Quota Pool');
      const customStatus = await (await fetch(`${gateway.url}/admin/status`, { headers: authHeaders })).json();
      assert.equal(customStatus.defaultAccount, 'Gemini App Quota Pool');
      assert.equal(customStatus.defaultEmail, 'Gemini App Quota Pool');

      const badDbPath = await fetch(`${gateway.url}/admin/accounts/import-electron`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dbPath: 'C:/Windows/System32/config/SAM' }),
      });
      assert.equal(badDbPath.status, 400);

      const badCdp = await fetch(`${gateway.url}/admin/accounts/import-cdp`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ cdpUrl: 'http://192.168.1.99:9222' }),
      });
      assert.equal(badCdp.status, 400);

      // Verify same-origin Cordis route /api/arc-a2api/admin-session
      let registeredRoute = null;
      const fakeCtx = {
        inject(_deps, fn) {
          fn({
            get(name) {
              if (name === 'connection') return { fetch: { register(spec) { registeredRoute = spec; return () => {}; } } };
              return null;
            },
            effect(cb) { cb(); },
          });
        },
      };
      indexMod.registerA2apiRoutes(fakeCtx, { host: '127.0.0.1', port: gateway.port });
      assert.ok(registeredRoute);
      assert.equal(registeredRoute.path, '/api/arc-a2api/admin-session');
      const blockedSess = await registeredRoute.fetch(new Request('http://127.0.0.1/api/arc-a2api/admin-session', {
        method: 'POST',
        headers: { origin: 'https://evil.example' },
      }));
      assert.equal(blockedSess.status, 403);
      const okSess = await registeredRoute.fetch(new Request('http://127.0.0.1/api/arc-a2api/admin-session', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1:59983' },
      }));
      assert.equal(okSess.status, 200);
      const sessJson = await okSess.json();
      assert.equal(sessJson.ok, true);
      assert.equal(sessJson.token, 'sk-a2api-test-key');
    } finally {
      await gateway.stop();
    }
  } finally {
    if (previous === undefined) delete process.env.ARC_HOME; else process.env.ARC_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('arc-a2api same-origin admin-rpc manages accounts and ref-counted apply survives double-mount dispose', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-a2api-rpc-'));
  const previous = process.env.ARC_HOME;
  process.env.ARC_HOME = home;
  try {
    const accountsMod = await import('../lib/accounts.mjs');
    const indexMod = await import('../lib/index.js');
    const initial = accountsMod.emptyStore();
    initial.gateway.key = 'sk-a2api-rpc-test';
    initial.defaultAccountId = 'acc-a';
    initial.accounts.push(
      { id: 'acc-a', name: 'alpha@example.org', email: 'alpha@example.org', authUser: 0, cookies: '__Secure-1PSID=a; SAPISID=b', enabled: true, priority: 0, models: [{ id: 'h', title: '4 Hydrogen' }] },
      { id: 'acc-b', name: 'beta@example.org', email: 'beta@example.org', authUser: 1, cookies: '__Secure-1PSID=c; SAPISID=d', enabled: true, priority: 1, models: [{ id: 'c', title: 'Carbon' }] },
    );
    accountsMod.saveStore(initial);

    const routes = new Map();
    const makeCtx = () => {
      const disposers = [];
      return {
        disposers,
        on(ev, fn) { if (ev === 'dispose') disposers.push(fn); },
        inject(_deps, fn) {
          fn({
            get(name) {
              if (name === 'connection') return { fetch: { register(spec) { routes.set(spec.path, spec); return () => {}; } } };
              return null;
            },
            effect(cb) { cb(); },
          });
        },
      };
    };

    // Double-mount on an ephemeral port, then reuse same port on second mount
    const net = await import('node:net');
    const freePort = await new Promise((resolve) => {
      const s = net.default.createServer();
      s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });

    const ctx1 = makeCtx();
    const ctx2 = makeCtx();
    indexMod.apply(ctx1, { host: '127.0.0.1', port: freePort });
    indexMod.apply(ctx2, { host: '127.0.0.1', port: freePort });
    await new Promise((r) => setTimeout(r, 250));

    // Disposing first mount must NOT tear down shared in-process gateway while second mount is still active
    for (const d of ctx1.disposers) await d();
    const aliveHealth = await fetch(`http://127.0.0.1:${freePort}/health`);
    assert.equal(aliveHealth.status, 200);

    // Same-origin /api/arc-a2api/admin-rpc must block cross-origin and manage store directly
    const rpc = routes.get('/api/arc-a2api/admin-rpc');
    assert.ok(rpc, 'expected /api/arc-a2api/admin-rpc route');
    const evilRpc = await rpc.fetch(new Request('http://127.0.0.1/api/arc-a2api/admin-rpc', {
      method: 'POST',
      headers: { origin: 'https://attacker.example', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'list' }),
    }));
    assert.equal(evilRpc.status, 403);

    const listRes = await rpc.fetch(new Request('http://127.0.0.1/api/arc-a2api/admin-rpc', {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:22440', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'list' }),
    }));
    assert.equal(listRes.status, 200);
    const listed = await listRes.json();
    assert.equal(listed.ok, true);
    assert.equal(listed.store.accounts.length, 2);
    assert.equal(listed.store.defaultAccountId, 'acc-a');

    const defRes = await rpc.fetch(new Request('http://127.0.0.1/api/arc-a2api/admin-rpc', {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:22440', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'default', id: 'acc-b' }),
    }));
    assert.equal(defRes.status, 200);
    assert.equal((await defRes.json()).store.defaultAccountId, 'acc-b');

    const togRes = await rpc.fetch(new Request('http://127.0.0.1/api/arc-a2api/admin-rpc', {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:22440', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'toggle', id: 'acc-a', enabled: false }),
    }));
    assert.equal(togRes.status, 200);
    assert.equal((await togRes.json()).store.accounts.find((a) => a.id === 'acc-a').enabled, false);

    for (const d of ctx2.disposers) await d();
  } finally {
    if (previous === undefined) delete process.env.ARC_HOME; else process.env.ARC_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
