import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('gateway health, auth, model catalog and admin origin guard', async () => {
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
    const { startGateway } = await import('../lib/server.mjs?t=' + Date.now());
    const gateway = await startGateway({ port: 0, host: '127.0.0.1' });
    try {
      const health = await (await fetch(`${gateway.url}/health`)).json();
      assert.equal(health.ok, true);
      assert.equal(health.defaultAccount, 'primary@example.com');
      const noKey = await fetch(`${gateway.url}/v1/models`);
      assert.equal(noKey.status, 401);
      const models = await (await fetch(`${gateway.url}/v1/models`, { headers: { Authorization: 'Bearer sk-a2api-test-key' } })).json();
      const ids = models.data.map((m) => m.id);
      assert.ok(ids.includes('gemini-4-hydrogen'));
      assert.ok(ids.includes('gemini-4-carbon-thinking'));
      const badOrigin = await fetch(`${gateway.url}/admin/accounts`, { headers: { Origin: 'https://evil.example' } });
      assert.equal(badOrigin.status, 403);
      const goodOrigin = await fetch(`${gateway.url}/admin/accounts`, { headers: { Origin: 'http://127.0.0.1:59983' } });
      assert.equal(goodOrigin.status, 200);
      const store = await goodOrigin.json();
      assert.equal(store.accounts.length, 1);
      assert.equal(store.accounts[0].isDefault, true);
      assert.equal('cookies' in store.accounts[0], false);
      const healthDb = await fetch(`${gateway.url}/admin/status`, { headers: { Origin: 'http://127.0.0.1:59983' } });
      assert.equal(healthDb.status, 200);
    } finally {
      await gateway.stop();
    }
  } finally {
    if (previous === undefined) delete process.env.ARC_HOME; else process.env.ARC_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
