import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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
import {
  buildTelegramWebAppInitData,
  handleTelegramBotUpdate,
  validateTelegramWebAppInitData,
  verifyWebhookSecretHeader,
} from '../telegram.mjs';
import { createRoamRelayController } from '../roam-relay.mjs';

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

test('Telegram Mini App WebAppData HMAC-SHA256 initData validator enforces signature, freshness, and user allowlist fail-closed', () => {
  const botToken = ['123456789', 'AAH_testBotTokenForUnitVerification01'].join(':');
  const nowSec = 1_766_400_000;
  const validInit = buildTelegramWebAppInitData(
    {
      auth_date: nowSec - 30,
      query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
      user: { id: 424242, first_name: 'Operator', username: 'arc_operator' },
    },
    botToken,
  );

  const ok = validateTelegramWebAppInitData(validInit, botToken, {
    nowSec,
    maxAgeSec: 3600,
    allowedUserIds: [424242],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.user.id, 424242);

  // Tampered parameter fails HMAC-SHA256 timingSafeEqual
  const tampered = validInit.replace('424242', '999999');
  assert.equal(
    validateTelegramWebAppInitData(tampered, botToken, { nowSec, allowedUserIds: [424242, 999999] }).ok,
    false,
  );

  // Expired auth_date fails freshness check
  const expiredInit = buildTelegramWebAppInitData(
    { auth_date: nowSec - 90_000, user: { id: 424242, first_name: 'Operator' } },
    botToken,
  );
  const expired = validateTelegramWebAppInitData(expiredInit, botToken, {
    nowSec,
    maxAgeSec: 3600,
    allowedUserIds: [424242],
  });
  assert.equal(expired.ok, false);
  assert.match(expired.error, /expired|stale/i);

  // Unauthorized Telegram user ID fails closed even with valid signature
  const unauth = validateTelegramWebAppInitData(validInit, botToken, {
    nowSec,
    allowedUserIds: [111111],
  });
  assert.equal(unauth.ok, false);
  assert.match(unauth.error, /allowlist|unauthorized/i);

  // Empty allowlist also fails closed by default
  assert.equal(validateTelegramWebAppInitData(validInit, botToken, { nowSec, allowedUserIds: [] }).ok, false);

  // Constant-time webhook header verification
  assert.equal(verifyWebhookSecretHeader('whsec_alpha_123456', 'whsec_alpha_123456'), true);
  assert.equal(verifyWebhookSecretHeader('whsec_wrong_123456', 'whsec_alpha_123456'), false);
  assert.equal(verifyWebhookSecretHeader('', 'whsec_alpha_123456'), false);
});

test('Mobile Telegram Mini App auth, bidirectional workspace sync, remote /goal + /boost + --artex control, and Bot webhook commands', async () => {
  const home = tempHome('telegram');
  makeSession(home, 'mobile-project', 'mob001');
  const botToken = ['987654321', 'AAF_unitTestTelegramBridgeSecret0001'].join(':');
  const webhookSecret = 'arc_tg_wh_secret_9876543210';
  const server = createServer({
    home,
    port: 0,
    lanIp: '127.0.0.1',
    publicUrl: 'https://arc-mobile.example.test',
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Configure Telegram bridge on loopback host (secrets never echoed back)
    const cfgRes = await (await fetch(base + '/api/telegram/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        botToken,
        webhookSecret,
        allowedUserIds: [777001],
        publicUrl: 'https://arc-mobile.example.test',
      }),
    })).json();
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.status.hasBotToken, true);
    assert.equal(cfgRes.status.hasWebhookSecret, true);
    assert.deepEqual(cfgRes.status.allowedUserIds, [777001]);
    assert.equal(JSON.stringify(cfgRes).includes('AAF_unitTest'), false, 'botToken must never be echoed');

    // 2. Authenticate Mini App via signed WebAppData initData -> receive 24h bearer token
    const nowSec = Math.floor(Date.now() / 1000);
    const initData = buildTelegramWebAppInitData(
      { auth_date: nowSec, user: { id: 777001, first_name: 'Operator', username: 'operator' } },
      botToken,
    );
    const authRes = await (await fetch(base + '/api/telegram/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData }),
    })).json();
    assert.equal(authRes.ok, true);
    assert.equal(typeof authRes.token, 'string');
    assert.equal(checkPairToken(server.wizardState, authRes.token), true);

    // 3. Read remote workspace state (ARTEX V0.6.5 OffSec platform enabled by default)
    const state1 = await (await fetch(base + '/api/remote/state', {
      headers: { Authorization: `Bearer ${authRes.token}` },
    })).json();
    assert.equal(state1.ok, true);
    assert.equal(state1.artex.enabled, true);
    assert.equal(state1.artex.version, 'V0.6.5');
    assert.equal(state1.artex.role, 'autonomous-red-team-execution');
    assert.equal(state1.workflow.flags.artex, true);
    assert.equal(state1.sessions.items.length, 1);

    // 4. Remote /goal lock, /boost escalation, --no-artex / --artex toggle, and R007 scrubbing
    const sampleLeak = 'sk-' + 'proj-1234567890abcdefghijklmnop';
    const cmdGoal = await (await fetch(base + '/api/remote/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authRes.token}` },
      body: JSON.stringify({
        action: 'goal_set',
        objective: `Verify mobile sync cursor; audit webhook auth; token=${sampleLeak}`,
      }),
    })).json();
    assert.equal(cmdGoal.ok, true);
    assert.match(cmdGoal.goal.goalId, /^G-\d{8}-[0-9a-f]{8}$/);
    assert.equal(cmdGoal.goal.artexPlatform, true);
    assert.equal(JSON.stringify(cmdGoal).includes(sampleLeak), false);

    const cmdBoost = await (await fetch(base + '/api/remote/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authRes.token}` },
      body: JSON.stringify({ action: 'boost_toggle', enabled: true }),
    })).json();
    assert.equal(cmdBoost.ok, true);
    assert.equal(cmdBoost.boost.reasoningEffort, 'max');
    assert.equal(cmdBoost.boost.crossFamily, 'muse-wonder-full-1.0+gpt-6.3-astra');
    assert.equal(cmdBoost.workflow.flags.swarm, true);
    assert.equal(cmdBoost.workflow.flags.preqa, true);

    const cmdArtexOff = await (await fetch(base + '/api/remote/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authRes.token}` },
      body: JSON.stringify({ action: 'artex_toggle', enabled: false }),
    })).json();
    assert.equal(cmdArtexOff.ok, true);
    assert.equal(cmdArtexOff.artex.enabled, false);
    assert.equal(cmdArtexOff.workflow.flags.artex, false);

    // 5. Bidirectional delta sync merges device notes and restores --artex on
    const syncDelta = await (await fetch(base + '/api/remote/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authRes.token}` },
      body: JSON.stringify({
        deviceId: 'tg_mobile_device_01',
        notes: { 'session-mob001': { text: 'Reviewed from Telegram Mini App', updatedAt: 500 } },
        flags: { artex: true, defsec: true },
      }),
    })).json();
    assert.equal(syncDelta.ok, true);
    assert.equal(syncDelta.state.artex.enabled, true);
    assert.equal(syncDelta.state.workflow.flags.defsec, true);
    assert.equal(syncDelta.state.notes['session-mob001'].text, 'Reviewed from Telegram Mini App');

    // 6. Webhook rejects wrong secret header and handles Bot commands for allowlisted user only
    const badWh = await fetch(base + '/api/telegram/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'wrong' },
      body: JSON.stringify({ update_id: 1 }),
    });
    assert.equal(badWh.status, 401);

    const sentReplies = [];
    const startReply = await handleTelegramBotUpdate(
      {
        update_id: 10,
        message: { chat: { id: 777001 }, from: { id: 777001, first_name: 'Operator' }, text: '/start' },
      },
      { home, sendReply: async (msg) => sentReplies.push(msg) },
    );
    assert.equal(startReply.ok, true);
    assert.equal(sentReplies[0].reply_markup.inline_keyboard[0][0].web_app.url, 'https://arc-mobile.example.test');

    const deniedReply = await handleTelegramBotUpdate(
      {
        update_id: 11,
        message: { chat: { id: 888999 }, from: { id: 888999, first_name: 'Stranger' }, text: '/status' },
      },
      { home, sendReply: async (msg) => sentReplies.push(msg) },
    );
    assert.equal(deniedReply.authorized, false);
    assert.match(sentReplies.at(-1).text, /Access denied|Pair your Telegram user ID/i);
    assert.equal(sentReplies.at(-1).text.includes('session-mob001'), false);

    const promptReply = await handleTelegramBotUpdate(
      {
        update_id: 12,
        message: {
          chat: { id: 777001 },
          from: { id: 777001, first_name: 'Operator' },
          text: '/prompt /goal /boost Audit mobile Telegram sync queue',
        },
      },
      { home, sendReply: async (msg) => sentReplies.push(msg) },
    );
    assert.equal(promptReply.ok, true);
    assert.match(sentReplies.at(-1).text, /G-\d{8}-[0-9a-f]{8}/);
  } finally {
    server.close();
    await once(server, 'close');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('wizard hardens reverse-proxy tunnel auth, loopback CSRF, Telegram Web framing, empty /goal dispatch, concurrent CAS sync, and session transcripts', async () => {
  const home = tempHome('tg-hardening');
  const botToken = ['987654321', 'AAF_unitTestTelegramHardening00002'].join(':');
  const server = createServer({
    home,
    port: 0,
    lanIp: '127.0.0.1',
    publicUrl: 'https://arc-mobile.example.test',
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Telegram Web iframe compatibility: CSP allows web.telegram.org frame-ancestors without X-Frame-Options: SAMEORIGIN
    const rootRes = await fetch(base + '/');
    assert.equal(rootRes.headers.get('x-frame-options'), null, 'must not send X-Frame-Options: SAMEORIGIN blocking Telegram Web');
    assert.match(rootRes.headers.get('content-security-policy'), /frame-ancestors 'self' https:\/\/web\.telegram\.org/);
    const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    assert.match(appJs, /tgWebAppData/, 'app.js must parse #tgWebAppData on iOS/Desktop/Web where UA lacks Telegram');

    // 2. Loopback cross-origin CSRF protection blocks foreign Origin and text/plain simple-CORS POSTs
    const csrfOrigin = await fetch(base + '/api/telegram/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ allowedUserIds: [999] }),
    });
    assert.equal(csrfOrigin.status, 403, 'foreign Origin on loopback POST must fail closed');

    const csrfSimple = await fetch(base + '/api/telegram/config', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ allowedUserIds: [999] }),
    });
    assert.equal(csrfSimple.status, 415, 'text/plain simple-CORS POST without bearer token must fail closed');

    // Configure host legitimately from local loopback
    const cfgOk = await fetch(base + '/api/telegram/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botToken, allowedUserIds: [555111], publicUrl: 'https://arc-mobile.example.test' }),
    });
    assert.equal(cfgOk.status, 200);

    // 3. Reverse-proxy / HTTPS tunnel headers (Cloudflare Tunnel / Tailscale / nginx -> 127.0.0.1) MUST NOT bypass auth
    for (const proxyHeaders of [
      { 'X-Forwarded-For': '203.0.113.42' },
      { 'CF-Connecting-IP': '198.51.100.7' },
      { Forwarded: 'for=203.0.113.42;proto=https' },
      { 'X-Real-IP': '198.51.100.9' },
    ]) {
      const unauthRemote = await fetch(base + '/api/remote/state', { headers: proxyHeaders });
      assert.equal(unauthRemote.status, 401, `proxied request ${JSON.stringify(proxyHeaders)} must require auth`);

      const proxiedCfg = await fetch(base + '/api/telegram/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...proxyHeaders },
        body: JSON.stringify({ allowedUserIds: [666666] }),
      });
      assert.equal(proxiedCfg.status, 403, 'proxied external request must never mutate host Telegram config');

      const proxiedPair = await fetch(base + '/api/pair/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...proxyHeaders },
        body: '{}',
      });
      assert.equal(proxiedPair.status, 403, 'proxied external request must never mint local pairing QR');
    }

    // Authenticate via signed Telegram WebAppData through the reverse proxy
    const initData = buildTelegramWebAppInitData(
      { auth_date: Math.floor(Date.now() / 1000), user: { id: 555111, first_name: 'Operator' } },
      botToken,
    );
    const tgAuth = await (await fetch(base + '/api/telegram/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.42' },
      body: JSON.stringify({ initData }),
    })).json();
    assert.equal(tgAuth.ok, true);
    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.42',
      Authorization: `Bearer ${tgAuth.token}`,
    };

    // Even with a valid mobile bearer token, host-only /api/telegram/config stays blocked over tunnel
    const mobileCfgAttempt = await fetch(base + '/api/telegram/config', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ allowedUserIds: [999999] }),
    });
    assert.equal(mobileCfgAttempt.status, 403);

    // 4. Empty `/goal` or `/goal /boost` in prompt_dispatch MUST NOT overwrite locked goal with literal "/goal"
    await fetch(base + '/api/remote/command', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'goal_set', objective: 'Preserve real workspace objective' }),
    });
    const bareGoalDispatch = await (await fetch(base + '/api/remote/command', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ action: 'prompt_dispatch', prompt: '/goal' }),
    })).json();
    assert.equal(bareGoalDispatch.ok, true);
    assert.equal(bareGoalDispatch.goal.objective, 'Preserve real workspace objective');

    // 5. Concurrent POST /api/remote/sync + command bursts serialize cleanly without lost notes, plus 409 CAS on stale ifMatchRevision
    const burst = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        fetch(base + '/api/remote/sync', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            deviceId: `tg_mobile_dev_${String(idx).padStart(2, '0')}00`,
            notes: { [`sess-${idx}`]: { text: `note-${idx}`, updatedAt: 1000 + idx } },
          }),
        }).then((r) => r.json()),
      ),
    );
    assert.ok(burst.every((r) => r.ok === true));

    const afterBurst = await (await fetch(base + '/api/remote/state', { headers: authHeaders })).json();
    for (let idx = 0; idx < 6; idx++) {
      assert.equal(afterBurst.notes[`sess-${idx}`]?.text, `note-${idx}`, `lost concurrent note sess-${idx}`);
    }

    const conflictRes = await fetch(base + '/api/remote/sync', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        deviceId: 'tg_mobile_dev_cas01',
        ifMatchRevision: '0000deadbeef0000',
        flags: { defsec: true },
      }),
    });
    assert.equal(conflictRes.status, 409, 'stale ifMatchRevision must return 409 Conflict with latest state');
    const conflictBody = await conflictRes.json();
    assert.equal(conflictBody.code, 'revision_conflict');
    assert.equal(conflictBody.state.revision, afterBurst.revision);

    // 6. Remote session transcript endpoint scrubs R007 secrets & 6+4 PANs and supports session-targeted prompts
    const fakeLeak = ['1122334455', 'AAF_leakedInlineSessionToken1234567'].join(':');
    await fetch(base + '/api/remote/command', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        action: 'prompt_dispatch',
        sessionId: 'mobile_thread_01',
        prompt: `Inspect deployment status token=${fakeLeak}`,
      }),
    });
    const transcript = await (await fetch(base + '/api/remote/session/mobile_thread_01', {
      headers: authHeaders,
    })).json();
    assert.equal(transcript.ok, true);
    assert.equal(transcript.session.id, 'mobile_thread_01');
    assert.ok(Array.isArray(transcript.session.messages) && transcript.session.messages.length >= 2);
    assert.equal(JSON.stringify(transcript).includes('AAF_leakedInline'), false);
  } finally {
    server.close();
    await once(server, 'close');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Telegram Mini App & Bot read multi-frame desktop .jsonl.zstd and .jsonl session transcripts and execute live loopback gateway LLM completions with offline fallback', async () => {
  const home = tempHome('tg-live-llm-zstd');
  const botToken = ['987654321', 'AAF_unitTestLiveGatewayAndZstd00003'].join(':');
  const gwToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
  fs.mkdirSync(path.join(home, 'gateway'), { recursive: true });
  fs.writeFileSync(path.join(home, 'gateway', 'gateway.token'), `${gwToken}\n`, 'utf8');

  // 1. Multi-frame Zstandard Cordis v4 archive (concatenated zstdCompressSync frames matching real desktop sessions)
  const zstdDir = path.join(home, 'sessions', '--C-Users-operator-Alpha--', 'session-zstd-multi');
  fs.mkdirSync(zstdDir, { recursive: true });
  const leakedUserKey = 'sk-' + 'proj-1111222233334444555566667777';
  const leakedBearer = 'Bearer ' + 'desktopAssistantSecretToken987654321';
  const frames = [
    { type: 'session', version: 4, id: 'session-zstd-multi', createdAt: 1766400000000, cwd: '/workspace/alpha-proj' },
    { type: 'session/title', seq: 1, time: 1766400001000, data: { title: 'Alpha Multi-Frame Audit' } },
    { type: 'model/selection', seq: 2, time: 1766400002000, data: { provider: 'meta', model: 'muse-wonder-full-1.0' } },
    {
      type: 'user/message',
      seq: 3,
      time: 1766400003000,
      data: {
        role: 'user',
        content: [{ type: 'text', text: `Inspect host key=${leakedUserKey} and card 4111 1111 1111 1111` }],
      },
    },
    {
      type: 'assistant/message',
      seq: 4,
      time: 1766400004000,
      data: {
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'internal reasoning trace' },
            { type: 'text', text: `Desktop check finished (${leakedBearer}).` },
          ],
        },
      },
    },
  ].map((row) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n', 'utf8')));
  fs.writeFileSync(path.join(zstdDir, 'session.v4.jsonl.zstd'), Buffer.concat(frames));

  // 2. Plain uncompressed .jsonl desktop session
  const plainDir = path.join(home, 'sessions', 'beta-proj', 'session-plain-jsonl');
  fs.mkdirSync(plainDir, { recursive: true });
  const plainRows = [
    JSON.stringify({ type: 'session', version: 4, id: 'session-plain-jsonl', createdAt: 1766400010000, cwd: '/workspace/beta-proj' }),
    JSON.stringify({ type: 'user/message', seq: 1, time: 1766400011000, data: { role: 'user', content: 'Run quick smoke check' } }),
    JSON.stringify({ type: 'assistant/message', seq: 2, time: 1766400012000, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Smoke check green on 12 checks.' }] } } }),
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(plainDir, 'session.v4.jsonl'), plainRows, 'utf8');

  // 3. Ephemeral authenticated loopback mock gateway serving POST /v1/chat/completions
  const gatewayCalls = [];
  const leakedUpstreamPat = 'ghp_' + '1234567890abcdefghijklmnopQRSTUV';
  const mockGateway = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const authHdr = String(req.headers.authorization || '');
      const tokHdr = String(req.headers['x-arc-gateway-token'] || '');
      if (authHdr !== `Bearer ${gwToken}` && tokHdr !== gwToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized gateway call' }));
        return;
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      gatewayCalls.push({ url: req.url, headers: req.headers, body: parsed });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-arc-live-01',
        object: 'chat.completion',
        model: parsed.model || 'muse-wonder-full-1.0',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: `Live gateway verified workspace under ARTEX V0.6.5 OffSec platform. Sample leak ${leakedUpstreamPat} and PAN 4111111111111111 scrubbed.`,
            },
            finish_reason: 'stop',
          },
        ],
      }));
    });
  });
  mockGateway.listen(0, '127.0.0.1');
  await once(mockGateway, 'listening');
  const gwPort = mockGateway.address().port;
  const gatewayUrl = `http://127.0.0.1:${gwPort}/v1/chat/completions`;

  const server = createServer({
    home,
    port: 0,
    lanIp: '127.0.0.1',
    publicUrl: 'https://arc-mobile.example.test',
    gatewayUrl,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    await fetch(base + '/api/telegram/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botToken, allowedUserIds: [424200], publicUrl: 'https://arc-mobile.example.test' }),
    });

    const initData = buildTelegramWebAppInitData(
      { auth_date: Math.floor(Date.now() / 1000), user: { id: 424200, first_name: 'Operator' } },
      botToken,
    );
    const tgAuth = await (await fetch(base + '/api/telegram/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData }),
    })).json();
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tgAuth.token}`,
    };

    // A. /api/remote/state lists both .jsonl.zstd and .jsonl desktop sessions
    const stateSnap = await (await fetch(base + '/api/remote/state', { headers: authHeaders })).json();
    assert.equal(stateSnap.ok, true);
    const listedIds = stateSnap.sessions.items.map((s) => s.id);
    assert.ok(listedIds.includes('session-zstd-multi'), 'must list .jsonl.zstd session');
    assert.ok(listedIds.includes('session-plain-jsonl'), 'must list .jsonl session');

    // B. /api/remote/session/:id reads multi-frame .jsonl.zstd AND plain .jsonl with R007 + 6+4 PAN scrubbing
    const zstdTr = await (await fetch(base + '/api/remote/session/session-zstd-multi', { headers: authHeaders })).json();
    assert.equal(zstdTr.ok, true);
    assert.equal(zstdTr.session.id, 'session-zstd-multi');
    assert.equal(zstdTr.session.model, 'muse-wonder-full-1.0');
    assert.equal(zstdTr.session.messages.length, 2);
    assert.equal(zstdTr.session.messages[0].role, 'user');
    assert.ok(zstdTr.session.messages[0].text.includes('411111******1111'), '6+4 Luhn PAN masking applied');
    assert.equal(JSON.stringify(zstdTr).includes(leakedUserKey), false, 'R007 sk- key scrubbed');
    assert.equal(JSON.stringify(zstdTr).includes('desktopAssistantSecretToken'), false, 'R007 Bearer token scrubbed');

    const plainTr = await (await fetch(base + '/api/remote/session/session-plain-jsonl', { headers: authHeaders })).json();
    assert.equal(plainTr.ok, true);
    assert.equal(plainTr.session.messages.length, 2);
    assert.match(plainTr.session.messages[1].text, /Smoke check green/);

    // Invalid traversal session IDs fail closed with 400
    const badSid = await fetch(base + '/api/remote/session/..', { headers: authHeaders });
    assert.ok(badSid.status === 400 || badSid.status === 404);

    // Telegram Bot /sessions and /session <id> read the desktop .jsonl.zstd session directly
    const botReplies = [];
    await handleTelegramBotUpdate(
      { update_id: 201, message: { chat: { id: 424200 }, from: { id: 424200 }, text: '/sessions' } },
      { home, gatewayUrl, sendReply: async (m) => botReplies.push(m) },
    );
    assert.match(botReplies.at(-1).text, /session-zstd-multi/);

    await handleTelegramBotUpdate(
      { update_id: 202, message: { chat: { id: 424200 }, from: { id: 424200 }, text: '/session session-zstd-multi' } },
      { home, gatewayUrl, sendReply: async (m) => botReplies.push(m) },
    );
    assert.match(botReplies.at(-1).text, /Desktop check finished/);
    assert.equal(botReplies.at(-1).text.includes('desktopAssistantSecretToken'), false);

    // C. Live authenticated gateway LLM execution via POST /api/remote/command (prompt_dispatch)
    const outboundLeak = 'sk-' + 'proj-999988887777666655554444';
    const liveDispatch = await (await fetch(base + '/api/remote/command', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        action: 'prompt_dispatch',
        sessionId: 'session-zstd-multi',
        prompt: `/goal /boost Summarize security posture token=${outboundLeak}`,
      }),
    })).json();
    assert.equal(liveDispatch.ok, true);
    assert.equal(liveDispatch.llmExecuted, true);
    assert.equal(gatewayCalls.length, 1);
    assert.equal(gatewayCalls[0].url, '/v1/chat/completions');
    assert.equal(gatewayCalls[0].headers.authorization, `Bearer ${gwToken}`);
    assert.equal(gatewayCalls[0].headers['x-arc-gateway-token'], gwToken);
    assert.equal(JSON.stringify(gatewayCalls[0].body).includes(outboundLeak), false, 'outbound prompt scrubbed before gateway dispatch');
    assert.ok(gatewayCalls[0].body.messages.length >= 4, 'system + prior zstd history + current user message sent');
    assert.match(liveDispatch.response, /G-\d{8}-[0-9a-f]{8}/, 'locked goal ID preserved in response');
    assert.match(liveDispatch.response, /Live gateway verified workspace/);
    assert.equal(liveDispatch.response.includes(leakedUpstreamPat), false, 'inbound LLM ghp_ token scrubbed');
    assert.ok(liveDispatch.response.includes('411111******1111'), 'inbound LLM PAN masked 6+4');

    // Merged transcript now contains the 2 desktop .jsonl.zstd turns + 2 live mobile turns
    const mergedTr = await (await fetch(base + '/api/remote/session/session-zstd-multi', { headers: authHeaders })).json();
    assert.equal(mergedTr.ok, true);
    assert.equal(mergedTr.session.messages.length, 4);

    // Telegram Bot /prompt also executes live against the loopback gateway
    await handleTelegramBotUpdate(
      { update_id: 203, message: { chat: { id: 424200 }, from: { id: 424200 }, text: '/prompt Verify live bot completion' } },
      { home, gatewayUrl, sendReply: async (m) => botReplies.push(m) },
    );
    assert.equal(gatewayCalls.length, 2);
    assert.match(botReplies.at(-1).text, /Live gateway verified workspace/);

    // D. Clean offline fallback when loopback gateway is stopped (ECONNREFUSED) or times out
    mockGateway.close();
    await once(mockGateway, 'close');

    const offlineDispatch = await (await fetch(base + '/api/remote/command', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        action: 'prompt_dispatch',
        sessionId: 'mobile_offline_fallback',
        prompt: '/boost Verify offline resilience fallback',
      }),
    })).json();
    assert.equal(offlineDispatch.ok, true);
    assert.equal(offlineDispatch.llmExecuted, false);
    assert.match(offlineDispatch.response, /Boost max-effort cross-family routing/);
    assert.match(offlineDispatch.response, /ARTEX V0\.6\.5 OffSec platform on \(--artex\)/);
  } finally {
    try { mockGateway.close(); } catch { /* already closed */ }
    server.close();
    await once(server, 'close');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('prompt_dispatch supports injectable gatewayFetch, .gateway-token + gateway.json route-prefix fallback, timeout recovery, and blocks non-loopback SSRF', async () => {
  const home = tempHome('tg-gw-edge');
  const dotToken = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f';
  fs.writeFileSync(path.join(home, '.gateway-token'), `${dotToken}\n`, 'utf8');
  fs.writeFileSync(
    path.join(home, 'gateway.json'),
    JSON.stringify({
      port: 7424,
      routes: [{ prefix: '/redroom/v1', target: 'http://127.0.0.1:7425/v1', auth: 'none', anthropic: false }],
    }),
    'utf8',
  );

  try {
    const { executeRemoteArcCommand } = await import('../telegram.mjs');

    // 1. Primary /v1/chat/completions returns 404 -> falls back to gateway.json /redroom/v1/chat/completions using .gateway-token
    const seenUrls = [];
    const seenAuth = [];
    const routeFallback = await executeRemoteArcCommand(
      home,
      { action: 'prompt_dispatch', sessionId: 'edge_route_01', prompt: 'Check route fallback' },
      {
        gatewayFetch: async (url, init) => {
          seenUrls.push(url);
          seenAuth.push(init.headers['X-Arc-Gateway-Token']);
          if (url.endsWith('/v1/chat/completions') && !url.includes('/redroom/')) {
            return new Response(JSON.stringify({ error: 'no route' }), { status: 404 });
          }
          return new Response(
            JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Answered via /redroom/v1 route.' } }] }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(routeFallback.ok, true);
    assert.equal(routeFallback.llmExecuted, true);
    assert.deepEqual(seenUrls, [
      'http://127.0.0.1:7424/v1/chat/completions',
      'http://127.0.0.1:7424/redroom/v1/chat/completions',
    ]);
    assert.equal(seenAuth[0], dotToken);
    assert.equal(routeFallback.response, 'Answered via /redroom/v1 route.');

    // 2. Non-loopback gatewayUrl is refused fail-closed (zero requests sent, token never leaked externally)
    let externalCalled = false;
    const ssrfBlocked = await executeRemoteArcCommand(
      home,
      { action: 'prompt_dispatch', sessionId: 'edge_ssrf_01', prompt: 'Attempt external gateway' },
      {
        gatewayUrl: 'https://evil.example/v1/chat/completions',
        gatewayFetch: async () => {
          externalCalled = true;
          return new Response('{}', { status: 200 });
        },
      },
    );
    assert.equal(externalCalled, false, 'non-loopback gatewayUrl must never invoke fetch or send gateway token');
    assert.equal(ssrfBlocked.ok, true);
    assert.equal(ssrfBlocked.llmExecuted, false);

    // 3. Bounded timeout / AbortError falls back cleanly to queued routing summary
    const timedOut = await executeRemoteArcCommand(
      home,
      { action: 'prompt_dispatch', sessionId: 'edge_timeout_01', prompt: 'Simulate slow upstream' },
      {
        gatewayTimeoutMs: 250,
        gatewayFetch: async (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })));
          }),
      },
    );
    assert.equal(timedOut.ok, true);
    assert.equal(timedOut.llmExecuted, false);
    assert.equal(timedOut.gatewayStatus, 'TimeoutError');
    assert.match(timedOut.response, /Routed to muse-wonder-full-1\.0/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('wizard & telegram handle Zstd skippable/truncated frames, domain flag switching, /gpt /boost SSE & 502 failover, >4096-char Bot chunking, and /api/sync R007 scrubbing', async () => {
  const home = tempHome('tg-round2-edge');
  const botToken = ['987654321', 'AAF_unitTestRound2EdgeHardening0004'].join(':');
  const gwToken = 'c0ffee0123456789c0ffee0123456789c0ffee0123456789c0ffee0123456789';
  fs.writeFileSync(path.join(home, '.gateway-token'), `${gwToken}\n`, 'utf8');
  fs.writeFileSync(
    path.join(home, 'gateway.json'),
    JSON.stringify({
      port: 7424,
      routes: [
        { prefix: '/v1', target: 'http://127.0.0.1:7425/v1', anthropic: false },
        { prefix: '/astra/v1', target: 'http://127.0.0.1:7426/v1', anthropic: false },
      ],
    }),
    'utf8',
  );

  // 1. Zstandard skippable metadata frame (0x184D2A50) + standard frames + truncated trailing frame
  const { decompressSessionArchiveBuffer, executeRemoteArcCommand, splitTelegramMessageChunks } = await import('../telegram.mjs');
  const skipFrame = Buffer.alloc(12);
  skipFrame.writeUInt32LE(0x184d2a50, 0);
  skipFrame.writeUInt32LE(4, 4);
  skipFrame.write('META', 8, 'ascii');
  const headFrame = zlib.zstdCompressSync(
    Buffer.from(JSON.stringify({ type: 'session', version: 4, id: 'zstd-skip-trunc-01', cwd: '/repo/gamma-lab' }) + '\n', 'utf8'),
  );
  const msgFrame = zlib.zstdCompressSync(
    Buffer.from(JSON.stringify({ type: 'user/message', time: 1766400100000, data: { content: 'Recover partial zstd transcript' } }) + '\n', 'utf8'),
  );
  const truncatedTail = msgFrame.subarray(0, 7);
  const skipTruncBuf = Buffer.concat([skipFrame, headFrame, msgFrame, truncatedTail]);

  const headText = decompressSessionArchiveBuffer(skipTruncBuf, { firstFrameOnly: true });
  assert.match(headText, /"id":"zstd-skip-trunc-01"/, 'firstFrameOnly must skip 0-byte Zstd skippable metadata frames');
  const fullText = decompressSessionArchiveBuffer(skipTruncBuf);
  assert.equal(fullText.trim().split(/\r?\n/).length, 2, 'truncated trailing Zstd frame recovers prior valid frames cleanly');

  const sessDir = path.join(home, 'sessions', 'gamma-lab', 'zstd-skip-trunc-01');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'session.v4.jsonl.zstd'), skipTruncBuf);

  const server = createServer({ home, port: 0, lanIp: '127.0.0.1' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Verify scanArchiveSessions reads project name from headFrame past the skippable Zstd frame
    const sessionsSnap = await (await fetch(base + '/api/sessions')).json();
    const gammaHit = sessionsSnap.items.find((s) => s.id === 'zstd-skip-trunc-01');
    assert.ok(gammaHit, 'session with leading skippable Zstd frame listed');
    assert.equal(gammaHit.project, 'gamma-lab');

    // 2. POST /api/sync scrubs R007 secrets and 6+4 Luhn PANs before persisting to wizard-sync.json
    const rawTok = ['1234567890', 'AAF_syncEndpointSecretMustRedact01'].join(':');
    const syncRes = await (await fetch(base + '/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'sync_scrub_dev_01',
        notes: { 'zstd-skip-trunc-01': { text: `tok=${rawTok} card=4111 1111 1111 1111`, updatedAt: 900 } },
      }),
    })).json();
    assert.equal(syncRes.ok, true);
    assert.equal(JSON.stringify(syncRes).includes('AAF_syncEndpointSecretMustRedact01'), false);
    assert.ok(syncRes.notes['zstd-skip-trunc-01'].text.includes('411111******1111'));
    const syncOnDisk = fs.readFileSync(path.join(home, 'wizard-sync.json'), 'utf8');
    assert.equal(syncOnDisk.includes('AAF_syncEndpointSecretMustRedact01'), false, 'secret must never reach wizard-sync.json');

    // 3. Domain flag switching (--defsec -> --science), --no-<flag>, --clear, and boost state sync
    await executeRemoteArcCommand(
      home,
      { action: 'prompt_dispatch', prompt: '/boost --defsec Audit headers' },
      { gatewayFetch: async () => new Response('{}', { status: 503 }) },
    );
    const switched = await executeRemoteArcCommand(
      home,
      { action: 'prompt_dispatch', prompt: '--science Analyze PDB contacts' },
      { gatewayFetch: async () => new Response('{}', { status: 503 }) },
    );
    assert.equal(switched.ok, true);
    const wfAfterSwitch = await (await fetch(base + '/api/remote/state')).json();
    assert.equal(wfAfterSwitch.workflow.flags.defsec, false, 'prior --defsec cleared when switching to --science');
    assert.equal(wfAfterSwitch.workflow.flags.science, true);

    await assert.rejects(
      () => executeRemoteArcCommand(home, { action: 'prompt_dispatch', prompt: '--defsec --offsec same turn conflict' }),
      /contradict/,
    );
    await assert.rejects(
      () => executeRemoteArcCommand(home, { action: 'prompt_dispatch', prompt: '/boost --no-preqa invalid combo' }),
      /pre-QA/,
    );

    await executeRemoteArcCommand(
      home,
      { action: 'prompt_dispatch', prompt: '--clear Reset mobile flags' },
      { gatewayFetch: async () => new Response('{}', { status: 503 }) },
    );
    const wfCleared = await (await fetch(base + '/api/remote/state')).json();
    assert.equal(wfCleared.workflow.flags.science, false);
    assert.equal(wfCleared.boost.active, false, '--clear must also clear stale boost.json active flag');

    // 4. /gpt /boost primary builder ordering, 502 Bad Gateway route failover (deduplicated /v1), and /v1/responses string-delta SSE
    const attempts = [];
    const ssePayload = [
      'event: response.output_text.delta',
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Verified ' })}`,
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'via /astra/v1 SSE.' })}`,
      'data: [DONE]',
      '',
    ].join('\n');
    const sseFailover = await executeRemoteArcCommand(
      home,
      { action: 'prompt_dispatch', sessionId: 'gpt_boost_sse_01', prompt: '/gpt /boost Prove invariant parity' },
      {
        gatewayFetch: async (url, init) => {
          const parsedBody = JSON.parse(init.body);
          attempts.push([url, parsedBody.model]);
          if (!url.includes('/astra/v1/')) {
            return new Response(JSON.stringify({ error: 'upstream 502' }), { status: 502 });
          }
          return new Response(ssePayload, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        },
      },
    );
    assert.equal(sseFailover.ok, true);
    assert.equal(sseFailover.llmExecuted, true);
    assert.deepEqual(sseFailover.targetModels, ['gpt-6.3-astra', 'muse-wonder-full-1.0']);
    assert.deepEqual(attempts, [
      ['http://127.0.0.1:7424/v1/chat/completions', 'gpt-6.3-astra'],
      ['http://127.0.0.1:7424/astra/v1/chat/completions', 'gpt-6.3-astra'],
    ]);
    assert.equal(sseFailover.response, 'Verified via /astra/v1 SSE.');

    // 5. Telegram Bot >4096-char completion chunking and clean chat error reply on contradictory Bot flags
    await fetch(base + '/api/telegram/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botToken, allowedUserIds: [909090] }),
    });
    const longAnswer = Array.from({ length: 120 }, (_, i) => `Line ${i + 1}: ${'verified-measurement '.repeat(3)}`).join('\n');
    assert.ok(longAnswer.length > 6500);
    const chunks = splitTelegramMessageChunks(longAnswer, 4000);
    assert.ok(chunks.length >= 2 && chunks.every((c) => c.length <= 4000));

    const botDeliveries = [];
    await handleTelegramBotUpdate(
      { update_id: 301, message: { chat: { id: 909090 }, from: { id: 909090 }, text: '/prompt Emit full report' } },
      {
        home,
        gatewayFetch: async () =>
          new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: longAnswer } }] }), { status: 200 }),
        sendReply: async (p) => botDeliveries.push(p),
      },
    );
    assert.equal(botDeliveries.length, chunks.length, 'oversized Bot response split into <=4000-char Telegram messages');
    assert.ok(botDeliveries.every((d) => d.text.length <= 4000));

    const conflictDeliveries = [];
    const conflictOut = await handleTelegramBotUpdate(
      { update_id: 302, message: { chat: { id: 909090 }, from: { id: 909090 }, text: '/prompt --defsec --offsec invalid' } },
      { home, sendReply: async (p) => conflictDeliveries.push(p) },
    );
    assert.equal(conflictOut.ok, true);
    assert.equal(conflictDeliveries.length, 1);
    assert.match(conflictDeliveries[0].text, /Command rejected:.*contradict/);
  } finally {
    server.close();
    await once(server, 'close');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Roam Relay controller and HTTP routes enforce GET-safe invites, channel binding, offline revocation, and private forwards', async () => {
  const relay = createRoamRelayController({ publicBase: 'https://relay.example.org' });
  const inv = relay.createInvite({ workspaceId: 'ws-alpha', role: 'participant', maxUses: 1 });
  const tok = inv.path.replace('/_arc-roam/invite/', '');
  assert.equal(inv.url, `https://relay.example.org${inv.path}`);
  assert.equal(relay.previewInvite(tok).ok, true);
  assert.equal(relay.previewInvite(tok).remainingUses, 1);

  const redeemed = relay.redeemInvite(tok, { principalKind: 'user', principalId: 'usr_1' });
  assert.equal(redeemed.ok, true);
  assert.equal(relay.previewInvite(tok).ok, false);
  assert.equal(relay.verifyChannelRequest({ token: redeemed.token, channelPrincipalKind: 'user', channelPrincipalId: 'usr_1' }), true);
  assert.equal(relay.verifyChannelRequest({ token: redeemed.token, channelPrincipalKind: 'user', channelPrincipalId: 'usr_1', workspaceId: 'ws-alpha' }), true);
  assert.equal(relay.verifyChannelRequest({ token: redeemed.token, channelPrincipalKind: 'user', channelPrincipalId: 'usr_1', workspaceId: 'ws-other' }), false);
  assert.equal(relay.verifyChannelRequest({ token: redeemed.token, channelPrincipalKind: 'user', channelPrincipalId: 'usr_2' }), false);
  assert.throws(() => relay.issueChannelToken({ principalKind: 'service', principalId: 'svc_1' }), /invalid_principal_kind/);
  const inv2 = relay.createInvite({ workspaceId: 'ws-alpha', role: 'participant', maxUses: 2 });
  const tok2 = inv2.path.replace('/_arc-roam/invite/', '');
  assert.equal(relay.revokeInvite(inv2.id), true);
  assert.equal(relay.previewInvite(tok2).ok, false);

  const snap = relay.revokePrincipal({ principalKind: 'user', principalId: 'usr_1' });
  assert.equal(relay.verifyChannelRequest({ token: redeemed.token, channelPrincipalKind: 'user', channelPrincipalId: 'usr_1' }), false);
  assert.equal(snap.users.length, 0);
  assert.equal(snap.needsRetry, true);
  assert.equal(relay.acknowledgeSnapshot(snap.revision).needsRetry, false);

  assert.equal(relay.registerPortForward({ port: 7424 }).code, 'reserved_control_port');
  assert.equal(relay.registerPortForward({ port: 7423 }).code, 'reserved_control_port');
  assert.equal(relay.registerPortForward({ port: 7430 }).code, 'reserved_control_port');
  assert.equal(relay.registerPortForward({ port: 5173, label: 'preview' }).forward.visibility, 'private');

  const home = tempHome('roam-http');
  const server = createServer({ home, port: 0, lanIp: '127.0.0.1' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const createRes = await (await fetch(base + '/api/roam/invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-http', role: 'participant', maxUses: 1 }),
    })).json();
    assert.equal(createRes.ok, true);
    const preview1 = await (await fetch(base + createRes.invite.path)).json();
    const preview2 = await (await fetch(base + createRes.invite.path)).json();
    assert.equal(preview1.ok, true);
    assert.equal(preview2.remainingUses, 1);

    const badFwd = await fetch(base + '/api/roam/forwards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port: 7424 }),
    });
    assert.equal(badFwd.status, 400);

    const okFwd = await (await fetch(base + '/api/roam/forwards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ port: 8080, label: 'app' }),
    })).json();
    assert.equal(okFwd.forward.visibility, 'private');
  } finally {
    server.close();
    await once(server, 'close');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('decompressSessionArchiveBuffer defaults to 256 MiB and throws ARCHIVE_LIMIT_EXCEEDED instead of silently truncating', async () => {
  const {
    ARCHIVE_LIMIT_EXCEEDED,
    DEFAULT_MAX_ARCHIVE_OUTPUT_BYTES,
    decompressSessionArchiveBuffer,
  } = await import('../telegram.mjs');
  assert.equal(DEFAULT_MAX_ARCHIVE_OUTPUT_BYTES, 256 * 1024 * 1024);

  const frames = [1, 2, 3].map((i) =>
    zlib.zstdCompressSync(Buffer.from(JSON.stringify({ seq: i, pad: String(i).repeat(1200) }) + '\n', 'utf8')),
  );
  const multi = Buffer.concat(frames);

  // Full decode succeeds with all 3 frames intact
  const full = decompressSessionArchiveBuffer(multi);
  const rows = full.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.seq), [1, 2, 3]);

  // Exceeding cap throws explicit ARCHIVE_LIMIT_EXCEEDED instead of silent truncation
  assert.throws(
    () => decompressSessionArchiveBuffer(multi, { maxOutputBytes: 2000 }),
    (err) => err && err.code === ARCHIVE_LIMIT_EXCEEDED && err.status === 413 && /ARCHIVE_LIMIT_EXCEEDED/.test(err.message),
  );

  // Non-zstd uncompressed buffer exceeding cap also throws ARCHIVE_LIMIT_EXCEEDED
  assert.throws(
    () => decompressSessionArchiveBuffer(Buffer.alloc(2048, 'x'), { maxOutputBytes: 1024 }),
    (err) => err && err.code === ARCHIVE_LIMIT_EXCEEDED,
  );
});
