import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  COUNCIL_SIX,
  buildDryRunReport,
  parseMinimalYaml,
  parseSseOrJsonResponse,
  resolveCredential,
  runCouncil,
  scrubText,
} from '../tools/council-six.mjs';

function makeTempFixtures() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-council-six-'));
  const cordisPath = path.join(dir, 'cordis.patch.yml');
  const credsPath = path.join(dir, '.credentials.yaml');
  fs.writeFileSync(
    cordisPath,
    [
      'providers:',
      '  hinoki:',
      '    apiKeyEnv: HINOKI_API_KEY',
      '    baseURL: https://inference.hinoki.security/v1',
      '  fortytwo:',
      '    apiKeyEnv: FORTYTWO_API_KEY',
      '    baseURL: https://api.fortytwo.network/v1',
      '  boundless:',
      '    apiKeyEnv: BOUNDLESS_API_KEY',
      '    baseURL: https://api.inference.boundless.network/v1',
      '  obscurify:',
      '    apiKeyEnv: OBSCURIFY_API_KEY',
      '    baseURL: https://obscurify.ai/v1',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    credsPath,
    [
      'version: 1',
      'refs:',
      '  HINOKI_API_KEY: "test_hinoki_secret_ref_987654"',
      '  FORTYTWO_API_KEY: "test_fortytwo_secret_ref_987654"',
      'records:',
      '  BOUNDLESS_API_KEY:',
      '    payload:',
      '      value: "test_boundless_secret_rec_123456"',
      '',
    ].join('\n'),
    'utf8',
  );
  return { dir, cordisPath, credsPath };
}

test('COUNCIL_SIX covers six distinct model families and all specialist tracks', () => {
  assert.equal(COUNCIL_SIX.length, 6);
  const families = new Set(COUNCIL_SIX.map((m) => m.family));
  assert.deepEqual([...families].sort(), ['amazon', 'fortytwo', 'hinoki', 'meta', 'moonshot', 'openai']);
  const ids = new Set(COUNCIL_SIX.map((m) => m.id));
  for (const required of ['hinoki', 'laser-blue', 'kimi', 'ergo', 'astra', 'muse']) {
    assert.ok(ids.has(required), `missing seat ${required}`);
  }
});

test('resolveCredential prefers env over refs and records without throwing on missing files', () => {
  const fx = makeTempFixtures();
  try {
    assert.equal(resolveCredential('HINOKI_API_KEY', fx.credsPath, { HINOKI_API_KEY: 'env_override_123456' }), 'env_override_123456');
    assert.equal(resolveCredential('HINOKI_API_KEY', fx.credsPath, {}), 'test_hinoki_secret_ref_987654');
    assert.equal(resolveCredential('BOUNDLESS_API_KEY', fx.credsPath, {}), 'test_boundless_secret_rec_123456');
    assert.equal(resolveCredential('MISSING_KEY', fx.credsPath, {}), undefined);
    assert.equal(resolveCredential('HINOKI_API_KEY', path.join(fx.dir, 'absent.yaml'), {}), undefined);

    const parsedCordis = parseMinimalYaml(fs.readFileSync(fx.cordisPath, 'utf8'));
    assert.equal(parsedCordis.providers.boundless.baseURL, 'https://api.inference.boundless.network/v1');
    assert.equal(parsedCordis.providers.hinoki.apiKeyEnv, 'HINOKI_API_KEY');
    const parsedCreds = parseMinimalYaml(fs.readFileSync(fx.credsPath, 'utf8'));
    assert.equal(parsedCreds.version, 1);
    assert.equal(parsedCreds.refs.HINOKI_API_KEY, 'test_hinoki_secret_ref_987654');
    assert.equal(parsedCreds.records.BOUNDLESS_API_KEY.payload.value, 'test_boundless_secret_rec_123456');
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('scrubText enforces R007 redaction, 6+4 PAN masking, and echoed secret stripping', () => {
  const pan = ['4111', '1111', '1111', '1111'].join('');
  const apiKey = ['sk', 'SyntheticTestKey123456789'].join('-');
  const echoed = 'custom_runtime_secret_value_abc';
  const input = `Authorization: Bearer ${apiKey} card=${pan} echo=${echoed}`;
  const res = scrubText(input, [echoed]);
  assert.equal(res.redacted, true);
  assert.ok(res.count >= 3);
  assert.ok(!res.clean.includes(apiKey));
  assert.ok(!res.clean.includes(echoed));
  assert.ok(res.clean.includes('411111******1111'));
});

test('buildDryRunReport reports family diversity and zero leaked credentials', () => {
  const fx = makeTempFixtures();
  try {
    const injectedEnv = { OBSCURIFY_API_KEY: 'obs_secret_should_never_leak_99' };
    const report = buildDryRunReport({
      brief: `Review note containing ${injectedEnv.OBSCURIFY_API_KEY}`,
      cordisPath: fx.cordisPath,
      credentialsPath: fx.credsPath,
      env: injectedEnv,
    });
    const text = JSON.stringify(report);
    assert.equal(report.schema, 'arc.council_six/1');
    assert.equal(report.date, '28.XII.2026');
    assert.equal(report.seatCount, 6);
    assert.equal(report.familyDiversityOk, true);
    assert.equal(report.r007Scrub.briefRedacted, true);
    assert.equal(report.r007Scrub.zeroSecretsLeaked, true);
    assert.ok(!text.includes('test_hinoki_secret_ref_987654'));
    assert.ok(!text.includes('test_fortytwo_secret_ref_987654'));
    assert.ok(!text.includes('test_boundless_secret_rec_123456'));
    assert.ok(!text.includes('obs_secret_should_never_leak_99'));
    assert.ok(!/\u2014|\u00b7/.test(text));
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('parseSseOrJsonResponse handles both SSE streams and JSON bodies', () => {
  const sse = [
    'data: {"model":"hinoki-offensive","choices":[{"delta":{"content":"Must: "}}]}',
    'data: {"model":"hinoki-offensive","choices":[{"delta":{"content":"check R007."},"finish_reason":"stop"}]}',
    'data: [DONE]',
  ].join('\n');
  const r1 = parseSseOrJsonResponse(sse, 'fallback');
  assert.equal(r1.ok, true);
  assert.equal(r1.model, 'hinoki-offensive');
  assert.equal(r1.finishReason, 'stop');
  assert.equal(r1.content, 'Must: check R007.');

  const json = JSON.stringify({ model: 'fortytwo/laser-blue', choices: [{ message: { content: 'Should: sync target list.' }, finish_reason: 'stop' }] });
  const r2 = parseSseOrJsonResponse(json, 'fallback');
  assert.equal(r2.ok, true);
  assert.equal(r2.model, 'fortytwo/laser-blue');
  assert.equal(r2.content, 'Should: sync target list.');
});

test('runCouncil runs parallel soft-exit seats, scrubs echoed errors, and passes cli options safely', async () => {
  const fx = makeTempFixtures();
  try {
    const fakeFetch = async (url, init) => {
      if (url.includes('hinoki.security')) {
        return new Response('echo test_hinoki_secret_ref_987654 denied', { status: 403 });
      }
      const auth = init?.headers?.authorization || '';
      assert.ok(auth.startsWith('Bearer '));
      return new Response('data: {"model":"ok-model","choices":[{"delta":{"content":"Must: add boundary check."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n', { status: 200 });
    };
    let sawCli = false;
    const fakeSpawn = async (_cmd, args) => {
      sawCli = true;
      assert.ok(args.includes('--soft-exit'));
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 12,
        stderr: '',
        stdout: JSON.stringify({ ok: true, activePool: 'M1', model: 'muse-wonder-full-1.0', answer: 'Nice: calm spacing verified.' }),
      };
    };
    const receipt = await runCouncil({
      brief: 'Audit brief for 28.XII.2026.',
      cordisPath: fx.cordisPath,
      credentialsPath: fx.credsPath,
      env: { OBSCURIFY_API_KEY: 'env_obs_test_token_1234' },
      fetchFn: fakeFetch,
      spawnFn: fakeSpawn,
    });
    assert.equal(receipt.schema, 'arc.council_six/1');
    assert.equal(receipt.seatCount, 6);
    assert.equal(receipt.okCount, 5);
    assert.equal(receipt.familyDiversityOk, true);
    assert.equal(sawCli, true);
    const hinoki = receipt.results.find((r) => r.id === 'hinoki');
    assert.equal(hinoki.ok, false);
    assert.equal(hinoki.status, 403);
    assert.ok(!hinoki.error.includes('test_hinoki_secret_ref_987654'));
    assert.ok(hinoki.error.includes('[REDACTED]'));
    const full = JSON.stringify(receipt);
    assert.ok(!full.includes('test_hinoki_secret_ref_987654'));
    assert.ok(!full.includes('test_fortytwo_secret_ref_987654'));
    assert.ok(!full.includes('test_boundless_secret_rec_123456'));
    assert.ok(!full.includes('env_obs_test_token_1234'));
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('council-six CLI --dry-run exits 0 with valid JSON receipt', () => {
  const stdout = execFileSync(process.execPath, ['tools/council-six.mjs', '--dry-run'], {
    cwd: path.resolve('.'),
    windowsHide: true,
    encoding: 'utf8',
  });
  const report = JSON.parse(stdout);
  assert.equal(report.schema, 'arc.council_six/1');
  assert.equal(report.mode, 'dry-run');
  assert.equal(report.date, '28.XII.2026');
  assert.equal(report.seatCount, 6);
  assert.equal(report.r007Scrub.zeroSecretsLeaked, true);
  assert.ok(!/\u2014|\u00b7/.test(stdout));
});
