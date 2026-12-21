// Arc CAPTCHA Solver - Unified CAPTCHA solving API for Arc Harness.
// Supports 2Captcha, Anti-Captcha, and CapMonster APIs via POST bodies (never GET query keys)
// with fail-closed R007 credential redaction across all error paths.

import https from 'node:https';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

export const SOLVER_PROVIDERS = {
  '2captcha': {
    name: '2Captcha',
    submitUrl: 'https://2captcha.com/in.php',
    resultUrl: 'https://2captcha.com/res.php',
    balanceUrl: 'https://2captcha.com/res.php',
  },
  'anti-captcha': {
    name: 'Anti-Captcha',
    submitUrl: 'https://api.anti-captcha.com/createTask',
    resultUrl: 'https://api.anti-captcha.com/getTaskResult',
    balanceUrl: 'https://api.anti-captcha.com/getBalance',
  },
  'capmonster': {
    name: 'CapMonster',
    submitUrl: 'https://api.capmonster.cloud/createTask',
    resultUrl: 'https://api.capmonster.cloud/getTaskResult',
    balanceUrl: 'https://api.capmonster.cloud/getBalance',
  },
};

export const CAPTCHA_TYPES = {
  RECAPTCHA_V2: 'recaptcha_v2',
  RECAPTCHA_V3: 'recaptcha_v3',
  HCAPTCHA: 'hcaptcha',
  TURNSTILE: 'turnstile',
  IMAGE: 'image',
  FUNCAPTCHA: 'funcaptcha',
};

const DEFAULT_TIMEOUT = 120000;
const DEFAULT_POLL_INTERVAL = 5000;

export function redactSolverSecrets(text, extraSecret = '') {
  let out = String(text ?? '');
  const secret = String(extraSecret || '').trim();
  if (secret.length >= 4) {
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join('[REDACTED]');
  }
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\b((?:api[_-]?key|clientkey|key|token|password|proxypassword)\s*[=:]\s*)(['"]?)[^\s&'",;]+(\2)/gi, '$1$2[REDACTED]$3');
  return out;
}

function defaultTransport(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const protocol = parsed.protocol === 'https:' ? https : http;

    const req = protocol.request(url, {
      method: options.method || 'POST',
      headers: options.headers || {},
      timeout: options.timeout || 30000,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });

    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

async function postJson(url, data, transport = defaultTransport, secret = '') {
  const body = JSON.stringify(data);
  try {
    const res = await transport(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      body,
    });
    return JSON.parse(res.body);
  } catch (err) {
    throw new Error(redactSolverSecrets(err?.message || String(err), secret));
  }
}

export async function postForm(baseUrl, params, transport = defaultTransport, secret = '') {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null) form.set(key, String(value));
  }
  const body = form.toString();
  try {
    const res = await transport(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
      body,
    });
    return res.body;
  } catch (err) {
    throw new Error(redactSolverSecrets(err?.message || String(err), secret));
  }
}

class TwoCaptchaSolver {
  constructor(apiKey, { transport = defaultTransport } = {}) {
    this.apiKey = apiKey;
    this.transport = transport;
    this.provider = SOLVER_PROVIDERS['2captcha'];
  }

  _fail(prefix, detail) {
    throw new Error(redactSolverSecrets(`${prefix}: ${detail}`, this.apiKey));
  }

  async getBalance() {
    const result = await postForm(this.provider.balanceUrl, { key: this.apiKey, action: 'getbalance' }, this.transport, this.apiKey);
    if (result.startsWith('ERROR_')) {
      this._fail('2Captcha balance error', result);
    }
    return parseFloat(result);
  }

  async submitRecaptchaV2(siteKey, pageUrl, options = {}) {
    const params = {
      key: this.apiKey,
      method: 'userrecaptcha',
      googlekey: siteKey,
      pageurl: pageUrl,
      json: 1,
    };
    if (options.invisible) params.invisible = 1;
    if (options.enterprise) params.enterprise = 1;
    if (options.proxy) {
      params.proxy = options.proxy;
      params.proxytype = options.proxyType || 'HTTP';
    }

    const result = await postForm(this.provider.submitUrl, params, this.transport, this.apiKey);
    const data = JSON.parse(result);
    if (data.status !== 1) {
      this._fail('2Captcha submit error', data.request);
    }
    return data.request;
  }

  async submitRecaptchaV3(siteKey, pageUrl, action, minScore = 0.3) {
    const params = {
      key: this.apiKey,
      method: 'userrecaptcha',
      googlekey: siteKey,
      pageurl: pageUrl,
      version: 'v3',
      action,
      min_score: minScore,
      json: 1,
    };

    const result = await postForm(this.provider.submitUrl, params, this.transport, this.apiKey);
    const data = JSON.parse(result);
    if (data.status !== 1) {
      this._fail('2Captcha submit error', data.request);
    }
    return data.request;
  }

  async submitHCaptcha(siteKey, pageUrl, options = {}) {
    const params = {
      key: this.apiKey,
      method: 'hcaptcha',
      sitekey: siteKey,
      pageurl: pageUrl,
      json: 1,
    };
    if (options.proxy) {
      params.proxy = options.proxy;
      params.proxytype = options.proxyType || 'HTTP';
    }

    const result = await postForm(this.provider.submitUrl, params, this.transport, this.apiKey);
    const data = JSON.parse(result);
    if (data.status !== 1) {
      this._fail('2Captcha submit error', data.request);
    }
    return data.request;
  }

  async submitTurnstile(siteKey, pageUrl, options = {}) {
    const params = {
      key: this.apiKey,
      method: 'turnstile',
      sitekey: siteKey,
      pageurl: pageUrl,
      json: 1,
    };
    if (options.action) params.action = options.action;
    if (options.data) params.data = options.data;

    const result = await postForm(this.provider.submitUrl, params, this.transport, this.apiKey);
    const data = JSON.parse(result);
    if (data.status !== 1) {
      this._fail('2Captcha submit error', data.request);
    }
    return data.request;
  }

  async submitImage(imageBase64, options = {}) {
    const params = {
      key: this.apiKey,
      method: 'base64',
      body: imageBase64,
      json: 1,
    };
    if (options.caseSensitive) params.regsense = 1;
    if (options.numeric) params.numeric = options.numeric;
    if (options.minLength) params.min_len = options.minLength;
    if (options.maxLength) params.max_len = options.maxLength;

    const result = await postForm(this.provider.submitUrl, params, this.transport, this.apiKey);
    const data = JSON.parse(result);
    if (data.status !== 1) {
      this._fail('2Captcha submit error', data.request);
    }
    return data.request;
  }

  async getResult(taskId) {
    const params = {
      key: this.apiKey,
      action: 'get',
      id: taskId,
      json: 1,
    };

    const result = await postForm(this.provider.resultUrl, params, this.transport, this.apiKey);
    const data = JSON.parse(result);

    if (data.status === 0) {
      if (data.request === 'CAPCHA_NOT_READY') {
        return { ready: false };
      }
      this._fail('2Captcha result error', data.request);
    }

    return { ready: true, solution: data.request };
  }

  async reportBad(taskId) {
    await postForm(this.provider.resultUrl, {
      key: this.apiKey,
      action: 'reportbad',
      id: taskId,
    }, this.transport, this.apiKey);
  }

  async reportGood(taskId) {
    await postForm(this.provider.resultUrl, {
      key: this.apiKey,
      action: 'reportgood',
      id: taskId,
    }, this.transport, this.apiKey);
  }
}

class AntiCaptchaSolver {
  constructor(apiKey, { transport = defaultTransport } = {}) {
    this.apiKey = apiKey;
    this.transport = transport;
    this.provider = SOLVER_PROVIDERS['anti-captcha'];
  }

  _fail(prefix, detail) {
    throw new Error(redactSolverSecrets(`${prefix}: ${detail}`, this.apiKey));
  }

  async getBalance() {
    const result = await postJson(this.provider.balanceUrl, { clientKey: this.apiKey }, this.transport, this.apiKey);
    if (result.errorId !== 0) {
      this._fail('Anti-Captcha balance error', result.errorCode);
    }
    return result.balance;
  }

  async submitRecaptchaV2(siteKey, pageUrl, options = {}) {
    const task = {
      type: options.enterprise ? 'RecaptchaV2EnterpriseTaskProxyless' : 'RecaptchaV2TaskProxyless',
      websiteURL: pageUrl,
      websiteKey: siteKey,
    };
    if (options.invisible) task.isInvisible = true;
    if (options.proxy) {
      task.type = options.enterprise ? 'RecaptchaV2EnterpriseTask' : 'RecaptchaV2Task';
      this._addProxyToTask(task, options);
    }

    const result = await postJson(this.provider.submitUrl, { clientKey: this.apiKey, task }, this.transport, this.apiKey);
    if (result.errorId !== 0) {
      this._fail('Anti-Captcha submit error', result.errorCode);
    }
    return result.taskId;
  }

  async submitRecaptchaV3(siteKey, pageUrl, action, minScore = 0.3) {
    const task = {
      type: 'RecaptchaV3TaskProxyless',
      websiteURL: pageUrl,
      websiteKey: siteKey,
      pageAction: action,
      minScore,
    };

    const result = await postJson(this.provider.submitUrl, { clientKey: this.apiKey, task }, this.transport, this.apiKey);
    if (result.errorId !== 0) {
      this._fail('Anti-Captcha submit error', result.errorCode);
    }
    return result.taskId;
  }

  async submitHCaptcha(siteKey, pageUrl, options = {}) {
    const task = {
      type: 'HCaptchaTaskProxyless',
      websiteURL: pageUrl,
      websiteKey: siteKey,
    };
    if (options.proxy) {
      task.type = 'HCaptchaTask';
      this._addProxyToTask(task, options);
    }

    const result = await postJson(this.provider.submitUrl, { clientKey: this.apiKey, task }, this.transport, this.apiKey);
    if (result.errorId !== 0) {
      this._fail('Anti-Captcha submit error', result.errorCode);
    }
    return result.taskId;
  }

  async submitTurnstile(siteKey, pageUrl, options = {}) {
    const task = {
      type: 'TurnstileTaskProxyless',
      websiteURL: pageUrl,
      websiteKey: siteKey,
    };
    if (options.action) task.action = options.action;
    if (options.proxy) {
      task.type = 'TurnstileTask';
      this._addProxyToTask(task, options);
    }

    const result = await postJson(this.provider.submitUrl, { clientKey: this.apiKey, task }, this.transport, this.apiKey);
    if (result.errorId !== 0) {
      this._fail('Anti-Captcha submit error', result.errorCode);
    }
    return result.taskId;
  }

  async submitImage(imageBase64, options = {}) {
    const task = {
      type: 'ImageToTextTask',
      body: imageBase64,
    };
    if (options.caseSensitive) task.case = true;
    if (options.numeric === 1) task.numeric = 1;
    if (options.minLength) task.minLength = options.minLength;
    if (options.maxLength) task.maxLength = options.maxLength;

    const result = await postJson(this.provider.submitUrl, { clientKey: this.apiKey, task }, this.transport, this.apiKey);
    if (result.errorId !== 0) {
      this._fail('Anti-Captcha submit error', result.errorCode);
    }
    return result.taskId;
  }

  async getResult(taskId) {
    const result = await postJson(this.provider.resultUrl, { clientKey: this.apiKey, taskId }, this.transport, this.apiKey);

    if (result.errorId !== 0) {
      this._fail('Anti-Captcha result error', result.errorCode);
    }

    if (result.status === 'processing') {
      return { ready: false };
    }

    const solution = result.solution;
    if (solution.gRecaptchaResponse) return { ready: true, solution: solution.gRecaptchaResponse };
    if (solution.token) return { ready: true, solution: solution.token };
    if (solution.text) return { ready: true, solution: solution.text };
    return { ready: true, solution };
  }

  async reportBad(taskId) {
    await postJson('https://api.anti-captcha.com/reportIncorrectImageCaptcha', {
      clientKey: this.apiKey,
      taskId,
    }, this.transport, this.apiKey);
  }

  async reportGood() {}

  _addProxyToTask(task, options) {
    task.proxyType = options.proxyType || 'http';
    task.proxyAddress = options.proxyAddress;
    task.proxyPort = options.proxyPort;
    if (options.proxyLogin) task.proxyLogin = options.proxyLogin;
    if (options.proxyPassword) task.proxyPassword = options.proxyPassword;
  }
}

export function createSolver(provider, apiKey, options = {}) {
  if (!apiKey) {
    throw new Error('API key is required');
  }

  switch (String(provider || '').toLowerCase()) {
    case '2captcha':
      return new TwoCaptchaSolver(apiKey, options);
    case 'anti-captcha':
    case 'anticaptcha':
      return new AntiCaptchaSolver(apiKey, options);
    case 'capmonster': {
      const solver = new AntiCaptchaSolver(apiKey, options);
      solver.provider = SOLVER_PROVIDERS.capmonster;
      return solver;
    }
    default:
      throw new Error(`Unknown CAPTCHA provider: ${provider}`);
  }
}

export async function solveCaptcha(solver, type, params, options = {}) {
  const timeout = options.timeout || DEFAULT_TIMEOUT;
  const pollInterval = options.pollInterval || DEFAULT_POLL_INTERVAL;
  const startTime = Date.now();
  const secret = solver?.apiKey || '';

  try {
    let taskId;
    switch (type) {
      case CAPTCHA_TYPES.RECAPTCHA_V2:
        taskId = await solver.submitRecaptchaV2(params.siteKey, params.pageUrl, params);
        break;
      case CAPTCHA_TYPES.RECAPTCHA_V3:
        taskId = await solver.submitRecaptchaV3(params.siteKey, params.pageUrl, params.action, params.minScore);
        break;
      case CAPTCHA_TYPES.HCAPTCHA:
        taskId = await solver.submitHCaptcha(params.siteKey, params.pageUrl, params);
        break;
      case CAPTCHA_TYPES.TURNSTILE:
        taskId = await solver.submitTurnstile(params.siteKey, params.pageUrl, params);
        break;
      case CAPTCHA_TYPES.IMAGE:
        taskId = await solver.submitImage(params.imageBase64, params);
        break;
      default:
        throw new Error(`Unsupported CAPTCHA type: ${type}`);
    }

    while (Date.now() - startTime < timeout) {
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
      const result = await solver.getResult(taskId);
      if (result.ready) return result.solution;
    }

    throw new Error('CAPTCHA solving timeout');
  } catch (err) {
    throw new Error(redactSolverSecrets(err?.message || String(err), secret));
  }
}

export async function solve(type, params, options = {}) {
  const provider = process.env.ARC_CAPTCHA_PROVIDER || '2captcha';
  const apiKey = process.env.ARC_CAPTCHA_API_KEY;

  if (!apiKey) {
    throw new Error('ARC_CAPTCHA_API_KEY environment variable is required');
  }

  const solver = createSolver(provider, apiKey, options);
  return solveCaptcha(solver, type, params, options);
}

const CLOUDFLARE_SIGNATURES = [
  'cf-browser-verification',
  'cf_chl_prog',
  'cf-turnstile',
  '__cf_bm',
  'cf_clearance',
  'cloudflare',
  'checking your browser',
  'just a moment',
  'ray id:',
  'performance & security by cloudflare',
  'enable javascript and cookies',
  'ddos protection by cloudflare',
  'attention required!',
  'blocked by cloudflare',
];

const CLOUDFLARE_HEADERS = [
  'cf-ray',
  'cf-cache-status',
  'cf-request-id',
  'server: cloudflare',
];

export function detectCloudflare(response) {
  const result = { detected: false, type: null, details: {} };
  if (!response) return result;

  const headers = response.headers || {};
  const headerStr = Object.entries(headers)
    .map(([k, v]) => `${k.toLowerCase()}: ${String(v).toLowerCase()}`)
    .join('\n');

  for (const sig of CLOUDFLARE_HEADERS) {
    if (headerStr.includes(sig.toLowerCase())) {
      result.detected = true;
      result.details.headerMatch = sig;
      break;
    }
  }

  if (response.status === 403 || response.status === 503) {
    result.details.challengeStatus = response.status;
  }

  const bodyRaw = String(response.body || '');
  const body = bodyRaw.toLowerCase();
  for (const sig of CLOUDFLARE_SIGNATURES) {
    if (body.includes(sig.toLowerCase())) {
      result.detected = true;
      result.type = identifyCloudflareType(body);
      result.details.bodyMatch = sig;
      break;
    }
  }

  const turnstileMatch = bodyRaw.match(/data-sitekey="([^"]+)"/i);
  if (turnstileMatch) {
    result.details.turnstileSiteKey = turnstileMatch[1];
    result.type = 'turnstile';
  }

  const rayMatch = bodyRaw.match(/ray id[:\s]+([a-f0-9]+)/i);
  if (rayMatch) {
    result.details.rayId = rayMatch[1];
  }

  return result;
}

function identifyCloudflareType(body) {
  if (body.includes('cf-turnstile') || body.includes('turnstile')) return 'turnstile';
  if (body.includes('cf-browser-verification') || body.includes('cf_chl_prog')) return 'javascript_challenge';
  if (body.includes('blocked') || body.includes('attention required')) return 'blocked';
  if (body.includes('ddos protection')) return 'ddos_protection';
  return 'unknown';
}

export async function bypassCloudflare(url, options = {}) {
  const detection = options.detection || {};

  if (detection.type === 'turnstile' && detection.details?.turnstileSiteKey) {
    const provider = options.provider || process.env.ARC_CAPTCHA_PROVIDER || '2captcha';
    const apiKey = options.apiKey || process.env.ARC_CAPTCHA_API_KEY;

    if (!apiKey) {
      return { success: false, cookies: [], token: null, error: 'Missing CAPTCHA API key' };
    }

    try {
      const solver = createSolver(provider, apiKey, options);
      const token = await solveCaptcha(solver, CAPTCHA_TYPES.TURNSTILE, {
        siteKey: detection.details.turnstileSiteKey,
        pageUrl: url,
      }, options);
      return { success: true, cookies: [], token };
    } catch (error) {
      return { success: false, cookies: [], token: null, error: redactSolverSecrets(error.message, apiKey) };
    }
  }

  if (detection.type === 'javascript_challenge') {
    return {
      success: false,
      cookies: [],
      token: null,
      error: 'JavaScript challenge requires interactive_captcha mode',
      requiresInteractive: true,
    };
  }

  if (detection.type === 'blocked') {
    return {
      success: false,
      cookies: [],
      token: null,
      error: 'Request blocked by Cloudflare',
    };
  }

  return { success: false, cookies: [], token: null, error: 'Unknown protection type' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const assert = (cond, msg) => { if (!cond) { console.error(`FAIL: ${msg}`); process.exitCode = 1; } };
  assert(SOLVER_PROVIDERS['2captcha'].name === '2Captcha', '2Captcha provider config');
  assert(!SOLVER_PROVIDERS['2captcha'].balanceUrl.includes('?'), '2Captcha balanceUrl has no query params');
  assert(CAPTCHA_TYPES.TURNSTILE === 'turnstile', 'Turnstile type constant');
  const redacted = redactSolverSecrets('Error with key=supersecretkey123', 'supersecretkey123');
  assert(!redacted.includes('supersecretkey123'), 'R007 secret redaction');
  console.log(process.exitCode ? 'captcha-solver: FAIL' : 'captcha-solver: all checks pass');
}
