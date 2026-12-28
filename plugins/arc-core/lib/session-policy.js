/**
 * Unified 5-Layer Arc Harness Main System Prompt and Dynamic Session Policy Generator (`0.8.0`).
 *
 * Composes a prefix-cache-aligned Main System Prompt and live capability manifest for any
 * `new`, `existing`, `resumed`, or `compacted` session from the single checked-in source
 * `main-system-prompt.md` (shared identically with `arc-runtime` and `arc-cli` via `include_str!`):
 *   Layer 0 (`arc:identity`, scope `shared`)
 *   Layer 1 (`arc:operating-policy`, scope `shared`)
 *   Layer 2 (`arc:tool-dispatch`, scope `shared`)
 *   --- Prefix Cache Boundary (all `shared` sections precede all `session` sections) ---
 *   Layer 3 (`arc:custom-prompt` and `arc:custom-append`, scope `session`): `fstat`-verified regular-file
 *     overrides under `<arcHome>/policy/` (`prompt.md`, `append.md`, `drop-sections`, `websearch.md`, `off`),
 *     emitted strictly ahead of Layer 4 so live runtime flags and authorization state retain final tail authority.
 *   Layer 4 (`arc:session-state`, scope `session`): Dynamic session mode (`new|existing|resumed|compacted`),
 *     `arc-mode` authorization state, active workflow flags, RedRoom pack summary, and HoH ledger checkpoint.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from './memory-policy.js';
import { renderModelFamilyProfileSection, resolveModelFamily } from './model-profiles.js';
import { POLICY_TOOL_ROUTES } from './policy-routing.js';
import { emptyFlags, formatActiveFlags, loadGoalState, loadWorkflowState, mergeFlags, validateFlags } from './workflow.js';

export const POLICY_SCHEMA = 'arc.session_policy/1';
export const VALID_SESSION_MODES = Object.freeze(['new', 'existing', 'resumed', 'compacted']);
export const PROTECTED_POLICY_SECTION_IDS = Object.freeze([
  'arc:identity',
  'arc:operating-policy',
  'arc:tool-dispatch',
]);

const PROTECTED_SET = new Set(PROTECTED_POLICY_SECTION_IDS);
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,96}$/;
const MAX_POLICY_FILE_BYTES = 4 * 1024 * 1024;
const KEEP_SESSION_RECORDS = 200;

const CANONICAL_PROMPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'main-system-prompt.md');

export function parseCanonicalSharedSections(rawMarkdown) {
  const normalized = String(rawMarkdown || '').replace(/\r\n/g, '\n');
  const out = {};
  let currentId = null;
  let acc = [];
  for (const line of normalized.split('\n')) {
    const marker = line.match(/^<!--\s*SECTION:\s*(arc:[a-z0-9_-]+)\s*-->$/);
    if (marker) {
      if (currentId) out[currentId] = acc.join('\n').trim();
      currentId = marker[1];
      acc = [];
    } else if (currentId) {
      acc.push(line);
    }
  }
  if (currentId) out[currentId] = acc.join('\n').trim();
  return out;
}

const CANONICAL_SECTIONS = parseCanonicalSharedSections(fs.readFileSync(CANONICAL_PROMPT_PATH, 'utf8'));

export const ARC_LAYER0_IDENTITY = CANONICAL_SECTIONS['arc:identity'];
export const ARC_LAYER1_OPERATING_POLICY = CANONICAL_SECTIONS['arc:operating-policy'];
export const ARC_LAYER2_TOOL_DISPATCH = CANONICAL_SECTIONS['arc:tool-dispatch'];

function resolveArcHome(arcHome, env = process.env) {
  if (typeof arcHome === 'string' && arcHome.trim()) return path.resolve(arcHome.trim());
  if (typeof env?.ARC_HOME === 'string' && env.ARC_HOME.trim()) return path.resolve(env.ARC_HOME.trim());
  return path.join(os.homedir(), '.arc');
}

function maskHomePath(targetPath) {
  const home = os.homedir();
  const rel = path.relative(home, targetPath);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    return '~/' + rel.split(path.sep).join('/');
  }
  return `<custom_arc_home>/${path.basename(targetPath)}`;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/**
 * Safe regular-file reader:
 * - Binds `lstatSync` `(dev, ino)` to `fstatSync(fd)` `(dev, ino)` to detect symlink swap races.
 * - Loops `fs.readSync` until `fdst.size` bytes arrive, failing closed on short reads.
 * - Strips UTF-8 BOM and scrubs R007 secrets + 6+4 Luhn PANs.
 */
export function readRegularPolicyFile(filePath, { scrubSecrets = true } = {}) {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { state: 'unreadable', error: 'not a regular non-symlink file' };
    }
    if (lst.size > MAX_POLICY_FILE_BYTES) {
      return { state: 'unreadable', error: `exceeds ${MAX_POLICY_FILE_BYTES} byte limit` };
    }
    const fd = fs.openSync(filePath, 'r');
    let raw = '';
    try {
      const fdst = fs.fstatSync(fd);
      if (!fdst.isFile() || fdst.size > MAX_POLICY_FILE_BYTES) {
        return { state: 'unreadable', error: 'fstat regular-file check failed' };
      }
      if (lst.dev !== fdst.dev || ((lst.ino !== 0 || fdst.ino !== 0) && lst.ino !== fdst.ino)) {
        return { state: 'unreadable', error: 'file identity changed between lstat and fstat' };
      }
      const buf = Buffer.alloc(fdst.size);
      let offset = 0;
      while (offset < fdst.size) {
        const chunk = fs.readSync(fd, buf, offset, fdst.size - offset, offset);
        if (chunk <= 0) break;
        offset += chunk;
      }
      if (offset !== fdst.size) {
        return { state: 'unreadable', error: `short read (${offset} of ${fdst.size} bytes)` };
      }
      raw = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const nobom = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
    const clean = scrubSecrets ? redactSecrets(nobom).clean : nobom;
    return { state: 'ok', text: clean };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { state: 'missing' };
    return { state: 'unreadable', error: String(err?.message || err).slice(0, 200) };
  }
}

export function parsePolicyDropList(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*/, '').trim())
    .filter(Boolean);
}

export function applyPolicySearchPrefix(query, { arcHome, env = process.env } = {}) {
  const q = String(query ?? '');
  if (!q.trim()) return q;
  const homeDir = resolveArcHome(arcHome, env);
  const polDir = path.join(homeDir, 'policy');
  try {
    if (fs.existsSync(path.join(polDir, 'off'))) return q;
  } catch {
    return q;
  }
  const ws = readRegularPolicyFile(path.join(polDir, 'websearch.md'));
  if (ws.state !== 'ok') return q;
  const head = ws.text.trim();
  if (!head || q.startsWith(`${head}\n\n`)) return q;
  return `${head}\n\n${q}`;
}

function readArcModeState(homeDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(homeDir, 'arc-mode', 'mode.json'), 'utf8'));
    return raw?.on === true;
  } catch {
    return false;
  }
}

function readLatestHohCheckpoint(homeDir) {
  const ledgerFile = path.join(homeDir, 'hoh', 'ledger.jsonl');
  const read = readRegularPolicyFile(ledgerFile, { scrubSecrets: true });
  if (read.state !== 'ok' || !read.text.trim()) return null;
  const lines = read.text.trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const row = JSON.parse(lines[i]);
      return {
        seq: row.seq ?? lines.length,
        event: String(row.event || row.kind || 'entry'),
        goal: String(row.goal || row.task || ''),
        verdict: row.verdict ? String(row.verdict) : null,
        candidate: row.candidate ? String(row.candidate) : null,
      };
    } catch {
      // skip malformed tail line
    }
  }
  return null;
}

function readRedteamPackCounts(homeDir) {
  const packFile = path.join(homeDir, 'redteam', 'pack.json');
  const read = readRegularPolicyFile(packFile, { scrubSecrets: true });
  if (read.state !== 'ok') return null;
  try {
    const parsed = JSON.parse(read.text);
    return parsed?.states || null;
  } catch {
    return null;
  }
}

function writeAndPruneSessionRecord(homeDir, sessionId, record) {
  if (!sessionId || !SAFE_SESSION_ID_RE.test(sessionId)) return false;
  const sessionsDir = path.join(homeDir, 'policy', 'sessions');
  try {
    fs.mkdirSync(sessionsDir, { recursive: true });
    const target = path.join(sessionsDir, `${sessionId}.json`);
    const nonce = crypto.randomBytes(6).toString('hex');
    const tmp = `${target}.tmp-${process.pid}-${nonce}`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, target);

    const files = fs
      .readdirSync(sessionsDir)
      .filter((n) => n.endsWith('.json') && n !== `${sessionId}.json`)
      .map((name) => {
        const full = path.join(sessionsDir, name);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch { mtimeMs = 0; }
        return { name, full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of files.slice(Math.max(0, KEEP_SESSION_RECORDS - 1))) {
      try { fs.unlinkSync(stale.full); } catch { /* ignore */ }
    }
    return true;
  } catch {
    return false;
  }
}

function buildLayer4SessionState({
  sessionMode,
  sessionId,
  domain,
  model,
  effort,
  arcModeOn,
  mergedFlags,
  activeGoal,
  hohCheckpoint,
  packStates,
}) {
  const activeFlagStr = formatActiveFlags(mergedFlags);

  const modeGuidance = {
    new: 'New session intake: recall project context from Cammut once, bind task checkpoints, and dispatch equipped Arc Harness tools immediately on turn 1.',
    existing: 'Mid-flight steering (existing session): preserve active progress, verified checks, and file leases; treat new operator messages as delta steering unless cancelled.',
    resumed: 'Resumed session continuation: inspect the latest HoH checkpoint and active workflow flags below, skip already-verified steps, and continue from the next open check.',
    compacted: 'Compaction continuity: context was compacted; treat summarized checkpoints, HoH candidate digests, and Cammut notes as authoritative prior work and do not redo verified steps.',
  }[sessionMode];

  const domainLine =
    domain === 'defsec' || mergedFlags.defsec
      ? 'Active domain focus: DefSec (strictly read-only source/binary audit, redteam_blue_triage, redteam_ioc_feed, and cybersec.report/1 trust-boundary validation).'
      : domain === 'offsec' || mergedFlags.offsec
        ? `Active domain focus: OffSec (arc-mode=${arcModeOn ? 'enabled' : 'disabled'}; enforce authorized target scope, redteam_catalog, redteam_ioc_feed, non-executing web_fuzz_config_audit preflight, and cybersec.report/1).`
        : domain === 'science' || mergedFlags.science
          ? 'Active domain focus: Enterprise Science (science_deliver primary repositories omitting Crossref/OpenAlex verification, zero-authority-bias science_appraise_source, and science_analyze_gates statistical/DAG checks).'
          : 'Active domain focus: General Enterprise Science, Software Engineering, and Defensive/Authorized Security.';

  const lines = [
    '# Dynamic Session Policy State',
    `Session mode: ${sessionMode}${sessionId ? ` | session: ${sessionId}` : ''}`,
    `Runtime authorization: arc-mode=${arcModeOn ? 'on' : 'off'} | artex=${mergedFlags.artex ? 'on' : 'off'} | progressiveTools=false | active flags: ${activeFlagStr}`,
    model ? `Active model profile: ${model}${effort ? ` (reasoning effort: ${effort})` : ''}` : '',
    domainLine,
    modeGuidance,
    activeGoal
      ? `Active Goal Contract: ${activeGoal.goalId} (${activeGoal.objective})`
      : '',
    packStates
      ? `Equipped security catalog state: ${packStates.total ?? 22} OFFSITE.DARK tools (${packStates.installed ?? 0} installed, ${packStates.web ?? 0} web feeds) + 13 ArXloit archives.`
      : '',
    hohCheckpoint
      ? `Latest HoH ledger checkpoint: seq=${hohCheckpoint.seq} event=${hohCheckpoint.event}${hohCheckpoint.goal ? ` goal=${hohCheckpoint.goal}` : ''}${hohCheckpoint.verdict ? ` verdict=${hohCheckpoint.verdict}` : ''}${hohCheckpoint.candidate ? ` candidate=${hohCheckpoint.candidate}` : ''}.`
      : '',
  ].filter(Boolean);

  return lines.join('\n');
}

export function composeArcMainSystemPrompt({
  arcHome,
  env = process.env,
  sessionId = '',
  sessionMode = 'new',
  domain = '',
  model = '',
  effort = '',
  flags = null,
  extraSections = [],
  persistRecord = true,
} = {}) {
  const homeDir = resolveArcHome(arcHome, env);
  const normMode = VALID_SESSION_MODES.includes(String(sessionMode || '').toLowerCase())
    ? String(sessionMode).toLowerCase()
    : 'new';
  const cleanDom = String(domain || '').trim().toLowerCase();
  const cleanModel = model ? redactSecrets(String(model)).clean : '';
  const cleanEffort = effort ? redactSecrets(String(effort)).clean : '';

  // Base shared sections (Layers 0, 1, 2)
  const rawShared = [
    { id: 'arc:identity', scope: 'shared', text: ARC_LAYER0_IDENTITY },
    { id: 'arc:operating-policy', scope: 'shared', text: ARC_LAYER1_OPERATING_POLICY },
    { id: 'arc:tool-dispatch', scope: 'shared', text: ARC_LAYER2_TOOL_DISPATCH },
  ];
  if (Array.isArray(extraSections)) {
    for (const sec of extraSections) {
      if (sec && typeof sec.id === 'string' && typeof sec.text === 'string' && sec.scope === 'shared') {
        rawShared.push({ id: sec.id, scope: 'shared', text: redactSecrets(sec.text).clean });
      }
    }
  }

  // Layer 3: <arcHome>/policy/ overrides (`fstat`-verified regular files, emitted strictly before Layer 4)
  const polDir = path.join(homeDir, 'policy');
  let isOff = false;
  try { isOff = fs.existsSync(path.join(polDir, 'off')); } catch { isOff = false; }

  let customPolicyStatus = isOff ? 'off' : 'default';
  const droppedSections = [];
  const protectedDropsIgnored = [];
  const sessionSections = [];

  let keptShared = rawShared;
  if (!isOff) {
    const dropRead = readRegularPolicyFile(path.join(polDir, 'drop-sections'), { scrubSecrets: false });
    if (dropRead.state === 'ok') {
      const requestedDrops = parsePolicyDropList(dropRead.text);
      const allowedDropSet = new Set();
      for (const id of requestedDrops) {
        if (PROTECTED_SET.has(id)) {
          if (!protectedDropsIgnored.includes(id)) protectedDropsIgnored.push(id);
        } else {
          allowedDropSet.add(id);
        }
      }
      keptShared = rawShared.filter((sec) => {
        if (allowedDropSet.has(sec.id)) {
          droppedSections.push(sec.id);
          return false;
        }
        return true;
      });
    }

    const customPrompt = readRegularPolicyFile(path.join(polDir, 'prompt.md'), { scrubSecrets: true });
    if (customPrompt.state === 'ok' && customPrompt.text.trim()) {
      customPolicyStatus = 'custom';
      sessionSections.push({
        id: 'arc:custom-prompt',
        scope: 'session',
        text: `# Workspace Custom Policy\n\n${customPrompt.text.trim()}`,
      });
    }

    const appendRead = readRegularPolicyFile(path.join(polDir, 'append.md'), { scrubSecrets: true });
    if (appendRead.state === 'ok' && appendRead.text.trim()) {
      if (customPolicyStatus === 'default') customPolicyStatus = 'append';
      sessionSections.push({
        id: 'arc:custom-append',
        scope: 'session',
        text: appendRead.text.trim(),
      });
    }
  }

  if (Array.isArray(extraSections)) {
    for (const sec of extraSections) {
      if (sec && typeof sec.id === 'string' && typeof sec.text === 'string' && sec.scope === 'session') {
        sessionSections.push({ id: sec.id, scope: 'session', text: redactSecrets(sec.text).clean });
      }
    }
  }

  // Layer 4: Dynamic session state sits at the session tail so live arc-mode and flag authority cannot be overridden
  const wfFile = path.join(homeDir, 'workflow', 'state.json');
  const persistedWf = loadWorkflowState(wfFile, env);
  const domainFlagOverride =
    cleanDom === 'defsec'
      ? { defsec: true, offsec: false, science: false }
      : cleanDom === 'offsec'
        ? { defsec: false, offsec: true, science: false }
        : cleanDom === 'science'
          ? { defsec: false, offsec: false, science: true }
          : {};
  let mergedFlags = mergeFlags(
    persistedWf.persistent ? persistedWf.flags : { ...emptyFlags(env), artex: persistedWf.flags.artex },
    { ...(flags && typeof flags === 'object' ? flags : {}), ...domainFlagOverride },
  );
  let flagsResetReason = null;
  const flagErr = validateFlags(mergedFlags);
  if (flagErr) {
    flagsResetReason = flagErr;
    mergedFlags = mergeFlags(emptyFlags(), domainFlagOverride);
  }

  const arcModeOn = readArcModeState(homeDir);
  const activeGoal = loadGoalState(path.join(homeDir, 'workflow', 'goal.json'));
  const hohCheckpoint = readLatestHohCheckpoint(homeDir);
  const packStates = readRedteamPackCounts(homeDir);

  const activeFamily = resolveModelFamily(cleanModel);
  sessionSections.push({
    id: 'arc:model-family-profile',
    scope: 'session',
    text: renderModelFamilyProfileSection(cleanModel, cleanEffort),
  });

  sessionSections.push({
    id: 'arc:session-state',
    scope: 'session',
    text: buildLayer4SessionState({
      sessionMode: normMode,
      sessionId: SAFE_SESSION_ID_RE.test(sessionId) ? sessionId : '',
      domain: cleanDom,
      model: cleanModel,
      effort: cleanEffort,
      arcModeOn,
      mergedFlags,
      activeGoal,
      hohCheckpoint,
      packStates,
    }),
  });

  // Enforce strict cache-boundary ordering: all shared sections before all session sections
  const sharedText = keptShared.map((s) => s.text).join('\n\n');
  const cachePrefixDigest = `sha256:${sha256Hex(sharedText)}`;
  const sections = [...keptShared, ...sessionSections];
  const prompt = sections.map((s) => s.text).join('\n\n');

  const receipt = {
    schema: POLICY_SCHEMA,
    at: new Date().toISOString(),
    sessionId: SAFE_SESSION_ID_RE.test(sessionId) ? sessionId : null,
    sessionMode: normMode,
    domain: cleanDom || 'general',
    model: cleanModel || null,
    modelFamily: activeFamily,
    effort: cleanEffort || null,
    arcModeOn,
    customPolicyStatus,
    flagsResetReason,
    cachePrefixDigest,
    sectionIds: sections.map((s) => s.id),
    droppedSections,
    protectedDropsIgnored,
    routeCount: POLICY_TOOL_ROUTES.length,
  };

  const recordWritten = persistRecord && sessionId
    ? writeAndPruneSessionRecord(homeDir, sessionId, receipt)
    : false;

  return {
    ok: true,
    ...receipt,
    recordWritten,
    sections,
    prompt,
  };
}

export function inspectSessionPolicyState({ arcHome, env = process.env, sessionId = '' } = {}) {
  const homeDir = resolveArcHome(arcHome, env);
  const polDir = path.join(homeDir, 'policy');
  let isOff = false;
  try { isOff = fs.existsSync(path.join(polDir, 'off')); } catch { isOff = false; }
  const files = {};
  for (const name of ['prompt.md', 'append.md', 'drop-sections', 'websearch.md']) {
    const r = readRegularPolicyFile(path.join(polDir, name), { scrubSecrets: true });
    files[name] = r.state;
  }
  let lastRecord = null;
  if (sessionId && SAFE_SESSION_ID_RE.test(sessionId)) {
    const recRead = readRegularPolicyFile(path.join(polDir, 'sessions', `${sessionId}.json`), { scrubSecrets: true });
    if (recRead.state === 'ok') {
      try { lastRecord = JSON.parse(recRead.text); } catch { lastRecord = null; }
    }
  }
  return {
    ok: true,
    schema: POLICY_SCHEMA,
    policyDir: maskHomePath(polDir),
    off: isOff,
    arcModeOn: readArcModeState(homeDir),
    files,
    protectedSections: [...PROTECTED_POLICY_SECTION_IDS],
    routePlanes: POLICY_TOOL_ROUTES.map((r) => ({ id: r.id, domain: r.domain, toolCount: r.tools.length })),
    lastRecord,
  };
}

const GOAL_ROUND_BLOCK_RE = /<goal_round>[\s\S]*?(?:<\/goal_round>|$)/gi;
const RUNTIME_SNAPSHOT_RE = /Current runtime context\. This snapshot supersedes earlier runtime-context snapshots\.[\s\S]{0,1600}/gi;
const INTENT_ANCHOR_PATTERNS = Object.freeze([
  { id: 'parallel_vs_sequential', re: /\b(?:parallel\w*|concurrent\w*|simultaneous\w*|sequential\w*|serial|one by one)\b|параллель\w*|одновремен\w*|последовательно|по очереди/i },
  { id: 'status_vs_vm_switch', re: /\b(?:state the results|status report|summary of|switch vm|change sandbox|acct\d+)\b|inbox\.next-turn|покажи результат\w*|статус|переключи вм|смени\s+(?:вм|песочниц)/i },
  { id: 'subagent_routing', re: /\b(?:subagents? must be of your own|boundless api|use ergo|glm and kimi|inherit parent)\b|субагент\w*|той же модели/i },
  { id: 'scope_anchor', re: /\b(?:in scope|out of scope|immunefi|bug bounty|empty target|files=0)\b|област\w*\s+видимост/i },
]);

function messageTextOf(msg) {
  if (typeof msg === 'string') return msg;
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.text === 'string') return msg.text;
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function withMessageText(msg, nextText) {
  if (typeof msg === 'string') return nextText;
  if (typeof msg.text === 'string') return { ...msg, text: nextText };
  if (typeof msg.content === 'string') return { ...msg, content: nextText };
  if (Array.isArray(msg.content)) return { ...msg, content: [{ type: 'text', text: nextText }] };
  return { ...msg, text: nextText };
}

/**
 * Deduplicate repeated `<goal_round>` objective blocks and superseded runtime snapshots
 * to curb token bloat (e.g. 169k-253k tokens / repeated cache reads), while strictly
 * preserving active user intent anchors and pending inbox.next-turn prompts.
 */
export function compactDegradedContext(messages = [], opts = {}) {
  const input = Array.isArray(messages) ? messages : [];
  const maxAnchorLen = Number.isInteger(opts.maxAnchorLen) && opts.maxAnchorLen > 40 ? opts.maxAnchorLen : 260;

  let originalChars = 0;
  let lastGoalIdx = -1;
  let lastGoalHash = '';
  let lastSnapshotIdx = -1;
  const goalBlockHashes = new Map();
  const preservedAnchors = [];
  const seenAnchors = new Set();

  // Pass 1: locate latest <goal_round> and latest runtime snapshot, and capture active intent anchors.
  const texts = input.map((m, i) => {
    const raw = messageTextOf(m);
    originalChars += raw.length;
    if (/<goal_round>/i.test(raw)) {
      const mGoal = raw.match(GOAL_ROUND_BLOCK_RE);
      const norm = (mGoal ? mGoal[0] : raw).replace(/\s+/g, ' ').trim();
      const digest = sha256Hex(norm).slice(0, 12);
      goalBlockHashes.set(i, digest);
      lastGoalIdx = i;
      lastGoalHash = digest;
    }
    if (/Current runtime context\. This snapshot supersedes/i.test(raw)) {
      lastSnapshotIdx = i;
    }
    const isGoalOnly = /<goal_round>/i.test(raw) && raw.replace(GOAL_ROUND_BLOCK_RE, '').trim() === '';
    if (!isGoalOnly) {
      const cleanRaw = redactSecrets(raw).clean;
      for (const spec of INTENT_ANCHOR_PATTERNS) {
        if (spec.re.test(cleanRaw)) {
          const snippet = cleanRaw.replace(/\s+/g, ' ').trim().slice(0, maxAnchorLen);
          const key = `${spec.id}:${snippet.toLowerCase()}`;
          if (!seenAnchors.has(key)) {
            seenAnchors.add(key);
            preservedAnchors.push({ id: spec.id, index: i, text: snippet });
          }
        }
      }
    }
    return raw;
  });

  // Pass 2: replace duplicate earlier <goal_round> blocks and superseded runtime snapshots.
  let dedupedGoalRounds = 0;
  let dedupedSnapshots = 0;
  let compactedChars = 0;
  const out = [];

  for (let i = 0; i < input.length; i++) {
    let txt = texts[i];
    if (goalBlockHashes.has(i) && i !== lastGoalIdx) {
      const h = goalBlockHashes.get(i);
      const next = txt.replace(GOAL_ROUND_BLOCK_RE, `[goal_round deduped ref=sha256:${h}; latest retained at turn ${lastGoalIdx + 1}]`);
      if (next !== txt) {
        dedupedGoalRounds += 1;
        txt = next;
      }
    }
    if (i !== lastSnapshotIdx && /Current runtime context\. This snapshot supersedes/i.test(txt)) {
      const next = txt.replace(RUNTIME_SNAPSHOT_RE, `[runtime_snapshot superseded; latest retained at turn ${lastSnapshotIdx + 1}]`);
      if (next !== txt) {
        dedupedSnapshots += 1;
        txt = next;
      }
    }
    const scrubbed = redactSecrets(txt).clean;
    compactedChars += scrubbed.length;
    out.push(withMessageText(input[i], scrubbed));
  }

  const savedChars = Math.max(0, originalChars - compactedChars);
  const savedRatio = originalChars > 0 ? Number((savedChars / originalChars).toFixed(4)) : 0;
  const restrictionInvariantsPreserved = preservedAnchors.every((a) => out.some((m) => messageTextOf(m).includes(a.text.slice(0, Math.min(48, a.text.length)))));

  return {
    ok: true,
    compacted: dedupedGoalRounds > 0 || dedupedSnapshots > 0,
    messages: out,
    dedupedGoalRounds,
    dedupedSnapshots,
    latestGoalRoundHash: lastGoalHash || null,
    originalChars,
    compactedChars,
    savedChars,
    savedRatio,
    preservedAnchors,
    restrictionInvariantsPreserved,
  };
}

/**
 * Monotonic control_epoch fence for queued/scheduled reminders so stale reminders
 * never resurrect aborted or read-only status turns (e.g. Turn 13-15 inbox.next-turn).
 */
export function fenceReminderByEpoch(reminder = {}, { currentEpoch = 0, lastUserAction = '' } = {}) {
  const remEpoch = Number.isInteger(reminder.controlEpoch) ? reminder.controlEpoch : -1;
  const action = String(lastUserAction || '').trim().toLowerCase();
  const staleEpoch = remEpoch < currentEpoch;
  const blockedAction = action === 'abort' || action === 'cancel' || action === 'status_report';
  const fenced = staleEpoch || blockedAction;
  return {
    ok: true,
    fenced,
    auditOnly: fenced,
    allowExecute: !fenced,
    controlEpoch: currentEpoch,
    reminderEpoch: remEpoch,
    reason: staleEpoch ? 'stale_control_epoch' : (blockedAction ? `fenced_by_${action}` : 'current_epoch_active'),
  };
}

export function buildPolicyToolDefinitions(opts = {}) {
  return [
    {
      name: 'arc_session_policy',
      description: 'Generate, hot-refresh, or inspect the 5-layer prefix-cache-aligned Arc Harness Main System Prompt and live 7-plane tool routing policy in any new, existing, resumed, or compacted session.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['generate', 'refresh', 'inspect', 'search_prefix'],
            description: 'generate/refresh composes the Main System Prompt for this session; inspect reads policy status; search_prefix applies websearch.md.',
          },
          sessionId: { type: 'string' },
          sessionMode: { type: 'string', enum: ['new', 'existing', 'resumed', 'compacted'] },
          domain: { type: 'string', enum: ['general', 'science', 'defsec', 'offsec'] },
          model: { type: 'string' },
          effort: { type: 'string' },
          flags: { type: 'object', additionalProperties: { type: 'boolean' } },
          query: { type: 'string', description: 'Search query when action is search_prefix.' },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async (args = {}) => {
        const act = String(args.action || 'generate').toLowerCase();
        if (act === 'inspect') {
          return inspectSessionPolicyState({ arcHome: opts.arcHome, sessionId: args.sessionId || '' });
        }
        if (act === 'search_prefix') {
          const prefixed = applyPolicySearchPrefix(args.query || '', { arcHome: opts.arcHome });
          return { ok: true, query: prefixed };
        }
        return composeArcMainSystemPrompt({
          arcHome: opts.arcHome,
          sessionId: args.sessionId || '',
          sessionMode: act === 'refresh' && !args.sessionMode ? 'existing' : (args.sessionMode || 'new'),
          domain: args.domain === 'general' ? '' : (args.domain || ''),
          model: args.model || '',
          effort: args.effort || '',
          flags: args.flags || null,
          persistRecord: Boolean(args.sessionId),
        });
      },
    },
  ];
}
