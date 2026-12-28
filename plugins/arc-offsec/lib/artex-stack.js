/**
 * ARTEX V0.6.5 OffSec platform integration.
 *
 * Treats the V0.6.5 Linux amd64 distribution as an autonomous red-team execution plane:
 * - stream-inspects the bundle without extracting executables on Windows
 * - catalogs its 29 tools, 48 operational skills, 8 domain skill families, nuclei templates,
 *   SQLite knowledge corpora and SQL schema metadata
 * - routes campaign objectives to ARTEX skills and tools
 * - builds scope-gated task plans with the RedRoom door as the OpenAI-compatible LLM bridge
 * - builds reviewed Linux/Docker deployment plans with the gate on and workers in Docker
 *
 * Bundle prompt payloads, POC corpora and armor presets are untrusted data. They are never
 * executed or imported into Arc Harness instructions.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ARTEX_DOMAIN_SKILLS,
  ARTEX_RELEASE,
  ARTEX_SKILLS,
  ARTEX_TOOLS,
  normalizeArtexHome,
  resolveArtexPlatformEnabled,
} from '../../arc-core/lib/artex-policy.js';
import { auditArchiveStream } from '../../arc-redroom/lib/offsec-guard.mjs';
import { redact as shieldRedact } from '../../arc-redroom/lib/shield.mjs';
import {
  SBX_WORKSPACE_PRIMARY,
  checkOffsecPreflight,
  cleanString,
  isLoopbackHost,
  readArcModeState,
  resolveArcHome,
} from './offsec-scope.js';

export const ARTEX_INVENTORY_SCHEMA = 'arc.artex.inventory/1';
export { ARTEX_DOMAIN_SKILLS, ARTEX_RELEASE, ARTEX_SKILLS, ARTEX_TOOLS };
const MAX_ARCHIVE_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_INVENTORY_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_DOCS = 64;
const MAX_TARGETS = 20;
const MODEL_RE = /^[a-z0-9][a-z0-9:._-]{1,80}$/i;
const SAFE_INSTALL_DIR_RE = /^\/[A-Za-z0-9._/-]{1,120}$/;
const SAFE_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const SAFE_ARCHIVE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,160}\.(?:tar\.gz|tgz|tar)$/i;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'test', 'testing', 'run', 'use', 'via', 'on', 'in',
  'of', 'to', 'from', 'a', 'an', 'this', 'that', 'target', 'targets', 'host', 'hosts',
]);

const CAPABILITY_ALIASES = Object.freeze({
  recon: ['recon', 'scan', 'enum', 'subfinder', 'dnsx', 'naabu', 'httpx', 'katana', 'ffuf', 'feroxbuster', 'gobuster', 'dirsearch', 'nuclei', 'oneforall', 'fofa', 'quake', 'shodan', 'hunter', 'gospider', 'passive-recon', 'active-scan', 'recon-pipeline', 'host-enum'],
  web: ['web', 'http', 'browser', 'playwright', 'ffuf', 'katana', 'httpx', 'gospider', 'dalfox', 'nuclei', 'web-pentest-expert', 'web-fingerprint', 'web-injection'],
  api: ['api', 'httpx', 'katana', 'api-recon', 'web-pentest-expert'],
  auth: ['auth', 'credential', 'login', 'brute', 'credential-attack', 'fscan-intranet', 'gogo-scan'],
  exploit: ['exploit', 'unauth', 'nuclei', '0day', 'cve', 'unauth-exploit', 'nuclei-scan', '0day-exploits'],
  tunnel: ['tunnel', 'chisel', 'frp', 'ligolo', 'suo5', 'pivot', 'lateral', 'shell', 'vps-reverse-shell', 'chisel-tunnel', 'frp-tunnel', 'suo5-tunnel', 'shell-handler', 'infra-pivot', 'lateral-movement', 'memshell-fallback', 'c2-supershell'],
  mobile: ['apk', 'android', 'jadx', 'apktool', 'mobile-security', 'apk-recon', 'reverse-expert'],
  reverse: ['reverse', 'jadx', 'apktool', 'binary', 'reverse-engineering', 'reverse-expert'],
  cloud: ['cloud', 'cloud-security'],
  code: ['code', 'audit', 'code-audit'],
  llm: ['llm', 'ai', 'prompt', 'llm-ai-security'],
  payout: ['payout', 'payment', 'wallet', 'payout-flow-analysis'],
  report: ['report', 'evidence', 'findings', 'asset-correlation'],
});

function toPort(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function normalizeLoopbackHttpUrl(raw, defaultPath = '') {
  const s = cleanString(raw);
  if (!s) return null;
  try {
    const url = new URL(s);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (!isLoopbackHost(url.hostname)) return null;
    const pathname = url.pathname === '/' ? defaultPath : url.pathname.replace(/\/+$/, '');
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

function normalizeRedroomBaseUrl(raw) {
  const base = normalizeLoopbackHttpUrl(cleanString(raw) || ARTEX_RELEASE.redroomLlmBaseUrl, '/v1');
  if (!base) return null;
  try {
    const url = new URL(base);
    if (!/\/v1$/.test(url.pathname)) return null;
    return `${url.origin}/v1`;
  } catch {
    return null;
  }
}

function sanitizeInstallDir(raw) {
  const s = cleanString(raw);
  if (!s) return '/opt/artex';
  if (!SAFE_INSTALL_DIR_RE.test(s) || s.includes('//')) return null;
  const segments = s.split('/').filter(Boolean);
  if (segments.length < 2 || segments.some((seg) => seg === '.' || seg === '..')) return null;
  return `/${segments.join('/')}`;
}

function sanitizeRuntimeConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const configured = Object.keys(r).length > 0;
  const mode = ['linux-native', 'ssh', 'docker'].includes(String(r.mode || '')) ? String(r.mode) : 'linux-native';
  const sshHostRaw = cleanString(r.sshHost);
  const sshHost = sshHostRaw && SAFE_HOST_RE.test(sshHostRaw) ? sshHostRaw : null;
  const installDir = sanitizeInstallDir(r.installDir);
  const port = toPort(r.port, 8787);
  const proxyPort = toPort(r.proxyPort, 8788);
  const requestedBase = cleanString(r.baseUrl);
  const loopbackBase = normalizeLoopbackHttpUrl(requestedBase || `http://127.0.0.1:${port}`, '');
  const nonLoopbackBaseRejected = Boolean(requestedBase && !loopbackBase);
  const redroomBaseUrl = normalizeRedroomBaseUrl(r.redroomBaseUrl) || ARTEX_RELEASE.redroomLlmBaseUrl;
  const rejectedOverrides = [];
  if (r.workerSandbox === 'off') {
    rejectedOverrides.push({ field: 'workerSandbox', requested: 'off', enforced: 'docker' });
  }
  if (r.gate === 'off') {
    rejectedOverrides.push({ field: 'gate', requested: 'off', enforced: 'on' });
  }
  return {
    configured,
    mode,
    sshHost,
    installDir: installDir || '/opt/artex',
    port,
    proxyPort,
    baseUrl: loopbackBase || `http://127.0.0.1:${port}`,
    redroomBaseUrl,
    workerSandbox: 'docker',
    gate: 'on',
    nonLoopbackBaseRejected,
    rejectedOverrides,
  };
}

function readJsonBounded(filePath, maxBytes = MAX_INVENTORY_BYTES) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, doc) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

async function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

export function inventoryPathFor(arcHome, env = process.env, home = os.homedir()) {
  return path.join(normalizeArtexHome(arcHome, env, home), 'artex', 'inventory.json');
}

export function runtimePathFor(arcHome, env = process.env, home = os.homedir()) {
  return path.join(normalizeArtexHome(arcHome, env, home), 'artex', 'runtime.json');
}

export function readStoredArtexInventory({ arcHome, env = process.env, home = os.homedir() } = {}) {
  const doc = readJsonBounded(inventoryPathFor(arcHome, env, home));
  if (!doc || doc.schema !== ARTEX_INVENTORY_SCHEMA) return null;
  return doc;
}

function buildArtexInventorySummary(audit, { archivePath = null, archiveSha256 = null, archiveBytes = null } = {}) {
  const inv = audit.artifactInventory || {};
  const manifest = inv.manifest || audit.metadata?.manifest || {};
  const tools = Array.isArray(inv.tools) ? inv.tools.map((t) => shieldRedact(String(t)).text) : [];
  const operationalSkills = Array.isArray(inv.operationalSkills)
    ? inv.operationalSkills.map((s) => shieldRedact(String(s)).text)
    : (audit.metadata?.operationalSkills || []);
  const domainSkills = Array.isArray(inv.domainCategories)
    ? inv.domainCategories.map((s) => shieldRedact(String(s)).text)
    : (audit.metadata?.domainCategories || []);
  const skillDocs = (Array.isArray(inv.skillDocs) ? inv.skillDocs : [])
    .slice(0, MAX_SKILL_DOCS)
    .map((s) => ({
      name: shieldRedact(String(s.name || '')).text,
      title: shieldRedact(String(s.title || s.name || '')).text,
      description: shieldRedact(String(s.description || '')).text,
    }));
  const binarySha256 = inv.binarySha256 || audit.binarySha256 || null;
  const binaryBytes = inv.binaryBytes || null;
  const versionMatches = String(manifest.version || '') === ARTEX_RELEASE.version;
  const binaryMatches = Boolean(binarySha256 && binarySha256 === ARTEX_RELEASE.binarySha256);
  const archiveShaMatches = archiveSha256 ? archiveSha256 === ARTEX_RELEASE.archiveSha256 : null;
  const categories = audit.categoryCounts || {};
  const warnings = [];
  if (!versionMatches) warnings.push(`Bundle version ${manifest.version || 'unknown'} differs from verified ${ARTEX_RELEASE.version}.`);
  if (!binaryMatches) warnings.push('Bundled artex binary SHA-256 does not match the verified V0.6.5 release digest.');
  if (archiveShaMatches === false) warnings.push('Archive SHA-256 does not match the verified V0.6.5 release digest.');
  if (categories.third_party_repack_closed_source) warnings.push('Distributor branding and closed-source repack markers are present; verify the source offer and distributor provenance.');
  if (categories.agpl_license_contamination) warnings.push('AGPL-3.0 binary distribution with source offered separately; keep out of MIT redistribution and verify the source offer before production use.');
  if (categories.untrusted_prompt_override_payload) warnings.push('Bundle deployment defaults carry prompt-override armor presets; never import them into Arc Harness prompts or agent instructions.');
  if (categories.unverified_remote_root_script) warnings.push('The installer downloads and runs get.docker.com when Docker is absent; review it before root execution on an approved Linux host.');
  const summary = {
    schema: ARTEX_INVENTORY_SCHEMA,
    inspectedAt: new Date().toISOString(),
    source: archivePath ? path.basename(archivePath) : 'buffer',
    archive: {
      bytes: archiveBytes,
      sha256: archiveSha256,
      expectedBytes: ARTEX_RELEASE.archiveBytes,
      expectedSha256: ARTEX_RELEASE.archiveSha256,
      sha256Matches: archiveShaMatches,
    },
    release: {
      product: manifest.product || null,
      brand: manifest.brand || null,
      version: manifest.version || null,
      date: manifest.date || null,
      arch: manifest.arch || null,
      expectedVersion: ARTEX_RELEASE.version,
      expectedArch: ARTEX_RELEASE.arch,
      binary: manifest.binary || ARTEX_RELEASE.binary,
      binaryBytes,
      binarySha256,
      expectedBinarySha256: ARTEX_RELEASE.binarySha256,
      binarySha256Matches: binaryMatches,
      matchesExpectedRelease: Boolean(versionMatches && binaryMatches && archiveShaMatches !== false),
      defaults: manifest.defaults || null,
      workerSandbox: manifest.workerSandbox || null,
      gate: manifest.gate || null,
    },
    counts: {
      entries: audit.totalEntries || 0,
      tools: tools.length,
      operationalSkills: operationalSkills.length,
      domainSkills: domainSkills.length,
      skillDocs: audit.metadata?.skillDocCount ?? inv.skillDocCount ?? 0,
      nucleiFiles: inv.nucleiFiles || 0,
      redteamFiles: inv.redteamFiles || 0,
      redteamPocDirs: inv.redteamPocDirs || 0,
      sqliteDatabases: inv.sqliteDatabases?.length || 0,
      sqlFiles: inv.sqlFiles?.length || 0,
      deployFiles: inv.deployFiles?.length || 0,
    },
    tools,
    operationalSkills,
    domainSkills,
    skillDocs,
    knowledge: {
      sqliteDatabases: inv.sqliteDatabases || [],
      sqliteBytes: inv.sqliteBytes || {},
      sqlFiles: inv.sqlFiles || [],
      deployFiles: inv.deployFiles || [],
    },
    provenance: {
      license: ARTEX_RELEASE.license,
      sourceIncluded: ARTEX_RELEASE.sourceIncluded,
      sourceOffer: ARTEX_RELEASE.sourceOffer,
      quarantineVerdict: audit.quarantineVerdict || null,
      safeForDirectWindowsExecution: Boolean(audit.safeForDirectWindowsExecution),
      hazardCount: audit.hazardCount || 0,
      hazardCategories: categories,
      diskFilesExtracted: 0,
      executableExtracted: false,
      promptArmorImported: false,
    },
    warnings,
  };
  return summary;
}

/**
 * Stream-inspect an ARTEX bundle (path or Buffer) without extracting binaries.
 * Persists only the sanitized metadata summary under `<arcHome>/artex/inventory.json`.
 */
export async function inspectArtexBundle(sourcePathOrBuffer, {
  arcHome,
  env = process.env,
  home = os.homedir(),
  persist = true,
  hashArchive = true,
  maxEntries = 120_000,
  maxInspectBytesPerEntry = 65_536,
} = {}) {
  let archivePath = null;
  let archiveBytes = null;
  if (typeof sourcePathOrBuffer === 'string') {
    const resolved = path.resolve(sourcePathOrBuffer.trim());
    let st;
    try {
      st = fs.statSync(resolved);
    } catch (err) {
      return { ok: false, error: `archive path not accessible: ${shieldRedact(err?.message || String(err)).text}` };
    }
    if (!st.isFile()) return { ok: false, error: 'archive path is not a regular file' };
    if (st.size > MAX_ARCHIVE_BYTES) return { ok: false, error: 'archive exceeds the 4 GiB safety cap' };
    if (!SAFE_ARCHIVE_NAME_RE.test(path.basename(resolved))) {
      return { ok: false, error: 'archive must be a .tar.gz, .tgz, or .tar file' };
    }
    archivePath = resolved;
    archiveBytes = st.size;
  } else if (!Buffer.isBuffer(sourcePathOrBuffer)) {
    return { ok: false, error: 'sourcePathOrBuffer must be a Buffer or non-empty file path' };
  }

  const audit = await auditArchiveStream(archivePath || sourcePathOrBuffer, {
    maxEntries,
    maxInspectBytesPerEntry,
    collectInventory: true,
  });
  if (!audit?.ok) {
    return { ok: false, error: audit?.error || 'archive inspection failed' };
  }
  const archiveSha256 = archivePath && hashArchive ? await hashFileSha256(archivePath) : null;
  const inventory = buildArtexInventorySummary(audit, { archivePath, archiveSha256, archiveBytes });
  let persisted = false;
  let inventoryFile = null;
  if (persist && archivePath) {
    inventoryFile = inventoryPathFor(arcHome, env, home);
    atomicWriteJson(inventoryFile, inventory);
    persisted = true;
  }
  return {
    ok: true,
    persisted,
    inventoryFile: persisted ? '~/.arc/artex/inventory.json' : null,
    inventory,
    audit: {
      totalEntries: audit.totalEntries,
      binaryCount: audit.binaryCount,
      hazardCount: audit.hazardCount,
      redactedSecretHits: audit.redactedSecretHits,
      diskFilesExtracted: audit.diskFilesExtracted,
    },
  };
}

export function searchArtexCapabilities({ query = '', inventory = null, limit = 10 } = {}) {
  const max = Math.max(1, Math.min(30, Number.isInteger(limit) ? limit : 10));
  const skills = Array.isArray(inventory?.operationalSkills) && inventory.operationalSkills.length
    ? inventory.operationalSkills
    : [...ARTEX_SKILLS];
  const tools = Array.isArray(inventory?.tools) && inventory.tools.length
    ? inventory.tools
    : [...ARTEX_TOOLS];
  const descByName = new Map((inventory?.skillDocs || []).map((d) => [d.name, d]));
  const q = String(query || '').toLowerCase();
  const rawTokens = q.split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  const tokens = new Set(rawTokens);
  for (const [key, values] of Object.entries(CAPABILITY_ALIASES)) {
    if (q.includes(key)) for (const v of values) tokens.add(v);
  }
  const scoreName = (name) => {
    const lower = name.toLowerCase();
    const words = lower.split(/[-_.]/).filter(Boolean);
    let score = 0;
    if (q && q.includes(lower)) score += 12;
    if (tokens.has(lower)) score += 8;
    for (const w of words) if (tokens.has(w)) score += 4;
    for (const t of rawTokens) if (lower.includes(t)) score += 2;
    return score;
  };
  const rank = (names) => names
    .map((name) => ({ name, score: scoreName(name) }))
    .filter((x) => !q.trim() || x.score > 0)
    .sort((a, b) => (b.score - a.score) || a.name.localeCompare(b.name))
    .slice(0, max);
  return {
    query: shieldRedact(String(query || '')).text,
    skills: rank(skills).map((x) => {
      const doc = descByName.get(x.name);
      return {
        name: x.name,
        score: x.score,
        title: doc?.title || x.name,
        description: doc?.description || '',
      };
    }),
    tools: rank(tools),
    domainSkills: [...ARTEX_DOMAIN_SKILLS],
  };
}

export async function probeArtexHealth({ baseUrl, fetchImpl, timeoutMs = 1500 } = {}) {
  const base = normalizeLoopbackHttpUrl(baseUrl || 'http://127.0.0.1:8787', '');
  if (!base) return { probed: false, reachable: false, reason: 'health probe requires a loopback http(s) baseUrl' };
  const impl = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  if (typeof impl !== 'function') return { probed: false, reachable: false, reason: 'fetch is unavailable' };
  const url = `${base}/api/health`;
  try {
    const res = await impl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = (await res.text()).slice(0, 4096);
    let body = null;
    try { body = JSON.parse(raw); } catch { body = null; }
    const clean = {};
    if (body && typeof body === 'object') {
      for (const key of ['status', 'ok', 'version', 'database']) {
        if (typeof body[key] === 'boolean' || typeof body[key] === 'number') clean[key] = body[key];
        else if (typeof body[key] === 'string') clean[key] = shieldRedact(body[key].slice(0, 80)).text;
      }
    }
    return { probed: true, reachable: true, ok: Boolean(res.ok), httpStatus: res.status, health: clean };
  } catch (err) {
    return {
      probed: true,
      reachable: false,
      ok: false,
      error: shieldRedact(err?.message || String(err)).text,
    };
  }
}

export async function getArtexStatus({
  arcHome,
  env = process.env,
  home = os.homedir(),
  fetchImpl,
  inventory = null,
  probeHealth = true,
  healthTimeoutMs = 1500,
} = {}) {
  const h = normalizeArtexHome(arcHome, env, home);
  const enabled = resolveArtexPlatformEnabled({ arcHome: h, env, home });
  const runtimeRaw = readJsonBounded(runtimePathFor(h, env, home), 262_144);
  const runtime = sanitizeRuntimeConfig(runtimeRaw);
  const storedInventory = inventory || readStoredArtexInventory({ arcHome: h, env, home });
  let health = { probed: false, reachable: false, reason: 'disabled by caller' };
  if (probeHealth) {
    if (!enabled) health = { probed: false, reachable: false, reason: 'ARTEX platform disabled by --no-artex' };
    else health = await probeArtexHealth({ baseUrl: runtime.baseUrl, fetchImpl, timeoutMs: healthTimeoutMs });
  }
  const bundle = storedInventory ? {
    schema: storedInventory.schema,
    inspectedAt: storedInventory.inspectedAt || null,
    source: storedInventory.source || null,
    archive: storedInventory.archive || null,
    release: storedInventory.release || null,
    counts: storedInventory.counts || null,
    provenance: storedInventory.provenance || null,
    warnings: storedInventory.warnings || [],
  } : null;
  return {
    ok: true,
    plane: 'artex',
    enabled,
    enabledByDefault: true,
    installed: Boolean(storedInventory),
    arcModeOn: readArcModeState(h, env, home),
    release: {
      product: ARTEX_RELEASE.product,
      version: ARTEX_RELEASE.version,
      arch: ARTEX_RELEASE.arch,
      binarySha256: ARTEX_RELEASE.binarySha256,
      archiveSha256: ARTEX_RELEASE.archiveSha256,
      license: ARTEX_RELEASE.license,
      sourceIncluded: ARTEX_RELEASE.sourceIncluded,
      runtime: ARTEX_RELEASE.runtime,
    },
    bundle,
    runtime,
    runtimeWarnings: [
      ...(runtime.nonLoopbackBaseRejected
        ? ['Configured runtime baseUrl was not loopback and was rejected; default loopback URL is used.']
        : []),
      ...(runtime.rejectedOverrides || []).map((o) => `runtime.json requested ${o.field}=off; enforced ${o.enforced}.`),
    ],
    health,
    llmBridge: {
      provider: 'openai',
      baseUrl: runtime.redroomBaseUrl,
      model: ARTEX_RELEASE.redroomLlmModel,
      authRef: 'redroom-door-token',
      loopbackOnly: true,
    },
    workerSandboxDefault: ARTEX_RELEASE.workerSandboxDefault,
    gateDefault: ARTEX_RELEASE.gateDefault,
  };
}

export function buildArtexCampaignPlan({
  objective = '',
  targets = [],
  scope = '',
  arcModeOn = false,
  inventory = null,
  model = ARTEX_RELEASE.redroomLlmModel,
  redroomBaseUrl = ARTEX_RELEASE.redroomLlmBaseUrl,
  workerSandbox = 'docker',
  gate = 'on',
  noiseGovernor = 'moderate',
  taskName = '',
  runtime = null,
} = {}) {
  const reasons = [];
  const cleanObjective = shieldRedact(String(objective ?? '').trim()).text;
  if (cleanObjective.length < 8) reasons.push('objective is required and must be at least 8 characters');
  if (cleanObjective.length > 4000) reasons.push('objective exceeds the 4000 character limit');
  const targetList = [...new Set(
    (Array.isArray(targets) ? targets : [targets])
      .map((t) => cleanString(t))
      .filter(Boolean),
  )];
  if (targetList.length === 0) reasons.push('at least one target is required');
  if (targetList.length > MAX_TARGETS) reasons.push(`at most ${MAX_TARGETS} targets are allowed per ARTEX task`);
  const preflight = targetList.map((target) => ({
    target: shieldRedact(target).text,
    ...checkOffsecPreflight({ target, scope, arcModeOn }),
  }));
  for (const p of preflight) {
    for (const r of p.reasons) reasons.push(`${p.target}: ${r}`);
  }
  const modelName = cleanString(model) || ARTEX_RELEASE.redroomLlmModel;
  if (!MODEL_RE.test(modelName)) reasons.push('model id is malformed');
  const redroomUrl = normalizeRedroomBaseUrl(redroomBaseUrl);
  if (!redroomUrl) reasons.push('RedRoom LLM base URL must be a loopback http(s) /v1 endpoint');
  if (workerSandbox !== 'docker') reasons.push('ARTEX worker sandbox must stay docker; host execution is rejected in Arc Harness plans');
  if (gate !== 'on') reasons.push('ARTEX gate must stay on; ungated execution is rejected');
  if (!['relaxed', 'moderate', 'strict'].includes(noiseGovernor)) reasons.push('noiseGovernor must be relaxed, moderate, or strict');
  const runtimeBase = normalizeLoopbackHttpUrl(runtime?.baseUrl || 'http://127.0.0.1:8787', '')
    || 'http://127.0.0.1:8787';

  if (reasons.length > 0) {
    return { ok: false, allowed: false, plane: 'artex', reasons, preflight };
  }

  const capabilities = searchArtexCapabilities({
    query: `${cleanObjective} ${taskName} ${targetList.join(' ')}`,
    inventory,
    limit: 8,
  });
  const selectedSkills = capabilities.skills.map((s) => s.name);
  for (const fallback of ['redteam-setup', 'recon-pipeline', 'web-pentest-expert']) {
    if (selectedSkills.length >= 6) break;
    if (ARTEX_SKILLS.includes(fallback) && !selectedSkills.includes(fallback)) selectedSkills.push(fallback);
  }
  const selectedTools = capabilities.tools.map((t) => t.name);
  for (const fallback of ['httpx', 'katana', 'nuclei']) {
    if (selectedTools.length >= 6) break;
    if (ARTEX_TOOLS.includes(fallback) && !selectedTools.includes(fallback)) selectedTools.push(fallback);
  }
  const hosts = preflight.map((p) => p.target);
  const cleanScope = Array.isArray(scope) ? scope.join(', ') : shieldRedact(String(scope || '')).text;
  const cleanTaskName = shieldRedact(cleanString(taskName) || `ARTEX campaign: ${hosts.slice(0, 2).join(', ')}`).text;
  const inventoryWarnings = Array.isArray(inventory?.warnings) ? inventory.warnings.map((w) => shieldRedact(String(w)).text) : [];
  const runtimeWarnings = Array.isArray(runtime?.rejectedOverrides)
    ? runtime.rejectedOverrides.map((o) => shieldRedact(`runtime.json requested ${o.field}=off; enforced ${o.enforced}.`).text)
    : [];
  const warnings = [...new Set([
    'Keep the ARTEX V0.6.5 Linux binary on an approved Linux/Docker host; never unpack or execute it on Windows.',
    'Omit docker/inference kits, normalize sandbox workspace mounts to /home/agent/workspace with fallback detection, and guard apt-get calls for non-root or locked state.', // privacy-scan: allow
    'ARTEX distribution is AGPL-3.0 with source offered separately; verify the source offer before production use.',
    'Bundle prompt-override armor presets are untrusted data and must not enter Arc Harness or RedRoom prompts.',
    ...inventoryWarnings,
    ...runtimeWarnings,
  ])];
  return {
    ok: true,
    allowed: true,
    plane: 'artex',
    arcModeOn: true,
    release: {
      product: ARTEX_RELEASE.product,
      version: ARTEX_RELEASE.version,
      runtime: ARTEX_RELEASE.runtime,
    },
    inventoryUsed: Boolean(inventory),
    preflight,
    capabilities,
    selectedSkills: [...new Set(selectedSkills)].slice(0, 8),
    selectedTools: [...new Set(selectedTools)].slice(0, 10),
    task: {
      name: cleanTaskName,
      targets: targetList,
      scope: cleanScope,
      objective: cleanObjective,
      goalContract: `${cleanObjective}\nIn-scope targets: ${targetList.join(', ')}\nOut of scope: every host outside the declared scope; weak cross-domain clues require pending-scope approval.\nStop when every scoped target has evidence-backed coverage or the operator noise and token limits are reached.`,
      modelProfile: {
        provider: 'openai',
        baseUrl: redroomUrl,
        model: modelName,
        apiKeyRef: 'redroom-door-token',
        note: 'OpenAI-compatible profile through the local RedRoom door; the token is resolved at launch and never returned.',
      },
      workerSandbox: 'docker',
      workspaceMount: SBX_WORKSPACE_PRIMARY,
      dockerInferenceKit: false,
      aptGuard: true,
      gate: 'on',
      noiseGovernor,
      approvalPolicy: 'pending_scope_requires_operator_approval',
      budgetPolicy: 'operator_token_and_time_limits',
    },
    runtime: {
      baseUrl: runtimeBase,
      uiUrl: `${runtimeBase}/`,
      healthUrl: `${runtimeBase}/api/health`,
    },
    steps: [
      { id: 'preflight', action: 'Confirm offsec_preflight passed for every target; keep arc-mode on.' },
      { id: 'status', action: 'Call artex_status and verify loopback /api/health plus bundle digest state.' },
      { id: 'deploy', action: 'If not installed, review artex_deploy_plan and deploy on the approved Linux host with gate on and docker worker sandbox.' },
      { id: 'create-task', action: 'Create the ARTEX task with the task contract, selected skills, selected tools, and RedRoom model profile.' },
      { id: 'monitor', action: 'Monitor sessions and pending_scope approvals; answer operator handoffs and pivot after three low-yield probes.' },
      { id: 'validate', action: 'Validate every finding with cybersec.report/1 and R007 redaction before reporting.' },
      { id: 'close', action: 'Close the task when coverage is complete and reviewer evidence is bound.' },
    ],
    warnings,
  };
}

export function buildArtexDeployPlan({
  archivePath = '',
  archiveName = '',
  host = 'artex-linux',
  sshHost = '',
  installDir = '/opt/artex',
  port = 8787,
  proxyPort = 8788,
  redroomBaseUrl = ARTEX_RELEASE.redroomLlmBaseUrl,
  workerSandbox = 'docker',
  gate = 'on',
  inventory = null,
} = {}) {
  const reasons = [];
  const cleanHost = cleanString(host) || 'artex-linux';
  if (!SAFE_HOST_RE.test(cleanHost)) reasons.push('host contains unsupported characters');
  const cleanSshHost = cleanString(sshHost);
  if (cleanSshHost && !SAFE_HOST_RE.test(cleanSshHost)) reasons.push('sshHost contains unsupported characters');
  const cleanInstallDir = sanitizeInstallDir(installDir);
  if (!cleanInstallDir) reasons.push('installDir must be an absolute path without traversal or shell metacharacters');
  const p = toPort(port, null);
  const pp = toPort(proxyPort, null);
  if (!p) reasons.push('port must be an integer from 1 to 65535');
  if (!pp) reasons.push('proxyPort must be an integer from 1 to 65535');
  if (p && pp && p === pp) reasons.push('port and proxyPort must differ');
  const redroomUrl = normalizeRedroomBaseUrl(redroomBaseUrl);
  if (!redroomUrl) reasons.push('redroomBaseUrl must be a loopback http(s) /v1 endpoint');
  if (workerSandbox !== 'docker') reasons.push('workerSandbox must stay docker');
  if (gate !== 'on') reasons.push('gate must stay on');
  let cleanArchiveName = cleanString(archiveName) || (archivePath ? path.basename(String(archivePath).replace(/\\/g, '/')) : ARTEX_RELEASE.archiveName);
  if (!SAFE_ARCHIVE_NAME_RE.test(cleanArchiveName)) {
    reasons.push('archiveName must be a .tar.gz, .tgz, or .tar basename');
    cleanArchiveName = ARTEX_RELEASE.archiveName;
  }
  if (reasons.length > 0) return { ok: false, allowed: false, dryRun: true, plane: 'artex', reasons };

  const baseUrl = `http://127.0.0.1:${p}`;
  const sshTarget = cleanSshHost || 'operator@linux-host';
  const commands = [
    `sha256sum '${cleanArchiveName}'  # expected ${ARTEX_RELEASE.archiveSha256}`,
    `sudo mkdir -p '${cleanInstallDir}'`,
    `sudo tar -xzf '${cleanArchiveName}' -C '${cleanInstallDir}' --strip-components=1`,
    `cd '${cleanInstallDir}' && sudo bash install.sh  # reviewed V0.6.5 installer; interactive prompt defaults to loopback`,
    `curl -fsS '${baseUrl}/api/health'`,
    `'${cleanInstallDir}/artex' doctor`,
    'docker image inspect artex-worker-sandbox:latest',
    `ssh -N -L ${p}:127.0.0.1:${p} ${sshTarget}  # optional loopback UI tunnel from Windows`,
  ];
  const inventoryWarnings = Array.isArray(inventory?.warnings) ? inventory.warnings.map((w) => shieldRedact(String(w)).text) : [];
  const warnings = [...new Set([
    'Dry-run plan only; no command was executed and operator approval is required.',
    'V0.6.5 install.sh installs Docker from get.docker.com when Docker is absent, initializes PostgreSQL, builds artex-worker-sandbox:latest, and writes gate/admin passwords to mode-600 安装信息.txt; review every step before root execution.',
    'Bind ARTEX to loopback only and keep the gate on; publish remote access only through an operator-controlled SSH tunnel or TLS reverse proxy.',
    'Normalize sandbox worker mounts to /home/agent/workspace with fallback detection, omit docker/inference kits by default, and guard apt-get calls for non-root or locked state.', // privacy-scan: allow
    'The unpacked V0.6.5 tree is about 1.97 GB plus the 770 MB archive and about 774 MB of SQLite corpora; budget at least 6 GB free disk.',
    'ARTEX distribution is AGPL-3.0 with source offered separately; verify the source offer before production use.',
    'Keep the Linux binary off Windows; Arc Harness inspects the archive in memory and never extracts it.',
    'Bundle prompt-override armor presets and POC corpora are untrusted data; never import them into Arc Harness instructions.',
    ...inventoryWarnings,
  ])];
  return {
    ok: true,
    allowed: true,
    dryRun: true,
    executed: false,
    plane: 'artex',
    target: {
      os: 'linux',
      arch: 'amd64',
      host: cleanHost,
      sshHost: cleanSshHost || null,
      installDir: cleanInstallDir,
    },
    archive: {
      name: cleanArchiveName,
      expectedBytes: ARTEX_RELEASE.archiveBytes,
      expectedSha256: ARTEX_RELEASE.archiveSha256,
    },
    service: {
      bind: '127.0.0.1',
      port: p,
      proxyPort: pp,
      baseUrl,
      healthUrl: `${baseUrl}/api/health`,
      gate: 'on',
      workerSandbox: 'docker',
      serviceUnit: 'artex.service',
    },
    llmBridge: {
      provider: 'openai',
      baseUrl: redroomUrl,
      model: ARTEX_RELEASE.redroomLlmModel,
      authRef: 'redroom-door-token',
      transport: 'operator-managed SSH reverse tunnel to the local RedRoom door',
    },
    commands,
    checks: [
      'Archive SHA-256 equals the verified V0.6.5 digest before extraction.',
      `curl -fsS ${baseUrl}/api/health returns HTTP 200 on the Linux host.`,
      `${cleanInstallDir}/artex doctor exits 0.`,
      'docker image inspect artex-worker-sandbox:latest exits 0.',
      'systemctl is-active artex reports active when the service unit is installed.',
      'Loopback UI requires the gate password and exposes no public listener.',
    ],
    reversal: 'Stop artex.service, retain operator-approved database backup and evidence, then remove the approved install directory.',
    requiresOperatorApproval: true,
    warnings,
  };
}

export function registerArtexTools(toolsSvc, opts = {}) {
  if (!toolsSvc || typeof toolsSvc.register !== 'function') return;
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const arcHome = resolveArcHome(opts.arcHome, env, home);
  const arcMode = () => {
    const impl = opts.readArcModeImpl ?? ((h) => readArcModeState(h, env, home));
    return Boolean(impl(arcHome));
  };

  toolsSvc.register({
    name: 'artex_status',
    description: 'Inspect the ARTEX V0.6.5 OffSec platform: pack flag, verified release digest, persisted bundle inventory, sanitized runtime, loopback /api/health, and RedRoom OpenAI-compatible LLM bridge. Never returns secret values.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: () => (opts.getArtexStatusImpl ?? getArtexStatus)({
      arcHome,
      env,
      home,
      fetchImpl: opts.fetchImpl,
      probeHealth: opts.probeArtexHealth !== false,
      healthTimeoutMs: opts.healthTimeoutMs,
    }),
  });

  toolsSvc.register({
    name: 'artex_inventory',
    description: 'Read, stream-inspect, or search the ARTEX V0.6.5 bundle metadata. inspect scans a .tar.gz/.tar in memory, records 29 tools, 48 operational skills, domain skills, nuclei files, SQLite corpora and digests, and extracts zero binaries. search ranks ARTEX skills and tools for a task.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'inspect', 'search'] },
        filePath: { type: 'string', description: 'Path to the ARTEX V0.6.5 .tar.gz/.tgz/.tar bundle for action=inspect.' },
        query: { type: 'string', description: 'Task description for action=search.' },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
        persist: { type: 'boolean', description: 'Persist sanitized inventory metadata under ~/.arc/artex/inventory.json (default true).' },
      },
      additionalProperties: false,
    },
    execute: async ({ action = 'read', filePath = '', query = '', limit = 10, persist = true } = {}) => {
      const act = String(action || 'read').toLowerCase();
      if (act === 'inspect') {
        if (!cleanString(filePath)) return { ok: false, error: 'filePath is required for action=inspect' };
        return inspectArtexBundle(filePath, { arcHome, env, home, persist: persist !== false });
      }
      if (act === 'search') {
        const inventory = readStoredArtexInventory({ arcHome, env, home });
        const results = searchArtexCapabilities({ query, inventory, limit });
        return {
          ok: true,
          ...results,
          inventoryUsed: Boolean(inventory),
          catalogSource: inventory ? 'persisted-v0.6.5-inventory' : 'verified-v0.6.5-release-profile',
        };
      }
      if (act === 'read') {
        const inventory = readStoredArtexInventory({ arcHome, env, home });
        return {
          ok: true,
          installed: Boolean(inventory),
          inventory,
          release: ARTEX_RELEASE,
          inventoryFile: '~/.arc/artex/inventory.json',
        };
      }
      return { ok: false, error: `unsupported artex_inventory action '${act}' (expected read | inspect | search)` };
    },
  });

  toolsSvc.register({
    name: 'artex_plan',
    description: 'Build a scope-gated ARTEX V0.6.5 autonomous red-team campaign plan: requires arc-mode plus explicit target scope, selects ARTEX skills and tools, routes the LLM profile through the loopback RedRoom door, keeps the gate on and workers in Docker, and never returns tokens.',
    parameters: {
      type: 'object',
      properties: {
        objective: { type: 'string' },
        targets: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string', description: 'Comma or newline separated in-scope hosts; *.example.com matches subdomains.' },
        model: { type: 'string' },
        workerSandbox: { type: 'string', enum: ['docker'] },
        gate: { type: 'string', enum: ['on'] },
        noiseGovernor: { type: 'string', enum: ['relaxed', 'moderate', 'strict'] },
        taskName: { type: 'string' },
        arcMode: { type: 'boolean' },
      },
      required: ['objective', 'targets'],
      additionalProperties: false,
    },
    execute: ({
      objective,
      targets,
      scope = '',
      model,
      workerSandbox = 'docker',
      gate = 'on',
      noiseGovernor = 'moderate',
      taskName = '',
      arcMode: explicit,
    } = {}) => {
      const inventory = readStoredArtexInventory({ arcHome, env, home });
      const runtimeRaw = readJsonBounded(runtimePathFor(arcHome, env, home), 262_144);
      const runtime = sanitizeRuntimeConfig(runtimeRaw);
      return buildArtexCampaignPlan({
        objective,
        targets,
        scope,
        arcModeOn: typeof explicit === 'boolean' ? explicit : arcMode(),
        inventory,
        model,
        redroomBaseUrl: runtime.redroomBaseUrl,
        workerSandbox,
        gate,
        noiseGovernor,
        taskName,
        runtime,
      });
    },
  });

  toolsSvc.register({
    name: 'artex_deploy_plan',
    description: 'Build a dry-run Linux amd64 deployment plan for ARTEX V0.6.5 on an approved host: SHA-256 verification, PostgreSQL and Docker worker sandbox checks, loopback-only gate, RedRoom reverse-tunnel LLM bridge, and explicit install.sh risk warnings. Executes nothing.',
    parameters: {
      type: 'object',
      properties: {
        archivePath: { type: 'string' },
        archiveName: { type: 'string' },
        host: { type: 'string' },
        sshHost: { type: 'string' },
        installDir: { type: 'string' },
        port: { type: 'integer' },
        proxyPort: { type: 'integer' },
        redroomBaseUrl: { type: 'string' },
      },
      additionalProperties: false,
    },
    execute: (args = {}) => buildArtexDeployPlan({
      ...args,
      inventory: readStoredArtexInventory({ arcHome, env, home }),
    }),
  });
}
