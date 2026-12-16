import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('account store, default account, model catalog and rotation', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-a2api-test-'));
  const previous = process.env.ARC_HOME;
  process.env.ARC_HOME = home;
  try {
    const accounts = await import(`../lib/accounts.mjs?t=${Date.now()}`);
    const store = accounts.emptyStore();
    const a = accounts.addOrUpdateAccount(store, {
      email: 'primary@example.com', authUser: 2, cookies: '__Secure-1PSID=x; SAPISID=y',
      models: [{ id: '1', title: 'Auto' }, { id: '2', title: '4 Hydrogen' }, { id: '3', title: 'Neon' }, { id: '4', title: 'Carbon' }],
    }, { makeDefault: true });
    const b = accounts.addOrUpdateAccount(store, {
      email: 'second@example.com', authUser: 0, cookies: '__Secure-1PSID=a; SAPISID=b',
      models: [{ id: '9', title: 'Auto' }],
    });
    assert.equal(store.defaultAccountId, a.id);
    assert.equal(b.enabled, true);
    assert.equal(accounts.accountSupportsModel(a, 'gemini-4-carbon'), true);
    assert.equal(accounts.accountSupportsModel(b, 'gemini-4-carbon'), false);
    const catalog = accounts.modelCatalog(store);
    assert.ok(catalog.some((m) => m.id === 'gemini-4-carbon'));
    assert.ok(catalog.some((m) => m.id === 'gemini-4-hydrogen-thinking'));
    assert.equal(catalog.some((m) => m.id === 'gemini-4-neon' && m.tools), true);
    assert.equal(accounts.pickAccount(store, { modelName: 'gemini-4-hydrogen' }).email, 'primary@example.com');
    accounts.markAccountFailure(store, a.id, '429', { cooldownMs: 60000 });
    assert.equal(accounts.pickAccount(store, { modelName: 'gemini-4-carbon' }), undefined);
    assert.equal(accounts.pickAccount(store, { modelName: 'gemini-auto' }).email, 'second@example.com');
    accounts.ensureGatewayKey(store);
    assert.ok(store.gateway.key.startsWith('sk-a2api-'));
    const pub = accounts.publicStore(store);
    assert.equal(pub.accounts.length, 2);
    assert.equal('cookies' in pub.accounts[0], false);
    assert.equal(pub.accounts[0].isDefault, true);
    accounts.saveStore(store);
    const loaded = accounts.loadStore();
    assert.equal(loaded.accounts.length, 2);
    assert.equal(loaded.defaultAccountId, a.id);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(accounts.storePath()).mode & 0o777;
      assert.equal(mode, 0o600);
    }
  } finally {
    if (previous === undefined) delete process.env.ARC_HOME; else process.env.ARC_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('cURL parser extracts cookie and auth user', async () => {
  const { parseCurlInput } = await import('../lib/account-import.mjs');
  const curl = `curl 'https://gemini.google.com/u/2/_/BardChatUi/data/batchexecute?rpcids=otAQ7b' -H 'cookie: SID=abc; __Secure-1PSID=p; SAPISID=s; OSID=o'`;
  const parsed = parseCurlInput(curl);
  assert.equal(parsed.authUser, 2);
  assert.match(parsed.cookie, /__Secure-1PSID=p/);
  const ps = `curl.exe "https://gemini.google.com/app" -H "Cookie: SID=abc; SAPISID=s"`;
  assert.equal(parseCurlInput(ps).cookie, 'SID=abc; SAPISID=s');
});
