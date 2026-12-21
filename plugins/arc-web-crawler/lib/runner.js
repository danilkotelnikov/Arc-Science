/**
 * Native engine runner for arc-web-crawler.
 * Development uses Python. A packaged engine is hash-checked and materialized
 * under Arc's cache because a process cannot execute directly inside app.asar.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ENGINE_DIR = path.join(PLUGIN_ROOT, 'py');
export const ENGINE_SCRIPT = path.join(ENGINE_DIR, 'crawler_engine.py');
export const ENGINE_BINARY = path.join(PLUGIN_ROOT, 'bin', process.platform === 'win32' ? 'arc-crawler-engine.exe' : 'arc-crawler-engine');

const CANDIDATE_PYTHONS = [
  process.env.ARC_WEB_CRAWLER_PYTHON,
  path.join(os.homedir(), 'miniforge3', 'python.exe'),
  path.join(os.homedir(), 'miniconda3', 'python.exe'),
  path.join(os.homedir(), '.arc', 'arc-runtimes', 'arc-primary-runtime', 'dependencies', 'python', 'python.exe'),
  'python',
  'python3',
].filter(Boolean);

let _cachedPython;

function pythonHasCrawlerDeps(executable) {
  try {
    const res = spawnSync(
      executable,
      ['-B', '-c', 'import importlib.util,sys; sys.exit(0 if all(importlib.util.find_spec(m) for m in ("scrapling","curl_cffi","ddgs")) else 1)'],
      { stdio: 'ignore', timeout: 5000, windowsHide: true },
    );
    return res.status === 0;
  } catch {
    return false;
  }
}

export function resolvePythonExecutable(override) {
  if (override && typeof override === 'string' && override.trim()) return override.trim();
  if (_cachedPython) return _cachedPython;
  const existing = [];
  for (const candidate of CANDIDATE_PYTHONS) {
    if (candidate === 'python' || candidate === 'python3') {
      existing.push(candidate);
      continue;
    }
    try {
      if (fs.existsSync(candidate)) existing.push(candidate);
    } catch {
      // Keep trying.
    }
  }
  for (const candidate of existing) {
    if (pythonHasCrawlerDeps(candidate)) {
      _cachedPython = candidate;
      return candidate;
    }
  }
  _cachedPython = existing[0] || 'python';
  return _cachedPython;
}

export function createWebError(message, code = 'WEB_PROVIDER_ERROR', cause) {
  const err = new Error(message, cause !== undefined ? { cause } : undefined);
  err.name = 'WebError';
  err.code = code;
  return err;
}

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

export function materializePackagedEngine() {
  const bytes = fs.readFileSync(ENGINE_BINARY);
  const expected = sha256(bytes);
  const directory = path.join(os.homedir(), '.arc', 'cache', 'arc-web-crawler', 'bin');
  const executable = path.join(directory, `${expected}${process.platform === 'win32' ? '.exe' : ''}`);
  fs.mkdirSync(directory, { recursive: true });
  let valid = false;
  if (fs.existsSync(executable)) {
    try {
      valid = sha256(fs.readFileSync(executable)) === expected;
    } catch {
      valid = false;
    }
  }
  if (!valid) {
    const temporary = `${executable}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, bytes, { mode: 0o700 });
    fs.rmSync(executable, { force: true });
    fs.renameSync(temporary, executable);
    if (sha256(fs.readFileSync(executable)) !== expected) {
      throw createWebError('materialized crawler engine failed its SHA-256 check', 'WEB_ENGINE_INTEGRITY');
    }
  }
  return executable;
}

export function materializePythonSources() {
  const inAsar = PLUGIN_ROOT.includes('.asar') && !PLUGIN_ROOT.includes('.asar.unpacked');
  if (!inAsar) return ENGINE_SCRIPT;
  const srcDir = path.join(PLUGIN_ROOT, 'py');
  const outDir = path.join(os.homedir(), '.arc', 'cache', 'arc-web-crawler', 'py');
  fs.mkdirSync(outDir, { recursive: true });
  for (const name of ['crawler_engine.py', 'instrumentation.py', 'source_registry.py', 'download_engine.py']) {
    const srcFile = path.join(srcDir, name);
    if (!fs.existsSync(srcFile)) continue;
    const bytes = fs.readFileSync(srcFile);
    const dstFile = path.join(outDir, name);
    let same = false;
    if (fs.existsSync(dstFile)) {
      try {
        same = sha256(fs.readFileSync(dstFile)) === sha256(bytes);
      } catch {
        same = false;
      }
    }
    if (!same) fs.writeFileSync(dstFile, bytes);
  }
  return path.join(outDir, 'crawler_engine.py');
}

export function resolveEngine(options = {}) {
  const preference = options.engine || process.env.ARC_WEB_CRAWLER_ENGINE || 'auto';
  const hasBinary = fs.existsSync(ENGINE_BINARY);
  const hasSource = fs.existsSync(ENGINE_SCRIPT);
  if (preference === 'binary') {
    if (!hasBinary) {
      throw createWebError(`packaged crawler engine is missing: ${ENGINE_BINARY}`, 'WEB_ENGINE_MISSING');
    }
    return { executable: materializePackagedEngine(), args: [], packaged: true };
  }
  if (preference === 'python') {
    if (!hasSource) {
      throw createWebError(`Python crawler sources missing under ${ENGINE_DIR}`, 'WEB_ENGINE_MISSING');
    }
    const executable = resolvePythonExecutable(options.pythonPath);
    const scriptPath = materializePythonSources();
    const isBundledArcPython = executable.toLowerCase().includes('arc-runtimes');
    const pyFlags = isBundledArcPython ? ['-s', '-B', '-X', 'utf8', scriptPath] : ['-B', '-X', 'utf8', scriptPath];
    return { executable, args: pyFlags, packaged: false };
  }
  // Auto mode: prefer packaged engine when Python sources are absent (e.g. inside app.asar),
  // and use probed Python sources in development checkouts where py/crawler_engine.py is present.
  if (hasSource) {
    const executable = resolvePythonExecutable(options.pythonPath);
    const scriptPath = materializePythonSources();
    const isBundledArcPython = executable.toLowerCase().includes('arc-runtimes');
    const pyFlags = isBundledArcPython ? ['-s', '-B', '-X', 'utf8', scriptPath] : ['-B', '-X', 'utf8', scriptPath];
    return { executable, args: pyFlags, packaged: false };
  }
  if (hasBinary) {
    return { executable: materializePackagedEngine(), args: [], packaged: true };
  }
  throw createWebError(`Python crawler sources missing under ${ENGINE_DIR} and packaged engine missing at ${ENGINE_BINARY}`, 'WEB_ENGINE_MISSING');
}

export function isEngineAvailable(pythonPath) {
  if (fs.existsSync(ENGINE_BINARY)) return true;
  if (!fs.existsSync(ENGINE_SCRIPT)) return false;
  const py = resolvePythonExecutable(pythonPath);
  if (py === 'python' || py === 'python3') return true;
  return fs.existsSync(py);
}

export function runCrawlerCommand(command, payload, options = {}) {
  const {
    signal,
    timeoutMs = 55_000,
    pythonPath,
    env: extraEnv,
  } = options;
  if (signal?.aborted) {
    return Promise.reject(createWebError('web operation aborted', 'WEB_ABORTED', signal.reason));
  }

  if (command === 'captcha') {
    return (async () => {
      const { createSolver, solveCaptcha } = await import('./captcha-solver.mjs');
      const provider = payload.provider || process.env.ARC_CAPTCHA_PROVIDER || '2captcha';
      const apiKey = payload.apiKey || process.env.ARC_CAPTCHA_API_KEY || '';
      const solver = createSolver(provider, apiKey);
      const token = await solveCaptcha(solver, payload.type, payload, { timeout: Math.max(1000, timeoutMs - 5000) });
      return { ok: true, token };
    })();
  }
  const engine = resolveEngine({ pythonPath, engine: options.engine });
  const requestJson = JSON.stringify({ command, payload });
  const browsersPath = [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright'), path.join(os.homedir(), '.cache', 'ms-playwright')]
    .find((candidate) => candidate && fs.existsSync(candidate));
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    const child = spawn(engine.executable, engine.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONDONTWRITEBYTECODE: '1',
        ...(browsersPath ? { PLAYWRIGHT_BROWSERS_PATH: browsersPath } : {}),
        ...extraEnv,
      },
    });

    const killChild = () => {
      try {
        if (!child.killed) child.kill('SIGTERM');
      } catch {
        // Ignore process cleanup errors.
      }
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL');
        } catch {
          // Ignore process cleanup errors.
        }
      }, 1500).unref?.();
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(value);
    };
    const onAbort = () => {
      killChild();
      finish(createWebError('web operation aborted', 'WEB_ABORTED', signal.reason));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killChild();
          finish(createWebError(`arc-web-crawler "${command}" timed out after ${timeoutMs}ms`, 'WEB_FETCH_TIMEOUT'));
        }, timeoutMs)
      : null;
    timer?.unref?.();
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', (error) => {
      finish(createWebError(`failed to start arc-web-crawler engine: ${error.message}`, 'WEB_PROVIDER_ERROR', error));
    });
    child.on('close', (code) => {
      if (settled) return;
      if (timedOut) {
        finish(createWebError(`arc-web-crawler "${command}" timed out after ${timeoutMs}ms`, 'WEB_FETCH_TIMEOUT'));
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (!stdout) {
        finish(createWebError(
          `arc-web-crawler "${command}" exited with code ${code}${stderr ? `: ${stderr.slice(0, 600)}` : ''}`,
          'WEB_PROVIDER_ERROR',
        ));
        return;
      }
      let parsed;
      try {
        const lines = stdout.split(/\r?\n/).filter((line) => line.trim().startsWith('{'));
        parsed = JSON.parse(lines.at(-1) ?? stdout);
      } catch (parseErr) {
        finish(createWebError(`arc-web-crawler returned invalid JSON: ${stdout.slice(0, 400)}`, 'WEB_PROVIDER_ERROR', parseErr));
        return;
      }
      if (!parsed || parsed.ok === false) {
        const errCode = typeof parsed?.code === 'string' && parsed.code ? parsed.code : 'WEB_PROVIDER_ERROR';
        const errMsg = typeof parsed?.error === 'string' && parsed.error
          ? parsed.error
          : `arc-web-crawler "${command}" failed`;
        finish(createWebError(errMsg, errCode));
        return;
      }
      finish(null, parsed);
    });
    try {
      child.stdin.write(requestJson, 'utf8');
      child.stdin.end();
    } catch (writeErr) {
      finish(createWebError(`failed to send payload to arc-web-crawler: ${writeErr.message}`, 'WEB_PROVIDER_ERROR', writeErr));
    }
  });
}
