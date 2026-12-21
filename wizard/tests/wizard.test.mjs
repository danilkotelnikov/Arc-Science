import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';
import {
  createServer,
  hostTarget,
  normalizeTarget,
  validateSourceRef,
  parseRepoUrl,
  sanitizeDeviceId,
  checkPairToken,
  scanSessions,
  qrSvg,
  TARGETS,
} from '../server.mjs';

function tempHome(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `arc-wizard-test-${name}-`));
  return dir;
}

function makeSession(home, project, id, createdAt = 1797346403785) {
  const dir = path.join(home, 'sessions', project, `session-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  const meta = JSON.stringify({ type: 'session', version: 4, id: `session-${id}`, createdAt, cwd: `/workspace/${project}` }) + '\n';
  let bytes;
  if (typeof zlib.zstdCompressSync === 'function') bytes = zlib.zstdCompressSync(Buffer.from(meta));
  else bytes = Buffer.from(meta);
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, bytes);
  return file;
}

test('platform and input validators', () => {
  assert.equal(hostTarget('win32', 'x64'), 'x86_64-pc-windows-msvc');
  assert.equal(hostTarget('win32', 'arm64'), 'aarch64-pc-windows-msvc');
  assert.equal(hostTarget('linux', 'x64'), 'x86_64-unknown-linux-musl');
  assert.equal(hostTarget('linux', 'arm64'), 'aarch64-unknown-linux-musl');
  assert.equal(hostTarget('linux', 'riscv64'), 'riscv64gc-unknown-linux-gnu');
  assert.equal(hostTarget('darwin', 'arm64'), 'aarch64-apple-darwin');
  assert.ok(TARGETS.some((t) => t.id === 'riscv64gc-unknown-linux-gnu'));
  assert.equal(normalizeTarget('  aarch64-unknown-linux-musl '), 'aarch64-unknown-linux-musl');
  assert.equal(normalizeTarget('not-a-target'), null);
  assert.equal(validateSourceRef('main'), 'main');
  assert.equal(validateSourceRef('feat/clean-rust-build'), 'feat/clean-rust-build');
  assert.equal(validateSourceRef('--upload-pack=evil'), null);
  assert.equal(validateSourceRef('bad ref'), null);
  assert.equal(parseRepoUrl('https://github.com/danilkotelnikov/Arc-Science.git'), 'https://github.com/danilkotelnikov/Arc-Science.git');
  assert.equal(parseRepoUrl('http://example.com/repo.git'), null);
  assert.equal(parseRepoUrl('https://example.com/a b'), null);
  assert.equal(sanitizeDeviceId('phone_0123456789abcdef'), 'phone_0123456789abcdef');
  assert.equal(sanitizeDeviceId('../bad'), null);
});

test('local sessions expose summaries only and sorted newest first', () => {
  const home = tempHome('sessions');
  try {
    const oldFile = makeSession(home, 'alpha-app', 'old001', 1000);
    const newFile = makeSession(home, 'beta-app', 'new002', 2000);
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(oldFile, past, past);
    const snap = scanSessions(home, 10);
    assert.equal(snap.items.length, 2);
    assert.equal(snap.items[0].project, 'beta-app');
    assert.equal(snap.items[0].id, 'session-new002');
    assert.equal(snap.items[0].sizeBytes, fs.statSync(newFile).size);
    assert.ok(!JSON.stringify(snap).includes('/workspace/'));
    assert.equal(typeof snap.revision, 'string');
    assert.equal(snap.revision.length, 16);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('QR generator produces SVG with no scripts across mixed segment modes', () => {
  const svg = qrSvg('http://127.0.0.1:7430/?pair=test-token');
  assert.match(svg, /^<svg /);
  assert.ok(!/<script/i.test(svg));
  const mixedSvg = qrSvg('HTTPS://ARC.SCIENCE/PAIR/1234567890?b=abc_def-9876543210&u=%D0%94');
  assert.match(mixedSvg, /^<svg /);
});

test('wizard HTTP API serves UI, sessions, pairing, sync and build plan', async () => {
  const home = tempHome('api');
  makeSession(home, 'demo-project', 'abc123');
  const server = createServer({ home, port: 0, lanIp: '127.0.0.1' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const index = await fetch(base + '/');
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type'), /text\/html/);
    assert.match(index.headers.get('content-security-policy'), /default-src 'self'/);
    assert.match(await index.text(), /Arc Harness Wizard/);

    const status = await (await fetch(base + '/api/status')).json();
    assert.equal(status.ok, true);
    assert.equal(status.name, 'arc-wizard');
    assert.ok(status.targets.some((t) => t.id === 'riscv64gc-unknown-linux-gnu'));
    assert.equal(status.authorized, true);

    const sessions = await (await fetch(base + '/api/sessions')).json();
    assert.equal(sessions.ok, true);
    assert.equal(sessions.items.length, 1);
    assert.equal(sessions.items[0].project, 'demo-project');
    assert.equal(sessions.items[0].id, 'session-abc123');

    const pair = await (await fetch(base + '/api/pair/new', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    assert.equal(pair.ok, true);
    assert.match(pair.pairSvg, /^<svg /);
    assert.match(pair.bundleSvg, /^<svg /);
    assert.match(pair.pairUrl, /\?pair=/);
    assert.match(pair.bundleUrl, /#b=/);
    assert.equal(checkPairToken(server.wizardState, pair.token), true);
    const encoded = pair.bundleUrl.split('#b=')[1];
    const bundle = JSON.parse(zlib.gunzipSync(Buffer.from(encoded, 'base64url')).toString('utf8'));
    assert.equal(bundle.v, 1);
    assert.equal(bundle.sessions[0].id, 'session-abc123');
    const pairHash = [...server.wizardState.pairs.keys()][0];
    server.wizardState.pairs.set(pairHash, { expiresAt: 0 });
    assert.equal(checkPairToken(server.wizardState, pair.token), false);

    const sync = await (await fetch(base + '/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'phone_0123456789', notes: { 'session-abc123': { text: 'local note', updatedAt: 10 } } }),
    })).json();
    assert.equal(sync.ok, true);
    assert.equal(sync.notes['session-abc123'].text, 'local note');
    assert.ok(fs.existsSync(path.join(home, 'wizard-sync.json')));

    const badDevice = await fetch(base + '/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: '../nope' }),
    });
    assert.equal(badDevice.status, 400);

    const plan = await (await fetch(base + '/api/install/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'riscv64gc-unknown-linux-gnu', sourceRef: 'main' }),
    })).json();
    assert.equal(plan.ok, true);
    assert.equal(plan.target, 'riscv64gc-unknown-linux-gnu');
    assert.ok(plan.steps.some((s) => s.id === 'build'));
    assert.ok(Array.isArray(plan.notes));

    const traversal = await fetch(base + '/..%2f..%2fetc/passwd');
    assert.equal(traversal.status, 404);
    const missing = await fetch(base + '/nope');
    assert.equal(missing.status, 404);
  } finally {
    server.close();
    await once(server, 'close');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('UI palette stays warm and responsive', () => {
  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /#faf9f6/);
  assert.match(css, /#171614/);
  assert.match(css, /@media \(max-width: 680px\)/);
  assert.ok(!/#(?:2d6cdf|0000ff|8b5cf6|7c3aed|3b82f6)/i.test(css));
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /width=device-width/);
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /data-tab="setup"/);
  assert.match(html, /data-tab="sessions"/);
  assert.match(html, /data-tab="phone"/);
  const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(!html.includes('\u00b7'), 'index.html must not contain U+00B7 middle dots');
  assert.ok(!appJs.includes('\u00b7'), 'app.js must not contain U+00B7 middle dots');
});
