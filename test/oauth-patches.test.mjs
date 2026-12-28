// Test suite for compliant Arc Harness OAuth provider patches (Google AI Ultra / Vertex + OpenAI SIWC + OpenRouter).
// Run: node --test test/oauth-patches.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openAsar } from '../lib/asar.mjs';
import { applyOAuthPatches, MUSE_CONTENT_POLICY } from '../lib/oauth-patches.mjs';
import { applyA2APIPatches } from '../lib/a2api-patches.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pristinePath = path.join(root, 'pristine', 'app.asar');
const HAS_PRISTINE = fs.existsSync(pristinePath);
const NEED_PRISTINE = { skip: !HAS_PRISTINE && 'pristine/app.asar is local-only' };
const pristine = HAS_PRISTINE ? openAsar(pristinePath) : null;

function applyToTempDir() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-oauth-test-'));
  const files = new Map();
  const text = (p) => {
    if (files.has(p)) return files.get(p);
    const f = pristine.byPath.get(p);
    assert.ok(f, `missing pristine file: ${p}`);
    return pristine.read(f).toString('utf8');
  };
  const put = (p, s) => { files.set(p, s); };
  const must = (cond, msg) => { assert.ok(cond, `patch assertion failed: ${msg}`); };
  const report = [];
  applyOAuthPatches({ text, put, must, report });
  return { tmp, files, report };
}

test('applyOAuthPatches patches expected files and passes node --check', NEED_PRISTINE, () => {
  const { tmp, files, report } = applyToTempDir();
  try {
    assert.ok(files.size >= 8, `expected >= 8 patched files, got ${files.size}`);
    assert.ok(report.length >= 4, 'expected summary report entries');
    for (const [rel, code] of files) {
      if (!/\.(m?js|cjs)$/.test(rel)) continue;
      const out = path.join(tmp, rel.replace(/\//g, '_'));
      fs.writeFileSync(out, code, 'utf8');
      const r = spawnSync(process.execPath, ['--check', out], { stdio: ['ignore', 'inherit', 'inherit'] });
      assert.equal(r.status, 0, `${rel} failed syntax check`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pi-ai OAuth flows: compliant Google AI Ultra / Vertex / OpenAI / OpenRouter / Muse Code; no restricted providers or geo/account triggers', NEED_PRISTINE, async () => {
  const { tmp, files } = applyToTempDir();
  try {
    const piPrefix = 'dsh/node_modules/@earendil-works/pi-ai/';
    for (const f of pristine.files) {
      if (f.entry.unpacked || !f.path.startsWith(piPrefix)) continue;
      if (!/\.(m?js|json)$/.test(f.path)) continue;
      const dst = path.join(tmp, f.path.slice(piPrefix.length));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const content = files.has(f.path) ? files.get(f.path) : pristine.read(f);
      fs.writeFileSync(dst, content);
    }
    for (const [p, content] of files) {
      if (!p.startsWith(piPrefix)) continue;
      const dst = path.join(tmp, p.slice(piPrefix.length));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, content);
    }

    const loadMod = await import(new URL(`file:///${path.join(tmp, 'dist/auth/oauth/load.js').replace(/\\/g, '/')}`).href);
    const allMod = await import(new URL(`file:///${path.join(tmp, 'dist/providers/all.js').replace(/\\/g, '/')}`).href);

    // 1. Restricted/deprecated providers must NOT gain synthetic OAuth or qwen-portal
    const providers = new Map(allMod.builtinProviders().map((p) => [p.id, p]));
    assert.equal(providers.get('qwen-portal'), undefined, 'qwen-portal must be removed');
    for (const id of ['qwen-token-plan', 'qwen-token-plan-cn', 'qwen-token-plan-individual', 'minimax', 'minimax-cn']) {
      assert.equal(providers.get(id)?.auth.oauth, undefined, `restricted provider ${id} must not have oauth`);
    }
    for (const id of ['google-ai-ultra', 'google', 'google-vertex', 'openai', 'openrouter', 'meta']) {
      assert.ok(providers.get(id)?.auth.oauth, `compliant provider ${id} must have oauth`);
    }
    const metaModels = allMod.getBuiltinModels('meta').map((m) => m.id);
    for (const id of ['muse-wonder-1.0', 'muse-wonder-full-1.0', 'muse-spark-1.3', 'muse-ember-1.1', 'muse-ember-1.0']) {
      assert.ok(metaModels.includes(id), `meta catalog must include ${id}`);
    }
    assert.equal(providers.get('meta')?.name, 'Muse Code (Meta)');
    const ultraModels = allMod.getBuiltinModels('google-ai-ultra');
    assert.deepEqual(
      ultraModels.map((m) => m.id),
      ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.5-flash-lite'],
      'google-ai-ultra exposes the 4 official fixed models',
    );
    for (const m of ultraModels) {
      assert.equal(m.api, 'google-interactions');
      assert.equal(m.contextWindow, 1048576);
      assert.equal(m.maxTokens, 65536);
      assert.equal(m.cost.input, 0);
      assert.deepEqual(m.input, ['text', 'image']);
    }
    const ultraOauthSrc = fs.readFileSync(path.join(tmp, 'dist/auth/oauth/google-ai-ultra.js'), 'utf8');
    assert.ok(!ultraOauthSrc.includes('1023131902207-qip7ip8p3hl0hi4cptjkv2dkigkt03om'), 'must never hardcode Pi client ID');
    assert.ok(!/GOCSPX-[A-Za-z0-9_-]{10,}/.test(ultraOauthSrc), 'must never hardcode a Google OAuth client secret');
    assert.equal(typeof loadMod.loadQwenOAuth, 'undefined', 'loadQwenOAuth removed');
    assert.equal(typeof loadMod.loadMiniMaxOAuth, 'undefined', 'loadMiniMaxOAuth removed');

    // 2. Google OAuth scopes & Antigravity/geo/account-derived isolation
    const loadSrc = fs.readFileSync(path.join(tmp, 'dist/auth/oauth/load.js'), 'utf8');
    assert.ok(!loadSrc.includes('userinfo.email'), 'must not request userinfo.email scope');
    assert.ok(!loadSrc.includes('userinfo.profile'), 'must not request userinfo.profile scope');
    assert.ok(!loadSrc.includes('cloudcode-pa'), 'must not touch Antigravity/Cloud Code endpoints');
    assert.ok(!loadSrc.includes('loadCodeAssist'), 'must not call loadCodeAssist');
    assert.ok(!loadSrc.includes('onboardUser'), 'must not call onboardUser');

    // 3. Test Google OAuth ADC import with explicit 'none' suppressing account-derived quota_project_id,
    //    and Vertex AI pinning global location without locale/geo triggers
    const googleOAuth = await loadMod.loadGoogleOAuth('google');
    const vertexOAuth = await loadMod.loadGoogleOAuth('google-vertex');
    const adcFile = path.join(tmp, 'adc.json');
    fs.writeFileSync(adcFile, JSON.stringify({
      type: 'authorized_user',
      client_id: 'test-client.apps.googleusercontent.com',
      client_secret: 'test-secret',
      refresh_token: '1//test-refresh',
      quota_project_id: 'account-derived-proj',
    }));
    const prevAdcForManual = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    process.env.GOOGLE_APPLICATION_CREDENTIALS = 'none';
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), 'https://oauth2.googleapis.com/token');
      const body = new URLSearchParams(String(init.body));
      assert.equal(body.get('grant_type'), 'refresh_token');
      assert.equal(body.get('refresh_token'), '1//test-refresh');
      return new Response(JSON.stringify({
        access_token: 'ya29.test-token',
        expires_in: 3600,
      }), { status: 200 });
    };
    try {
      let step = 0;
      const gCred = await googleOAuth.login({
        signal: new AbortController().signal,
        notify: () => {},
        prompt: async () => {
          step++;
          if (step === 1) return 'adc';
          if (step === 2) return adcFile;
          return ''; // blank omits account-derived quota_project_id for Gemini API
        },
      });
      assert.equal(gCred.access, 'ya29.test-token');
      assert.equal(gCred.projectId, undefined, 'blank omits account-derived quota_project_id on google');
      const gAuth = await googleOAuth.toAuth(gCred);
      assert.equal(gAuth.headers.Authorization, 'Bearer ya29.test-token');
      assert.equal(gAuth.headers['x-goog-user-project'], undefined);

      // Explicit project with Vertex defaults location to global
      const vAuth = await vertexOAuth.toAuth({ ...gCred, projectId: 'ultra-gcp-proj', mode: 'google-vertex' });
      assert.equal(vAuth.headers.Authorization, 'Bearer ya29.test-token');
      assert.equal(vAuth.headers['x-goog-user-project'], 'ultra-gcp-proj');
      assert.equal(vAuth.env.GOOGLE_CLOUD_PROJECT, 'ultra-gcp-proj');
      assert.equal(vAuth.env.GOOGLE_CLOUD_LOCATION, 'global');
    } finally {
      globalThis.fetch = origFetch;
      if (prevAdcForManual === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      else process.env.GOOGLE_APPLICATION_CREDENTIALS = prevAdcForManual;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dsh-llm-pi-ai blocks restricted OAuth providers via UNSERVED_OAUTH and serves Google/OpenAI/OpenRouter/Muse Code', NEED_PRISTINE, () => {
  const { files } = applyToTempDir();
  const piAiAdapter = files.get('dsh/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js');
  assert.ok(piAiAdapter);
  for (const restricted of ['"anthropic"', '"openai-codex"', '"kimi-coding"', '"github-copilot"', '"xai"', '"radius"']) {
    assert.ok(piAiAdapter.includes(restricted), `UNSERVED_OAUTH blocks ${restricted}`);
  }
  assert.match(piAiAdapter, /const UNSERVED_OAUTH = new Set\(\[[^\]]*\]\);/);
  assert.ok(!/const UNSERVED_OAUTH = new Set\(\[[^\]]*"meta"/.test(piAiAdapter), 'Muse Code (meta) OAuth is not blocked');
  assert.ok(!piAiAdapter.includes('"qwen-portal"'), 'PROVIDER_DATA does not include qwen-portal');
  assert.ok(piAiAdapter.includes('"google-ai-ultra": {'), 'PROVIDER_DATA declares google-ai-ultra with empty env');
  assert.ok(piAiAdapter.includes('.oauth-device-id'), 'persists installation device id for OpenAI OAuth');
  assert.ok(piAiAdapter.includes('readRecord(recordKeyFor(provider))'), 'resolveApiKey checks OAuth record fallback');
  assert.ok(piAiAdapter.includes('_ARC_MUSE_CONTENT_POLICY'), 'Muse literal five-category content policy bundled in-repo');
  assert.ok(MUSE_CONTENT_POLICY.includes('(1) sexual content involving or sexualizing anyone under 18') && MUSE_CONTENT_POLICY.includes('(5) compiling or disclosing a real individual\'s private identifying information'), 'MUSE_CONTENT_POLICY declares literal 5 withheld categories');
  assert.ok(piAiAdapter.includes('_arcIsSessionTitleCall'), 'Muse skips background session-title LLM calls');
  assert.ok(piAiAdapter.includes('options?._arcMuseBase64Retry !== true'), 'Muse sends clean UTF-8 by default');
  assert.ok(piAiAdapter.includes('content.trim().length === 0 ? content'), 'Muse never Base64-encodes empty string blocks');
  assert.ok(piAiAdapter.includes('_arcIsMuseOuterFilterError'), 'Muse reserves Base64 retry strictly for outer HTTP filter false positives');
  assert.ok(piAiAdapter.includes('_arcMuseUserContent(flattenText(message), options)'), 'Muse Code text-only user path wired');
  assert.ok(piAiAdapter.includes('_arcMuseUserContent(userContent(message.content, requestImages, resolveImageAccess), options)'), 'Muse Code image-path user path wired');
});

test('dsh-api-settings-controller & dsh-api-remotes expose CredentialsController OAuth RPC methods', NEED_PRISTINE, async () => {
  const { files } = applyToTempDir();
  const ctrl = files.get('dsh/node_modules/@deepseek-ai/dsh-api-settings-controller/lib/index.js');
  const typertHost = files.get('dsh/node_modules/@deepseek-ai/dsh-api-settings-controller/lib/typert.host.js');
  const typertClient = files.get('dsh/node_modules/@deepseek-ai/dsh-api-settings-controller/lib/typert.remote-client.js');
  const apiRemotesClient = files.get('dsh/node_modules/@deepseek-ai/dsh-api-remotes/lib/client.js');

  for (const method of ['oauthList', 'oauthStart', 'oauthPoll', 'oauthAnswer', 'oauthCancel', 'oauthLogout']) {
    assert.ok(ctrl.includes(`async ${method}(`), `CredentialsController missing ${method}`);
    assert.ok(typertHost.includes(`credentials/${method}`), `typert.host.js missing credentials/${method}`);
    assert.ok(typertClient.includes(`credentials/${method}`), `typert.remote-client.js missing credentials/${method}`);
    assert.ok(apiRemotesClient.includes(`credentials/${method}`), `dsh-api-remotes/lib/client.js missing credentials/${method}`);
  }
});

test('google-generative-ai and google-vertex support Bearer OAuth via OAuth2Client and global location default', NEED_PRISTINE, () => {
  const { files } = applyToTempDir();
  const gga = files.get('dsh/node_modules/@earendil-works/pi-ai/dist/api/google-generative-ai.js');
  const gv = files.get('dsh/node_modules/@earendil-works/pi-ai/dist/api/google-vertex.js');
  assert.ok(gga.includes('OAuth2Client') && gga.includes('_arcBearerToken'), 'google-generative-ai handles Bearer OAuth');
  assert.ok(gv.includes('OAuth2Client') && gv.includes('_arcVertexBearer'), 'google-vertex handles Bearer OAuth');
  assert.ok(gv.includes('|| "global"'), 'google-vertex resolveLocation defaults explicitly to global');
});

test('dsh-client-ui-settings-models prioritizes Google AI Ultra OAuth and removes restricted platforms from UI', NEED_PRISTINE, () => {
  const { files } = applyToTempDir();
  const ui = files.get('dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-models/lib/client.js');
  assert.ok(ui.includes('oauthList'), 'operations/store wires oauthList');
  assert.ok(ui.includes('function OAuthProvidersSection('), 'renders top-level OAuthProvidersSection on Settings -> Models');
  for (const label of ['Google AI Ultra', 'Google Gemini (GCP Credits / API)', 'Google Vertex AI', 'OpenAI (ChatGPT)']) {
    assert.ok(ui.includes(label), `top-level OAuth section lists ${label}`);
  }
  assert.ok(ui.includes('authUrlNotice') && ui.includes('infoLinkNotice'), 'OAuthPanel preserves auth_url alongside info terms link');
  for (const removed of ['Claude (Anthropic)', 'OpenAI Codex', 'Kimi Code', 'Qwen Portal', 'MiniMax CN']) {
    assert.ok(!ui.includes(removed), `restricted OAuth label ${removed} removed from UI`);
  }
  const cssStart = ui.indexOf('jrmgQW_oauthSection');
  const cssEnd = ui.indexOf('.jrmgQW_candidateEmpty{', cssStart);
  assert.ok(cssStart > 0 && cssEnd > cssStart, 'oauth CSS block present');
  const oauthCssSlice = ui.slice(cssStart, cssEnd);
  assert.ok(!/#[0-9a-f]{3,8}/i.test(oauthCssSlice), 'new OAuth CSS uses theme variables, not hardcoded hex');
  assert.ok(!oauthCssSlice.includes('text-overflow:ellipsis'), 'account identity names are never clipped with ellipsis');
  assert.ok(oauthCssSlice.includes('.jrmgQW_oauthCodeBox{border:0;'), 'oauthCodeBox has no nested border inside oauthBox');
});

test('google-ai-ultra native OAuth enforces PKCE, DPoP (RFC 9449), ID token, scope, Unpaid Services notice, and refresh retries', NEED_PRISTINE, async () => {
  const { tmp, files } = applyToTempDir();
  try {
    const piPrefix = 'dsh/node_modules/@earendil-works/pi-ai/';
    for (const f of pristine.files) {
      if (f.entry.unpacked || !f.path.startsWith(piPrefix)) continue;
      if (!/\.(m?js|json)$/.test(f.path)) continue;
      const dst = path.join(tmp, f.path.slice(piPrefix.length));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, files.has(f.path) ? files.get(f.path) : pristine.read(f));
    }
    for (const [p, content] of files) {
      if (!p.startsWith(piPrefix)) continue;
      const dst = path.join(tmp, p.slice(piPrefix.length));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, content);
    }

    const ultraMod = await import(new URL(`file:///${path.join(tmp, 'dist/auth/oauth/google-ai-ultra.js').replace(/\\/g, '/')}`).href);
    const oauth = ultraMod.createGoogleAiUltraOAuth({ clientId: 'arc-test-client.apps.googleusercontent.com', clientSecret: 'arc-test-secret' });

    const notices = [];
    let authUrlObj = null;
    const tokenCalls = [];
    const prevAdcForManual = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    process.env.GOOGLE_APPLICATION_CREDENTIALS = 'none';
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), 'https://oauth2.googleapis.com/token');
      const dpop = init.headers.DPoP;
      assert.equal(typeof dpop, 'string');
      const [hdrB64, payB64, sigB64] = dpop.split('.');
      const hdr = JSON.parse(Buffer.from(hdrB64, 'base64url').toString('utf8'));
      const pay = JSON.parse(Buffer.from(payB64, 'base64url').toString('utf8'));
      assert.equal(hdr.typ, 'dpop+jwt');
      assert.equal(hdr.alg, 'ES256');
      assert.deepEqual(Object.keys(hdr.jwk).sort(), ['crv', 'kty', 'x', 'y'], 'DPoP JWK contains only public EC fields');
      assert.equal(Buffer.from(sigB64, 'base64url').length, 64, 'ECDSA P-256 signature is raw 64-byte R||S');
      assert.equal(pay.htm, 'POST');
      assert.equal(pay.htu, 'https://oauth2.googleapis.com/token');
      const body = new URLSearchParams(String(init.body));
      tokenCalls.push({ body, pay, hdr });

      if (body.get('grant_type') === 'authorization_code') {
        const expectedJti = crypto.createHash('sha256').update(body.get('code')).digest('base64url');
        assert.equal(pay.jti, expectedJti, 'code exchange DPoP jti must be SHA-256(code)');
        const idPayload = Buffer.from(JSON.stringify({
          iss: 'https://accounts.google.com',
          aud: 'arc-test-client.apps.googleusercontent.com',
          nonce: authUrlObj.searchParams.get('nonce'),
          exp: Math.floor(Date.now() / 1000) + 3600,
        })).toString('base64url');
        return new Response(JSON.stringify({
          access_token: 'ya29.ultra-access',
          refresh_token: '1//ultra-refresh',
          expires_in: 3600,
          scope: 'openid email profile https://www.googleapis.com/auth/generative-language.peruserquota',
          id_token: `eyJhbGciOiJSUzI1NiJ9.${idPayload}.sig`,
        }), { status: 200 });
      }
      // Refresh flow: first trigger use_dpop_nonce, then invalid_dpop_proof with Date header, then succeed
      if (tokenCalls.length === 2) {
        return new Response(JSON.stringify({ error: 'use_dpop_nonce' }), {
          status: 400,
          headers: { 'DPoP-Nonce': 'nonce-fresh-1' },
        });
      }
      if (tokenCalls.length === 3) {
        assert.equal(pay.nonce, 'nonce-fresh-1');
        return new Response(JSON.stringify({ error: 'invalid_dpop_proof' }), {
          status: 400,
          headers: { Date: 'Mon, 14 Dec 2026 02:00:00 GMT', 'DPoP-Nonce': 'nonce-fresh-1' },
        });
      }
      assert.equal(pay.nonce, 'nonce-fresh-1');
      assert.equal(pay.iat, Math.floor(Date.parse('Mon, 14 Dec 2026 02:00:00 GMT') / 1000));
      return new Response(JSON.stringify({
        access_token: 'ya29.ultra-refreshed',
        expires_in: 3600,
      }), { status: 200, headers: { 'DPoP-Nonce': 'nonce-fresh-2' } });
    };

    try {
      const cred = await oauth.login({
        signal: new AbortController().signal,
        notify: (evt) => {
          notices.push(evt);
          if (evt.type === 'auth_url') authUrlObj = new URL(evt.url);
        },
        prompt: async (p) => {
          if (p.type === 'select') return 'native';
          if (p.type === 'manual_code') {
            assert.ok(authUrlObj, 'auth_url must be emitted before waiting for callback');
            const redirect = authUrlObj.searchParams.get('redirect_uri');
            const state = authUrlObj.searchParams.get('state');
            return `${redirect}?code=test-auth-code-42&state=${state}`;
          }
          throw new Error(`Unexpected prompt: ${p.type}`);
        },
      });
      assert.equal(cred.access, 'ya29.ultra-access');
      assert.equal(cred.refresh, '1//ultra-refresh');
      assert.equal(cred.mode, 'native');
      assert.ok(cred.dpopKey?.d, 'stores P-256 private JWK');
      assert.ok(notices.some((n) => n.type === 'info' && n.links?.[0]?.url === 'https://ai.google.dev/gemini-api/terms#unpaid-services'), 'emits required Unpaid Services terms notice');

      const authHeaders = await oauth.toAuth(cred);
      assert.deepEqual(authHeaders, { headers: { Authorization: 'Bearer ya29.ultra-access' } });

      const refreshed = await oauth.refresh(cred, new AbortController().signal);
      assert.equal(refreshed.access, 'ya29.ultra-refreshed');
      assert.equal(refreshed.dpopNonce, 'nonce-fresh-2');
      assert.equal(tokenCalls.length, 4);
    } finally {
      globalThis.fetch = origFetch;
      if (prevAdcForManual === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      else process.env.GOOGLE_APPLICATION_CREDENTIALS = prevAdcForManual;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('google-interactions streams SSE steps, classifies 429/403 errors, and bridges Official Pi CLI subprocess cleanly', NEED_PRISTINE, async () => {
  const { tmp, files } = applyToTempDir();
  try {
    const piPrefix = 'dsh/node_modules/@earendil-works/pi-ai/';
    for (const f of pristine.files) {
      if (f.entry.unpacked || !f.path.startsWith(piPrefix)) continue;
      if (!/\.(m?js|json)$/.test(f.path)) continue;
      const dst = path.join(tmp, f.path.slice(piPrefix.length));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, files.has(f.path) ? files.get(f.path) : pristine.read(f));
    }
    for (const [p, content] of files) {
      if (!p.startsWith(piPrefix)) continue;
      const dst = path.join(tmp, p.slice(piPrefix.length));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, content);
    }

    const apiMod = await import(new URL(`file:///${path.join(tmp, 'dist/api/google-interactions.js').replace(/\\/g, '/')}`).href);
    const errMod = await import(new URL(`file:///${path.join(tmp, 'dist/api/google-interactions-errors.js').replace(/\\/g, '/')}`).href);
    const modelsMod = await import(new URL(`file:///${path.join(tmp, 'dist/providers/google-ai-ultra.models.js').replace(/\\/g, '/')}`).href);
    const ultraOauthMod = await import(new URL(`file:///${path.join(tmp, 'dist/auth/oauth/google-ai-ultra.js').replace(/\\/g, '/')}`).href);

    // 1. Error classifier checks
    const allowance = errMod.classifyGoogleInteractionsError({
      status: 429,
      headers: new Headers({ 'retry-after': '7200' }),
      body: JSON.stringify({ error: { message: "You've reached your monthly Google AI Ultra allowance in third-party apps." } }),
      modelId: 'gemini-4-neon',
    });
    assert.equal(allowance.final, true);
    assert.ok(allowance.message.includes('Resets in 2h 0m') && allowance.message.includes('https://ai.dev/connect'));

    const perMin = errMod.classifyGoogleInteractionsError({
      status: 429,
      headers: new Headers({ 'retry-after': '15' }),
      body: JSON.stringify({ error: { message: 'Resource exhausted, please retry shortly.' } }),
      modelId: 'gemini-4-neon',
    });
    assert.equal(perMin.final, false);

    const notEligible = errMod.classifyGoogleInteractionsError({
      status: 403,
      headers: new Headers(),
      body: JSON.stringify([{ error: { message: 'Permission denied' } }]),
      modelId: 'gemini-4-neon',
    });
    assert.ok(notEligible.message.includes('https://ai.dev/ultra'));

    // 2. Native SSE streaming + tool replay with skip_thought_signature_validator
    const model = modelsMod.GOOGLE_AI_ULTRA_MODELS['gemini-4-neon'];
    let capturedBody = null;
    const ssePayload = [
      `data: ${JSON.stringify({ event_type: 'step.start', index: 0, step: { type: 'thought' } })}`,
      `data: ${JSON.stringify({ event_type: 'step.delta', index: 0, delta: { type: 'thought_summary', content: { type: 'text', text: 'Checking files.' } } })}`,
      `data: ${JSON.stringify({ event_type: 'step.delta', index: 0, delta: { type: 'thought_signature', signature: 'sig-123' } })}`,
      `data: ${JSON.stringify({ event_type: 'step.stop', index: 0 })}`,
      `data: ${JSON.stringify({ event_type: 'step.start', index: 1, step: { type: 'model_output' } })}`,
      `data: ${JSON.stringify({ event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'Hello Ultra' } })}`,
      `data: ${JSON.stringify({ event_type: 'step.stop', index: 1 })}`,
      `data: ${JSON.stringify({ event_type: 'interaction.completed', interaction: { id: 'int-1', status: 'completed', usage: { total_input_tokens: 100, total_output_tokens: 20, total_thought_tokens: 10, total_cached_tokens: 40, total_tokens: 130 } } })}`,
      'data: [DONE]',
    ].join('\n\n') + '\n\n';

    const fakeFetch = async (url, init) => {
      assert.equal(String(url), 'https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota');
      assert.equal(init.headers.Authorization, 'Bearer ya29.test');
      capturedBody = JSON.parse(init.body);
      return new Response(ssePayload, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const s = apiMod.streamSimple(
      model,
      {
        messages: [
          { role: 'user', content: 'Hi', timestamp: 1 },
          { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.txt' } }], api: 'openai-completions', provider: 'openai', model: 'gpt', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'toolUse', timestamp: 2 },
          { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 3 },
        ],
      },
      { headers: { Authorization: 'Bearer ya29.test' }, reasoning: 'high', fetch: fakeFetch },
    );
    const result = await s.result();
    assert.equal(result.stopReason, 'stop');
    assert.equal(result.responseId, 'int-1');
    assert.equal(result.content[0].type, 'thinking');
    assert.equal(result.content[0].thinkingSignature, 'sig-123');
    assert.equal(result.content[1].type, 'text');
    assert.equal(result.content[1].text, 'Hello Ultra');
    assert.equal(capturedBody.store, false);
    assert.equal(capturedBody.generation_config.thinking_level, 'high');
    assert.ok(capturedBody.input.some((step) => step.type === 'thought' && step.signature === 'skip_thought_signature_validator'), 'injects skip_thought_signature_validator for foreign tool call');

    // 3. Official Pi CLI Bridge login & JSON streaming with fake local npm .cmd shim (shell-free, stdin prompt, injection-safe)
    const fakePi = path.join(tmp, process.platform === 'win32' ? 'fake-pi.cmd' : 'fake-pi.sh');
    const fakeScript = path.join(tmp, 'fake-pi.mjs');
    fs.writeFileSync(fakeScript, [
      'import fs from "node:fs";',
      'const args = process.argv.slice(2);',
      'if (args[0] === "auth" && args[1] === "login" && args[2] === "google-ai-ultra") {',
      '  console.log("Open https://accounts.google.com/o/oauth2/v2/auth?fake=1");',
      '  process.exit(0);',
      '}',
      'if (args.includes("--mode") && args.includes("json")) {',
      '  const stdinText = fs.readFileSync(0, "utf8");',
      '  console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ECHO:" + stdinText } }));',
      '  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ECHO:" + stdinText }], usage: { input: 5, output: 3, totalTokens: 8 } } }));',
      '  process.exit(0);',
      '}',
      'process.exit(2);',
    ].join('\n'));
    if (process.platform === 'win32') {
      fs.writeFileSync(fakePi, `@ECHO off\r\n"%_prog%" "%dp0%\\fake-pi.mjs" %*\r\n`);
      const unsafeCmd = path.join(tmp, 'unsafe-pi.cmd');
      fs.writeFileSync(unsafeCmd, '@ECHO off\r\necho SHOULD_NEVER_RUN\r\n');
      assert.throws(() => ultraOauthMod.resolvePiSpawnTarget(unsafeCmd), /Refusing unsafe cmd\.exe/);
    } else {
      fs.writeFileSync(fakePi, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });
    }
    // Directory path must never be treated as an executable binary
    assert.equal(ultraOauthMod.detectLocalPiBinary(tmp, { PATH: '' }), undefined);

    const prevPiPath = process.env.ARC_PI_CLI_PATH;
    process.env.ARC_PI_CLI_PATH = fakePi;
    try {
      const piOAuth = ultraOauthMod.createGoogleAiUltraOAuth();
      const piCred = await piOAuth.login({
        signal: new AbortController().signal,
        notify: () => {},
        prompt: async (p) => {
          if (p.type === 'select') return 'pi-cli';
          throw new Error(`Unexpected prompt: ${p.type}`);
        },
      });
      assert.equal(piCred.mode, 'pi-cli');
      assert.equal(piCred.piBinary, fakePi);
      const piAuth = await piOAuth.toAuth(piCred);
      assert.equal(piAuth.headers['x-arc-pi-cli-binary'], fakePi);

      const hostilePrompt = 'Line 1\nLine 2 " & echo CMD_INJECTED_CONFIRMED & rem ';
      const piStream = apiMod.streamSimple(model, { messages: [{ role: 'user', content: hostilePrompt, timestamp: 1 }] }, { headers: piAuth.headers });
      const piRes = await piStream.result();
      assert.equal(piRes.stopReason, 'stop');
      assert.ok(piRes.content[0].text.includes('Line 1\nLine 2'), 'multi-line prompt preserved over stdin');
      assert.ok(piRes.content[0].text.includes('echo CMD_INJECTED_CONFIRMED'), 'hostile shell metacharacters treated purely as data');
      assert.equal(piRes.usage.totalTokens, 8);
    } finally {
      if (prevPiPath === undefined) delete process.env.ARC_PI_CLI_PATH;
      else process.env.ARC_PI_CLI_PATH = prevPiPath;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('tools/build.mjs patch 14 disables ui-settings-plugins and ui-settings-plugin-inventory', () => {
  const buildSrc = fs.readFileSync(path.join(root, 'tools', 'build.mjs'), 'utf8');
  const m = buildSrc.match(/const OFF = \[([^\]]+)\];/);
  assert.ok(m, 'patch 14 OFF list exists');
  assert.ok(m[1].includes("'ui-settings-plugins'"), 'ui-settings-plugins is disabled');
  assert.ok(m[1].includes("'ui-settings-plugin-inventory'"), 'ui-settings-plugin-inventory is disabled');
});

test('applyA2APIPatches prioritizes custom account.name over account.email and handles empty identity fields cleanly', NEED_PRISTINE, () => {
  const { tmp, files, report } = applyToTempDir();
  try {
    const text = (p) => files.get(p) ?? pristine.read(pristine.byPath.get(p)).toString('utf8');
    const put = (p, s) => { files.set(p, s); };
    const must = (cond, msg) => { assert.ok(cond, msg); };
    const mustParse = (code, rel) => {
      const out = path.join(tmp, rel.replace(/\//g, '_'));
      fs.writeFileSync(out, code, 'utf8');
      const r = spawnSync(process.execPath, ['--check', out], { stdio: ['ignore', 'inherit', 'inherit'] });
      assert.equal(r.status, 0, `${rel} failed syntax check after applyA2APIPatches`);
    };
    applyA2APIPatches({ text, put, must, mustParse, report });
    const ui = files.get('dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-models/lib/client.js');
    assert.ok(ui.includes('function A2APIAccountsSection('), 'A2APIAccountsSection injected');

    const start = ui.indexOf('const A2API_BASE = "http://127.0.0.1:3065";');
    const end = ui.indexOf('function ProviderEditor(props) {', start);
    assert.ok(start > 0 && end > start, 'located A2APIAccountsSection slice');
    const sectionCode = ui.slice(start, end);

    const renderWithAccounts = (accounts) => {
      let stateCall = 0;
      const react = {
        useState(init) {
          stateCall++;
          if (stateCall === 1) return [{ accounts }, () => {}];
          const val = typeof init === 'function' ? init() : init;
          return [val, () => {}];
        },
        useCallback: (fn) => fn,
        useEffect: () => {},
      };
      const react_jsx_runtime = {
        jsx: (tag, props) => ({ tag, props }),
        jsxs: (tag, props) => ({ tag, props }),
      };
      const ModelsSection_module_css_default = new Proxy({}, { get: (_t, k) => String(k) });
      const fn = new Function(
        'react',
        'react_jsx_runtime',
        'ModelsSection_module_css_default',
        `${sectionCode}\nreturn A2APIAccountsSection({ disabled: false, onUpdated: () => {} });`,
      );
      return fn(react, react_jsx_runtime, ModelsSection_module_css_default);
    };

    const collectClassTexts = (node, cls, out = []) => {
      if (!node || typeof node !== 'object') return out;
      if (Array.isArray(node)) {
        for (const item of node) collectClassTexts(item, cls, out);
        return out;
      }
      if (node.props?.className === cls) out.push(String(node.props.children));
      if (node.props?.children !== undefined) collectClassTexts(node.props.children, cls, out);
      return out;
    };

    const tree = renderWithAccounts([
      { id: 'pool-u0', name: '  Gemini App Quota Pool  ', email: 'shared-pool@example.com', authUser: 0, enabled: true, isDefault: true, models: [{ title: 'Carbon' }] },
      { id: 'same-u1', name: 'user@example.com', email: 'user@example.com', authUser: 1, enabled: true, isDefault: false, models: [] },
      { id: 'empty-name-u2', name: '', email: 'fallback@example.com', authUser: 2, enabled: true, isDefault: false, models: [] },
      { id: 'ws-name-u3', name: '   ', email: 'ws-fallback@example.com', authUser: 3, enabled: true, isDefault: true, models: [] },
      { id: 'no-email-u4', name: 'Named Slot', email: '', authUser: 4, enabled: false, isDefault: false, models: [] },
      { id: 'bare-u5', isDefault: true },
      { id: '   ', name: '   ', email: '   ', isDefault: false, models: null },
    ]);
    assert.equal(tree.tag, 'details', 'A2API section renders inside a clean collapsible details disclosure');
    const titles = collectClassTexts(tree, 'oauthCardName');
    assert.deepEqual(titles, [
      'Default: Gemini App Quota Pool',
      'user@example.com',
      'fallback@example.com',
      'Default: ws-fallback@example.com',
      'Named Slot',
      'Default: bare-u5',
      'Account',
    ]);
    const subs = collectClassTexts(tree, 'oauthCardSub');
    assert.equal(subs[0], 'Active, Carbon');
    assert.equal(subs[5], 'Paused, no models');
    assert.equal(subs[6], 'Paused, no models');
    const serialized = JSON.stringify(tree);
    assert.ok(!serialized.includes('shared-pool@example.com'), 'custom name suppresses raw email in rendered UI');
    assert.ok(!serialized.includes('127.0.0.1:3065'), 'hides raw loopback port plumbing when healthy');
    assert.ok(!serialized.includes('u/0'), 'hides raw u/0 internal index');
    assert.ok(!serialized.includes('Local A2API admin bearer token'), 'hides admin bearer token box when embedded auth succeeds');
    assert.ok(!serialized.includes('Cookie: __Secure-1PSID='), 'collapses cookie paste textarea when accounts are already connected');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('one-click OAuth: auto-detects official Antigravity CLI (agy), auto-imports local gcloud ADC with zero prompts, and unlocks dynamic subagent routes', NEED_PRISTINE, async () => {
  const { tmp, files } = applyToTempDir();
  try {
    const piPrefix = 'dsh/node_modules/@earendil-works/pi-ai/';
    for (const f of pristine.files) {
      if (f.entry.unpacked || !f.path.startsWith(piPrefix)) continue;
      if (!/\.(m?js|json)$/.test(f.path)) continue;
      const dst = path.join(tmp, f.path.slice(piPrefix.length));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, files.has(f.path) ? files.get(f.path) : pristine.read(f));
    }
    for (const [p, content] of files) {
      if (!p.startsWith(piPrefix)) continue;
      const dst = path.join(tmp, p.slice(piPrefix.length));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, content);
    }

    const loadMod = await import(new URL(`file:///${path.join(tmp, 'dist/auth/oauth/load.js').replace(/\\/g, '/')}`).href);
    const ultraMod = await import(new URL(`file:///${path.join(tmp, 'dist/auth/oauth/google-ai-ultra.js').replace(/\\/g, '/')}`).href);
    const apiMod = await import(new URL(`file:///${path.join(tmp, 'dist/api/google-interactions.js').replace(/\\/g, '/')}`).href);
    const modelsMod = await import(new URL(`file:///${path.join(tmp, 'dist/providers/google-ai-ultra.models.js').replace(/\\/g, '/')}`).href);

    // 1. One-click Google ADC auto-import (zero prompts when GOOGLE_APPLICATION_CREDENTIALS exists)
    const adcFile = path.join(tmp, 'auto-adc.json');
    fs.writeFileSync(adcFile, JSON.stringify({
      type: 'authorized_user',
      client_id: 'auto-adc-client.apps.googleusercontent.com',
      client_secret: 'auto-adc-secret',
      refresh_token: '1//auto-adc-refresh',
      quota_project_id: 'auto-vertex-proj',
    }));
    const prevAdcEnv = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    const prevGcpProj = process.env.GOOGLE_CLOUD_PROJECT;
    const prevGcloudProj = process.env.GCLOUD_PROJECT;
    const origFetch = globalThis.fetch;
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    delete process.env.GOOGLE_CLOUD_PROJECT;
    delete process.env.GCLOUD_PROJECT;
    globalThis.fetch = async () => new Response(JSON.stringify({ access_token: 'ya29.auto-adc', expires_in: 3600 }), { status: 200 });
    try {
      const gOAuth = await loadMod.loadGoogleOAuth('google');
      const vOAuth = await loadMod.loadGoogleOAuth('google-vertex');
      const gCred = await gOAuth.login({
        signal: new AbortController().signal,
        notify: () => {},
        prompt: async (p) => { throw new Error(`Expected zero prompts for auto-ADC google login, got: ${p.message}`); },
      });
      assert.equal(gCred.access, 'ya29.auto-adc');
      assert.equal(gCred.projectId, undefined, 'Gemini API auto-ADC never adopts quota_project_id silently');

      const vCred = await vOAuth.login({
        signal: new AbortController().signal,
        notify: () => {},
        prompt: async (p) => { throw new Error(`Expected zero prompts for auto-ADC vertex login, got: ${p.message}`); },
      });
      assert.equal(vCred.access, 'ya29.auto-adc');
      assert.equal(vCred.projectId, 'auto-vertex-proj');
      assert.equal(vCred.location, 'global');
    } finally {
      globalThis.fetch = origFetch;
      if (prevAdcEnv === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      else process.env.GOOGLE_APPLICATION_CREDENTIALS = prevAdcEnv;
      if (prevGcpProj === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
      else process.env.GOOGLE_CLOUD_PROJECT = prevGcpProj;
      if (prevGcloudProj === undefined) delete process.env.GCLOUD_PROJECT;
      else process.env.GCLOUD_PROJECT = prevGcloudProj;
    }

    // 2. One-click Official Antigravity CLI (agy) bridge login, refresh sign-in proof, staged 0600 prompt file, and untrusted header rejection
    const fakeAgy = path.join(tmp, 'fake-agy.mjs');
    const signedOutMarker = path.join(tmp, 'agy-signed-out.flag');
    fs.writeFileSync(fakeAgy, [
      'import fs from "node:fs";',
      'const args = process.argv.slice(2);',
      `const signedOutFile = ${JSON.stringify(signedOutMarker)};`,
      'if (args[0] === "login" && args.includes("--status")) {',
      '  if (fs.existsSync(signedOutFile)) { console.log("Not signed in."); process.exit(1); }',
      '  console.log("Signed in as quota-owner@example.com (Google OAuth).");',
      '  process.exit(0);',
      '}',
      'if (args.includes("--output-format") && args.includes("stream-json")) {',
      '  const printArg = args.find((a) => a.startsWith("--print=")) || "";',
      '  if (printArg.includes("Verify Antigravity quota")) { console.error("LEAKED PROMPT IN ARGV"); process.exit(9); }',
      '  const m = printArg.match(/^--print=Read (.+) in full and follow it\\.$/);',
      '  const stagedPrompt = m ? fs.readFileSync(m[1], "utf8") : "";',
      '  const modelIdx = args.indexOf("--model");',
      '  const modelVal = modelIdx >= 0 ? args[modelIdx + 1] : "unknown";',
      '  console.log(JSON.stringify({ event: "step_update", step_update: { text_delta: "AGY(" + modelVal + "):" + stagedPrompt } }));',
      '  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } } }));',
      '  process.exit(0);',
      '}',
      'process.exit(2);',
    ].join('\n'));

    const prevAgyPath = process.env.ARC_AGY_CLI_PATH;
    process.env.ARC_AGY_CLI_PATH = fakeAgy;
    try {
      const agyOAuth = ultraMod.createGoogleAiUltraOAuth();
      const agyCred = await agyOAuth.login({
        signal: new AbortController().signal,
        notify: () => {},
        prompt: async (p) => { throw new Error(`Expected zero prompts when signed-in agy CLI is detected, got: ${p.message}`); },
      });
      assert.equal(agyCred.mode, 'agy-cli');
      assert.equal(agyCred.agyBinary, fakeAgy);
      const refreshedOk = await agyOAuth.refresh(agyCred, new AbortController().signal);
      assert.equal(refreshedOk.mode, 'agy-cli');

      // Signed-out status must fail refresh closed
      fs.writeFileSync(signedOutMarker, '1');
      await assert.rejects(() => agyOAuth.refresh(agyCred, new AbortController().signal), /signed out/i);
      fs.rmSync(signedOutMarker, { force: true });

      const agyAuth = await agyOAuth.toAuth(agyCred);
      assert.equal(agyAuth.headers['x-arc-agy-cli-binary'], fakeAgy);

      const neonModel = modelsMod.GOOGLE_AI_ULTRA_MODELS['gemini-4-neon'];
      const stream = apiMod.streamSimple(
        neonModel,
        { messages: [{ role: 'user', content: 'Verify Antigravity quota', timestamp: 1 }] },
        { headers: agyAuth.headers, reasoning: 'high' },
      );
      const res = await stream.result();
      assert.equal(res.stopReason, 'stop');
      assert.ok(res.content[0].text.includes('AGY(gemini-4-neon-high):'), `unexpected agy output: ${res.content[0].text}`);
      assert.ok(res.content[0].text.includes('Verify Antigravity quota'));

      // Untrusted executable header path must be rejected
      const evilStream = apiMod.streamSimple(
        neonModel,
        { messages: [{ role: 'user', content: 'hello', timestamp: 1 }] },
        { headers: { Authorization: 'Bearer agy-cli-managed', 'x-arc-agy-cli-binary': path.join(tmp, 'evil.exe') } },
      );
      const evilRes = await evilStream.result();
      assert.equal(evilRes.stopReason, 'error');
      assert.match(evilRes.errorMessage || '', /untrusted/i);
    } finally {
      if (prevAgyPath === undefined) delete process.env.ARC_AGY_CLI_PATH;
      else process.env.ARC_AGY_CLI_PATH = prevAgyPath;
    }

    // 3. Dynamic subagent model selection unlocked across active providers + OAuth URL allowlist
    const subagentTool = files.get('dsh/node_modules/@deepseek-ai/dsh-tool-subagent/lib/index.js');
    assert.ok(subagentTool && subagentTool.includes('_arcIsDynamicRouteAllowed') && subagentTool.includes('llm.listModels(provider)'), 'dsh-tool-subagent verifies active registered LLM providers and model membership');
    const settingsModelsUi = files.get('dsh/node_modules/@deepseek-ai/dsh-client-ui-settings-models/lib/client.js');
    assert.ok(settingsModelsUi && settingsModelsUi.includes('isSafeOAuthNoticeUrl'), 'OAuthPanel validates HTTPS provider notice URLs');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
