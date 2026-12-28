/**
 * ARTEX V0.6.5 OffSec platform policy and pack descriptor.
 *
 * Shared by arc-core (workflow state), arc-mode (Advanced settings inventory),
 * arc-redroom (status) and arc-offsec (bundle inventory and campaign planning).
 * The descriptor stores no secrets and never imports bundle prompt payloads.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ARTEX_RELEASE = Object.freeze({
  product: 'ARTEX&LLM',
  version: 'V0.6.5',
  edition: 'V0.6.5 Linux amd64 release',
  packageName: 'ARTEX-LLM-V0.6.5-Linux-amd64',
  archiveName: 'ARTEX-LLM-V0.6.5-Linux-amd64.tar.gz',
  archiveBytes: 770898911,
  archiveSha256: 'f0fb984fe4b23b0bfcae8656df3a19562fe05314ff6e31362c385dcddbf02a1c',
  arch: 'linux/amd64',
  binary: 'artex',
  binaryBytes: 50077858,
  binarySha256: '3492b87847b2ebfb53445fbaae597bb80fc8f26bc99db4f58d2aa5add7ab7c81',
  license: 'AGPL-3.0',
  sourceIncluded: false,
  sourceOffer: 'ARTEX-LLM-V0.6.5-source.tar.gz',
  role: 'autonomous-red-team-execution',
  runtime: 'linux-amd64-postgresql-docker-worker',
  defaultAddr: '127.0.0.1:8787',
  defaultProxyAddr: '127.0.0.1:8788',
  healthPath: '/api/health',
  gateDefault: 'on',
  workerSandboxDefault: 'docker',
  redroomLlmBaseUrl: 'http://127.0.0.1:7425/v1',
  redroomLlmModel: 'agy:gemini-4-neon-high',
  dataProfile: Object.freeze({
    tools: 29,
    operationalSkills: 48,
    domainSkills: 8,
    skillDocs: 428,
    nucleiFiles: 14365,
    sqliteDatabases: 3,
  }),
});

export const ARTEX_TOOLS = Object.freeze([
  'apktool', 'apktool-cli', 'chisel', 'dalfox', 'dirsearch', 'dnsx', 'feroxbuster',
  'ffuf', 'frpc', 'frps', 'gobuster', 'gospider', 'httpx', 'jadx', 'jadx-cli',
  'katana', 'ligolo-agent', 'ligolo-proxy', 'mcp', 'mihomo', 'naabu', 'nuclei',
  'oneforall', 'penelope.py', 'subfinder', 'suo5', 'suo5-payloads', 'upx', 'wordlists',
]);

export const ARTEX_SKILLS = Object.freeze([
  'active-scan', 'api-recon', 'apk-recon', 'asset-correlation', 'c2-supershell',
  'chains-ad', 'chains-app', 'chains-meta', 'chains-pivot', 'chains-priv',
  'chains-recon', 'chains-rev', 'chains-web', 'chisel-tunnel', 'cloud-security',
  'cn-proxy-pool', 'code-audit', 'credential-attack', 'db-utilization', 'dir-bruteforce',
  'fofa-recon', 'frp-tunnel', 'fscan-intranet', 'gogo-scan', 'host-enum',
  'hunter-recon', 'infra-pivot', 'lateral-movement', 'memshell-fallback', 'nuclei-scan',
  'passive-recon', 'payout-flow-analysis', 'playwright-cli', 'quake-recon', 'recon-pipeline',
  'redteam-kit-host-notes', 'redteam-setup', 'reverse-expert', 'scopesentry', 'shell-handler',
  'shodan-recon', 'suo5-tunnel', 'tunnel-selection', 'unauth-exploit', 'vps-reverse-shell',
  'web-fingerprint', 'web-pentest-expert', 'webshell-toolkit',
]);

export const ARTEX_DOMAIN_SKILLS = Object.freeze([
  '0day-exploits', 'ctf', 'file-vulns', 'gambling-pentest', 'llm-ai-security',
  'mobile-security', 'reverse-engineering', 'web-injection',
]);

const TRUE_TOKENS = new Set(['1', 'true', 'on', 'yes', 'enabled']);
const FALSE_TOKENS = new Set(['0', 'false', 'off', 'no', 'disabled']);

export function normalizeArtexHome(arcHome, env = process.env, home = os.homedir()) {
  const explicit = typeof arcHome === 'string' ? arcHome.trim() : '';
  if (explicit) return explicit;
  const fromEnv = typeof env?.ARC_HOME === 'string' ? env.ARC_HOME.trim() : '';
  if (fromEnv) return fromEnv;
  return path.join(home, '.arc');
}

export function resolveArtexPlatformEnabled({ arcHome, flags = null, env = process.env, home = os.homedir() } = {}) {
  if (flags && typeof flags === 'object' && typeof flags.artex === 'boolean') {
    return flags.artex;
  }
  const rawEnv = typeof env?.ARC_ARTEX === 'string' ? env.ARC_ARTEX.trim().toLowerCase() : '';
  if (rawEnv) {
    if (FALSE_TOKENS.has(rawEnv)) return false;
    if (TRUE_TOKENS.has(rawEnv)) return true;
  }
  const h = normalizeArtexHome(arcHome, env, home);
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(h, 'artex', 'pack.json'), 'utf8'));
    if (typeof parsed?.enabled === 'boolean') return parsed.enabled;
  } catch {
    // default enabled
  }
  return true;
}

/** Fresh V0.6.5 platform descriptor; stale guard-era fields are never carried forward. */
export function buildArtexPackDescriptor({ enabled } = {}) {
  return {
    name: 'artex-platform',
    version: ARTEX_RELEASE.version,
    role: ARTEX_RELEASE.role,
    runtime: ARTEX_RELEASE.runtime,
    enabled: Boolean(enabled),
    enabledByDefault: true,
    flags: ['--artex', '--no-artex'],
    envVar: 'ARC_ARTEX',
    release: {
      product: ARTEX_RELEASE.product,
      packageName: ARTEX_RELEASE.packageName,
      arch: ARTEX_RELEASE.arch,
      binary: ARTEX_RELEASE.binary,
      binarySha256: ARTEX_RELEASE.binarySha256,
      license: ARTEX_RELEASE.license,
      sourceIncluded: false,
    },
    capabilities: [
      'bundle_inventory',
      'capability_routing',
      'campaign_planning',
      'deploy_planning',
      'redroom_llm_bridge',
      'docker_worker_sandbox',
      'loopback_gate',
    ],
    llmBridge: {
      baseUrl: ARTEX_RELEASE.redroomLlmBaseUrl,
      model: ARTEX_RELEASE.redroomLlmModel,
      authRef: 'redroom-door-token',
    },
  };
}

export function writeArtexPackDescriptor({ packFile, enabled } = {}) {
  if (!packFile || typeof packFile !== 'string') throw new Error('packFile is required');
  const descriptor = buildArtexPackDescriptor({ enabled });
  fs.mkdirSync(path.dirname(packFile), { recursive: true });
  const tmp = `${packFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(descriptor, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, packFile);
  return descriptor;
}

export function syncArtexPlatformDescriptor({ arcHome, enabled, env = process.env, home = os.homedir() } = {}) {
  const h = normalizeArtexHome(arcHome, env, home);
  const effective = typeof enabled === 'boolean'
    ? enabled
    : resolveArtexPlatformEnabled({ arcHome: h, env, home });
  return writeArtexPackDescriptor({
    packFile: path.join(h, 'artex', 'pack.json'),
    enabled: effective,
  });
}

export function readArtexPackInventory(arcHome, { env = process.env, home = os.homedir() } = {}) {
  const h = normalizeArtexHome(arcHome, env, home);
  const packFile = path.join(h, 'artex', 'pack.json');
  const inventoryFile = path.join(h, 'artex', 'inventory.json');
  const runtimeFile = path.join(h, 'artex', 'runtime.json');
  let enabled = resolveArtexPlatformEnabled({ arcHome: h, env, home });
  let stored = {};
  try {
    const raw = JSON.parse(fs.readFileSync(packFile, 'utf8'));
    if (raw && typeof raw === 'object') {
      stored = raw;
      if (typeof raw.enabled === 'boolean' && env?.ARC_ARTEX === undefined) enabled = raw.enabled;
    }
  } catch {
    // default descriptor
  }
  return {
    file: '~/.arc/artex/pack.json',
    inventoryFile: '~/.arc/artex/inventory.json',
    runtimeFile: '~/.arc/artex/runtime.json',
    name: 'artex-platform',
    version: ARTEX_RELEASE.version,
    role: ARTEX_RELEASE.role,
    runtime: ARTEX_RELEASE.runtime,
    enabled,
    enabledByDefault: true,
    flags: ['--artex', '--no-artex'],
    installed: fs.existsSync(inventoryFile),
    inventoryPresent: fs.existsSync(inventoryFile),
    runtimeConfigured: fs.existsSync(runtimeFile),
    llmBridge: {
      baseUrl: ARTEX_RELEASE.redroomLlmBaseUrl,
      model: ARTEX_RELEASE.redroomLlmModel,
      authRef: 'redroom-door-token',
    },
  };
}
