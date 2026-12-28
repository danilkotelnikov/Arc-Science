import test from 'node:test';
import assert from 'node:assert/strict';
import { retainNote } from '../lib/brief.js';

test('retainNote sends the local gateway token and never puts it in the body', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    if (String(init.body).includes('"method":"initialize"')) {
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => (name === 'mcp-session-id' ? 's1' : null) },
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: '{"ok":true}' }] } }),
    };
  };
  const ok = await retainNote({
    content: 'gate verdict',
    context: 'test',
    tags: ['project:arc-harness'],
    fetch: fetchImpl,
    readToken: () => 'a'.repeat(64),
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers['X-Arc-Gateway-Token'], 'a'.repeat(64));
  assert.equal(calls[1].headers['X-Arc-Gateway-Token'], 'a'.repeat(64));
  assert.equal(calls[0].body.includes('a'.repeat(64)), false);
  assert.equal(calls[1].body.includes('a'.repeat(64)), false);
});
