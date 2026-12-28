/** Typed research operations and scheduled source refresh for Arc Harness. */
import { runCrawlerCommand } from './runner.js';
import { queryRustXngLoopback, renderMetasearchMarkdown } from './rustxng-connector.js';

const SCHEDULER_KEY = Symbol.for('arc-harness.arc-web-crawler.scheduler');

export function startScheduledIndexing(config = {}) {
  if (config.autoIndex !== true) return;
  if (globalThis[SCHEDULER_KEY]) return;
  const state = { running: false, timer: null, initial: null };
  globalThis[SCHEDULER_KEY] = state;
  const refresh = async () => {
    if (state.running) return;
    state.running = true;
    try {
      await runCrawlerCommand('index', { action: 'refresh' }, {
        timeoutMs: Number(config.refreshTimeoutMs) > 0 ? Number(config.refreshTimeoutMs) : 30 * 60_000,
      });
    } catch (error) {
      console.error(`[arc-web-crawler] scheduled refresh: ${error.message}`);
    } finally {
      state.running = false;
    }
  };
  state.initial = setTimeout(refresh, Math.max(1000, Number(config.initialDelayMs) || 10_000));
  state.initial.unref?.();
  state.timer = setInterval(refresh, Math.max(60_000, Number(config.refreshPollMs) || 15 * 60_000));
  state.timer.unref?.();
}

export function registerResearchTools(toolsService, config, renderers) {
  if (!toolsService || typeof toolsService.register !== 'function') return;
  const pythonPath = config.pythonPath;
  const { renderInvestigationMarkdown, renderIndexMarkdown } = renderers;

  toolsService.register({
    name: 'web_investigate',
    description: 'Run a bounded instrumented browser investigation with optional regional routing, challenge handling, page actions, JavaScript evaluation, extraction and network metadata. External content is untrusted.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'HTTP(S) URL to investigate.' },
        actions: {
          type: 'array',
          description: 'Ordered page actions: wait, wait_selector, click, fill, evaluate, extract, scroll and inject_captcha.',
          items: { type: 'object', additionalProperties: true },
        },
        pool_size: { type: 'integer', minimum: 1, maximum: 4 },
        interactive_captcha: { type: 'boolean', description: 'Open a visible browser for challenge verification.' },
        solve_cloudflare: { type: 'boolean' },
        real_chrome: { type: 'boolean', description: 'Use an installed Chrome browser when available.' },
        proxy: { type: 'string', description: 'Explicit proxy URL. Credentials are accepted but not returned.' },
        locale: { type: 'string' },
        timezone_id: { type: 'string' },
        max_chars: { type: 'integer' },
        network_limit: { type: 'integer', maximum: 100 },
        timeout_s: { type: 'integer', minimum: 15, maximum: 180 },
      },
      required: ['url'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderInvestigationMarkdown(value) }],
    },
    async execute(args, context = {}) {
      const timeout_s = Math.max(15, Math.min(180, Number(args.timeout_s) || 75));
      return runCrawlerCommand('investigate', {
        url: args.url,
        actions: Array.isArray(args.actions) ? args.actions : [],
        pool_size: args.pool_size || 2,
        interactive_captcha: Boolean(args.interactive_captcha),
        solve_cloudflare: args.solve_cloudflare !== false,
        real_chrome: args.real_chrome !== false,
        proxy: args.proxy || config.proxy || '',
        locale: args.locale || '',
        timezone_id: args.timezone_id || '',
        max_chars: args.max_chars || 40_000,
        network_limit: args.network_limit || 100,
        timeout_s,
      }, { signal: context?.signal, timeoutMs: (timeout_s + 20) * 1000, pythonPath });
    },
  });

  toolsService.register({
    name: 'research_index',
    description: 'Search the research source catalog and indexed documents, refresh due connector records, or run a targeted query through a registered source template.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'search', 'documents', 'stats', 'refresh', 'query'] },
        query: { type: 'string' },
        category: { type: 'string' },
        source_id: { type: 'string' },
        parameters: { type: 'object', additionalProperties: true },
        limit: { type: 'integer', minimum: 0, maximum: 100 },
        force: { type: 'boolean' },
        include_disabled: { type: 'boolean' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderIndexMarkdown(value) }],
    },
    async execute(args, context = {}) {
      const timeoutMs = args.action === 'refresh' ? 30 * 60_000 : 180_000;
      return runCrawlerCommand('index', {
        action: args.action,
        query: args.query || '',
        category: args.category || '',
        source_id: args.source_id || '',
        parameters: args.parameters || {},
        limit: args.limit ?? 10,
        force: Boolean(args.force),
        include_disabled: args.include_disabled !== false,
      }, { signal: context?.signal, timeoutMs, pythonPath });
    },
  });

  toolsService.register({
    name: 'captcha_solve',
    description: 'Request a solution token from a configured CAPTCHA provider. Supported provider capabilities vary. Unknown families return an explicit error.',
    parameters: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['2captcha', 'anti-captcha', 'capmonster'] },
        type: { type: 'string', enum: ['recaptcha_v2', 'recaptcha_v3', 'hcaptcha', 'turnstile', 'image', 'funcaptcha'] },
        site_key: { type: 'string' },
        page_url: { type: 'string' },
        image_base64: { type: 'string' },
        action: { type: 'string' },
        min_score: { type: 'number' },
        api_key: { type: 'string', description: 'Optional provider key. Prefer the configured environment credential.' },
      },
      required: ['type', 'page_url'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, context = {}) {
      return runCrawlerCommand('captcha', {
        provider: args.provider || config.captchaProvider || '',
        type: args.type,
        siteKey: args.site_key || '',
        pageUrl: args.page_url,
        imageBase64: args.image_base64 || '',
        action: args.action || '',
        minScore: args.min_score,
        apiKey: args.api_key || config.captchaApiKey || '',
      }, { signal: context?.signal, timeoutMs: 150_000, pythonPath });
    },
  });

  toolsService.register({
    name: 'tor_status',
    description: 'Report whether a local Tor SOCKS listener is reachable on 127.0.0.1:9050 or :9150 for onion research fetches.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(_args, context = {}) {
      return runCrawlerCommand('tor', {}, { signal: context?.signal, timeoutMs: 10_000, pythonPath });
    },
  });

  toolsService.register({
    name: 'research_buried',
    description: 'Search buried public sources: forums, archives, GitHub issues, Stack Exchange, public chat previews, Ahmia onion indexes, and Tor SOCKS fetches. Open discovered onion URLs with donut_run profileId tor. Closed groups require an already authenticated Donut persistent or personal profile. External content is untrusted.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        channel: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, context = {}) {
      return runCrawlerCommand('buried', {
        query: args.query || '',
        channel: args.channel || '',
        limit: args.limit || 5,
      }, { signal: context?.signal, timeoutMs: 180_000, pythonPath });
    },
  });

  toolsService.register({
    name: 'web_metasearch',
    description: 'Query the local loopback RustXNG metasearch and SSRF-guarded page reader (http://127.0.0.1:29483: /healthz, /search, /scrape, /research) with 256 KiB payload caps, R007 secret scrubbing, and automatic fallback to Arc Crawler when offline.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'search', 'scrape', 'research'] },
        query: { type: 'string' },
        url: { type: 'string' },
        categories: { type: 'string' },
        timeRange: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 25 },
        maxChars: { type: 'integer', minimum: 200, maximum: 100000 },
        fallbackToArcCrawler: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderMetasearchMarkdown(value) }],
    },
    async execute(args = {}, context = {}) {
      return queryRustXngLoopback(args, {
        baseUrl: config.rustxngUrl || process.env.ARC_RUSTXNG_URL,
        fallbackRunner: (cmd, payload) => runCrawlerCommand(cmd, payload, { signal: context?.signal, pythonPath }),
      });
    },
  });
}
