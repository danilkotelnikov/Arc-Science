#!/usr/bin/env node
// Arc Harness installer wizard companion server.
// Windows/Linux host: serves the wizard UI, reads local sessions, pairs phones via QR,
// and runs native Rust builds. Pure Node.js (>=20), no external packages.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const QRCode = require('./vendor/qrcode/lib/core/qrcode.js');
const SvgRenderer = require('./vendor/qrcode/lib/renderer/svg-tag.js');

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const VERSION = '0.7.0';
const DEFAULT_PORT = 7430;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_LOG_CHARS = 200_000;
const PAIR_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 200;
const MAX_NOTES = 200;
const MAX_NOTE_TEXT = 500;

export const TARGETS = [
  { id: 'x86_64-pc-windows-msvc', label: 'Windows x64', os: 'win32', arch: 'x64' },
  { id: 'aarch64-pc-windows-msvc', label: 'Windows ARM64', os: 'win32', arch: 'arm64' },
  { id: 'x86_64-unknown-linux-musl', label: 'Linux x64 (musl)', os: 'linux', arch: 'x64' },
  { id: 'aarch64-unknown-linux-musl', label: 'Linux ARM64 (musl)', os: 'linux', arch: 'arm64' },
  { id: 'riscv64gc-unknown-linux-gnu', label: 'Linux RISC-V 64', os: 'linux', arch: 'riscv64' },
  { id: 'aarch64-apple-darwin', label: 'macOS Apple Silicon', os: 'darwin', arch: 'arm64' },
  { id: 'x86_64-apple-darwin', label: 'macOS Intel', os: 'darwin', arch: 'x64' },
];

const TARGET_IDS = new Set(TARGETS.map((t) => t.id));
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
};

export function hostTarget(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') {
    if (arch === 'arm64') return 'aarch64-pc-windows-msvc';
    return 'x86_64-pc-windows-msvc';
  }
  if (platform === 'darwin') {
    return arch === 'x64' ? 'x86_64-apple-darwin' : 'aarch64-apple-darwin';
  }
  if (arch === 'arm64') return 'aarch64-unknown-linux-musl';
  if (arch === 'riscv64') return 'riscv64gc-unknown-linux-gnu';
  return 'x86_64-unknown-linux-musl';
}

export function normalizeTarget(value) {
  const target = typeof value === 'string' ? value.trim() : '';
  return TARGET_IDS.has(target) ? target : null;
}

export function validateSourceRef(value) {
  const ref = typeof value === 'string' ? value.trim() : '';
  if (!ref || ref.length > 80 || ref.startsWith('-')) return null;
  return /^[A-Za-z0-9._/-]+$/.test(ref) ? ref : null;
}

export function parseRepoUrl(value) {
  const raw = (typeof value === 'string' ? value : '').trim();
  if (!raw || raw.length > 300 || /[\s\x00-\x1f\x7f]/.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return null;
    if (!u.hostname || !/^[A-Za-z0-9.-]+$/.test(u.hostname)) return null;
    return raw;
  } catch {
    return null;
  }
}

export function sanitizeDeviceId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return /^[A-Za-z0-9_-]{8,64}$/.test(id) ? id : null;
}

export function defaultHome() {
  const env = (process.env.ARC_HOME || '').trim();
  return env || path.join(os.homedir(), '.arc');
}

function defaultRepoUrl() {
  const env = (process.env.ARC_WIZARD_REPO_URL || '').trim();
  return parseRepoUrl(env) || 'https://github.com/danilkotelnikov/Arc-Science.git';
}

function isLoopbackRequest(req) {
  const addr = String(req.socket?.remoteAddress || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function tokenHash(token) {
  return sha256Hex(String(token || ''));
}

function tokenFromRequest(req) {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const header = req.headers['x-arc-pair'];
  return typeof header === 'string' ? header.trim() : '';
}

export function checkPairToken(state, token, now = Date.now()) {
  if (!token) return false;
  const hash = tokenHash(token);
  const entry = state.pairs.get(hash);
  if (!entry) return false;
  if (entry.expiresAt <= now) {
    state.pairs.delete(hash);
    return false;
  }
  return true;
}

export function isAuthorized(req, state) {
  if (isLoopbackRequest(req)) return true;
  return checkPairToken(state, tokenFromRequest(req));
}

function issuePairToken(state, now = Date.now()) {
  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = now + PAIR_TTL_MS;
  state.pairs.set(tokenHash(token), { expiresAt });
  return { token, expiresAt };
}

function prunePairs(state, now = Date.now()) {
  for (const [hash, entry] of state.pairs) {
    if (entry.expiresAt <= now) state.pairs.delete(hash);
  }
}

function baseHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'SAMEORIGIN',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
    ...extra,
  };
}

function sendJson(res, status, payload, extra = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, baseHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extra,
  }));
  res.end(body);
}

function sendText(res, status, body, contentType, extra = {}) {
  res.writeHead(status, baseHeaders({
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extra,
  }));
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (err) => reject(Object.assign(err, { status: 400 })));
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (buf.length === 0) return {};
  try {
    const value = JSON.parse(buf.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('body must be a JSON object');
    }
    return value;
  } catch (err) {
    throw Object.assign(new Error(`invalid JSON: ${err.message}`), { status: 400 });
  }
}

function lineCap(text, max = MAX_LOG_CHARS) {
  if (text.length <= max) return text;
  return text.slice(text.length - max);
}

function cleanProjectName(name) {
  return String(name || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80) || 'local';
}

function sessionMetaFromBuffer(buf) {
  try {
    const text = zlib.zstdDecompressSync(buf).toString('utf8');
    const line = text.split('\n').find((l) => l.trim());
    if (!line) return null;
    const meta = JSON.parse(line);
    if (meta && meta.type === 'session') return meta;
  } catch {
    // Metadata is optional; broken or compressed differently sessions still list by path.
  }
  return null;
}

function findSessionFiles(root) {
  const out = [];
  const stack = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (stack.length && visited < 4000 && out.length < 2000) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited++;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name === 'session.v4.jsonl.zstd') {
        out.push(full);
      } else if (entry.isDirectory() && depth < 2) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return out;
}

export function scanSessions(home, limit = 50) {
  const root = path.join(home, 'sessions');
  let stat;
  try {
    stat = fs.statSync(root);
  } catch {
    return { items: [], revision: sha256Hex('[]').slice(0, 16), generatedAt: new Date().toISOString() };
  }
  if (!stat.isDirectory()) {
    return { items: [], revision: sha256Hex('[]').slice(0, 16), generatedAt: new Date().toISOString() };
  }
  const files = findSessionFiles(root);
  const items = [];
  for (const file of files) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    let meta = null;
    if (st.size <= 4 * 1024 * 1024) {
      try {
        const buf = fs.readFileSync(file);
        meta = sessionMetaFromBuffer(buf);
      } catch {
        meta = null;
      }
    }
    const fallbackId = path.basename(path.dirname(file)) || path.basename(file, '.zstd');
    const id = meta && typeof meta.id === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(meta.id)
      ? meta.id
      : fallbackId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128);
    const cwd = meta && typeof meta.cwd === 'string' ? meta.cwd : '';
    const project = cleanProjectName(cwd ? path.basename(cwd) : 'local');
    const createdAt = meta && Number.isFinite(meta.createdAt) ? new Date(meta.createdAt).toISOString() : null;
    items.push({
      id,
      project,
      createdAt,
      updatedAt: st.mtime.toISOString(),
      sizeBytes: st.size,
    });
    if (items.length >= MAX_SESSIONS) break;
  }
  items.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  const limited = items.slice(0, Math.max(1, Math.min(limit, MAX_SESSIONS)));
  return {
    items: limited,
    revision: sha256Hex(JSON.stringify(limited)).slice(0, 16),
    generatedAt: new Date().toISOString(),
  };
}

function detectTool(cmd, args = ['--version']) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (r.status !== 0 && !r.stdout) return { installed: false, version: null };
    const first = String(r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] || '';
    return { installed: true, version: first.slice(0, 120) };
  } catch {
    return { installed: false, version: null };
  }
}

function detectTools() {
  return {
    node: { installed: true, version: process.version },
    git: detectTool('git'),
    cargo: detectTool('cargo'),
    rustc: detectTool('rustc'),
    rustup: detectTool('rustup'),
  };
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list || []) {
      if (info && info.family === 'IPv4' && !info.internal) out.push(info.address);
    }
  }
  return [...new Set(out)];
}

function loadSyncStore(home) {
  const file = path.join(home, 'wizard-sync.json');
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.devices && typeof parsed.devices === 'object') {
      return { file, devices: parsed.devices };
    }
  } catch {
    // Missing or corrupt store starts empty; repair is the next successful save.
  }
  return { file, devices: {} };
}

function saveSyncStore(store) {
  const parent = path.dirname(store.file);
  fs.mkdirSync(parent, { recursive: true });
  const temp = store.file + '.tmp';
  fs.writeFileSync(temp, JSON.stringify({ devices: store.devices }, null, 2), 'utf8');
  fs.renameSync(temp, store.file);
}

function cleanNotes(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  let count = 0;
  for (const [id, rec] of Object.entries(value)) {
    if (count >= MAX_NOTES) break;
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) continue;
    if (!rec || typeof rec !== 'object') continue;
    const text = typeof rec.text === 'string' ? rec.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, MAX_NOTE_TEXT) : '';
    const updatedAt = Number.isFinite(rec.updatedAt) ? Math.max(0, Math.floor(rec.updatedAt)) : 0;
    if (!text.trim() && !updatedAt) continue;
    out[id] = { text, updatedAt };
    count++;
  }
  return out;
}

function mergeNotes(existing, incoming) {
  const merged = { ...existing };
  for (const [id, rec] of Object.entries(incoming)) {
    const prev = merged[id];
    if (!prev || rec.updatedAt >= prev.updatedAt) merged[id] = rec;
  }
  return merged;
}

function qrSvg(text) {
  const data = QRCode.create(text, { errorCorrectionLevel: 'M' });
  return SvgRenderer.render(data, {
    type: 'svg',
    margin: 2,
    width: 240,
    color: { dark: '#26231f', light: '#faf9f6' },
  });
}

function buildPairBundle(state, sessions) {
  const pub = (state.publicUrl || '').trim().replace(/\/+$/, '')
    || `http://${state.lanIp || '127.0.0.1'}:${state.port}`;
  const snapshot = {
    v: 1,
    generatedAt: new Date().toISOString(),
    revision: sessions.revision,
    sessions: sessions.items.slice(0, 25).map(({ id, project, createdAt, updatedAt, sizeBytes }) => ({
      id, project, createdAt, updatedAt, sizeBytes,
    })),
  };
  let bundleUrl = '';
  for (const count of [snapshot.sessions.length, 12, 5, 0]) {
    const body = { ...snapshot, sessions: snapshot.sessions.slice(0, count) };
    const packed = zlib.gzipSync(Buffer.from(JSON.stringify(body), 'utf8')).toString('base64url');
    const candidate = `${pub}/#b=${packed}`;
    if (candidate.length <= 2300) {
      bundleUrl = candidate;
      break;
    }
  }
  return { pub, snapshot, bundleUrl };
}

function planFor(state, body) {
  const target = normalizeTarget(body.target || '') || hostTarget();
  const sourceRef = validateSourceRef(body.sourceRef || 'main');
  if (!sourceRef) throw Object.assign(new Error('invalid sourceRef'), { status: 400 });
  const host = hostTarget();
  const tools = detectTools();
  const repoUrl = state.repoUrl;
  const sourceDir = state.sourceDir;
  const steps = [];
  if (sourceDir) {
    steps.push({ id: 'fetch', label: 'Use local source', command: sourceDir, note: 'Source comes from the wizard --source-dir option.' });
  } else {
    steps.push({
      id: 'fetch',
      label: 'Fetch source',
      command: `git clone --depth 1 --branch ${sourceRef} --single-branch ${repoUrl} <work>/src`,
      note: tools.git.installed ? 'Uses the installed git client.' : 'git is required to fetch source.',
    });
  }
  if (target !== host) {
    steps.push({
      id: 'target',
      label: 'Add Rust target',
      command: `rustup target add ${target}`,
      note: tools.rustup.installed ? 'Cross-compilation also needs the target linker/toolchain.' : 'rustup is required to add a cross target.',
    });
  }
  const buildCommand = `cargo build --release --locked --manifest-path <src>/native/Cargo.toml --target-dir <work>/target${target !== host ? ` --target ${target}` : ''}`;
  steps.push({ id: 'build', label: 'Build Rust workspace', command: buildCommand, note: 'Compiles the fetched small source tree natively with Cargo.' });
  const canBuild = Boolean(sourceDir ? fs.existsSync(path.join(sourceDir, 'native', 'Cargo.toml')) : tools.git.installed)
    && tools.cargo.installed;
  return {
    ok: true,
    host,
    target,
    targetLabel: (TARGETS.find((t) => t.id === target) || {}).label || target,
    sourceRef,
    repoUrl,
    sourceDir: sourceDir || null,
    tools,
    steps,
    canBuild,
    notes: target === 'riscv64gc-unknown-linux-gnu'
      ? ['RISC-V builds need a riscv64 linker (for example riscv64gc-unknown-linux-gnu-gcc); set CARGO_TARGET_RISCV64GC_UNKNOWN_LINUX_GNU_LINKER if cargo cannot find one.']
      : [],
  };
}

function newJobId() {
  return crypto.randomBytes(8).toString('hex');
}

function pushLog(job, chunk) {
  const text = chunk.toString('utf8');
  job.logs = lineCap(job.logs + text);
}

function spawnCapture(job, cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env || {}), NO_COLOR: '1' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    job.child = child;
    child.stdout.on('data', (c) => pushLog(job, c));
    child.stderr.on('data', (c) => pushLog(job, c));
    child.on('error', (err) => {
      pushLog(job, `\n[${cmd}] ${err.message}\n`);
      job.child = null;
      resolve({ code: 1, error: err.message });
    });
    child.on('close', (code) => {
      job.child = null;
      resolve({ code: typeof code === 'number' ? code : 1 });
    });
  });
}

export function parsePlanRequest(state, body) {
  return planFor(state, body || {});
}

async function startJob(state, body) {
  if (state.activeJob) {
    throw Object.assign(new Error('a build job is already running'), { status: 409 });
  }
  const plan = planFor(state, body);
  if (!plan.canBuild) {
    throw Object.assign(new Error('missing prerequisite: git/cargo/source are not ready'), { status: 400 });
  }
  const jobId = newJobId();
  const work = path.join(state.home, 'wizard-builds', jobId);
  fs.mkdirSync(work, { recursive: true });
  const job = {
    id: jobId,
    status: 'running',
    stage: 'fetch',
    target: plan.target,
    sourceRef: plan.sourceRef,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    error: null,
    logs: '',
    artifactDir: null,
    artifacts: [],
    child: null,
    cancelled: false,
    work,
  };
  state.jobs.set(jobId, job);
  state.activeJob = job;

  (async () => {
    try {
      let sourceRoot;
      if (state.sourceDir) {
        sourceRoot = state.sourceDir;
        pushLog(job, `Using local source: ${sourceRoot}\n`);
      } else {
        job.stage = 'fetch';
        pushLog(job, `Fetching ${state.repoUrl} @ ${plan.sourceRef}\n`);
        sourceRoot = path.join(work, 'src');
        const res = await spawnCapture(job, 'git', ['clone', '--depth', '1', '--branch', plan.sourceRef, '--single-branch', state.repoUrl, sourceRoot], { cwd: work });
        if (job.cancelled) throw new Error('cancelled');
        if (res.code !== 0) throw new Error(`git clone failed with exit code ${res.code}`);
      }
      const manifest = path.join(sourceRoot, 'native', 'Cargo.toml');
      if (!fs.existsSync(manifest)) {
        throw new Error(`native/Cargo.toml not found in fetched source (${manifest})`);
      }
      if (job.cancelled) throw new Error('cancelled');
      if (plan.target !== plan.host) {
        job.stage = 'target';
        const rustup = detectTool('rustup');
        if (!rustup.installed) throw new Error(`rustup is required to add target ${plan.target}`);
        pushLog(job, `\nAdding Rust target ${plan.target}\n`);
        const res = await spawnCapture(job, 'rustup', ['target', 'add', plan.target], { cwd: work });
        if (job.cancelled) throw new Error('cancelled');
        if (res.code !== 0) throw new Error(`rustup target add failed with exit code ${res.code}`);
      }
      job.stage = 'build';
      const targetDir = path.join(work, 'target');
      const buildArgs = ['build', '--release', '--locked', '--manifest-path', manifest, '--target-dir', targetDir];
      if (plan.target !== plan.host) buildArgs.push('--target', plan.target);
      pushLog(job, `\nRunning cargo ${buildArgs.join(' ')}\n`);
      const res = await spawnCapture(job, 'cargo', buildArgs, { cwd: sourceRoot });
      if (job.cancelled) throw new Error('cancelled');
      if (res.code !== 0) throw new Error(`cargo build failed with exit code ${res.code}`);

      job.stage = 'collect';
      const releaseDir = plan.target === plan.host
        ? path.join(targetDir, 'release')
        : path.join(targetDir, plan.target, 'release');
      const ext = plan.target.includes('windows') ? '.exe' : '';
      const names = ['arc', 'arc-gateway-rs', 'arc-kit-mcp', 'arc-runtime', 'arc-ui'].map((n) => n + ext);
      const artifactDir = path.join(work, 'artifact');
      fs.mkdirSync(artifactDir, { recursive: true });
      const artifacts = [];
      for (const name of names) {
        const src = path.join(releaseDir, name);
        if (!fs.existsSync(src)) continue;
        const dest = path.join(artifactDir, name);
        fs.copyFileSync(src, dest);
        const data = fs.readFileSync(dest);
        artifacts.push({
          name,
          bytes: data.length,
          sha256: crypto.createHash('sha256').update(data).digest('hex'),
        });
      }
      if (!artifacts.length) throw new Error('build succeeded but no expected Rust binaries were found');
      fs.writeFileSync(path.join(artifactDir, 'ARTIFACT-INFO.json'), JSON.stringify({
        name: 'arc-harness-wizard-build',
        version: VERSION,
        target: plan.target,
        sourceRef: plan.sourceRef,
        builtAt: new Date().toISOString(),
        artifacts,
      }, null, 2) + '\n', 'utf8');
      job.artifactDir = artifactDir;
      job.artifacts = artifacts;
      job.status = 'succeeded';
      job.stage = 'done';
      pushLog(job, `\nBuild succeeded. Artifacts: ${artifactDir}\n`);
    } catch (err) {
      job.status = job.cancelled ? 'cancelled' : 'failed';
      job.error = err && err.message ? err.message : String(err);
      job.stage = 'failed';
      pushLog(job, `\nBuild ${job.status}: ${job.error}\n`);
    } finally {
      job.finishedAt = new Date().toISOString();
      job.exitCode = job.status === 'succeeded' ? 0 : 1;
      if (job.child) {
        try { job.child.kill(); } catch { /* ignore */ }
      }
      job.child = null;
      if (state.activeJob && state.activeJob.id === jobId) state.activeJob = null;
    }
  })();

  return job;
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    stage: job.stage,
    target: job.target,
    sourceRef: job.sourceRef,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    exitCode: job.exitCode,
    error: job.error,
    logs: job.logs,
    artifactDir: job.artifactDir,
    artifacts: job.artifacts,
  };
}

export function createServer(options = {}) {
  const state = {
    home: options.home || defaultHome(),
    sourceDir: options.sourceDir || null,
    repoUrl: parseRepoUrl(options.repoUrl || '') || defaultRepoUrl(),
    publicUrl: options.publicUrl || process.env.ARC_WIZARD_PUBLIC_URL || '',
    lanIp: options.lanIp || (lanAddresses()[0] || '127.0.0.1'),
    port: options.port || DEFAULT_PORT,
    pairs: new Map(),
    jobs: new Map(),
    activeJob: null,
    allowRemoteInstall: Boolean(options.allowRemoteInstall),
    sessionLimit: Math.max(1, Math.min(Number(options.sessionLimit) || 50, MAX_SESSIONS)),
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);
      if (pathname.includes('\0') || pathname.includes('\\')) {
        return sendJson(res, 400, { ok: false, error: 'bad path' });
      }
      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, url, pathname, state);
      } else {
        serveStatic(req, res, pathname);
      }
    } catch (err) {
      const status = err && Number.isInteger(err.status) ? err.status : 500;
      const message = err && err.message ? err.message : 'internal error';
      if (!res.headersSent) sendJson(res, status, { ok: false, error: message });
      else res.end();
    }
  });
  server.on('listening', () => {
    const addr = server.address();
    if (addr && typeof addr === 'object') state.port = addr.port;
  });
  server.wizardState = state;
  return server;
}

async function handleApi(req, res, url, pathname, state) {
  if (req.method === 'GET' && pathname === '/api/status') {
    const tools = detectTools();
    const auth = isAuthorized(req, state);
    return sendJson(res, 200, {
      ok: true,
      name: 'arc-wizard',
      version: VERSION,
      authorized: auth,
      host: { platform: process.platform, arch: process.arch, target: hostTarget() },
      targets: TARGETS,
      tools,
      lan: lanAddresses(),
      port: state.port,
      home: auth ? state.home : null,
      repoUrl: auth ? state.repoUrl : null,
      sourceDir: auth ? state.sourceDir : null,
      remoteInstall: isLoopbackRequest(req) || (state.allowRemoteInstall && auth),
      now: new Date().toISOString(),
    });
  }

  if (req.method === 'GET' && pathname === '/api/sessions') {
    if (!isAuthorized(req, state)) return sendJson(res, 401, { ok: false, error: 'pairing required' });
    const snapshot = scanSessions(state.home, state.sessionLimit);
    return sendJson(res, 200, { ok: true, ...snapshot });
  }

  if (req.method === 'POST' && pathname === '/api/sync') {
    if (!isAuthorized(req, state)) return sendJson(res, 401, { ok: false, error: 'pairing required' });
    const body = await readJson(req);
    const deviceId = sanitizeDeviceId(body.deviceId);
    if (!deviceId) return sendJson(res, 400, { ok: false, error: 'invalid deviceId' });
    const store = loadSyncStore(state.home);
    const existing = store.devices[deviceId] && typeof store.devices[deviceId] === 'object'
      ? store.devices[deviceId] : { notes: {} };
    const incoming = cleanNotes(body.notes || {});
    const merged = mergeNotes(existing.notes || {}, incoming);
    const syncedAt = new Date().toISOString();
    store.devices[deviceId] = { notes: merged, syncedAt };
    const entries = Object.entries(store.devices).sort((a, b) => String(b[1].syncedAt).localeCompare(String(a[1].syncedAt)));
    for (const [id] of entries.slice(50)) delete store.devices[id];
    saveSyncStore(store);
    return sendJson(res, 200, { ok: true, deviceId, notes: merged, syncedAt });
  }

  if (req.method === 'POST' && pathname === '/api/pair/new') {
    if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'pairing QR must be generated on the local host' });
    prunePairs(state);
    const { token, expiresAt } = issuePairToken(state);
    const sessions = scanSessions(state.home, Math.min(state.sessionLimit, 25));
    const { pub, snapshot, bundleUrl } = buildPairBundle(state, sessions);
    let pairSvg = null;
    let bundleSvg = null;
    let pairUrl = '';
    try {
      pairUrl = `${pub}/?pair=${token}`;
      pairSvg = qrSvg(pairUrl);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: `QR generation failed: ${err.message}` });
    }
    try {
      if (bundleUrl) bundleSvg = qrSvg(bundleUrl);
    } catch {
      bundleSvg = null;
    }
    return sendJson(res, 200, {
      ok: true,
      token,
      expiresAt: new Date(expiresAt).toISOString(),
      pairUrl,
      pairSvg,
      bundleUrl: bundleSvg ? bundleUrl : null,
      bundleSvg,
      revision: snapshot.revision,
      sessionCount: snapshot.sessions.length,
      publicUrl: pub,
    });
  }

  if (req.method === 'POST' && pathname === '/api/pair/revoke') {
    if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'local host only' });
    state.pairs.clear();
    return sendJson(res, 200, { ok: true, revoked: true });
  }

  if (req.method === 'POST' && pathname === '/api/install/plan') {
    if (!isInstallAllowed(req, state)) return sendJson(res, 403, { ok: false, error: 'install is allowed from the local host' });
    const body = await readJson(req);
    return sendJson(res, 200, planFor(state, body));
  }

  if (req.method === 'POST' && pathname === '/api/install/run') {
    if (!isInstallAllowed(req, state)) return sendJson(res, 403, { ok: false, error: 'install is allowed from the local host' });
    const body = await readJson(req);
    let job;
    try {
      job = await startJob(state, body);
    } catch (err) {
      return sendJson(res, err.status || 400, { ok: false, error: err.message });
    }
    return sendJson(res, 202, { ok: true, job: publicJob(job) });
  }

  const jobMatch = pathname.match(/^\/api\/install\/job\/([a-f0-9]{16})$/);
  if (req.method === 'GET' && jobMatch) {
    if (!isInstallAllowed(req, state)) return sendJson(res, 403, { ok: false, error: 'local host only' });
    const job = state.jobs.get(jobMatch[1]);
    if (!job) return sendJson(res, 404, { ok: false, error: 'job not found' });
    return sendJson(res, 200, { ok: true, job: publicJob(job) });
  }

  if (req.method === 'POST' && pathname === '/api/install/cancel') {
    if (!isInstallAllowed(req, state)) return sendJson(res, 403, { ok: false, error: 'local host only' });
    const body = await readJson(req);
    const job = typeof body.jobId === 'string' ? state.jobs.get(body.jobId) : null;
    if (!job) return sendJson(res, 404, { ok: false, error: 'job not found' });
    job.cancelled = true;
    if (job.child) {
      try { job.child.kill(); } catch { /* ignore */ }
    }
    return sendJson(res, 200, { ok: true, cancelled: true });
  }

  return sendJson(res, 404, { ok: false, error: 'not found' });
}

function isInstallAllowed(req, state) {
  if (isLoopbackRequest(req)) return true;
  return state.allowRemoteInstall && checkPairToken(state, tokenFromRequest(req));
}

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { ok: false, error: 'method not allowed' });
  }
  const hit = STATIC_FILES[pathname];
  if (!hit) return sendJson(res, 404, { ok: false, error: 'not found' });
  const [name, type] = hit;
  const full = path.join(PUBLIC_DIR, name);
  try {
    const body = fs.readFileSync(full);
    res.writeHead(200, baseHeaders({
      'Content-Type': type,
      'Content-Length': body.length,
      'Cache-Control': name === 'index.html' ? 'no-cache' : 'public, max-age=300',
    }));
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  } catch {
    sendJson(res, 404, { ok: false, error: 'asset missing' });
  }
}

export { qrSvg };

function main() {
  const args = process.argv.slice(2);
  const argValue = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : undefined;
  };
  const port = Number(argValue('--port') || process.env.ARC_WIZARD_PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('invalid --port');
    process.exit(2);
  }
  const lan = args.includes('--lan');
  const sourceDir = argValue('--source-dir') || process.env.ARC_WIZARD_SOURCE_DIR || '';
  const repoUrl = argValue('--repo-url') || defaultRepoUrl();
  if (!parseRepoUrl(repoUrl)) {
    console.error('repo URL must be an https URL');
    process.exit(2);
  }
  const publicUrl = argValue('--public-url') || process.env.ARC_WIZARD_PUBLIC_URL || '';
  const options = {
    port,
    home: argValue('--home') || defaultHome(),
    sourceDir: sourceDir ? path.resolve(sourceDir) : null,
    repoUrl,
    publicUrl,
    allowRemoteInstall: args.includes('--allow-remote-install'),
    sessionLimit: Number(argValue('--session-limit') || 50),
  };
  const server = createServer(options);
  const host = lan ? '0.0.0.0' : '127.0.0.1';
  server.listen(port, host, () => {
    const actual = server.address().port;
    console.log(`Arc Harness Wizard ${VERSION}`);
    console.log(`Open: http://${lan ? (lanAddresses()[0] || '127.0.0.1') : '127.0.0.1'}:${actual}`);
    console.log(`Local data: ${options.home}`);
    if (lan) console.log('LAN pairing enabled; generate QR from the Phone tab.');
  });
  process.on('SIGINT', () => server.close(() => process.exit(0)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
