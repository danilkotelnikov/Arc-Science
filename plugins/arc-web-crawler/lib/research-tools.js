/** Typed research operations and scheduled source refresh for Arc Harness. */
import { runCrawlerCommand } from './runner.js';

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
}
