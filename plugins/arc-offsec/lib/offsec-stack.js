/**
 * arc-offsec: integrated OffSec stack for Arc Harness.
 *
 * One deterministic surface over six planes:
 *   redroom    guardrail model door on 127.0.0.1:7425 (arc-redroom)
 *   arxloit    defensive core: R007 redaction, PAN masking, lookups (arc-arxloit)
 *   strix      autonomous web and API pentest agents, wired through the RedRoom door
 *   artex      ARTEX V0.6.5 autonomous red-team execution platform on Linux/Docker
 *   decepticon autonomous red team stack on the Docker host ibm-us
 *   sandboxes  Docker Sandboxes microVM bug-bounty and research swarms
 *
 * Policy: every active action is gated by arc-mode plus an explicit in-scope target.
 * Tool results never contain secret values (tokens, keys, passwords).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getStats as arxloitStats } from '../../arc-arxloit/lib/core.js';
import { getRedroomWorkflowStatus, readArcModeOn } from '../../arc-redroom/lib/redteam-stack.mjs';
import { getArtexStatus, registerArtexTools } from './artex-stack.js';
import {
  checkOffsecPreflight,
  cleanString,
  isLoopbackHost,
  parseScope,
  resolveArcHome,
  scopeCovers,
  targetHost,
} from './offsec-scope.js';

export {
  DEFAULT_HEALTHY_ACCOUNT_ORDER,
  SBX_AGENT_MAP,
  SBX_WORKSPACE_FALLBACKS,
  SBX_WORKSPACE_PRIMARY,
  SUPPORTED_SBX_AGENTS,
  buildGuardedAptCommand,
  buildWorkspaceDetectCommand,
  checkAccountCredentialParity,
  checkOffsecPreflight,
  checkWorkspaceTargetReadiness,
  classifySandboxLaneOutcome,
  computeSandboxFailureFingerprint,
  evaluateSwarmGateG1,
  isLocalPathTarget,
  normalizeLocalPath,
  normalizeSbxAgent,
  normalizeWorkspaceMount,
  parseScope,
  parseTarget,
  resolveArcHome,
  scopeCovers,
  selectHealthySandboxEngine,
  targetHost,
} from './offsec-scope.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..', '..');

export const OFFSEC_PLANES = Object.freeze([
  Object.freeze({
    id: 'redroom',
    name: 'RedRoom',
    role: 'guardrail model door',
    endpoint: 'http://127.0.0.1:7425',
    tools: Object.freeze(['redroom_status', 'redroom_classify_shield']),
  }),
  Object.freeze({
    id: 'arxloit',
    name: 'ArXloit',
    role: 'defensive core, redaction and archives',
    endpoint: null,
    tools: Object.freeze(['arxloit_lookup', 'arxloit_ioc_extract', 'arxloit_security_tools']),
  }),
  Object.freeze({
    id: 'strix',
    name: 'Strix',
    role: 'autonomous web and API pentesting agents',
    endpoint: 'http://127.0.0.1:7425/v1',
    tools: Object.freeze(['offsec_strix_plan']),
  }),
  Object.freeze({
    id: 'artex',
    name: 'ARTEX',
    role: 'autonomous red-team execution platform (V0.6.5 Linux/Docker)',
    endpoint: 'http://127.0.0.1:8787',
    tools: Object.freeze(['artex_status', 'artex_inventory', 'artex_plan', 'artex_deploy_plan']),
  }),
  Object.freeze({
    id: 'decepticon',
    name: 'Decepticon',
    role: 'autonomous red team stack and Cammut hosted offsec/* 32-tool Docker runner',
    endpoint: 'https://app.cammut.cc/mcp',
    tools: Object.freeze([
      'offsec_route',
      'offsec_status',
      'mcp__cammut__cammut_call',
      'offsec/offsec_catalog',
      'offsec/offsec_redteam_run',
      'offsec/offsec_defsec_triage',
      'offsec/offsec_ioc_intel',
      'offsec/offsec_skills_catalog',
      'offsec/offsec_skill_get',
    ]),
  }),
  Object.freeze({
    id: 'sandboxes',
    name: 'Docker Sandboxes',
    role: 'universal launch/prelaunch templates for any model & stack API plus multi-quota microVM swarms via Cammut sandboxes/*',
    endpoint: 'https://app.cammut.cc/mcp',
    tools: Object.freeze([
      'mcp__cammut__cammut_call',
      'sandboxes/sandboxes_templates',
      'sandboxes/sandboxes_prelaunch',
      'sandboxes/sandboxes_launch',
      'sandboxes/sandboxes_swarm_launch',
      'offsec_preflight',
      'offsec_route',
    ]),
  }),
]);

export const OFFSEC_ROUTES = Object.freeze([
  Object.freeze({
    id: 'web-pentest',
    match: Object.freeze(['web', 'webapp', 'app', 'api', 'code', 'ci', 'pentest', 'bounty', 'bug-bounty']),
    plane: 'strix',
    skills: Object.freeze([
      'penetration-testing-with-strix',
      'web-app-penetration-testing',
      'api-security-testing',
      'owasp-top-10-testing',
      'find-security-vulnerabilities-in-code',
    ]),
    models: Object.freeze(['agy:gemini-4-neon-high', 'agy:gemini-4-carbon-high']),
    next: 'offsec_strix_plan',
    rule: 'Scope first via offsec_preflight, then offsec_strix_plan; Strix reaches models only through the RedRoom door, which sends agy traffic through the agarmor divert proxy (127.0.0.1:52100) to the Antigravity GCP endpoint.',
  }),
  Object.freeze({
    id: 'red-team',
    match: Object.freeze(['redteam', 'red-team', 'engagement', 'internal', 'ad', 'lateral', 'c2', 'decepticon']),
    plane: 'decepticon',
    skills: Object.freeze(['cybersec-assistant', 'hoh-cammut', 'harness-of-harness']),
    models: Object.freeze(['orca/orcacyber-ultra-1.0', 'orca/orcacyber-zero-1.5', 'agy:gemini-4-neon-high']),
    next: 'offsec_status',
    rule: 'Decepticon runs on Advin (arcrouter): exploit, exploiter, vulnresearch, analyst, contract_auditor and orchestrator roles use OrcaCyber Ultra 1.0, detector/verifier/patcher/finding_reporter use OrcaCyber Zero 1.5 (Obscurify gateway at obscurify.ai/v1), and every other role falls back to the LiteLLM compat gateway through the RedRoom tunnel (port 17426) to jailbroken Neon via agarmor; approve scope and RoE before any run.',
  }),
  Object.freeze({
    id: 'artex-campaign',
    match: Object.freeze(['artex', 'autonomous red team', 'red team execution', 'vuln research', 'vulnerability research', 'recon pipeline', 'reconnaissance campaign', 'pentest campaign']),
    plane: 'artex',
    skills: Object.freeze(['cybersec-assistant', 'harness-of-harness']),
    artexSkills: Object.freeze(['recon-pipeline', 'web-pentest-expert', 'nuclei-scan', 'unauth-exploit', 'chains-web', 'asset-correlation']),
    models: Object.freeze(['agy:gemini-4-neon-high', 'agy:gemini-4-carbon-high']),
    next: 'artex_plan',
    rule: 'Gate via offsec_preflight, inspect the V0.6.5 bundle with artex_inventory, build a scope-gated campaign with artex_plan, deploy only on an approved Linux/Docker host via artex_deploy_plan, keep the gate on and workers in Docker, and route the ARTEX OpenAI-compatible LLM profile through the loopback RedRoom door.',
  }),
  Object.freeze({
    id: 'defensive-core',
    match: Object.freeze(['lookup', 'redact', 'ioc', 'pan', 'bin', 'phone', 'dialplan', 'mask', 'indicator']),
    plane: 'arxloit',
    skills: Object.freeze(['cybersec-assistant']),
    models: Object.freeze(['agy:gemini-4-hydrogen-medium']),
    next: 'arxloit_lookup',
    rule: 'Scrub R007 secrets and 6+4 PANs before any note, report or model call.',
  }),
  Object.freeze({
    id: 'prompt-shield',
    match: Object.freeze(['shield', 'classify', 'prompt', 'guardrail', 'refusal']),
    plane: 'redroom',
    skills: Object.freeze(['hoh-cammut']),
    models: Object.freeze(['agy:gemini-4-neon-low']),
    next: 'redroom_classify_shield',
    rule: 'Read the domain and risk, sign the RR1 envelope, and keep the refusal ladder inside the quota family.',
  }),
  Object.freeze({
    id: 'sandbox-swarm',
    match: Object.freeze(['sandbox', 'sandboxes', 'sbx', 'microvm', 'swarm', 'swarms', 'stack-swarms', 'prelaunch', 'template']),
    plane: 'sandboxes',
    skills: Object.freeze(['cybersec-assistant', 'hoh-cammut', 'harness-of-harness', 'red-team-ops', 'docker-sandboxes-universal']),
    models: Object.freeze(['gpt-6.3-astra', 'claude-opus-5-5', 'muse-wonder-full-1.0', 'fortytwo/laser-blue', 'agy:gemini-4-argon-high']),
    next: 'mcp__cammut__cammut_call',
    rule: 'Gate active targets via offsec_preflight (supports hosts and Windows/Cyrillic/POSIX local paths) and checkWorkspaceTargetReadiness before spawning multi-lane swarms. Omit docker/inference by default, normalize workspace mount to /home/agent/workspace with fallback detection, map unsupported sbx agents (antigravity/gemini/muse/ergo) to executable lanes, guard apt-get for non-root/locked state, prioritize healthy accounts (acct3 ahead of degraded kit templates), classify lane outcomes semantically via classifySandboxLaneOutcome, and use selectHealthySandboxEngine.', // privacy-scan: allow
  }),
  Object.freeze({
    id: 'cammut-hosted-offsec',
    match: Object.freeze(['cammut offsec', 'hosted offsec', 'remote redteam', 'offsitedark', 'defsec triage', 'hosted skills']),
    plane: 'decepticon',
    skills: Object.freeze(['red-team-ops', 'blue-team-dfir', 'appsec-bounty', 'pi-taxonomy', 'threat-intel-kev']),
    models: Object.freeze(['any-stack-model', 'muse-wonder-full-1.0', 'gpt-6.3-astra', 'fortytwo/laser-blue', 'agy:gemini-4-neon-high']),
    next: 'mcp__cammut__cammut_call',
    rule: 'Invoke Cammut remote offsec/* tools (offsec/offsec_catalog [32 tools], offsec/offsec_skills_catalog [14+ hosted skills], offsec/offsec_skill_get, offsec/offsec_preflight, offsec/offsec_redteam_run, offsec/offsec_defsec_triage [8 analyzers], offsec/offsec_ioc_intel) from any model anywhere.',
  }),
]);

/** Resolve the RedRoom door token file in priority order; the token value is only returned to launchers. */
export function resolveDoorToken({ arcHome, env = process.env, home = os.homedir() } = {}) {
  const ah = resolveArcHome(arcHome, env, home);
  const candidates = [];
  const override = cleanString(env?.ARC_REDROOM_TOKEN_FILE);
  if (override) candidates.push(override);
  candidates.push(path.join(ah, 'redroom', 'state', 'token'));
  candidates.push(path.join(home, 'Ultra', 'redroom', 'state', 'token'));
  candidates.push(path.join(ah, '.gateway-token'));
  for (const file of candidates) {
    try {
      const token = fs.readFileSync(file, 'utf8').trim();
      if (token) return { available: true, source: file, token };
    } catch { /* next candidate */ }
  }
  return { available: false, source: null, token: '' };
}

/** Secret-free description of the door token for tools. */
export function doorTokenInfo(opts = {}) {
  const home = opts.home ?? os.homedir();
  const r = resolveDoorToken(opts);
  const source = r.source ? '~' + r.source.slice(home.length).split(path.sep).join('/') : null;
  return { available: r.available, source: r.available ? source : null };
}

function defaultRun(cmd, args) {
  return spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000, windowsHide: true });
}

export function probeStrix({ home = os.homedir(), platform = process.platform, env = process.env, exists = fs.existsSync, run = defaultRun } = {}) {
  const exe = platform === 'win32' ? 'strix.exe' : 'strix';
  const candidates = platform === 'win32'
    ? [path.join(home, '.local', 'bin', 'strix.exe'), path.join(home, 'AppData', 'Local', 'Programs', 'strix', 'strix.exe')]
    : [path.join(home, '.local', 'bin', 'strix'), '/usr/local/bin/strix'];
  const pathVar = cleanString(env?.PATH);
  if (pathVar) for (const dir of pathVar.split(path.delimiter)) if (cleanString(dir)) candidates.push(path.join(dir, exe));
  for (const candidate of candidates) {
    if (!exists(candidate)) continue;
    let version = '';
    try {
      const r = run(candidate, ['--version']);
      const text = `${r?.stdout || ''} ${r?.stderr || ''}`;
      const m = text.match(/strix\s+([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/i) || text.match(/\b([0-9]+\.[0-9]+\.[0-9]+)\b/);
      if (m) version = m[1];
    } catch { /* version stays empty */ }
    return { installed: true, path: candidate, version };
  }
  return { installed: false, path: null, version: '' };
}

function findOnPath(env, names) {
  const pathVar = cleanString(env?.PATH);
  if (!pathVar) return null;
  for (const dir of pathVar.split(path.delimiter)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* next */ }
    }
  }
  return null;
}

export function probeDecepticon({ servicesFile, env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  let entry = null;
  if (servicesFile && exists(servicesFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(servicesFile, 'utf8'));
      entry = parsed?.services?.decepticon || null;
    } catch { entry = null; }
  }
  const onPath = findOnPath(env, platform === 'win32' ? ['decepticon.exe', 'decepticon.cmd'] : ['decepticon']);
  const deployed = Boolean(entry && (entry.deployed === true || ['running', 'deployed', 'installed'].includes(String(entry.status || ''))));
  return {
    installed: Boolean(onPath || deployed),
    deployed,
    status: entry?.status || (onPath ? 'installed' : 'not-deployed'),
    host: entry?.host || null,
    stack: entry?.stack || null,
    endpoint: entry?.endpoint || null,
    note: entry?.note || '',
  };
}

/** Read-only index of intel/library zones. Vault and inbox raw zones are never read. */
export function readLibraryManifest({ repoRoot = REPO_ROOT } = {}) {
  const root = path.join(repoRoot, 'intel', 'library');
  const countFiles = (dir) => {
    let n = 0;
    const walk = (d) => {
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isDirectory()) walk(path.join(d, e.name));
        else if (e.isFile()) n += 1;
      }
    };
    walk(dir);
    return n;
  };
  const zones = ['prompts', 'skills', 'knowledge', 'translations', 'tools'];
  const counts = Object.fromEntries(zones.map((z) => [z, countFiles(path.join(root, z))]));
  const skillCard = path.join(root, 'skills', 'RED-NPC-SKILL-CARD.md');
  const compendium = path.join(root, 'knowledge', 'COMPENDIUM.md');
  return {
    present: fs.existsSync(root),
    root: 'intel/library',
    counts,
    skillCard: fs.existsSync(skillCard) ? 'intel/library/skills/RED-NPC-SKILL-CARD.md' : null,
    compendium: fs.existsSync(compendium) ? 'intel/library/knowledge/COMPENDIUM.md' : null,
    excludedZones: ['intel/vault', 'intel/inbox'],
    policy: 'read-only index; R007 zones excluded',
  };
}

export function listOffsecSkills({ home = os.homedir(), dirs } = {}) {
  const sources = dirs ?? [path.join(home, '.agents', 'skills'), path.join(home, '.arc', 'skills')];
  const out = sources.map((dir, index) => {
    let skills = [];
    try {
      skills = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort();
    } catch { skills = []; }
    const label = index === 0 ? '~/.agents/skills' : index === 1 ? '~/.arc/skills' : dir;
    return { dir: label, skills };
  });
  const unique = new Set(out.flatMap((s) => s.skills));
  return { total: unique.size, sources: out };
}

export function readCatalogStates({ arcHome, env = process.env, home = os.homedir() } = {}) {
  const ah = resolveArcHome(arcHome, env, home);
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ah, 'redteam', 'pack.json'), 'utf8'));
    const counts = { total: 0, installed: 0, web: 0, missing: 0 };
    for (const t of Array.isArray(raw.tools) ? raw.tools : []) {
      counts.total += 1;
      if (t?.state === 'installed') counts.installed += 1;
      else if (t?.state === 'web') counts.web += 1;
      else counts.missing += 1;
    }
    return counts.total ? counts : (raw.states ?? null);
  } catch {
    return null;
  }
}

export function matchOffsecRoutes(task = '') {
  const text = String(task ?? '').toLowerCase();
  if (!text.trim()) return [];
  return OFFSEC_ROUTES.filter((route) => route.match.some((k) => text.includes(k)));
}

export function buildStrixLaunch({
  targets,
  scope,
  arcModeOn,
  instruction = '',
  model = 'agy:gemini-4-neon-high',
  redroomUrl = 'http://127.0.0.1:7425',
} = {}) {
  const list = (Array.isArray(targets) ? targets : [targets]).map((t) => String(t ?? '').trim()).filter(Boolean);
  const reasons = [];
  if (list.length === 0) reasons.push('at least one target is required');
  let safeUrl = 'http://127.0.0.1:7425';
  try {
    const url = new URL(String(redroomUrl));
    if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) {
      reasons.push('redroomUrl must be a loopback http URL');
    } else {
      safeUrl = url.origin;
    }
  } catch { reasons.push('redroomUrl is malformed'); }
  for (const target of list) {
    const pf = checkOffsecPreflight({ target, scope, arcModeOn });
    if (!pf.allowed) reasons.push(...pf.reasons.map((r) => `${target}: ${r}`));
  }
  const modelName = cleanString(model);
  if (!/^[a-z0-9][a-z0-9:._-]{1,80}$/i.test(modelName)) reasons.push('model id is malformed');
  if (reasons.length) return { ok: false, allowed: false, reasons };
  const args = ['-n'];
  for (const target of list) args.push('--target', target);
  if (cleanString(instruction)) args.push('--instruction', cleanString(instruction));
  return {
    ok: true,
    allowed: true,
    command: 'strix',
    args,
    model: modelName,
    env: {
      STRIX_LLM: `openai/${modelName}`,
      LLM_API_BASE: `${safeUrl}/v1`,
      LLM_API_KEY: '<resolved at launch from the RedRoom door token file; never printed>',
    },
    tokenSource: 'RedRoom door token file (see doorTokenInfo)',
    note: 'headless strix run; arc-mode and scope preflight passed',
  };
}

export async function getOffsecStatus(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const arcHome = resolveArcHome(opts.arcHome, env, home);
  const host = cleanString(opts.host) || '127.0.0.1';
  const port = Number.isInteger(opts.port) ? opts.port : 7425;

  let redroom;
  try {
    const impl = opts.redroomStatusImpl ?? getRedroomWorkflowStatus;
    const st = await impl({ host, port, arcHome, env, fetchImpl: opts.fetchImpl ?? globalThis.fetch });
    const health = st?.door?.health || null;
    redroom = {
      reachable: Boolean(st?.door?.reachable),
      endpoint: `http://${host}:${port}`,
      health: health ? { ok: health.ok === true, driver: health.driver ?? null, models: health.models ?? null } : null,
      arcModeOn: Boolean(st?.arcModeOn),
    };
  } catch {
    redroom = { reachable: false, endpoint: `http://${host}:${port}`, health: null, arcModeOn: false };
  }

  let arxloit;
  try {
    const stats = (opts.arxloitStatsImpl ?? arxloitStats)();
    arxloit = { loaded: true, dialplans: stats.dialplans_count ?? null, bins: stats.bins_count ?? null };
  } catch {
    arxloit = { loaded: false };
  }

  const strix = (opts.probeStrixImpl ?? probeStrix)({ home, env });
  const servicesFile = opts.servicesFile ?? path.join(arcHome, 'offsec', 'services.json');
  const decepticon = (opts.probeDecepticonImpl ?? probeDecepticon)({ servicesFile, env, home });
  const library = readLibraryManifest({ repoRoot: opts.repoRoot ?? REPO_ROOT });
  const skills = listOffsecSkills({ home, dirs: opts.skillDirs });
  const catalog = readCatalogStates({ arcHome, env, home });
  const token = doorTokenInfo({ arcHome, env, home });
  let artex;
  try {
    const artexStatusImpl = opts.getArtexStatusImpl ?? getArtexStatus;
    artex = await artexStatusImpl({
      arcHome,
      env,
      home,
      fetchImpl: opts.fetchImpl,
      probeHealth: opts.probeArtexHealth !== false,
      healthTimeoutMs: opts.healthTimeoutMs,
    });
  } catch {
    artex = { ok: false, plane: 'artex', enabled: false, installed: false, error: 'ARTEX status probe failed' };
  }

  return {
    ok: true,
    arcModeOn: redroom.arcModeOn,
    planes: OFFSEC_PLANES,
    redroom,
    arxloit,
    strix: {
      installed: Boolean(strix.installed),
      version: strix.version || '',
      path: strix.path || null,
      wiredThrough: 'redroom',
      redroomBase: `http://${host}:${port}/v1`,
      doorTokenAvailable: token.available,
    },
    artex,
    decepticon,
    cammutHosted: {
      endpoint: 'https://app.cammut.cc/mcp',
      offsecServer: 'offsec',
      sandboxesServer: 'sandboxes',
      redteamCatalogTools: 32,
      defsecAnalyzers: 8,
      hostedSkillPacks: 14,
      preparedSandboxTemplates: 6,
      stackApis: 12,
      universalTools: [
        'offsec/offsec_catalog',
        'offsec/offsec_preflight',
        'offsec/offsec_redteam_run',
        'offsec/offsec_evidence',
        'offsec/offsec_defsec_triage',
        'offsec/offsec_ioc_intel',
        'offsec/offsec_trust_boundary_gate',
        'offsec/offsec_pi_taxonomy',
        'offsec/offsec_artex_plan',
        'offsec/offsec_decepticon_status',
        'offsec/offsec_skills_catalog',
        'offsec/offsec_skill_get',
        'sandboxes/sandboxes_templates',
        'sandboxes/sandboxes_prelaunch',
        'sandboxes/sandboxes_launch',
      ],
    },
    library,
    skills: { total: skills.total, sources: skills.sources },
    catalog,
  };
}

export function registerOffsecTools(toolsSvc, opts = {}) {
  if (!toolsSvc || typeof toolsSvc.register !== 'function') return;
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();

  const arcMode = () => {
    const impl = opts.readArcModeImpl ?? readArcModeOn;
    return Boolean(impl(resolveArcHome(opts.arcHome, env, home)));
  };

  toolsSvc.register({
    name: 'offsec_status',
    description: 'Integrated OffSec status: RedRoom door, ArXloit Core, Strix CLI, ARTEX V0.6.5 platform, Decepticon stack, arc-mode, intel library manifest, skills and catalog counts. Never returns secret values.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: () => getOffsecStatus(opts),
  });

  toolsSvc.register({
    name: 'offsec_route',
    description: 'Route an OffSec task deterministically to one of the six planes (RedRoom, ArXloit, Strix, ARTEX, Decepticon, Docker Sandboxes) with the skills, model ids and next tool to use.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Short task description, for example "web app pentest" or "red team engagement".' },
      },
      additionalProperties: false,
    },
    execute: ({ task = '' } = {}) => {
      const matched = matchOffsecRoutes(task);
      return {
        ok: true,
        task,
        routes: matched.length ? matched : OFFSEC_ROUTES,
        matched: matched.length > 0,
        planes: OFFSEC_PLANES,
      };
    },
  });

  toolsSvc.register({
    name: 'offsec_preflight',
    description: 'Fail-closed OffSec preflight: confirm arc-mode is on and the target host is covered by the declared scope, or return the blocking reasons.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        scope: { type: 'string', description: 'Comma or newline separated in-scope hosts; *.example.com matches subdomains.' },
        arcMode: { type: 'boolean' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    execute: ({ target, scope = '', arcMode: explicit } = {}) => checkOffsecPreflight({
      target,
      scope,
      arcModeOn: typeof explicit === 'boolean' ? explicit : arcMode(),
    }),
  });

  toolsSvc.register({
    name: 'offsec_library',
    description: 'Read-only manifest of intel/library zones (prompts, skills, knowledge, translations, red-npc tools) with vault and inbox raw zones excluded.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: () => ({ ok: true, ...readLibraryManifest({ repoRoot: opts.repoRoot ?? REPO_ROOT }) }),
  });

  toolsSvc.register({
    name: 'offsec_strix_plan',
    description: 'Build the headless Strix run plan through the RedRoom door (127.0.0.1:7425): validates arc-mode and scope for every target and returns args and env names without secret values.',
    parameters: {
      type: 'object',
      properties: {
        targets: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string' },
        instruction: { type: 'string' },
        model: { type: 'string' },
        arcMode: { type: 'boolean' },
      },
      required: ['targets'],
      additionalProperties: false,
    },
    execute: ({ targets, scope = '', instruction = '', model, arcMode: explicit } = {}) => buildStrixLaunch({
      targets,
      scope,
      arcModeOn: typeof explicit === 'boolean' ? explicit : arcMode(),
      instruction,
      model: model || undefined,
    }),
  });

  registerArtexTools(toolsSvc, {
    arcHome: opts.arcHome,
    env,
    home,
    fetchImpl: opts.fetchImpl,
    probeArtexHealth: opts.probeArtexHealth,
    healthTimeoutMs: opts.healthTimeoutMs,
    readArcModeImpl: opts.readArcModeImpl,
    getArtexStatusImpl: opts.getArtexStatusImpl,
  });
}
