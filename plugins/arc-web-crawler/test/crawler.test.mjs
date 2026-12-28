import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, createFetchProvider, createSearchProvider, PROVIDER_ID, renderAnalyzeMarkdown, renderCrawlMarkdown } from '../lib/index.js';
import { runCrawlerCommand } from '../lib/runner.js';
import { CAPTCHA_TYPES, createSolver, redactSolverSecrets, solveCaptcha } from '../lib/captcha-solver.mjs';

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_LIVE_NET = process.env.ARC_LIVE_WEB_TESTS !== '1';
const SKIP_LOCAL_BROWSER = process.env.CI === 'true' && process.env.ARC_LIVE_WEB_TESTS !== '1';

test('arc-web-crawler contains zero legacy vendor brand references and zero middle-dot separators in lib/index.js', () => {
  for (const rel of ['package.json', 'cordis.patch.yml', 'README.md', 'lib/index.js', 'lib/runner.js', 'py/crawler_engine.py', 'icon.svg', 'locale/en.json']) {
    const content = fs.readFileSync(path.join(PLUGIN_DIR, rel), 'utf8');
    assert.equal(/deep\x73eek/i.test(content), false, `unexpected vendor reference in ${rel}`);
  }
  const indexCode = fs.readFileSync(path.join(PLUGIN_DIR, 'lib/index.js'), 'utf8');
  assert.equal(indexCode.includes('\u00b7'), false, 'lib/index.js must not contain U+00B7 middle-dot');
});

test('web_analyze and web_crawl render formatted Markdown and native web presentation cards', () => {
  const tools = new Map();
  apply({
    web: { registerSearchProvider() {}, registerFetchProvider() {} },
    tools: { register: (t) => tools.set(t.name, t) },
  }, {});

  const analyzeTool = tools.get('web_analyze');
  const sampleAnalyze = {
    ok: true,
    url: 'https://example.com',
    final_url: 'https://example.com/',
    status_code: 200,
    tier: 'stealth_browser',
    bot_shield_bypassed: true,
    initial_challenge: { vendor: 'cloudflare' },
    challenge: { detected: false },
    content_type: 'text/html',
    metadata: { title: 'Example Page', site_name: 'example.com' },
    headings: ['h1: Example Page'],
    links: [{ url: 'https://example.com/docs', text: 'Docs' }],
    markdown: 'Clean extracted paragraph.',
    truncated: false,
  };
  const md = renderAnalyzeMarkdown(sampleAnalyze);
  assert.match(md, /# Example Page/);
  assert.match(md, /Bot-shield: verified \(cloudflare\)/);
  assert.match(md, /\[Docs\]\(https:\/\/example\.com\/docs\)/);
  assert.equal(md.trim().startsWith('{'), false, 'must render Markdown, not raw JSON');

  const meta = analyzeTool.output.presentationMeta({ url: 'https://example.com' }, sampleAnalyze);
  const card = analyzeTool.presentResult({ url: 'https://example.com' }, { isError: false, meta });
  assert.equal(card.card, 'web');
  assert.equal(card.kind, 'fetch');
  assert.equal(card.statusCode, 200);

  const crawlTool = tools.get('web_crawl');
  const sampleCrawl = {
    ok: true,
    start_url: 'https://example.com/',
    pages_crawled: 1,
    pages: [{ url: 'https://example.com/', status_code: 200, tier: 'http_impersonate', title: 'Example', word_count: 42, markdown: 'Hello world' }],
  };
  const crawlMd = renderCrawlMarkdown(sampleCrawl);
  assert.match(crawlMd, /Crawled 1 page/);
  assert.match(crawlMd, /## 1\. Example/);
  const crawlMeta = crawlTool.output.presentationMeta({ url: 'https://example.com/' }, sampleCrawl);
  const crawlCard = crawlTool.presentResult({ url: 'https://example.com/' }, { isError: false, meta: crawlMeta });
  assert.equal(crawlCard.card, 'web');
  assert.equal(crawlCard.kind, 'search');
  assert.equal(crawlCard.sources.length, 1);
});

test('manual CAPTCHA override is exposed on every tool and shown in the rendered output', async () => {
  const tools = new Map();
  apply({
    web: { registerSearchProvider() {}, registerFetchProvider() {} },
    tools: { register: (t) => tools.set(t.name, t) },
  }, {});

  for (const name of ['web_analyze', 'web_crawl']) {
    const props = tools.get(name).parameters.properties;
    assert.equal(props.interactive_captcha?.type, 'boolean', `${name} must accept interactive_captcha`);
    assert.equal(props.interactive_wait_s?.type, 'integer', `${name} must accept interactive_wait_s`);
  }
  assert.equal(tools.get('web_crawl').parameters.properties.interactive_budget?.type, 'integer');

  const verified = {
    ok: true, url: 'https://example.com', final_url: 'https://example.com/', status_code: 200,
    tier: 'interactive_browser', bot_shield_bypassed: true, verification_status: 'verified_interactively',
    initial_challenge: { detected: true, vendor: 'cloudflare', kind: 'turnstile' },
    challenge: { detected: false, vendor: 'none', kind: 'none' },
    metadata: { title: 'After the check' }, markdown: 'Live text.', truncated: false,
  };
  const md = renderAnalyzeMarkdown(verified);
  assert.match(md, /Bot-shield: verified \(cloudflare\)/);
  assert.match(md, /Override: the person passed the check/);
  assert.doesNotMatch(md, /Verification required/);

  const crawl = renderCrawlMarkdown({
    ok: true, start_url: 'https://example.com/',
    pages: [{ url: 'https://example.com/', status_code: 200, tier: 'interactive_browser', verification_status: 'verified_interactively', markdown: 'x' }],
  });
  assert.match(crawl, /passed by the person/i);

  const failedWindow = renderAnalyzeMarkdown({
    ...verified, tier: 'http_impersonate', bot_shield_bypassed: false,
    verification_status: 'manual_verification_required', override_error: 'Error: no display',
  });
  assert.match(failedWindow, /the visible window failed \(Error: no display\)/);
});

test('captcha-solver transmits API keys exclusively in POST bodies and R007-redacts secrets in errors', async () => {
  const seenCalls = [];
  const secretKey = '2cap_secret_token_987654';
  const solver = createSolver('2captcha', secretKey, {
    transport: async (url, options) => {
      seenCalls.push({ url, options });
      if (url.endsWith('/in.php')) {
        return { status: 200, body: JSON.stringify({ status: 1, request: 'task-42' }) };
      }
      return { status: 200, body: JSON.stringify({ status: 1, request: 'solved-turnstile-token' }) };
    },
  });
  const token = await solveCaptcha(solver, CAPTCHA_TYPES.TURNSTILE, {
    siteKey: '0x4AAA',
    pageUrl: 'https://example.com/login',
  }, { pollInterval: 5, timeout: 1000 });
  assert.equal(token, 'solved-turnstile-token');
  assert.equal(seenCalls.length, 2);
  for (const call of seenCalls) {
    assert.equal(call.url.includes('?'), false, 'URL must not contain query parameters');
    assert.equal(call.url.includes(secretKey), false, 'URL must never expose API key');
    assert.equal(call.options.method, 'POST');
    assert.equal(call.options.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(call.options.body.includes(`key=${secretKey}`), true);
  }

  const failingSolver = createSolver('2captcha', secretKey, {
    transport: async () => ({ status: 200, body: JSON.stringify({ status: 0, request: `ERROR_WRONG_USER_KEY key=${secretKey}` }) }),
  });
  await assert.rejects(
    () => failingSolver.submitTurnstile('0x4AAA', 'https://example.com'),
    (err) => !err.message.includes(secretKey) && err.message.includes('[REDACTED]')
  );
  assert.equal(redactSolverSecrets(`Bearer ${secretKey}`, secretKey), 'Bearer [REDACTED]');
});

test('cookie cache stores, hides and forgets a per-host verified session', async () => {
  const url = 'https://arc-crawler-selftest.invalid/';
  await runCrawlerCommand('cookie_cache', { url, action: 'clear' }, { timeoutMs: 20_000 });
  const set = await runCrawlerCommand('cookie_cache', { url, action: 'set', cookies: { cf_clearance: 'selftest' } }, { timeoutMs: 20_000 });
  assert.equal(set.ok, true);
  assert.deepEqual(set.names, ['cf_clearance']);
  assert.equal('cf_clearance' in set, false, 'cookie values must not leave the cache');

  const off = await runCrawlerCommand('cookie_cache', { url, action: 'get' }, { timeoutMs: 20_000, env: { ARC_COOKIE_CACHE: '0' } });
  assert.equal(off.enabled, false);
  assert.equal(off.count, 0);

  const cleared = await runCrawlerCommand('cookie_cache', { url, action: 'clear' }, { timeoutMs: 20_000 });
  assert.equal(cleared.cleared, 1);
  const after = await runCrawlerCommand('cookie_cache', { url, action: 'get' }, { timeoutMs: 20_000 });
  assert.equal(after.count, 0);
});

test('doctor reports all required open-source crawler dependencies installed', { skip: SKIP_LOCAL_BROWSER ? 'Python crawler stack tested locally' : false }, async () => {
  const res = await runCrawlerCommand('doctor', {});
  assert.equal(res.ok, true);
  for (const dep of ['scrapling', 'curl_cffi', 'patchright', 'trafilatura', 'ddgs', 'bs4', 'lxml', 'markdownify', 'pymupdf']) {
    assert.equal(res.dependencies[dep], true, `missing dependency: ${dep}`);
  }
});

test('Cordis plugin registers arc-crawler search/fetch providers and web_analyze/web_crawl/research tools', () => {
  const searchProviders = new Map();
  const fetchProviders = new Map();
  const tools = new Map();
  const ctx = {
    web: {
      registerSearchProvider: (p) => searchProviders.set(p.id, p),
      registerFetchProvider: (p) => fetchProviders.set(p.id, p),
    },
    tools: {
      register: (t) => tools.set(t.name, t),
    },
  };

  apply(ctx, {});

  assert.equal(searchProviders.has(PROVIDER_ID), true);
  assert.equal(fetchProviders.has(PROVIDER_ID), true);
  assert.equal(searchProviders.get(PROVIDER_ID).available(), true);
  assert.equal(fetchProviders.get(PROVIDER_ID).available(), true);
  assert.equal(tools.has('web_analyze'), true);
  assert.equal(tools.has('web_crawl'), true);
  assert.equal(tools.has('web_investigate'), true);
  assert.equal(tools.has('research_index'), true);
  assert.equal(tools.has('research_buried'), true);
  assert.equal(tools.has('tor_status'), true);
  assert.equal(tools.has('captcha_solve'), true);
});

test('Cordis strict context without direct tools injection mounts providers and defers tool registration via ctx.inject', () => {
  const searchProviders = new Map();
  const fetchProviders = new Map();
  const tools = new Map();
  const ctx = {
    web: {
      registerSearchProvider: (p) => searchProviders.set(p.id, p),
      registerFetchProvider: (p) => fetchProviders.set(p.id, p),
    },
    inject(deps, fn) {
      assert.deepEqual(deps, ['tools']);
      fn({ tools: { register: (t) => tools.set(t.name, t) } });
    },
  };
  Object.defineProperty(ctx, 'tools', {
    get() {
      throw new Error('cannot get property "tools" without inject');
    },
  });

  apply(ctx, {});

  assert.equal(searchProviders.has(PROVIDER_ID), true);
  assert.equal(fetchProviders.has(PROVIDER_ID), true);
  assert.equal(tools.has('web_analyze'), true);
  assert.equal(tools.has('web_crawl'), true);
  assert.equal(tools.has('web_investigate'), true);
  assert.equal(tools.has('research_index'), true);
  assert.equal(tools.has('research_buried'), true);
  assert.equal(tools.has('tor_status'), true);
  assert.equal(tools.has('captcha_solve'), true);
});

test('SSRF guard rejects loopback, private IP, and non-HTTP schemes', async () => {
  const fetcher = createFetchProvider();
  for (const blocked of [
    'http://127.0.0.1:62479/',
    'http://localhost:7424/vertex/v1',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/',
    'file:///C:/Windows/win.ini',
  ]) {
    await assert.rejects(
      () => fetcher.fetch({ url: blocked }),
      (err) => err && err.code === 'WEB_BLOCKED_URL',
      `expected WEB_BLOCKED_URL for ${blocked}`,
    );
  }
});

test('CAPTCHA and bot-shield verifier classifies Cloudflare Turnstile, DataDome, reCAPTCHA, SPA shell, and clean HTML accurately', async () => {
  const cases = [
    {
      name: 'Cloudflare Turnstile',
      input: {
        status_code: 403,
        headers: { 'cf-mitigated': 'challenge', server: 'cloudflare' },
        html: '<html><head><title>Just a moment...</title></head><body><div class="cf-turnstile"></div></body></html>',
      },
      expect: { detected: true, vendor: 'cloudflare', kind: 'turnstile', solvable_auto: true },
    },
    {
      name: 'DataDome CAPTCHA',
      input: {
        status_code: 403,
        headers: { 'x-datadome': 'protected' },
        html: '<html><script src="https://geo.captcha-delivery.com/c.js"></script></html>',
      },
      expect: { detected: true, vendor: 'datadome', kind: 'captcha', solvable_auto: false },
    },
    {
      name: 'Blocking reCAPTCHA wall',
      input: {
        status_code: 403,
        headers: {},
        html: '<html><head><title>Security Check</title></head><body><div class="g-recaptcha"></div></body></html>',
      },
      expect: { detected: true, vendor: 'recaptcha', kind: 'captcha', solvable_auto: false },
    },
    {
      name: 'Clean page with contact form reCAPTCHA should NOT false-positive',
      input: {
        status_code: 200,
        headers: {},
        html: `<html><head><title>Research Documentation</title></head><body><main><p>${'Detailed scientific article body text. '.repeat(40)}</p><div class="g-recaptcha"></div></main></body></html>`,
      },
      expect: { detected: false, vendor: 'none', kind: 'none', solvable_auto: false },
    },
    {
      name: 'Empty JS SPA shell',
      input: {
        status_code: 200,
        headers: {},
        html: '<html><head><title>App</title></head><body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript><script src="/app.js"></script></body></html>',
      },
      expect: { detected: true, vendor: 'spa_js', kind: 'js_render_required', solvable_auto: true },
    },
  ];

  for (const c of cases) {
    const res = await runCrawlerCommand('detect_challenge', c.input);
    assert.equal(res.ok, true);
    assert.equal(res.challenge.detected, c.expect.detected, `${c.name}: detected`);
    assert.equal(res.challenge.vendor, c.expect.vendor, `${c.name}: vendor`);
    assert.equal(res.challenge.kind, c.expect.kind, `${c.name}: kind`);
    assert.equal(res.challenge.solvable_auto, c.expect.solvable_auto, `${c.name}: solvable_auto`);
  }
});

test('source catalog command seeds 42 sources including primary scientific and threat-intel databases and honors the isolated index path', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-crawler-index-'));
  const previous = process.env.ARC_CRAWLER_INDEX;
  process.env.ARC_CRAWLER_INDEX = path.join(directory, 'index.sqlite3');
  try {
    const stats = await runCrawlerCommand('index', { action: 'stats' });
    assert.equal(stats.stats.sources, 42);
    assert.equal(stats.stats.documents, 0);
    const literature = await runCrawlerCommand('index', { action: 'list', category: 'literature' });
    assert.equal(literature.sources.length, 4);
    assert.ok(literature.sources.some((source) => source.id === 'arxiv' && source.enabled === true));
    const financial = await runCrawlerCommand('index', { action: 'list', category: 'financial' });
    assert.equal(financial.sources.length, 4);
    assert.ok(financial.sources.some((source) => source.id === 'sec'));
    assert.ok(financial.sources.every((source) => source.id !== 'bloomberg' || source.enabled === false));
  } finally {
    if (previous === undefined) delete process.env.ARC_CRAWLER_INDEX;
    else process.env.ARC_CRAWLER_INDEX = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('unknown CAPTCHA family returns an explicit unsupported error without network access', async () => {
  await assert.rejects(
    () => runCrawlerCommand('captcha', { provider: '2captcha', apiKey: 'fixture', type: 'funcaptcha', pageUrl: 'https://example.test' }),
    /Unsupported CAPTCHA type: funcaptcha/,
  );
});

test('local instrumented session performs actions, injection, extraction and network capture', { skip: SKIP_LOCAL_BROWSER ? 'Local browser integration tested with the configured crawler runtime' : false }, async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', req.url === '/' ? 'text/html; charset=utf-8' : 'application/json');
    if (req.url === '/') {
      res.end(`<!doctype html><title>Local instrumentation fixture</title>
        <input id="query"><button id="go">Run</button>
        <textarea name="cf-turnstile-response"></textarea><div class="result">initial</div>
        <script>document.querySelector('#go').onclick = () => {
          const value = document.querySelector('#query').value;
          document.querySelector('.result').textContent = value;
          fetch('/api?value=' + encodeURIComponent(value));
        };</script>`);
    } else {
      res.end('{"fixture":true}');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const previous = process.env.ARC_CRAWLER_ALLOW_PRIVATE;
  process.env.ARC_CRAWLER_ALLOW_PRIVATE = '1';
  try {
    const res = await runCrawlerCommand('investigate', {
      url: `http://127.0.0.1:${port}/`,
      allow_private: true,
      real_chrome: false,
      solve_cloudflare: false,
      pool_size: 1,
      timeout_s: 60,
      actions: [
        { type: 'fill', selector: '#query', value: 'research-local' },
        { type: 'click', selector: '#go' },
        { type: 'wait', ms: 300 },
        { type: 'evaluate', script: "() => ({marker: 'local-evaluation'})" },
        { type: 'inject_captcha', kind: 'turnstile', token: 'fixture-token' },
        { type: 'extract', selector: '.result' },
      ],
    }, { timeoutMs: 90_000 });
    assert.equal(res.ok, true);
    assert.equal(res.tier, 'instrumented_session');
    assert.equal(res.actions.completed, 6);
    assert.equal(res.actions.injections[0].fields, 1);
    assert.equal(res.actions.extractions[0].items[0], 'research-local');
    assert.equal(res.actions.evaluations[0].result.marker, 'local-evaluation');
    assert.ok(res.network.some((item) => item.url.includes('/api?value=research-local')));
    assert.equal(JSON.stringify(res).includes('fixture-token'), false);
  } finally {
    if (previous === undefined) delete process.env.ARC_CRAWLER_ALLOW_PRIVATE;
    else process.env.ARC_CRAWLER_ALLOW_PRIVATE = previous;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('live search returns structured sources via keyless open-source engine', { skip: SKIP_LIVE_NET ? 'Set ARC_LIVE_WEB_TESTS=1 for external network scrapes' : false }, async () => {
  const searcher = createSearchProvider();
  const result = await searcher.search({ query: 'Scrapling python github D4Vinci', maxResults: 5 });
  assert.equal(Array.isArray(result.sources), true);
  assert.ok(result.sources.length >= 1, 'expected at least 1 search source');
  assert.ok(result.sources[0].url.startsWith('http'));
  assert.equal(typeof result.truncated, 'boolean');
});

test('live fetch retrieves and analyzes a public page cleanly via Tier 1 TLS HTTP', { skip: SKIP_LIVE_NET ? 'Set ARC_LIVE_WEB_TESTS=1 for external network scrapes' : false }, async () => {
  const fetcher = createFetchProvider();
  const result = await fetcher.fetch({ url: 'https://example.com' });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.kind, 'text');
  assert.match(result.body.content, /Example Domain/i);
});
