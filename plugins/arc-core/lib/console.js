// arc-core console & loops (2026-11-15): Unified C2 console model (4 workspaces, 4 connectors,
// 5 seats, 3-pane Research session, Decision map, 30-day consent grants, Prose detector, live
// Cammut/HoH/Molecullage read routes) and 7 proposal-only update loops with ~/.arc state preservation
// (Slices U1, U2, Phase 1b.2-1b.3, Phase 4.1-4.8 N7a-N7e).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHANNELS as UPDATE_CHANNELS, parseVersion } from './updater.js';
import { redactSecrets } from './memory-policy.js';
import { check as proseGateCheck, checkBilingualNarrative, checkNarrativeContradictions } from './prose-gate.js';
import { stripProseCodeAndUrls } from './prose-voice.js';
import { runLocalCommand } from './command-run.js';
import { loadWorkflowState, mergeFlags, saveWorkflowState, validateFlags } from './workflow.js';

export const WORKSPACES = Object.freeze(['Research', 'Memory', 'Molecullage', 'Prose']);
export const CONNECTORS = Object.freeze(['Servers', 'Keys', 'Apps', 'Audit', 'Updates']);
export const SEATS = Object.freeze(['Planner', 'Reviewer', 'Falsifier', 'Vision', 'Prose']);
export const RESEARCH_PANES = Object.freeze(['Map', 'Claims', 'Evidence']);
export const RESEARCH_VIEWS = Object.freeze(['Map', 'Claims', 'Evidence', 'Release']);
export const DECISION_ACTIONS = Object.freeze(['Pursue', 'Park', 'Drop', 'Request a test']);
export const CONSENT_MODES = Object.freeze(['Single action', 'Grant for 30 days', 'Revoke']);
export const LADDER_RUNGS = Object.freeze([
  Object.freeze({ id: 'L1', label: 'Self-calibration', active: true }),
  Object.freeze({ id: 'L2', label: 'Proxy correlation', active: true }),
  Object.freeze({ id: 'L3', label: 'Prospective holdout', active: true }),
  Object.freeze({ id: 'L4', label: 'Wet-lab benchmark', active: true }),
  Object.freeze({ id: 'L5', label: 'Automated model routing', active: false }),
  Object.freeze({ id: 'L6', label: 'Autonomous tool authoring', active: false }),
]);

export const UPDATE_LOOPS = Object.freeze([
  'policy-review',
  'shelf-freshness',
  'calibration-check',
  'memory-compaction',
  'toolpack-audit',
  'prose-lexicon-sync',
  'benchmark-regression',
]);

export function proposeUpdateLoop({ loop, summary, diff = [] } = {}) {
  if (!UPDATE_LOOPS.includes(loop)) {
    return { ok: false, error: `Unknown update loop: ${String(loop)}` };
  }
  if (typeof summary !== 'string' || !summary.trim()) {
    return { ok: false, error: 'Update loop proposal requires a non-empty summary' };
  }
  return {
    ok: true,
    loop,
    summary: summary.trim(),
    diff: Array.isArray(diff) ? [...diff] : [],
    status: 'proposed',
    autoApplied: false,
    requiresOperatorApproval: true,
  };
}

export function verifyUpdateChannel({
  channel = 'stable',
  currentVersion = '0.1.0',
  candidateVersion = '0.2.0',
  signatureValid = false,
  userStateFiles = ['config.json', 'local-plugins', 'memory.json'],
} = {}) {
  if (!['stable', 'beta', 'nightly'].includes(channel)) {
    return { ok: false, error: `Unknown update channel: ${String(channel)}` };
  }
  if (!signatureValid) {
    return { ok: false, error: 'Refused unsigned update bundle' };
  }
  return {
    ok: true,
    channel,
    from: currentVersion,
    to: candidateVersion,
    preservedUserState: [...userStateFiles],
    cleanRollbackAvailable: true,
  };
}

export function createConsentGrant({ appId, scopes = [], grantedAtMs = Date.now(), ttlDays = 30 } = {}) {
  if (typeof appId !== 'string' || !appId.trim()) {
    throw new Error('appId is required for a consent grant');
  }
  const expiresAtMs = grantedAtMs + ttlDays * 24 * 60 * 60 * 1000;
  let revoked = false;
  return {
    appId: appId.trim(),
    scopes: [...scopes],
    grantedAtMs,
    expiresAtMs,
    revoke() {
      revoked = true;
    },
    isValid(nowMs = Date.now()) {
      return !revoked && nowMs < expiresAtMs;
    },
  };
}

const CONTRAST_PATTERNS = [
  /\b(?:(?:is|are|was|were)\s+)?not\s+(?:[a-z]+\s+){0,4}[a-z]+,\s*(?:but|it is|it's)\s+(?:[a-z]+\s+){0,3}[a-z]+\b/i,
  /\b(?:rather\s+than|instead\s+of)\b/i,
  /\bnot\s+(?:just|merely|simply)\b|,\s*not\s+(?:a|an|the)\b/i,
  /(?<![\u0430-\u044f\u0451\w-])\u043d\u0435\s+[^,.;:!?\n]{1,50},\s*\u0430\s|,\s*\u0430\s+\u043d\u0435\s+/iu,
];

const RU_INANIM_PASSIVE_RE = /\b(?:\u043c\u043e\u0434\u0435\u043b\u044c\u044e|\u0441\u0435\u0442\u044c\u044e|\u043d\u0435\u0439\u0440\u043e\u0441\u0435\u0442\u044c\u044e|\u0430\u043b\u0433\u043e\u0440\u0438\u0442\u043c\u043e\u043c|\u043f\u0440\u043e\u0433\u0440\u0430\u043c\u043c\u043e\u0439|\u043c\u043e\u0434\u0443\u043b\u0435\u043c|\u043f\u043b\u0430\u0442\u0444\u043e\u0440\u043c\u043e\u0439|\u0431\u043b\u043e\u043a\u043e\u043c|\u0433\u0435\u043d\u0435\u0440\u0430\u0442\u043e\u0440\u043e\u043c|\u0440\u043e\u0443\u0442\u0435\u0440\u043e\u043c|\u043c\u0430\u0440\u0448\u0440\u0443\u0442\u0438\u0437\u0430\u0442\u043e\u0440\u043e\u043c|\u043a\u043e\u0434\u0438\u0440\u043e\u0432\u0449\u0438\u043a\u043e\u043c|\u0441\u043b\u043e\u0435\u043c|\u0434\u0435\u043a\u043e\u0434\u0435\u0440\u043e\u043c|\u0440\u0435\u0448\u0430\u0442\u0435\u043b\u0435\u043c)\s+[\u0430-\u044f\u0451]+(?:\u0435\u0442\u0441\u044f|\u044e\u0442\u0441\u044f|\u0430\u0435\u0442\u0441\u044f|\u044f\u0435\u0442\u0441\u044f|\u0443\u0435\u0442\u0441\u044f|\u0430\u043d\u044b|\u0435\u043d\u044b|\u043e\u043d\u044b|\u0430\u0442\u044b)\b/iu;
const RU_PARTICIPIAL_TAIL_RE = /,\s*(?:\u043e\u0431\u0435\u0441\u043f\u0435\u0447\u0438\u0432\u0430\u044f|\u043f\u043e\u0437\u0432\u043e\u043b\u044f\u044f|\u0434\u0435\u043c\u043e\u043d\u0441\u0442\u0440\u0438\u0440\u0443\u044f|\u0433\u0430\u0440\u0430\u043d\u0442\u0438\u0440\u0443\u044f|\u043e\u0442\u043a\u0440\u044b\u0432\u0430\u044f|\u0444\u043e\u0440\u043c\u0438\u0440\u0443\u044f)\b/iu;
const CLIP_VERDICT_RE = /^(?:and |but |so |all )?(?:[\w'-]+ ){0,3}(?:check|checks|test|tests|gate|gates|scan|scans|build|builds|run|runs)\s+(?:pass|passes|passed|fail|fails|failed|work|works|is green|are green)[.!]$/i;
const GOST_STRUCT_DASH_RE = /^\s*(?:#{1,6}\s+|\d+[.)]\s+|[-*+]\s+)?[*_]{0,2}(?:\u0420\u0438\u0441\u0443\u043d\u043e\u043a|\u0422\u0430\u0431\u043b\u0438\u0446\u0430|\u041f\u0440\u0438\u043c\u0435\u0447\u0430\u043d\u0438\u0435|\u0421\u043b\u0430\u0439\u0434|\u042d\u0442\u0430\u043f|\u0412\u0435\u0445\u0430|\u0426\u0435\u043b\u044c\s+\u0440\u0430\u0431\u043e\u0442\u044b)\b/i;

const FORMULAIC_OPENERS = [
  /\bdelve\s+into\b/i,
  /\btestament\s+to\b/i,
  /\bparadigm\s+shift\b/i,
  /\bseamlessly\b/i,
  /\bholistic\b/i,
];

let cachedLexiconKey = null;
let cachedRefusedEntries = null;

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function loadRefusedLexicon(lexiconPath) {
  const defaultDir = path.join(os.homedir(), 'arc-harness', 'shared', 'lexicon');
  const files = typeof lexiconPath === 'string' && lexiconPath.trim()
    ? [lexiconPath.trim()]
    : [path.join(defaultDir, 'refused.en.txt'), path.join(defaultDir, 'refused.ru.txt')];
  const key = files.join('||');
  if (cachedRefusedEntries && cachedLexiconKey === key) return cachedRefusedEntries;
  const entries = [];
  for (const file of files) {
    try {
      if (fs.existsSync(file)) {
        const raw = fs.readFileSync(file, 'utf8');
        const isRu = file.endsWith('.ru.txt');
        for (const line of raw.split(/\r?\n/)) {
          const phrase = line.trim();
          if (!phrase || phrase.startsWith('#')) continue;
          const escaped = escapeRegex(phrase).replace(/\s+/g, '\\s+');
          const pattern = isRu
            ? new RegExp('(?<![\\u0430-\\u044f\\u0451a-z0-9])' + escaped + '(?![\\u0430-\\u044f\\u0451a-z0-9])', 'iu')
            : new RegExp('\\b' + escaped + '\\b', 'i');
          entries.push({ phrase, pattern });
        }
      }
    } catch {
      // Offline fallback uses built-in FORMULAIC_OPENERS and prose-gate SPEC.
    }
  }
  cachedLexiconKey = key;
  cachedRefusedEntries = entries;
  return entries;
}

export function detectFormulaicProse(text = '', opts = {}) {
  const findings = [];
  const seen = new Set();
  const s = String(text || '');
  const pushFinding = (kind, match, extra = {}) => {
    const key = kind + ':' + String(match).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ kind, match, ...extra });
  };
  for (const re of CONTRAST_PATTERNS) {
    const m = s.match(re);
    if (m) pushFinding('contrast-x-not-y', m[0]);
  }
  const seenFormula = new Set();
  for (const re of FORMULAIC_OPENERS) {
    const m = s.match(re);
    if (m) {
      seenFormula.add(m[0].toLowerCase());
      pushFinding('formulaic-phrase', m[0]);
    }
  }
  for (const entry of loadRefusedLexicon(opts.lexiconPath)) {
    const m = s.match(entry.pattern);
    if (m) {
      const low = m[0].toLowerCase();
      if (!seenFormula.has(low) && ![...seenFormula].some((prev) => prev.includes(low))) {
        seenFormula.add(low);
        pushFinding('refused-word', m[0]);
      }
    }
  }
  const passiveMatch = s.match(RU_INANIM_PASSIVE_RE);
  if (passiveMatch) pushFinding('inanimate-passive', passiveMatch[0]);
  const tailMatch = s.match(RU_PARTICIPIAL_TAIL_RE);
  if (tailMatch) pushFinding('participial-tail', tailMatch[0]);
  for (const line of s.split(/\r?\n/)) {
    if (line.includes('\u2014') && !GOST_STRUCT_DASH_RE.test(line)) {
      pushFinding('em-dash', '\u2014');
      break;
    }
  }
  for (const sent of s.split(/(?<=[.!?])\s+/)) {
    const trimmed = sent.trim();
    if (trimmed && CLIP_VERDICT_RE.test(trimmed)) {
      pushFinding('clipped-status', trimmed);
    }
  }
  const gateOut = proseGateCheck(s, { zone: opts.zone || 'public', facts: opts.facts || '' });
  for (const f of gateOut.findings) {
    if (f.rule === 'SELF_UNDERCUT') pushFinding('self-undercut', f.span, { allowed: f.allowed });
    else if (f.rule === 'OVERCLAIM') pushFinding('overclaim', f.span, { allowed: f.allowed });
    else if (f.rule === 'MIXED_SCRIPT') pushFinding('mixed-script', f.span, { allowed: f.allowed });
    else if (f.rule === 'NARRATIVE_CONTRADICTION') pushFinding('narrative-contradiction', f.span, { allowed: f.allowed });
  }
  const contradictionFindings = typeof checkNarrativeContradictions === 'function' ? checkNarrativeContradictions(s) : [];
  for (const f of contradictionFindings) {
    pushFinding('narrative-contradiction', f.span || f.form, { allowed: f.allowed });
  }
  const bilingualOut = typeof checkBilingualNarrative === 'function' ? checkBilingualNarrative(s, { facts: opts.facts || '' }) : null;
  if (bilingualOut && Array.isArray(bilingualOut.findings)) {
    for (const f of bilingualOut.findings) {
      if (f.rule === 'TYPOGRAPHY_EMDASH' || f.rule === 'TYPOGRAPHY_MIDDLE_DOT') pushFinding('em-dash', f.span || f.form, { allowed: f.allowed });
      else if (f.rule === 'ANTITHESIS') {
        if (!findings.some((x) => x.kind === 'contrast-x-not-y')) pushFinding('antithesis', f.span || f.form, { allowed: f.allowed });
      }
      else if (f.rule === 'RU_INANIMATE_PASSIVE') pushFinding('inanimate-passive', f.span || f.form, { allowed: f.allowed });
      else if (f.rule === 'RU_PARTICIPIAL_TAIL') pushFinding('participial-tail', f.span || f.form, { allowed: f.allowed });
      else if (f.rule === 'MIXED_SCRIPT') pushFinding('mixed-script', f.span || f.form, { allowed: f.allowed });
    }
  }
  const langProbe = typeof stripProseCodeAndUrls === 'function'
    ? stripProseCodeAndUrls(s, { stripInlineCode: false, stripPaths: true })
    : s;
  const hasCyrillic = /[\u0400-\u04ff]/.test(langProbe);
  const hasLatin = /[A-Za-z]/.test(langProbe);
  const lang = hasCyrillic && hasLatin ? 'bilingual' : hasCyrillic ? 'ru' : 'en';
  const contradictionCount = findings.filter((f) => f.kind === 'narrative-contradiction').length;
  return {
    ok: findings.length === 0,
    findings,
    lang,
    bilingualOk: findings.length === 0,
    contradictionCount,
  };
}

export function createC2ConsoleState() {
  return {
    workspaces: [...WORKSPACES],
    connectors: [...CONNECTORS],
    seats: [...SEATS],
    researchPanes: [...RESEARCH_PANES],
    researchViews: [...RESEARCH_VIEWS],
    decisionActions: [...DECISION_ACTIONS],
    ladderRungs: LADDER_RUNGS.map((r) => ({ ...r })),
    activeWorkspace: 'Research',
    activeResearchView: 'Map',
    activeConnector: 'Servers',
    activePaneMode: 'workspace',
    settingsOpen: false,
  };
}

function redactSecretText(s) {
  return redactSecrets(String(s || '')).clean.replace(/\[REDACTED(?::[A-Z0-9]+)?\]/g, '[redacted]');
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readHohLedgerSafe(ledgerPath, limit = 6) {
  try {
    if (!fs.existsSync(ledgerPath)) {
      return { available: false, total: 0, latest: null, recent: [], latestCandidate: '', latestVerdict: 'unverified' };
    }
    const lines = fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/).filter((l) => l.trim());
    const parsed = [];
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        // skip malformed line
      }
    }
    let latestCandidate = '';
    let latestVerdict = 'unverified';
    for (let i = parsed.length - 1; i >= 0; i--) {
      const row = parsed[i];
      if (!row || typeof row !== 'object') continue;
      const candRaw = typeof row.candidate === 'string' && row.candidate.trim()
        ? row.candidate.trim()
        : typeof row.candidateHash === 'string' && row.candidateHash.trim()
          ? row.candidateHash.trim()
          : '';
      const cand = candRaw.replace(/^sha256:/i, '');
      if (!latestCandidate && cand) {
        latestCandidate = cand;
      }
      if (latestVerdict === 'unverified' && row.type === 'gate' && typeof row.verdict === 'string' && row.verdict.trim()) {
        latestVerdict = row.verdict.trim();
        if (!latestCandidate && cand) {
          latestCandidate = cand;
        }
      }
      if (latestCandidate && latestVerdict !== 'unverified') break;
    }
    if (latestCandidate && latestVerdict === 'unverified') latestVerdict = 'pending';
    const recent = parsed.slice(-limit).map((r) => ({
      seq: r.seq ?? null,
      ts: r.ts || null,
      type: r.type || 'event',
      caller: r.caller || 'agent',
      goal: redactSecretText(String(r.goal || r.verdict || r.note || r.type || '').slice(0, 120)),
    }));
    const latest = recent.length > 0 ? recent[recent.length - 1] : null;
    return { available: true, total: parsed.length, latest, recent, latestCandidate, latestVerdict };
  } catch {
    return { available: false, total: 0, latest: null, recent: [], latestCandidate: '', latestVerdict: 'unverified' };
  }
}

function readLocalMolecullageSafe(molecullageRoot) {
  const libDir = path.join(molecullageRoot, 'studio', 'library');
  const sourcesJson = readJsonSafe(path.join(libDir, 'sources.json'));
  const freezeJson = readJsonSafe(path.join(libDir, 'atlas', 'FREEZE.json'));
  let domainsCount = 0;
  try {
    const domDir = path.join(libDir, 'atlas', 'domains');
    if (fs.existsSync(domDir)) {
      const files = fs.readdirSync(domDir).filter((f) => f.endsWith('.json'));
      domainsCount = files.length;
    }
  } catch {
    domainsCount = 0;
  }
  const rawSources = Array.isArray(sourcesJson?.sources) ? sourcesJson.sources : [];
  const sources = rawSources.map((s) => ({
    id: String(s.id || ''),
    name: String(s.name || ''),
    kind: String(s.kind || ''),
    section: String(s.section || ''),
    licenceClass: String(s.licenceClass || ''),
    use: String(s.use || '').slice(0, 120),
    url: String(s.url || ''),
    doi: String(s.doi || ''),
  }));
  return {
    available: sources.length > 0,
    sourcesCount: sources.length,
    domainsCount,
    frozen: freezeJson?.frozen ?? null,
    sources,
  };
}

function readLocalMemorySafe(arcHome) {
  const candidates = [
    path.join(arcHome, 'memory', 'notes.json'),
    path.join(arcHome, 'memory.json'),
  ];
  for (const file of candidates) {
    const parsed = readJsonSafe(file);
    const list = Array.isArray(parsed?.notes) ? parsed.notes : Array.isArray(parsed) ? parsed : null;
    if (!list) continue;
    const active = list.filter((n) => n && typeof n === 'object' && (!n.labels || n.labels.status !== 'retracted'));
    const items = active.slice(-20).reverse().map((item, idx) => ({
      id: String(item.id || `local-mem-${idx + 1}`),
      text: redactSecretText(String(item.text || item.content || '').slice(0, 280)),
      context: redactSecretText(String(item.context || item.labels?.type || 'memory').slice(0, 80)),
      tags: Array.isArray(item.tags) ? item.tags.map((tag) => redactSecretText(String(tag).slice(0, 64))) : [],
      createdAt: String(item.createdAt || item.updatedAt || item.date || ''),
    }));
    return { available: true, count: active.length, items };
  }
  return { available: false, count: 0, items: [] };
}

function readGatewayConfigSafe(arcHome) {
  const nativeCfg = readJsonSafe(path.join(arcHome, 'gateway.json'));
  const legacyCfg = readJsonSafe(path.join(arcHome, 'gateway-config.json'));
  const cfg = (nativeCfg && typeof nativeCfg === 'object') ? nativeCfg : legacyCfg;
  if (!cfg || typeof cfg !== 'object') {
    return { available: false, cammutRecall: false, anthropicPromptCaching: false, defaultReasoningEffort: 'none' };
  }
  const routes = Array.isArray(cfg.routes) ? cfg.routes : [];
  const hasRoute = (prefix) => routes.some((r) => r && r.prefix === prefix && Boolean(r.target));
  return {
    available: true,
    cammutRecall: Boolean(cfg.cammut?.governor?.enabled ?? cfg.cammutRecall?.enabled ?? cfg.cammutRecall),
    anthropicPromptCaching: Boolean(cfg.promptCaching?.enabled ?? cfg.anthropicPromptCaching?.enabled ?? cfg.anthropicPromptCaching),
    defaultReasoningEffort: String(cfg.defaultReasoningEffort || 'none'),
    radiumConfigured: Boolean(cfg.radiumUrl || hasRoute('/radium/v1')),
    mergeConfigured: Boolean(cfg.mergeUrl || hasRoute('/merge/v1')),
  };
}

const SANDBOX_BADGE_RULES = [
  { code: 'credits-402', severity: 'error', label: 'No credits (402)', re: /\b402\b|No Docker Inference credits|insufficient[_ ]credits|payment required/i },
  { code: 'auth-401', severity: 'error', label: 'Auth failed (401)', re: /\b401\b|Unauthorized|invalid[_ ]api[_ ]key|Statsig.*401|app\.cammut\.cc.*401/i },
  { code: 'apt-lock', severity: 'warn', label: 'APT lock', re: /Could not open lock file|\/var\/lib\/apt\/lists\/lock|dpkg frontend lock/i },
  { code: 'unknown-agent', severity: 'error', label: 'Unknown agent', re: /error:\s*unknown agent|unrecognized agent|unsupported agent/i },
  { code: 'unrecognized-model', severity: 'error', label: 'Unrecognized model', re: /unrecognized_model|model not found|restricted model/i },
  { code: 'empty-target', severity: 'warn', label: 'Empty target (files=0)', re: /\bfiles\s*=\s*0\b|empty target dir|cannot access '\/workspace'/i },
  { code: 'placeholder-stub', severity: 'warn', label: 'Stub output', re: /\b(?:spec-planner|oss-lane-ready|lido-lane-ready|se3-chirality-check)\s+ready\b|EXPAND=/i },
];

export function classifySandboxLaneBadge(lane) {
  const raw = typeof lane === 'string'
    ? lane
    : [lane?.status, lane?.badge, lane?.failureClass, lane?.reason, lane?.error, lane?.stdout, lane?.stderr, lane?.output]
      .filter((v) => typeof v === 'string' && v.trim())
      .join('\n');
  const exitCode = typeof lane === 'object' && lane && Number.isInteger(lane.exitCode) ? lane.exitCode : null;
  for (const rule of SANDBOX_BADGE_RULES) {
    if (rule.re.test(raw)) {
      return { code: rule.code, severity: rule.severity, label: rule.label, verified: false };
    }
  }
  if (typeof lane === 'object' && lane && lane.files === 0) {
    return { code: 'empty-target', severity: 'warn', label: 'Empty target (files=0)', verified: false };
  }
  if (typeof lane === 'object' && lane && (lane.ok === false || lane.verified === false || (exitCode !== null && exitCode !== 0))) {
    return { code: 'failed', severity: 'error', label: exitCode !== null && exitCode !== 0 ? `Exit ${exitCode}` : 'Failed', verified: false };
  }
  if (typeof lane === 'object' && lane && (lane.ok === true || lane.verified === true)) {
    return { code: 'ok', severity: 'ok', label: 'Verified', verified: true };
  }
  return { code: 'idle', severity: 'idle', label: 'Pending', verified: false };
}

function readSandboxLanesSafe(arcHome) {
  const parsed = readJsonSafe(path.join(arcHome, 'sandboxes', 'lanes.json'));
  const raw = Array.isArray(parsed?.lanes) ? parsed.lanes : Array.isArray(parsed) ? parsed : [];
  if (!raw.length) return [];
  return raw.slice(0, 24).map((lane, idx) => {
    const info = classifySandboxLaneBadge(lane);
    return {
      id: redactSecretText(String(lane?.id || lane?.lane || `lane-${idx + 1}`)).slice(0, 48),
      agent: redactSecretText(String(lane?.agent || '')).slice(0, 32),
      exitCode: Number.isInteger(lane?.exitCode) ? lane.exitCode : null,
      files: Number.isInteger(lane?.files) ? lane.files : null,
      badge: info.code,
      badgeLabel: info.label,
      severity: info.severity,
      verified: info.verified,
    };
  });
}

function readMemoryTelemetrySafe(arcHome) {
  const parsed = readJsonSafe(path.join(arcHome, 'memory', 'metrics.json'));
  if (!parsed || typeof parsed !== 'object') return null;
  const out = {};
  if (parsed.fixateOnFly && typeof parsed.fixateOnFly === 'object') {
    const f = parsed.fixateOnFly;
    out.fixateOnFly = {
      retained: Number.isFinite(f.retained) ? Math.max(0, Math.floor(f.retained)) : 0,
      buffered: Number.isFinite(f.buffered) ? Math.max(0, Math.floor(f.buffered)) : 0,
      discarded: Number.isFinite(f.discarded) ? Math.max(0, Math.floor(f.discarded)) : 0,
    };
  }
  if (parsed.contextHealth && typeof parsed.contextHealth === 'object') {
    const c = parsed.contextHealth;
    out.contextHealth = {
      dedupedRounds: Number.isFinite(c.dedupedRounds) ? Math.max(0, Math.floor(c.dedupedRounds)) : 0,
      savedTokens: Number.isFinite(c.savedTokens) ? Math.max(0, Math.floor(c.savedTokens)) : 0,
    };
  }
  if (parsed.evolution && typeof parsed.evolution === 'object') {
    const e = parsed.evolution;
    out.evolution = {
      state: redactSecretText(String(e.state || 'idle')).slice(0, 24),
      decayed: Number.isFinite(e.decayed) ? Math.max(0, Math.floor(e.decayed)) : 0,
      promoted: Number.isFinite(e.promoted) ? Math.max(0, Math.floor(e.promoted)) : 0,
      forgotten: Number.isFinite(e.forgotten) ? Math.max(0, Math.floor(e.forgotten)) : 0,
      superseded: Number.isFinite(e.superseded) ? Math.max(0, Math.floor(e.superseded)) : 0,
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

function readDecisionMetricsSafe(arcHome) {
  const candidates = [
    path.join(arcHome, 'hoh', 'trained-gate-weights.json'),
    path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..', 'arc-hoh', 'lib', 'trained-gate-weights.json'),
  ];
  for (const file of candidates) {
    const parsed = readJsonSafe(file);
    if (!parsed || typeof parsed !== 'object') continue;
    const rawModels = parsed.models && typeof parsed.models === 'object' ? parsed.models : null;
    if (!rawModels) continue;
    const models = [];
    for (const [name, meta] of Object.entries(rawModels)) {
      if (!meta || typeof meta !== 'object') continue;
      const m = meta.metrics && typeof meta.metrics === 'object' ? meta.metrics : meta;
      const acc = Number.isFinite(m.accuracy) ? m.accuracy : (Number.isFinite(m.retain_accuracy) ? m.retain_accuracy : null);
      const brier = Number.isFinite(m.brier) ? m.brier : (Number.isFinite(m.calibrated_brier) ? m.calibrated_brier : (Number.isFinite(m.raw_brier) ? m.raw_brier : null));
      models.push({
        name: redactSecretText(String(meta.architecture || name)).slice(0, 40),
        accuracy: acc !== null ? Number(acc.toFixed(4)) : null,
        brier: brier !== null ? Number(brier.toFixed(4)) : null,
        ece: Number.isFinite(m.ece) ? Number(m.ece.toFixed(4)) : null,
      });
    }
    if (models.length > 0) {
      return {
        calibrated: true,
        modelCount: models.length,
        models: models.slice(0, 6),
      };
    }
  }
  return null;
}

function readLocalPluginsSafe(arcHome) {
  const plugins = [];
  const addons = [];
  const preflights = [];
  try {
    const dir = path.join(arcHome, 'local-plugins');
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (!fs.statSync(full).isDirectory()) continue;
        if (name.endsWith('.arc-new')) continue; // the unfinished copy of an update that was held; the next update removes it
        plugins.push(name);
        const pkg = readJsonSafe(path.join(full, 'package.json'));
        addons.push({ id: name, version: String(pkg?.version || ''), description: String(pkg?.description || '').slice(0, 300) });
      }
    }
  } catch {
    // ignore
  }
  try {
    const pdir = path.join(arcHome, 'preflight');
    if (fs.existsSync(pdir)) {
      const files = fs.readdirSync(pdir).filter((f) => f.endsWith('.json')).slice(-4);
      for (const f of files) {
        const j = readJsonSafe(path.join(pdir, f));
        preflights.push({ file: f, state: String(j?.state || (j?.ok === true ? 'pass' : 'recorded')) });
      }
    }
  } catch {
    // ignore
  }
  return { plugins, addons, preflights };
}

const WORKFLOW_FLAG_IDS = ['persistent', 'swarm', 'preqa', 'plan', 'free', 'artex', 'defsec', 'offsec', 'science'];

function workflowFileFor(arcHome) {
  return path.join(arcHome, 'workflow', 'state.json');
}

function readWorkflowSnapshot(arcHome) {
  const loaded = loadWorkflowState(workflowFileFor(arcHome));
  return {
    ok: true,
    persistent: loaded.persistent === true,
    flags: { ...loaded.flags },
    items: WORKFLOW_FLAG_IDS.map((id) => ({ id, on: loaded.flags[id] === true })),
  };
}

function readArtexAndTelegramSafe(arcHome) {
  const packFile = path.join(arcHome, 'artex', 'pack.json');
  const packJson = readJsonSafe(packFile);
  const wfFile = path.join(arcHome, 'workflow', 'state.json');
  const wfJson = readJsonSafe(wfFile);
  const artexPackPresent = fs.existsSync(packFile);
  const artexEnabled = typeof packJson?.enabled === 'boolean'
    ? packJson.enabled
    : (wfJson?.persistent === true && typeof wfJson?.flags?.artex === 'boolean')
      ? wfJson.flags.artex
      : true;

  const tgFile = path.join(arcHome, 'telegram', 'config.json');
  const tgJson = readJsonSafe(tgFile);
  const telegramConfigPresent = fs.existsSync(tgFile);
  const hasBotToken = typeof tgJson?.botToken === 'string' && tgJson.botToken.trim().length > 0;
  const rawAllowed = tgJson?.allowedUserIds;
  const allowedList = Array.isArray(rawAllowed)
    ? rawAllowed.map((n) => Number.parseInt(String(n), 10)).filter((n) => Number.isInteger(n) && n > 0)
    : typeof rawAllowed === 'string'
      ? rawAllowed.split(/[\s,;]+/).map((n) => Number.parseInt(n, 10)).filter((n) => Number.isInteger(n) && n > 0)
      : [];
  const telegramAllowedUsers = new Set(allowedList).size;
  const telegramConfigured = Boolean(hasBotToken && telegramAllowedUsers > 0);

  return {
    artexPackPresent,
    artexEnabled,
    artexVersion: typeof packJson?.version === 'string' ? packJson.version : 'V0.6.5',
    telegramConfigPresent,
    telegramConfigured,
    telegramAllowedUsers,
  };
}

export function parseMcpTextBody(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('data:')) {
      try {
        return JSON.parse(line.slice(5).trim());
      } catch {
        // continue
      }
    }
  }
  return null;
}

/** The gateway state in plain words. The raw code stays in `code`, for a hint; `action` names the next step. */
export function gatewayStatus(gw = {}) {
  if (gw.reachable) {
    const n = Array.isArray(gw.routes) ? gw.routes.length : 0;
    return { state: 'ok', status: `Running, ${n} ${n === 1 ? 'route' : 'routes'}, memory ${gw.cammut ? 'on' : 'off'}.`, code: '', action: '' };
  }
  const code = String(gw.status || 'offline');
  if (code === 'not-checked') return { state: 'idle', status: 'Not checked yet.', code: '', action: 'refresh' };
  if (code === 'no-fetch') return { state: 'idle', status: 'Cannot be checked from here.', code: '', action: '' };
  if (/^http-\d+$/.test(code)) return { state: 'attention', status: 'The gateway answered with an error. Check again in a moment.', code, action: 'refresh' };
  if (code === 'TimeoutError' || code === 'AbortError') return { state: 'attention', status: 'No answer in time. Start the local gateway, then check again.', code, action: 'refresh' };
  return { state: 'attention', status: 'No answer. Start the local gateway, then check again.', code, action: 'refresh' };
}

async function probeGatewayHealth(gatewayHost, fetchImpl, timeoutMs = 1200) {
  if (!fetchImpl) return { reachable: false, status: 'no-fetch', routes: [], cammut: false, upstreamCount: 0 };
  try {
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
    const res = await fetchImpl(`http://${gatewayHost}/health`, { method: 'GET', signal });
    if (!res.ok) return { reachable: false, status: `http-${res.status}`, routes: [], cammut: false, upstreamCount: 0 };
    const data = await res.json();
    return {
      reachable: true,
      status: String(data?.status || 'ok'),
      version: String(data?.version || ''),
      routes: Array.isArray(data?.routes) ? data.routes.slice(0, 12) : [],
      cammut: Boolean(data?.cammut),
      upstreamCount: data?.cammutUpstreams && typeof data.cammutUpstreams === 'object' ? Object.keys(data.cammutUpstreams).length : 0,
    };
  } catch (err) {
    return { reachable: false, status: String(err?.name || 'offline'), routes: [], cammut: false, upstreamCount: 0 };
  }
}

// One MCP tool call through the gateway (/cammut/mcp). name is a gateway tool: cammut_call, cammut_search, cammut_describe or cammut_servers.
// Returns { ok, status, text, parsed, rpcError, toolError, error }. ok means the HTTP call worked and the reply holds no JSON-RPC error.
function gatewayTokenHeader(opts = {}) {
  if (process.env.NODE_TEST_CONTEXT && typeof opts.readToken !== 'function') return {};
  try {
    const arcHome = (typeof opts.arcHome === 'string' && opts.arcHome.trim())
      || (typeof process.env.ARC_HOME === 'string' && process.env.ARC_HOME.trim())
      || path.join(os.homedir(), '.arc');
    const token = typeof opts.readToken === 'function'
      ? String(opts.readToken() || '').trim()
      : fs.readFileSync(path.join(arcHome, '.gateway-token'), 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(token) ? { 'X-Arc-Gateway-Token': token } : {};
  } catch {
    return {};
  }
}

export async function cammutMcp(gatewayHost, name, args = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchImpl) return { ok: false, status: 0, text: '', parsed: null, rpcError: null, toolError: false, error: 'Fetch unavailable' };
  try {
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(opts.timeoutMs || 8000) : undefined;
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...gatewayTokenHeader(opts) };
    const res = await fetchImpl(`http://${gatewayHost}/cammut/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } }),
      signal,
    });
    const rawText = await res.text();
    const parsed = parseMcpTextBody(rawText);
    const text = parsed?.result?.content?.[0]?.text || rawText;
    const rpcError = parsed?.error ? String(parsed.error.message || 'rpc-error') : null;
    const toolError = Boolean(parsed?.result?.isError);
    const error = rpcError || (toolError ? String(text).slice(0, 200) : (!res.ok ? `HTTP ${res.status}` : (!parsed ? 'Invalid MCP reply' : null)));
    return { ok: Boolean(res.ok && !rpcError), status: res.status, text, parsed, rpcError, toolError, error };
  } catch (err) {
    return { ok: false, status: 0, text: '', parsed: null, rpcError: null, toolError: false, error: redactSecretText(err?.message || 'Cammut call failed') };
  }
}

// A Hindsight tool through the gateway, for example cammutCall(host, 'hindsight/recall', { query }).
export function cammutCall(gatewayHost, tool, args = {}, opts = {}) {
  return cammutMcp(gatewayHost, 'cammut_call', { tool, arguments: args }, opts);
}

async function recallCammutMemory(gatewayHost, query, opts = {}, fetchImpl) {
  if (!fetchImpl) return { ok: false, error: 'Fetch unavailable', items: [] };
  const defaultTag = process.env.ARC_PROJECT_TAG || 'project:arc-harness';
  const tags = Array.isArray(opts.tags) && opts.tags.length > 0 ? opts.tags : [defaultTag];
  const budget = typeof opts.budget === 'string' && opts.budget ? opts.budget : 'low';
  const r = await cammutCall(gatewayHost, 'hindsight/recall', { query, tags, budget }, { fetchImpl, timeoutMs: 8000 });
  if (!r.ok || r.toolError) return { ok: false, error: redactSecretText(r.error || 'Cammut recall failed'), items: [] };
  const contentText = r.text;
  let payloadJson = null;
  try {
    payloadJson = JSON.parse(contentText);
  } catch {
    payloadJson = null;
  }
  const rawItems = Array.isArray(payloadJson?.results)
    ? payloadJson.results
    : Array.isArray(payloadJson?.facts)
      ? payloadJson.facts
      : Array.isArray(payloadJson)
        ? payloadJson
        : contentText
          ? [{ text: String(contentText).slice(0, 280), context: 'cammut' }]
          : [];
  const items = rawItems.slice(0, 8).map((item, idx) => ({
    id: String(item?.id || `mem-${idx + 1}`),
    text: redactSecretText(String(item?.text || item?.content || item?.summary || item || '').slice(0, 280)),
    context: redactSecretText(String(item?.context || item?.type || 'memory').slice(0, 80)),
    tags: Array.isArray(item?.tags) ? item.tags.map((tag) => redactSecretText(String(tag).slice(0, 64))) : [],
    createdAt: String(item?.createdAt || item?.mentioned_at || item?.date || ''),
  }));
  return { ok: r.ok, items, error: r.rpcError };
}

async function retainCammutMemory(gatewayHost, content, opts = {}, fetchImpl) {
  if (!fetchImpl || !content) return { ok: false, error: 'Fetch unavailable' };
  const tags = Array.isArray(opts.tags) && opts.tags.length ? opts.tags : [process.env.ARC_PROJECT_TAG || 'project:arc-harness', 'source:arc-console'];
  const r = await cammutCall(gatewayHost, 'hindsight/retain', { content: sStr(content, 600), context: sStr(opts.context || 'arc-console review', 120), tags }, { fetchImpl, timeoutMs: 8000 });
  if (r.status === 0) return { ok: false, error: sStr(r.error || 'Cammut retain failed', 120) };
  const e = r.rpcError || (r.toolError ? 'rpc-tool-error' : null);
  return { ok: Boolean(r.ok && r.parsed && !e), error: e ? sStr(e, 120) : (!r.parsed ? 'Invalid MCP reply' : null) };
}
const CONSOLE_TARGET_TYPES = new Set(['session', 'branch', 'claim', 'evidence', 'source', 'release']);
const VERDICT_MAP = Object.freeze(Object.assign(Object.create(null), { approve: 'Approve', revise: 'Revise', hold: 'Hold' }));
const VALID_VERDICT_LABELS = new Set(['Approve', 'Revise', 'Hold']);
const sStr = (v, n) => redactSecretText(String(v ?? '')).trim().slice(0, n);
const normTarget = (tt, tid, fb) => ({ tType: CONSOLE_TARGET_TYPES.has(String(tt || 'session').trim().toLowerCase()) ? String(tt || 'session').trim().toLowerCase() : 'session', tId: sStr(tid || fb, 120) || String(fb).slice(0, 120) });
const capMap = (o, max = 200) => { const ks = Object.keys(o); if (ks.length > max) for (const k of ks.slice(0, ks.length - max)) delete o[k]; };
function readConsoleNotesSafe(f) {
  const empty = { notes: [], verdicts: Object.create(null), molecullagePins: [] }, raw = f ? readJsonSafe(f) : null;
  if (!raw || typeof raw !== 'object') return empty;
  const isR = (x) => x && typeof x === 'object' && typeof x.id === 'string', verdicts = Object.create(null);
  if (raw.verdicts && typeof raw.verdicts === 'object' && !Array.isArray(raw.verdicts)) {
    for (const [k, v] of Object.entries(raw.verdicts)) if (v && typeof v === 'object' && !Array.isArray(v) && VALID_VERDICT_LABELS.has(v.verdict)) verdicts[k] = v;
  }
  capMap(verdicts, 200);
  return { notes: Array.isArray(raw.notes) ? raw.notes.filter(isR).slice(-200) : [], verdicts, molecullagePins: Array.isArray(raw.molecullagePins) ? raw.molecullagePins.filter(isR).slice(-200) : [] };
}

function loadLiveResearchState(arcHome) {
  const byGoal = new Map();
  const evidence = [];
  const seenEv = new Set();
  const ledgerPath = path.join(arcHome, 'hoh', 'ledger.jsonl');
  try {
    if (fs.existsSync(ledgerPath)) {
      const lines = fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines.slice(-400)) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const goal = typeof row?.goal === 'string' ? row.goal.trim() : '';
        if (!goal) continue;
        const cur = byGoal.get(goal) || { goal, hypothesis: '', frozen: false, verdict: '', checksPassed: 0 };
        if (row.type === 'propose' && typeof row.hypothesis === 'string' && row.hypothesis.trim()) {
          cur.hypothesis = row.hypothesis.trim();
        } else if (row.type === 'freeze') {
          cur.frozen = true;
        } else if (row.type === 'gate') {
          cur.verdict = String(row.verdict || '');
          const chks = Array.isArray(row.checks) ? row.checks : [];
          cur.checksPassed = chks.filter((c) => c && c.exit === 0).length;
          for (const c of chks) {
            const cmd = typeof c?.command === 'string' ? c.command.trim() : '';
            if (!cmd || seenEv.has(cmd)) continue;
            seenEv.add(cmd);
            evidence.push({
              id: `ev-${evidence.length + 1}`,
              kind: 'check',
              ref: redactSecretText(cmd).slice(0, 140),
              verified: typeof row.ts === 'string' ? row.ts.slice(0, 10) : '',
            });
          }
        }
        byGoal.set(goal, cur);
      }
    }
  } catch { /* unreadable ledger leaves empty branches */ }

  const branches = [...byGoal.values()].slice(-12).reverse().map((g) => {
    const accepted = g.verdict === 'accepted';
    const blocked = g.verdict === 'blocked';
    const shortHyp = g.hypothesis ? ` - ${redactSecretText(g.hypothesis).slice(0, 68)}` : '';
    return {
      id: `b-${g.goal.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 48)}`,
      title: `${redactSecretText(g.goal).slice(0, 48)}${shortHyp}`,
      supportLogLR: accepted ? Math.max(1, g.checksPassed) : g.frozen ? 0.5 : 0,
      voiPerCost: accepted ? 1 : g.frozen ? 0.5 : 0.25,
      rung: accepted ? 'L4' : g.frozen ? 'L2' : 'L1',
      status: blocked ? 'pruned' : 'active',
      decision: blocked ? 'Drop' : 'Pursue',
    };
  });

  const claims = [];
  const claimsFile = path.join(arcHome, 'claims.json');
  const rawClaims = readJsonSafe(claimsFile);
  if (Array.isArray(rawClaims)) {
    for (const c of rawClaims.slice(-24)) {
      if (!c || typeof c !== 'object' || typeof c.text !== 'string' || !c.text.trim()) continue;
      claims.push({
        id: String(c.id || `c-${claims.length + 1}`),
        text: redactSecretText(c.text.trim()).slice(0, 280),
        level: String(c.level || 'measured'),
        source: redactSecretText(String(c.source || c.evidence || '')).slice(0, 140),
        rung: String(c.rung || 'L2'),
      });
    }
  }

  return { branches, claims, evidence: evidence.slice(-20) };
}

export function createResearchSessionStore(opts = {}) {
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const gatewayHost = typeof opts.gatewayHost === 'string' && opts.gatewayHost.trim() ? opts.gatewayHost.trim() : '127.0.0.1:7424';
  const envArcHome = typeof process.env.ARC_HOME === 'string' && process.env.ARC_HOME.trim() ? process.env.ARC_HOME.trim() : '';
  const arcHome = typeof opts.arcHome === 'string' && opts.arcHome.trim()
    ? opts.arcHome
    : (envArcHome || path.join(os.homedir(), '.arc'));
  const molecullageRoot = typeof opts.molecullageRoot === 'string' && opts.molecullageRoot.trim() ? opts.molecullageRoot : path.join(os.homedir(), 'Molecullage');
  const liveEnabled = opts.live !== false;
  const notesFile = typeof opts.notesFile === 'string' && opts.notesFile.trim() ? opts.notesFile.trim()
    : (typeof opts.arcHome === 'string' && opts.arcHome.trim() ? path.join(opts.arcHome.trim(), 'console-notes.json')
      : (opts.persist === false || !liveEnabled ? '' : path.join(arcHome, 'console-notes.json')));
  const fetchImpl = typeof opts.fetch === 'function' ? opts.fetch : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const state = createC2ConsoleState();
  const sessionId = typeof opts.sessionId === 'string' && opts.sessionId.trim() ? opts.sessionId.trim() : 'session-arc-science-01';
  const persisted = (opts.notesFile || opts.arcHome || opts.persist === true || liveEnabled) ? readConsoleNotesSafe(notesFile) : { notes: [], verdicts: {}, molecullagePins: [] };
  const notes = [...persisted.notes], verdicts = { ...persisted.verdicts }, molecullagePins = [...persisted.molecullagePins];

  function saveConsoleNotesSafe() {
    if (!notesFile) return false;
    try {
      fs.mkdirSync(path.dirname(notesFile), { recursive: true });
      const tmp = `${notesFile}.tmp-${process.pid}-${crypto.randomUUID()}`;
      fs.writeFileSync(tmp, `${JSON.stringify({ notes, verdicts, molecullagePins }, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, notesFile);
      return true;
    } catch { return false; }
  }

  const seatAssignments = Array.isArray(opts.seatAssignments)
    ? opts.seatAssignments.map((s) => ({ ...s }))
    : [
        { seat: 'Planner', role: 'Branch decomposition and budget' },
        { seat: 'Reviewer', role: 'Evidence and citation audit' },
        { seat: 'Falsifier', role: 'Counter-hypothesis and holdout probe' },
        { seat: 'Vision', role: 'Rendered pixel and layout read' },
        { seat: 'Prose', role: 'Plain wording and lexicon check' },
      ];

  const useSampleFixture = opts.seedSample === true || (opts.seedSample !== false && (!liveEnabled || Boolean(process.env.NODE_TEST_CONTEXT)));
  const liveDisk = !useSampleFixture ? loadLiveResearchState(arcHome) : null;

  const branches = Array.isArray(opts.branches)
    ? opts.branches.map((b) => ({ ...b }))
    : useSampleFixture
      ? [
          {
            id: 'b-cdr3-loop',
            title: 'CDR3 active-site insertion geometry',
            supportLogLR: 2.84,
            voiPerCost: 1.42,
            rung: 'L2',
            status: 'active',
            decision: 'Pursue',
          },
          {
            id: 'b-surface-patch',
            title: 'Flat framework contact patch',
            supportLogLR: 0.41,
            voiPerCost: 0.35,
            rung: 'L1',
            status: 'halved',
            decision: 'Park',
          },
          {
            id: 'b-unconstrained',
            title: 'Unconstrained loop length sampling',
            supportLogLR: -1.15,
            voiPerCost: 0.08,
            rung: 'L1',
            status: 'pruned',
            decision: 'Drop',
          },
        ]
      : liveDisk.branches;

  const claims = Array.isArray(opts.claims)
    ? opts.claims.map((c) => ({ ...c }))
    : useSampleFixture
      ? [
          {
            id: 'c-1mel-contacts',
            text: 'PDB 1MEL forms 55 heavy-atom residue pairs within 4.5 A between camel VH and lysozyme.',
            level: 'published',
            source: '10.1038/nsb0996-803',
            rung: 'L4',
          },
          {
            id: 'c-a100-share',
            text: 'Combined autoencoder and denoiser Adam training states occupy 6.54 GB (8.2% of an 80 GB NVIDIA A100).',
            level: 'architecture',
            source: 'studio/jobs/ml-explainer/compute/sizes.json',
            rung: 'L1',
          },
        ]
      : liveDisk.claims;

  const evidence = Array.isArray(opts.evidence)
    ? opts.evidence.map((e) => ({ ...e }))
    : useSampleFixture
      ? [
          { id: 'ev-pdb-1mel', kind: 'primary-data', ref: 'data/pdb/1MEL.pdb', verified: '2026-11-09' },
          { id: 'ev-sizes', kind: 'computation', ref: 'compute/sizes.mjs', verified: '2026-11-09' },
        ]
      : liveDisk.evidence;

  const timeline = useSampleFixture
    ? [
        { id: 'ev-1', atMs: nowFn(), kind: 'session-open', summary: 'Opened Research session head' },
        { id: 'ev-2', atMs: nowFn(), kind: 'tree-eval', summary: 'Scored 3 branches by support and value of information' },
      ]
    : [
        { id: 'ev-1', atMs: nowFn(), kind: 'session-open', summary: branches.length > 0 ? `Loaded ${branches.length} goal(s) from HoH ledger` : 'Opened empty research session' },
      ];
  let evSeq = timeline.length;
  const nextEvId = () => `ev-${++evSeq}`;
  const pushTimeline = (ev) => { timeline.push({ id: nextEvId(), ...ev }); if (timeline.length > 200) timeline.splice(0, timeline.length - 200); };

  const decisions = branches.map((b) => ({
    branchId: b.id,
    action: b.decision,
    note: '',
    recordedAtMs: nowFn(),
  }));

  const grants = new Map();
  let proseText = useSampleFixture ? 'The camera starts outside the tube and zooms into the warm drop.' : '';

  function head() {
    return {
      ok: true,
      sessionId,
      activeWorkspace: state.activeWorkspace,
      activeResearchView: state.activeResearchView,
      activeConnector: state.activeConnector,
      activePaneMode: state.activePaneMode,
      settingsOpen: state.settingsOpen,
      workspaces: [...WORKSPACES],
      connectors: [...CONNECTORS],
      seats: [...SEATS],
      seatAssignments: seatAssignments.map((s) => ({ ...s })),
      researchPanes: [...RESEARCH_PANES],
      researchViews: [...RESEARCH_VIEWS],
      decisionActions: [...DECISION_ACTIONS],
      ladderRungs: state.ladderRungs.map((r) => ({ ...r })),
      branchCount: branches.length,
      claimCount: claims.length,
    };
  }

  function selectWorkspace(workspace) {
    if (!WORKSPACES.includes(workspace)) {
      return { ok: false, error: `Unknown workspace: ${String(workspace)}` };
    }
    state.activeWorkspace = workspace;
    state.activePaneMode = 'workspace';
    state.settingsOpen = false;
    return { ok: true, activeWorkspace: state.activeWorkspace, activePaneMode: state.activePaneMode };
  }

  function selectResearchView(view) {
    if (!RESEARCH_VIEWS.includes(view)) {
      return { ok: false, error: `Unknown research view: ${String(view)}` };
    }
    state.activeResearchView = view;
    return { ok: true, activeResearchView: state.activeResearchView };
  }

  function selectConnector(connector) {
    if (!CONNECTORS.includes(connector)) {
      return { ok: false, error: `Unknown connector: ${String(connector)}` };
    }
    state.activeConnector = connector;
    state.activePaneMode = 'connector';
    state.settingsOpen = false;
    return { ok: true, activeConnector: state.activeConnector, activePaneMode: state.activePaneMode };
  }

  function toggleSettings(open) {
    state.settingsOpen = typeof open === 'boolean' ? open : !state.settingsOpen;
    return { ok: true, settingsOpen: state.settingsOpen };
  }

  function setOperatorSwitch(rungId, enabled) {
    if (rungId !== 'L5' && rungId !== 'L6') {
      return { ok: false, error: `Only L5 and L6 are operator switches (got ${String(rungId)})` };
    }
    const target = state.ladderRungs.find((r) => r.id === rungId);
    target.active = Boolean(enabled);
    pushTimeline({
      atMs: nowFn(),
      kind: 'operator-switch',
      summary: `${rungId} set to ${target.active ? 'on' : 'off'}`,
    });
    return { ok: true, rung: { ...target } };
  }

  function recordDecision({ branchId, action, note = '' } = {}) {
    if (!DECISION_ACTIONS.includes(action)) {
      return { ok: false, error: `Unknown decision action: ${String(action)}` };
    }
    const branch = branches.find((b) => b.id === branchId);
    if (!branch) {
      return { ok: false, error: `Unknown branch: ${String(branchId)}` };
    }
    branch.decision = action;
    const cleanNote = redactSecretText(String(note || '').trim()).slice(0, 600);
    if (cleanNote) {
      branch.note = cleanNote;
    }
    const entry = {
      branchId: branch.id,
      action,
      note: cleanNote,
      recordedAtMs: nowFn(),
    };
    decisions.push(entry);
    pushTimeline({
      atMs: entry.recordedAtMs,
      kind: 'decision',
      summary: `${branch.title}: ${action}`,
    });
    return { ok: true, decision: entry, branch: { ...branch } };
  }

  async function recordReview({ tType, tId, cleanText, cleanVerdict, kind, summary, retainText, retainCtx, retain }) {
    const atMs = nowFn(), key = `${tType}:${tId}`; let entry = null;
    if (cleanText) { entry = { id: `note-${crypto.randomUUID()}`, atMs, targetType: tType, targetId: tId, text: cleanText, verdict: cleanVerdict, author: 'owner' }; notes.push(entry); if (notes.length > 200) notes.splice(0, notes.length - 200); }
    if (cleanVerdict) { verdicts[key] = { targetType: tType, targetId: tId, verdict: cleanVerdict, note: cleanText, atMs, author: 'owner' }; capMap(verdicts, 200); }
    const saved = saveConsoleNotesSafe(); pushTimeline({ atMs, kind, summary });
    const retained = retain === true && liveEnabled && fetchImpl ? await retainCammutMemory(gatewayHost, retainText, { context: retainCtx }, fetchImpl) : { ok: false, skipped: true };
    return { ok: true, saved, key, entry, retained, notes: notes.slice(-50).map((n) => ({ ...n })), verdicts: { ...verdicts } };
  }
  async function addNote({ targetType = 'session', targetId = '', text = '', note = '', verdict = '', retain = false } = {}) {
    const cleanText = sStr(text || note, 600); if (!cleanText) return { ok: false, error: 'Note text is required' };
    const { tType, tId } = normTarget(targetType, targetId, sessionId), vRaw = String(verdict ?? '').trim().toLowerCase();
    if (vRaw && !VERDICT_MAP[vRaw]) return { ok: false, error: `Unknown review verdict: ${String(verdict).slice(0, 40)}` };
    const cleanVerdict = vRaw ? VERDICT_MAP[vRaw] : '', r = await recordReview({ tType, tId, cleanText, cleanVerdict, kind: 'owner-note', summary: `Note on ${tId}: ${cleanText.slice(0, 64)}`, retainText: `[arc-console] ${tType}:${tId}${cleanVerdict ? ` (${cleanVerdict})` : ''} - ${cleanText}`, retainCtx: `arc-console ${tType} note`, retain });
    return { ok: true, saved: r.saved, note: { ...r.entry }, notes: r.notes, verdicts: r.verdicts, retained: r.retained };
  }
  async function annotateVerdict({ targetType = 'branch', targetId = '', verdict = '', note = '', retain = false } = {}) {
    const cleanVerdict = VERDICT_MAP[String(verdict ?? '').trim().toLowerCase()];
    if (!cleanVerdict) return { ok: false, error: `Unknown review verdict: ${String(verdict).slice(0, 40)}` };
    const { tType, tId } = normTarget(targetType, targetId, sessionId), cleanText = sStr(note, 600), r = await recordReview({ tType, tId, cleanText, cleanVerdict, kind: 'owner-verdict', summary: `${tType}:${tId} marked ${cleanVerdict}`, retainText: `[arc-console] ${tType}:${tId} verdict ${cleanVerdict}${cleanText ? `: ${cleanText}` : ''}`, retainCtx: `arc-console ${tType} verdict`, retain });
    return { ok: true, saved: r.saved, key: r.key, review: { ...verdicts[r.key] }, verdicts: r.verdicts, notes: r.notes, retained: r.retained };
  }
  function toggleMolecullagePin({ source, sourceId, id, title = '', name = '', section = '', doi = '', url = '' } = {}) {
    const srcObj = source && typeof source === 'object' ? source : {}, targetId = sStr(srcObj.id || sourceId || id, 120);
    if (!targetId) return { ok: false, error: 'Source id is required' };
    const idx = molecullagePins.findIndex((p) => p.id === targetId); let pinned = false;
    if (idx >= 0) molecullagePins.splice(idx, 1);
    else { const rawUrl = sStr(srcObj.url || url, 200); molecullagePins.push({ id: targetId, name: sStr(srcObj.name || name || title || targetId, 120), section: sStr(srcObj.section || section, 60), doi: sStr(srcObj.doi || doi, 120), url: /^https?:\/\/\S+$/i.test(rawUrl) ? rawUrl : '', licenceClass: sStr(srcObj.licenceClass, 60), kind: sStr(srcObj.kind, 60), use: sStr(srcObj.use, 200), pinnedAtMs: nowFn() }); if (molecullagePins.length > 200) molecullagePins.splice(0, molecullagePins.length - 200); pinned = true; }
    const saved = saveConsoleNotesSafe(); pushTimeline({ atMs: nowFn(), kind: 'molecullage-pin', summary: `${pinned ? 'Pinned' : 'Unpinned'} source ${targetId}` });
    return { ok: true, saved, pinned, id: targetId, pins: molecullagePins.map((p) => ({ ...p })) };
  }

  function applyConsent({ appId, scopes = [], mode = 'Grant for 30 days' } = {}) {
    if (!CONSENT_MODES.includes(mode)) {
      return { ok: false, error: `Unknown consent mode: ${String(mode)}` };
    }
    if (typeof appId !== 'string' || !appId.trim()) {
      return { ok: false, error: 'appId is required' };
    }
    const key = appId.trim();
    const nowMs = nowFn();
    if (mode === 'Revoke') {
      const existing = grants.get(key);
      if (existing) existing.grant.revoke();
      grants.delete(key);
      pushTimeline({ atMs: nowMs, kind: 'consent-revoke', summary: `Revoked ${key}` });
      return { ok: true, appId: key, mode: 'Revoke', active: false };
    }
    const ttlDays = mode === 'Single action' ? 0 : 30;
    const grant = createConsentGrant({
      appId: key,
      scopes,
      grantedAtMs: nowMs,
      ttlDays: ttlDays === 0 ? 1 / 1440 : 30,
    });
    grants.set(key, { grant, mode });
    pushTimeline({ atMs: nowMs, kind: 'consent-grant', summary: `${mode} for ${key}` });
    return {
      ok: true,
      appId: key,
      mode,
      scopes: [...grant.scopes],
      grantedAtMs: grant.grantedAtMs,
      expiresAtMs: grant.expiresAtMs,
      active: grant.isValid(nowMs),
    };
  }

  function listActiveGrants() {
    const nowMs = nowFn();
    const out = [];
    for (const [appId, rec] of grants.entries()) {
      if (rec.grant.isValid(nowMs)) {
        out.push({
          appId,
          mode: rec.mode,
          scopes: [...rec.grant.scopes],
          grantedAtMs: rec.grant.grantedAtMs,
          expiresAtMs: rec.grant.expiresAtMs,
        });
      }
    }
    return out;
  }

  function updateProseDraft(text = '') {
    proseText = String(text || '');
    return { ok: true, text: proseText, report: detectFormulaicProse(proseText) };
  }

  const liveState = {
    gateway: { reachable: false, status: 'not-checked', routes: [], cammut: false, upstreamCount: 0 },
    ledger: { available: false, total: 0, latest: null, recent: [], latestCandidate: '', latestVerdict: 'unverified' },
    molecullageData: { available: false, sourcesCount: 0, domainsCount: 0, frozen: null, sources: [] },
    localMemory: { available: false, count: 0, items: [] },
    gatewayConfig: { available: false, cammutRecall: false, anthropicPromptCaching: false, defaultReasoningEffort: 'none' },
    localPlugins: { plugins: [], addons: [], preflights: [] },
    integrations: {
      artexPackPresent: false,
      artexEnabled: true,
      artexVersion: 'V0.6.5',
      telegramConfigPresent: false,
      telegramConfigured: false,
      telegramAllowedUsers: 0,
    },
    molecullageLauncherAvailable: false,
    sandboxLanes: [],
    memoryMetrics: null,
    decisionMetrics: null,
    memoryQuery: '',
    memoryResults: [],
    memoryError: null,
    molecullageQuery: '',
    molecullageMatches: [],
    lastProbeAtMs: 0,
  };

  function filterMolecullageItems(query = '') {
    const q = String(query || '').trim().toLowerCase();
    const all = liveState.molecullageData.sources || [];
    const filtered = !q
      ? all
      : all.filter((s) => `${s.id} ${s.name} ${s.kind} ${s.section} ${s.licenceClass} ${s.use}`.toLowerCase().includes(q));
    return filtered.slice(0, 10);
  }

  function syncDiskState() {
    liveState.ledger = readHohLedgerSafe(path.join(arcHome, 'hoh', 'ledger.jsonl'));
    liveState.molecullageData = readLocalMolecullageSafe(molecullageRoot);
    liveState.localMemory = readLocalMemorySafe(arcHome);
    liveState.gatewayConfig = readGatewayConfigSafe(arcHome);
    liveState.localPlugins = readLocalPluginsSafe(arcHome);
    liveState.integrations = readArtexAndTelegramSafe(arcHome);
    liveState.molecullageLauncherAvailable = fs.existsSync(path.join(arcHome, 'molecullage-mcp-launcher.mjs'));
    liveState.sandboxLanes = readSandboxLanesSafe(arcHome);
    liveState.memoryMetrics = readMemoryTelemetrySafe(arcHome);
    liveState.decisionMetrics = readDecisionMetricsSafe(arcHome);
    liveState.molecullageMatches = filterMolecullageItems(liveState.molecullageQuery);
  }

  syncDiskState();

  async function refreshLive(force = false) {
    syncDiskState();
    if (!liveEnabled) return liveState;
    const tNow = nowFn();
    if (!force && liveState.lastProbeAtMs && Math.abs(tNow - liveState.lastProbeAtMs) < 2000) {
      return liveState;
    }
    liveState.lastProbeAtMs = tNow;
    liveState.gateway = await probeGatewayHealth(gatewayHost, fetchImpl, 1200);
    return liveState;
  }

  let memorySearchSeq = 0;

  async function searchMemory(query = '', searchOpts = {}) {
    const seq = ++memorySearchSeq;
    const q = String(query || '').trim();
    if (!q) {
      liveState.memoryQuery = '';
      liveState.memoryResults = [];
      liveState.memoryError = 'Enter a query to search shared memory';
      return { ok: false, query: '', items: [], error: liveState.memoryError };
    }
    liveState.memoryQuery = q;
    if (!liveEnabled) {
      liveState.memoryError = 'Live gateway probing is turned off';
      return { ok: false, query: q, items: [], error: liveState.memoryError };
    }
    const res = await recallCammutMemory(gatewayHost, q, searchOpts, fetchImpl);
    if (seq !== memorySearchSeq) {
      return { ok: res.ok, query: q, items: res.items || [], error: res.error || null, stale: true };
    }
    liveState.memoryResults = res.items || [];
    liveState.memoryError = res.error || null;
    pushTimeline({
      atMs: nowFn(),
      kind: 'memory-recall',
      summary: `Recalled ${liveState.memoryResults.length} shared memory notes for "${q.slice(0, 48)}"`,
    });
    return { ok: res.ok, query: q, items: liveState.memoryResults, error: liveState.memoryError };
  }

  function searchMolecullage(query = '') {
    syncDiskState();
    liveState.molecullageQuery = String(query || '').trim();
    liveState.molecullageMatches = filterMolecullageItems(liveState.molecullageQuery);
    return {
      ok: true,
      query: liveState.molecullageQuery,
      total: liveState.molecullageData.sourcesCount,
      items: liveState.molecullageMatches,
    };
  }

  function connectorDetails() {
    const activeGrants = listActiveGrants();
    const hohEvents = (liveState.ledger.recent || []).slice(-4).map((ev) => ({
      id: `hoh-${ev.seq ?? ev.ts ?? 'x'}`,
      kind: `ledger:${ev.type}`,
      summary: `${ev.caller}: ${ev.goal}`,
      atMs: ev.ts ? Date.parse(ev.ts) || nowFn() : nowFn(),
    }));
    const sessionEvents = timeline.slice(-6).map((ev) => ({
      id: ev.id,
      kind: ev.kind,
      summary: ev.summary,
      atMs: ev.atMs,
    }));
    const srv = gatewayStatus(liveState.gateway);
    const studioStatus = liveState.molecullageData.available
      ? `Ready, ${liveState.molecullageData.sourcesCount} sources on disk.`
      : 'Ready.';
    const keyStatus = liveState.gatewayConfig.available
      ? `Memory recall ${liveState.gatewayConfig.cammutRecall ? 'on' : 'off'}, prompt caching ${liveState.gatewayConfig.anthropicPromptCaching ? 'on' : 'off'}.`
      : 'Not set up yet.';
    const apps = [
      { id: 'molecullage', label: 'Molecullage figure and structure pack', scopes: ['read', 'render'], grants: activeGrants.filter((g) => g.appId.startsWith('molecullage')).length },
      { id: 'inspect', label: 'Scoped archive inspector', scopes: ['read', 'verify'], grants: activeGrants.filter((g) => g.appId.startsWith('inspect')).length },
    ];
    if (liveState.localPlugins.plugins.length > 0) {
      apps.push({
        id: 'local-plugins',
        label: `Synced local plugins (${liveState.localPlugins.plugins.length})`,
        scopes: liveState.localPlugins.plugins.slice(0, 6),
        grants: activeGrants.filter((g) => g.appId.startsWith('local-plugins')).length,
      });
    }
    return {
      Servers: [
        { id: 'srv-cammut', label: 'Local Cammut gateway', endpoint: gatewayHost, ...srv },
        { id: 'srv-studio', label: 'Molecullage studio server', endpoint: liveState.molecullageLauncherAvailable ? '~/.arc/molecullage-mcp-launcher.mjs' : 'stdio local', state: 'ok', status: studioStatus },
        {
          id: 'srv-artex',
          label: 'ARTEX V0.6.5 OffSec platform',
          endpoint: '127.0.0.1:8787',
          state: liveState.integrations.artexEnabled ? 'ok' : 'idle',
          status: liveState.integrations.artexEnabled
            ? 'OffSec campaign coordinator enabled (--artex); scope-gated plans with RedRoom LLM bridge.'
            : 'Turned off via --no-artex.',
          code: '',
          action: '',
        },
        {
          id: 'srv-telegram',
          label: 'Mobile Telegram sync bridge',
          endpoint: '127.0.0.1:7430',
          state: liveState.integrations.telegramConfigured ? 'ok' : 'idle',
          status: liveState.integrations.telegramConfigured
            ? `Paired for ${liveState.integrations.telegramAllowedUsers} allowlisted Telegram ${liveState.integrations.telegramAllowedUsers === 1 ? 'user' : 'users'}.`
            : 'Ready for host pairing on port 7430.',
          code: '',
          action: '',
        },
      ],
      Keys: [
        { id: 'key-cammut', label: 'Gateway and memory settings', ref: '~/.arc/gateway-config.json', state: liveState.gatewayConfig.available ? 'ok' : 'idle', status: keyStatus },
        { id: 'key-signing', label: 'Release bundle public key', ref: 'cred://arc-native/release-verify', state: 'ok', status: 'Pinned.' },
      ],
      Apps: apps,
      Audit: [...sessionEvents, ...hohEvents].slice(-8),
    };
  }

  function snapshot() {
    const rawCandidate = String(liveState.ledger.latestCandidate || '').replace(/^sha256:/i, '').slice(0, 12);
    const releaseVerdict = liveState.ledger.latestVerdict || (rawCandidate ? 'pending' : 'unverified');
    const memoryItems = liveState.memoryQuery
      ? liveState.memoryResults
      : (liveState.memoryResults.length > 0 ? liveState.memoryResults : liveState.localMemory.items);
    return {
      ok: true,
      head: head(),
      tree: { ok: true, branches: branches.map((b) => ({ ...b })) },
      claims: { ok: true, items: claims.map((c) => ({ ...c })) },
      evidence: { ok: true, items: evidence.map((e) => ({ ...e })) },
      timeline: { ok: true, events: timeline.map((e) => ({ ...e })) },
      decisions: { ok: true, items: decisions.map((d) => ({ ...d })) },
      connectorsDetail: connectorDetails(),
      liveLedger: {
        available: liveState.ledger.available,
        total: liveState.ledger.total,
        latest: liveState.ledger.latest,
        recent: liveState.ledger.recent,
      },
      release: {
        ok: Boolean(rawCandidate) && releaseVerdict === 'accepted',
        verdict: releaseVerdict,
        candidateHash: rawCandidate,
        ledgerEntries: liveState.ledger.total,
        nestedBoxes: 0,
        proseOk: detectFormulaicProse(proseText).ok,
      },
      memory: {
        ok: true,
        gateway: gatewayHost,
        ...gatewayStatus(liveState.gateway),
        recall: Boolean(liveState.gatewayConfig.cammutRecall),
        configured: Boolean(liveState.gatewayConfig.available),
        reachable: liveState.gateway.reachable,
        routes: liveState.gateway.routes,
        cammut: liveState.gateway.cammut,
        upstreamCount: liveState.gateway.upstreamCount,
        noteCount: liveState.memoryQuery ? liveState.memoryResults.length : liveState.localMemory.count,
        authRequired: false,
        labels: ['type', 'scope', 'status', 'evidence', 'sensitivity'],
        lastQuery: liveState.memoryQuery,
        error: liveState.memoryError,
        results: memoryItems,
      },
      molecullage: {
        ok: true,
        sources: liveState.molecullageData.sourcesCount,
        domains: liveState.molecullageData.domainsCount,
        nestedBoxes: 0,
        available: liveState.molecullageData.available,
        frozen: liveState.molecullageData.frozen,
        query: liveState.molecullageQuery,
        items: liveState.molecullageMatches,
        pins: molecullagePins.map((p) => ({ ...p })),
      },
      notes: {
        ok: true,
        items: notes.slice(-50).map((n) => ({ ...n })),
      },
      verdicts: { ...verdicts },
      prose: {
        ok: true,
        text: proseText,
        report: detectFormulaicProse(proseText),
      },
      addons: { ok: true, items: (liveState.localPlugins.addons || []).map((a) => ({ ...a })) },
      workflow: readWorkflowSnapshot(arcHome),
      artex: liveEnabled || liveState.integrations.artexPackPresent
        ? {
            enabled: liveState.integrations.artexEnabled,
            enabledByDefault: true,
            version: liveState.integrations.artexVersion || 'V0.6.5',
            role: 'autonomous-red-team-execution',
          }
        : null,
      telegram: liveEnabled || liveState.integrations.telegramConfigPresent
        ? {
            configured: liveState.integrations.telegramConfigured,
            allowedUserCount: liveState.integrations.telegramAllowedUsers,
          }
        : null,
      consents: listActiveGrants(),
      ...(liveState.sandboxLanes.length > 0 ? { sandboxLanes: liveState.sandboxLanes } : {}),
      ...(liveState.memoryMetrics ? { memoryMetrics: liveState.memoryMetrics } : {}),
      ...(liveState.decisionMetrics ? { decisionMetrics: liveState.decisionMetrics } : {}),
    };
  }

  function setWorkflowFlag(flag, enabled) {
    const id = String(flag || '').trim();
    if (!WORKFLOW_FLAG_IDS.includes(id)) return { ok: false, error: `Unknown workflow flag: ${id || '(empty)'}` };
    const file = workflowFileFor(arcHome);
    const current = loadWorkflowState(file);
    const patch = { [id]: enabled === true };
    if (id === 'swarm' && enabled === true) patch.preqa = true;
    if (id === 'preqa' && enabled !== true && current.flags.swarm === true) patch.swarm = false;
    if (enabled === true && ['defsec', 'offsec', 'science'].includes(id)) {
      for (const other of ['defsec', 'offsec', 'science']) if (other !== id) patch[other] = false;
    }
    const nextFlags = mergeFlags(current.flags, patch);
    const conflict = validateFlags(nextFlags);
    if (conflict) return { ok: false, error: conflict };
    const persistent = id === 'persistent' ? enabled === true : current.persistent === true || enabled === true;
    try {
      saveWorkflowState(file, { persistent, flags: nextFlags });
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
    return { ok: true, workflow: readWorkflowSnapshot(arcHome) };
  }

  return {
    head,
    tree: () => ({ ok: true, branches: branches.map((b) => ({ ...b })) }),
    timeline: () => ({ ok: true, events: timeline.map((e) => ({ ...e })) }),
    decisions: () => ({ ok: true, items: decisions.map((d) => ({ ...d })) }),
    selectWorkspace,
    selectResearchView,
    selectConnector,
    toggleSettings,
    setOperatorSwitch,
    recordDecision,
    addNote,
    annotateVerdict,
    toggleMolecullagePin,
    applyConsent,
    listActiveGrants,
    updateProseDraft,
    refreshLive,
    searchMemory,
    setWorkflowFlag,
    searchMolecullage,
    snapshot,
  };
}

// extra.cammut: async ({ clean, method, host, origin, payload }) => body, the Cammut console routes (components.js serveCammutRoute).
// extra.updater: the updater of updater.js. Update routes: state (read) and action (POST only, same-origin or loopback pages only).
const LOOPBACK_ORIGIN = /^(?:127\.0\.0\.1|localhost|\[::1\])$/;
// The desktop window loads arc-app://app and its requests arrive as http://arc.internal/... with Origin "null" and a loopback Host header
// (seen in the live test). A web page on a loopback address is local too.
const isLocalPage = (u) => (u.protocol === 'http:' || u.protocol === 'https:' ? LOOPBACK_ORIGIN.test(u.hostname) || u.hostname === 'arc.internal' : u.protocol === 'arc-app:' && u.hostname === 'app');
export async function serveConsoleRoute(reqOrPath, maybeBody = {}, store = createResearchSessionStore(), extra = {}) {
  const updater = extra && extra.updater;
  let routePath = '';
  let method = 'POST', origin = null, pageUrl = null, hostHeader = null, jsonBody = true;
  let payload = maybeBody || {};
  if (typeof reqOrPath === 'string') {
    routePath = reqOrPath;
  } else if (reqOrPath && typeof reqOrPath.url === 'string') {
    const u = new URL(reqOrPath.url, 'http://127.0.0.1');
    routePath = u.pathname;
    method = String(reqOrPath.method || 'GET').toUpperCase();
    pageUrl = u;
    const hdr = (k) => (reqOrPath.headers && typeof reqOrPath.headers.get === 'function' ? reqOrPath.headers.get(k) : null);
    origin = hdr('origin');
    hostHeader = hdr('host');
    jsonBody = /^application\/json(?:;|$)/i.test(hdr('content-type') || '');
    if (reqOrPath.method === 'POST' && typeof reqOrPath.text === 'function') {
      const raw = await reqOrPath.text();
      if (raw && raw.trim()) {
        try {
          const parsed = JSON.parse(raw);
          payload = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch {
          return { ok: false, status: 400, error: 'Invalid JSON body' };
        }
      }
    }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};

  const clean = routePath.replace(/^\/+/, '');
  if (clean.startsWith('api/arc-core/cammut/') && extra && typeof extra.cammut === 'function') {
    // The desktop window sends http://arc.internal/... with Origin "null" (seen in the live test of the update routes).
    // Judge a Cammut request by the same rule as the update routes: a loopback Host (or, without one, a local page),
    // a local Origin when the browser names one, and a JSON body for a POST. Anything else is refused here, so a plain
    // cross-site form never reaches the Cammut guard. A local request reaches the guard as 127.0.0.1 with no Origin.
    let local = typeof reqOrPath === 'string';
    if (!local) {
      const hostName = hostHeader ? hostHeader.replace(/:\d+$/, '') : null;
      let originOk = !origin || origin === 'null';
      if (!originOk) { try { originOk = isLocalPage(new URL(origin)); } catch { originOk = false; } }
      if (method === 'POST' && !jsonBody) return { ok: false, status: 415, error: 'Send Cammut actions as application/json.' };
      local = (hostName ? LOOPBACK_ORIGIN.test(hostName) : Boolean(pageUrl && isLocalPage(pageUrl))) && originOk;
    }
    if (!local) return { ok: false, status: 403, error: 'The Cammut console answers only to this computer\'s own app.' };
    return extra.cammut({ clean, method, host: '127.0.0.1', origin: null, payload });
  }
  const verifyLocalMutation = (label) => {
    if (typeof reqOrPath === 'string') return null;
    if (method !== 'POST') return { ok: false, status: 405, error: 'Use POST.' };
    if (!jsonBody) return { ok: false, status: 415, error: `Send ${label} as application/json.` };
    const hostName = hostHeader ? hostHeader.replace(/:\d+$/, '') : null;
    if (hostName ? !LOOPBACK_ORIGIN.test(hostName) : !pageUrl || !isLocalPage(pageUrl)) {
      return { ok: false, status: 403, error: `${label} changes only from this computer.` };
    }
    if (origin && origin !== 'null') {
      let o = null;
      try { o = new URL(origin); } catch { /* refused below */ }
      if (!o || !isLocalPage(o)) return { ok: false, status: 403, error: `Cross-origin ${label} request blocked.` };
    }
    return null;
  };

  if (clean === 'api/arc-core/session/head') return store.head();
  if (clean === 'api/arc-core/session/timeline') return store.timeline();
  if (clean === 'api/arc-core/session/tree') return store.tree();
  if (clean === 'api/arc-core/session/decisions') {
    if (payload && payload.action && payload.branchId) {
      const denied = verifyLocalMutation('decision');
      if (denied) return denied;
      return store.recordDecision(payload);
    }
    return store.decisions();
  }
  if (clean === 'api/arc-core/command/run') {
    const denied = verifyLocalMutation('command run');
    if (denied) return denied;
    return runLocalCommand({
      command: payload.command,
      shell: payload.shell,
      cwd: payload.cwd,
      timeoutMs: payload.timeoutMs,
    });
  }
  if (clean === 'api/arc-core/console/state') {
    if (typeof store.refreshLive === 'function') await store.refreshLive(false);
    const snap = store.snapshot();
    if (updater) { const u = updater.getState(); snap.update = { available: u.available && u.installable, latest: u.latest, phase: u.phase, restartNeeded: u.restartNeeded }; }
    return snap;
  }
  if (clean === 'api/arc-core/update/state') {
    if (!updater) return { ok: false, error: 'Updates are not available in this build.' };
    return { ok: true, ...updater.getState() };
  }
  if (clean === 'api/arc-core/update/action') {
    if (!updater) return { ok: false, error: 'Updates are not available in this build.' };
    if (method !== 'POST') return { ok: false, status: 405, error: 'Use POST.' };
    // Three guards against another web page driving an update:
    // 1. a JSON content type, which a cross-site form cannot send without the browser asking this server first;
    // 2. a local address: the Host header of a rebound name (evil.example resolving to 127.0.0.1) is not loopback;
    // 3. a local Origin when the browser names one ("null" is what the desktop window sends).
    if (typeof reqOrPath !== 'string') {
      if (!jsonBody) return { ok: false, status: 415, error: 'Send update actions as application/json.' };
      const hostName = hostHeader ? hostHeader.replace(/:\d+$/, '') : null;
      if (hostName ? !LOOPBACK_ORIGIN.test(hostName) : !pageUrl || !isLocalPage(pageUrl)) return { ok: false, status: 403, error: 'Update settings change only from this computer.' };
      if (origin && origin !== 'null') {
        let o = null;
        try { o = new URL(origin); } catch { /* refused below */ }
        if (!o || !isLocalPage(o)) return { ok: false, status: 403, error: 'This page may not change update settings.' };
      }
    }
    if (payload.kind === 'check') return { ok: true, ...(await updater.check()) };
    if (payload.kind === 'mode') {
      try { return { ok: true, ...updater.setMode(payload.mode) }; } catch (err) { return { ok: false, error: String(err.message || err) }; }
    }
    if (payload.kind === 'channel') {
      // the check that follows a change cannot run while an update runs, so the change waits
      if (updater.getState().busy) return { ok: false, error: 'An update is running. Change the channel when it has ended.' };
      try { updater.setChannel(payload.channel); } catch (err) { return { ok: false, error: String(err.message || err) }; }
      return { ok: true, ...(await updater.check()) }; // the answer holds the newest version of the new channel
    }
    if (payload.kind === 'install') {
      // A version name passes only in the one strict form; a name in another form is refused and never turns into
      // another action. Go back names no target: what its question named travels along only to be compared.
      if ('version' in payload && !parseVersion(payload.version)) return { ok: false, error: 'Not a version name.' };
      const version = payload.version;
      let request = { version };
      if (payload.back === true) {
        if (version && !UPDATE_CHANNELS.includes(payload.channel)) return { ok: false, error: 'Unknown channel.' };
        request = version ? { back: true, expect: { version, channel: payload.channel } } : { back: true };
      }
      if (updater.getState().busy) return { ok: false, error: 'An update is already running.' };
      // an install that ends with an error before its first step (the folder of the updater cannot be made) is a refusal too
      const run = updater.install(request).then((r) => r, (err) => ({ ok: false, error: `The update could not start: ${String((err && err.message) || err).slice(0, 200)}` }));
      if (payload.wait === true) { const r = await run; return { ...r, state: updater.getState() }; }
      // progress comes through update/state
      // An install that the updater refuses at once (another process holds the lock) has ended before the next turn of the
      // event loop. Its refusal is the answer then; a real install is still at its first read and answers "started".
      const early = await Promise.race([run, new Promise((resolve) => setImmediate(() => resolve(null)))]);
      if (early && early.ok === false) return { ok: false, error: String(early.error || 'The update did not start.'), state: updater.getState() };
      return { ok: true, started: true, state: updater.getState() };
    }
    if (payload.kind === 'rollback') {
      // a caller that names the version it asked the user about rolls back only to that version
      if ('version' in payload && (typeof payload.version !== 'string' || !payload.version || payload.version !== updater.getState().backupVersion)) {
        return { ok: false, error: 'The kept version changed. Look at the page again.', state: updater.getState() };
      }
      const r = await updater.rollback();
      return { ...r, state: updater.getState() };
    }
    return { ok: false, error: `Unknown update action: ${String(payload.kind || '')}` };
  }
  if (clean === 'api/arc-core/console/action') {
    const denied = verifyLocalMutation('console action');
    if (denied) return denied;
    if (payload.kind === 'workspace') return store.selectWorkspace(payload.workspace);
    if (payload.kind === 'research-view') return store.selectResearchView(payload.view);
    if (payload.kind === 'connector') return store.selectConnector(payload.connector);
    if (payload.kind === 'settings') return store.toggleSettings(payload.open);
    if (payload.kind === 'decision') return store.recordDecision(payload);
    if (payload.kind === 'note' || payload.kind === 'comment') return store.addNote(payload);
    if (payload.kind === 'verdict') return store.annotateVerdict(payload);
    if (payload.kind === 'molecullage-pin') return store.toggleMolecullagePin(payload);
    if (payload.kind === 'consent') return store.applyConsent(payload);
    if (payload.kind === 'prose') return store.updateProseDraft(payload.text);
    if (payload.kind === 'operator-switch') return store.setOperatorSwitch(payload.rungId, payload.enabled);
    if (payload.kind === 'memory-search' && typeof store.searchMemory === 'function') {
      return store.searchMemory(payload.query, {
        ...(Number.isInteger(payload.limit) ? { limit: payload.limit } : {}),
        ...(Array.isArray(payload.tags) ? { tags: payload.tags.slice(0, 10) } : {}),
      });
    }
    if (payload.kind === 'molecullage-search' && typeof store.searchMolecullage === 'function') return store.searchMolecullage(payload.query);
    if (payload.kind === 'refresh' && typeof store.refreshLive === 'function') {
      await store.refreshLive(true);
      return store.snapshot();
    }
    if (payload.kind === 'flags' && typeof store.setWorkflowFlag === 'function') {
      return store.setWorkflowFlag(payload.flag, payload.enabled);
    }
    return { ok: false, error: `Unknown console action kind: ${String(payload.kind || '')}` };
  }
  return { ok: false, error: `Unknown console route: ${clean}` };
}

export function registerConsoleRoutes(ctx, store = createResearchSessionStore(), extra = {}) {
  if (!ctx || typeof ctx.inject !== 'function') return [];
  const routes = [
    '/api/arc-core/session/head',
    '/api/arc-core/session/timeline',
    '/api/arc-core/session/tree',
    '/api/arc-core/session/decisions',
    '/api/arc-core/console/state',
    '/api/arc-core/console/action',
    '/api/arc-core/update/state',
    '/api/arc-core/update/action',
    '/api/arc-core/cammut/state',
    '/api/arc-core/cammut/action',
    '/api/arc-core/command/run',
  ];
  const disposers = [];
  ctx.inject(['connection'], (c) => {
    const conn = typeof c.get === 'function' ? c.get('connection') : c && c.connection;
    const fallbackHost = typeof c.get === 'function' ? c.get() : c;
    const fetchSvc = (conn && conn.fetch) || (fallbackHost && fallbackHost.fetch);
    if (!fetchSvc || typeof fetchSvc.register !== 'function') return;
    for (const p of routes) {
      const mount = () =>
        fetchSvc.register.call(fetchSvc, {
          path: p,
          methods: ['GET', 'POST'],
          requestBody: 'buffered',
          fetch: async (req) => {
            try {
              const body = await serveConsoleRoute(req, {}, store, extra);
              return new Response(JSON.stringify(body), {
                status: typeof body.status === 'number' ? body.status : (body.ok ? 200 : 400),
                headers: {
                  'content-type': 'application/json',
                  'cache-control': 'no-store',
                },
              });
            } catch (err) {
              return new Response(
                JSON.stringify({ ok: false, error: String(err?.message || 'failed').slice(0, 200) }),
                {
                  status: 500,
                  headers: {
                    'content-type': 'application/json',
                    'cache-control': 'no-store',
                  },
                },
              );
            }
          },
        });
      if (typeof c.effect === 'function') {
        c.effect(mount, `arc-core: ${p}`);
      } else {
        const off = mount();
        if (typeof off === 'function') disposers.push(off);
      }
    }
  });
  return disposers;
}
