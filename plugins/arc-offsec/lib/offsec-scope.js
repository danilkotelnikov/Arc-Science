/**
 * Shared OffSec scope admission and Docker Sandbox validation helpers.
 * Used by arc-offsec stack routing, ARTEX planning, and doctor checks.
 * Fail-closed: active work needs arc-mode on, a valid target host or local path,
 * and explicit scope coverage.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '::1']);
export const SBX_WORKSPACE_PRIMARY = '/home/agent/workspace'; // privacy-scan: allow
export const SBX_WORKSPACE_FALLBACKS = Object.freeze(['/home/agent/workspace', '/workspace', '/work', '.']); // privacy-scan: allow
export const SUPPORTED_SBX_AGENTS = Object.freeze(['codex', 'claude', 'shell']);
export const SBX_AGENT_MAP = Object.freeze({
  codex: 'codex',
  claude: 'claude',
  'claude-code': 'claude',
  shell: 'shell',
  bash: 'shell',
  sh: 'shell',
  antigravity: 'codex',
  agy: 'codex',
  gemini: 'codex',
  muse: 'codex',
  ergo: 'codex',
  kimi: 'codex',
  glm: 'codex',
});
export const DEFAULT_HEALTHY_ACCOUNT_ORDER = Object.freeze(['acct3', 'acct2', 'acct1']);

const SECRET_PATTERNS = [
  /\bdckr_pat_[A-Za-z0-9_-]{12,}\b/g,
  /\bdckr_oat_[A-Za-z0-9_-]{12,}\b/g,
  /\bsbx_(?:pat|tok|live)_[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\b(?:cm|ar)_[A-Za-z0-9_-]{12,}\b/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\bdpapi:[A-Za-z0-9+/=]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
];

function redactReasonText(input) {
  let out = String(input ?? '');
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat, '[REDACTED]');
  }
  return out;
}

export function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function stripOuterQuotes(value) {
  const s = cleanString(value);
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

export function resolveArcHome(arcHome, env = process.env, home = os.homedir()) {
  const explicit = cleanString(arcHome);
  if (explicit) return explicit;
  const fromEnv = cleanString(env?.ARC_HOME);
  if (fromEnv) return fromEnv;
  return path.join(home, '.arc');
}

export function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

/** Read-only arc-mode state: true only when `<arcHome>/arc-mode/mode.json` says on. */
export function readArcModeState(arcHome, env = process.env, home = os.homedir()) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(resolveArcHome(arcHome, env, home), 'arc-mode', 'mode.json'), 'utf8'));
    return raw?.on === true;
  } catch {
    return false;
  }
}

const WINDOWS_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/;
const BARE_WINDOWS_DRIVE_RE = /^[a-zA-Z]:$/;
const UNC_PATH_RE = /^\\\\[^\\/]+[\\/][^\\/]+/;
const POSIX_ABS_PATH_RE = /^\/(?!\/)/;
const FILE_URL_RE = /^file:\/\//i;
const APT_PACKAGE_RE = /^[a-z0-9][a-z0-9+._-]{0,63}$/i;

/** Return true when raw looks like a local filesystem path (Windows drive, UNC, POSIX abs, or file://). */
export function isLocalPathTarget(value) {
  const s = stripOuterQuotes(value);
  if (!s || s.includes('\0')) return false;
  if (FILE_URL_RE.test(s)) return true;
  if (WINDOWS_DRIVE_PATH_RE.test(s)) return true;
  if (UNC_PATH_RE.test(s)) return true;
  if (POSIX_ABS_PATH_RE.test(s)) return true;
  return false;
}

/**
 * Normalize a local filesystem path into canonical form without ever treating a
 * Windows drive letter as a hostname. Handles Cyrillic/Unicode (NFC), forward/back
 * slashes, UNC paths, POSIX absolute paths, and local file:// URLs.
 */
export function normalizeLocalPath(value) {
  const raw = stripOuterQuotes(value);
  if (!raw || raw.includes('\0')) return null;

  let candidate = raw;
  if (FILE_URL_RE.test(candidate)) {
    const rest = candidate.slice('file://'.length);
    let authority = '';
    let pathname = rest;
    if (rest.startsWith('/')) {
      authority = '';
      pathname = rest;
    } else {
      const slashIdx = rest.indexOf('/');
      authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
      pathname = slashIdx >= 0 ? rest.slice(slashIdx) : '/';
    }
    if (authority && authority.toLowerCase() !== 'localhost') {
      return null;
    }
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    if (pathname.includes('\0')) return null;
    if (/^\/[a-zA-Z]:[\\/]/.test(pathname)) {
      candidate = pathname.slice(1);
    } else {
      candidate = pathname;
    }
  }

  candidate = candidate.normalize('NFC');
  if (candidate.includes('\0')) return null;

  if (WINDOWS_DRIVE_PATH_RE.test(candidate)) {
    const restAfterDrive = candidate.slice(2);
    if (restAfterDrive.includes(':')) return null;
    const canonical = path.win32.resolve(candidate.replace(/\//g, '\\'));
    return {
      pathKind: 'win32',
      canonical,
      compareKey: canonical.toLowerCase(),
      raw,
    };
  }

  if (UNC_PATH_RE.test(candidate)) {
    if (candidate.includes(':')) return null;
    const canonical = path.win32.resolve(candidate.replace(/\//g, '\\'));
    if (!UNC_PATH_RE.test(canonical)) return null;
    return {
      pathKind: 'unc',
      canonical,
      compareKey: canonical.toLowerCase(),
      raw,
    };
  }

  if (POSIX_ABS_PATH_RE.test(candidate)) {
    const canonical = path.posix.resolve(candidate);
    return {
      pathKind: 'posix',
      canonical,
      compareKey: canonical,
      raw,
    };
  }

  return null;
}

function isWithinCanonicalPath(rootInfo, targetInfo, { resolveRealPaths = true } = {}) {
  if (!rootInfo || !targetInfo || rootInfo.pathKind !== targetInfo.pathKind) return false;
  const pathApi = rootInfo.pathKind === 'posix' ? path.posix : path.win32;
  const checkPair = (a, b) => {
    const normA = rootInfo.pathKind === 'posix' ? a : a.toLowerCase();
    const normB = rootInfo.pathKind === 'posix' ? b : b.toLowerCase();
    const rel = pathApi.relative(normA, normB);
    if (rel === '') return true;
    if (rel === '..' || rel.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(rel)) return false;
    return true;
  };
  if (!checkPair(rootInfo.canonical, targetInfo.canonical)) return false;
  if (resolveRealPaths && rootInfo.pathKind !== 'unc') {
    const sameOs = (process.platform === 'win32') === (rootInfo.pathKind === 'win32');
    if (sameOs) {
      try {
        if (fs.existsSync(rootInfo.canonical) && fs.existsSync(targetInfo.canonical)) {
          const realRoot = fs.realpathSync(rootInfo.canonical).normalize('NFC');
          const realTarget = fs.realpathSync(targetInfo.canonical).normalize('NFC');
          if (!checkPair(realRoot, realTarget)) return false;
        }
      } catch {
        return false;
      }
    }
  }
  return true;
}

/**
 * Lowercased hostname of a URL or bare host, or '' when the value is a local path
 * (Windows drive letter, UNC, POSIX absolute, file://) or is not a valid host.
 */
export function targetHost(target) {
  const raw = stripOuterQuotes(target);
  if (!raw || raw.includes('\0')) return '';
  if (isLocalPathTarget(raw) || BARE_WINDOWS_DRIVE_RE.test(raw)) return '';
  if (raw.includes('\\')) return '';
  if (/^\.\.?([\\/]|$)/.test(raw)) return '';

  let s = raw.toLowerCase();
  if (/^\/\//.test(s)) {
    s = s.slice(2);
  } else {
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  }
  s = s.split('/')[0].split('?')[0].split('#')[0];
  s = s.replace(/^.*@/, '');
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    s = end > 0 ? s.slice(1, end) : s.slice(1);
  } else {
    s = s.replace(/:\d+$/, '');
  }
  if (!s || s === '.' || s === '..' || s.includes('..') || s.startsWith('.') || s.endsWith('.')) return '';
  if (BARE_WINDOWS_DRIVE_RE.test(s)) return '';
  return /^[a-z0-9.-]+$/.test(s) ? s : '';
}

/** Parse a target into a host target, a canonical local path target, or invalid. */
export function parseTarget(target) {
  const raw = stripOuterQuotes(target);
  if (!raw || raw.includes('\0')) {
    return { kind: 'invalid', raw, host: '', pathKind: null, canonical: null, reason: 'target is missing or contains invalid bytes' };
  }
  if (isLocalPathTarget(raw)) {
    const norm = normalizeLocalPath(raw);
    if (!norm) {
      return { kind: 'invalid', raw, host: '', pathKind: null, canonical: null, reason: 'target local path is malformed or unsupported' };
    }
    return { kind: 'path', raw, host: '', pathKind: norm.pathKind, canonical: norm.canonical, compareKey: norm.compareKey };
  }
  if (BARE_WINDOWS_DRIVE_RE.test(raw)) {
    return { kind: 'invalid', raw, host: '', pathKind: null, canonical: null, reason: 'bare Windows drive letter is missing a directory path' };
  }
  const host = targetHost(raw);
  if (!host) {
    return { kind: 'invalid', raw, host: '', pathKind: null, canonical: null, reason: 'target is missing or not a valid host or local path' };
  }
  return { kind: 'host', raw, host, pathKind: null, canonical: null };
}

function splitScopeInput(scope) {
  if (Array.isArray(scope)) return scope.map((s) => stripOuterQuotes(s)).filter(Boolean);
  const raw = String(scope ?? '');
  const out = [];
  for (const chunk of raw.split(/[\r\n,;]+/)) {
    const trimmed = stripOuterQuotes(chunk);
    if (!trimmed) continue;
    if (isLocalPathTarget(trimmed)) {
      out.push(trimmed);
    } else {
      for (const tok of trimmed.split(/\s+/)) {
        const clean = stripOuterQuotes(tok);
        if (clean) out.push(clean);
      }
    }
  }
  return out;
}

/**
 * Parse a scope into host entries (`*.example.com` or `example.com`) and canonical
 * local path entries (Windows drive, UNC, POSIX abs, file://).
 * Never turns a Windows drive letter into a hostname entry.
 */
export function parseScope(scope) {
  const rawItems = splitScopeInput(scope);
  const out = [];
  for (const item of rawItems) {
    if (isLocalPathTarget(item)) {
      const norm = normalizeLocalPath(item);
      if (norm) {
        out.push({
          raw: item,
          kind: 'path',
          pathKind: norm.pathKind,
          canonical: norm.canonical,
          compareKey: norm.compareKey,
          host: '',
          wildcard: false,
        });
      }
      continue;
    }
    if (BARE_WINDOWS_DRIVE_RE.test(item)) continue;
    let s = item.toLowerCase();
    if (/^\/\//.test(s)) s = s.slice(2);
    else s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    s = s.split('/')[0];
    const wildcard = s.startsWith('*.');
    const host = targetHost(wildcard ? s.slice(2) : s);
    if (host) {
      out.push({ raw: s, kind: 'host', host, wildcard });
    }
  }
  return out;
}

export function scopeCovers(scope, target, { resolveRealPaths = true } = {}) {
  const parsed = parseTarget(target);
  if (parsed.kind === 'invalid') return false;
  const entries = parseScope(scope);
  if (parsed.kind === 'path') {
    return entries.some(
      (entry) =>
        entry.kind === 'path' &&
        isWithinCanonicalPath(entry, parsed, { resolveRealPaths }),
    );
  }
  return entries.some(
    (entry) =>
      entry.kind === 'host' &&
      (entry.wildcard ? parsed.host.endsWith(`.${entry.host}`) : parsed.host === entry.host),
  );
}

/** Fail-closed preflight: active work needs arc-mode on, a valid target, and a scope entry that covers it. */
export function checkOffsecPreflight({ target, scope, arcModeOn, resolveRealPaths = true } = {}) {
  const reasons = [];
  if (arcModeOn !== true) reasons.push('arc-mode is off: enable it only for a target you are authorized to test');
  const parsed = parseTarget(target);
  if (parsed.kind === 'invalid') reasons.push(parsed.reason);
  const entries = parseScope(scope);
  if (entries.length === 0) {
    reasons.push('scope is empty: list the authorized in-scope hosts or local target paths');
  } else if (parsed.kind === 'path' && !scopeCovers(scope, target, { resolveRealPaths })) {
    reasons.push(`target path ${parsed.canonical} is outside the declared scope`);
  } else if (parsed.kind === 'host' && !scopeCovers(scope, target, { resolveRealPaths })) {
    reasons.push(`target host ${parsed.host} is outside the declared scope`);
  }
  return {
    allowed: reasons.length === 0,
    reasons,
    target: parsed.kind === 'path' ? parsed.canonical : (parsed.host || null),
    ...(parsed.kind === 'path' ? { targetKind: 'path', pathKind: parsed.pathKind } : parsed.kind === 'host' ? { targetKind: 'host' } : {}),
  };
}

/** Map unsupported sbx agent names (antigravity, gemini, muse, ergo) to valid executable lanes or fail fast. */
export function normalizeSbxAgent(agent, { allowFallback = true } = {}) {
  const raw = cleanString(agent).toLowerCase();
  if (!raw) {
    return {
      ok: false,
      agent: null,
      originalAgent: '',
      mapped: false,
      error: 'sbx agent name is required (supported: codex, claude, shell)',
    };
  }
  if (SUPPORTED_SBX_AGENTS.includes(raw)) {
    return { ok: true, agent: raw, originalAgent: raw, mapped: false, error: null };
  }
  const mapped = SBX_AGENT_MAP[raw];
  if (mapped && allowFallback) {
    return {
      ok: true,
      agent: mapped,
      originalAgent: raw,
      mapped: true,
      reason: `mapped unsupported sbx agent "${raw}" to executable lane "${mapped}"`,
      error: null,
    };
  }
  return {
    ok: false,
    agent: null,
    originalAgent: raw,
    mapped: false,
    error: `unsupported sbx agent "${raw}" (supported: ${SUPPORTED_SBX_AGENTS.join(', ')})`,
  };
}

/** Normalize cloud sandbox workspace mount to /home/agent/workspace. */ // privacy-scan: allow
export function normalizeWorkspaceMount(rawMount, { cloud = true } = {}) {
  const s = cleanString(rawMount);
  if (!cloud) return s || '--clone';
  if (!s || s === '/workspace' || s === '/workspace/') return SBX_WORKSPACE_PRIMARY;
  return s;
}

/** Emit a POSIX shell snippet resolving the first existing workspace directory without crashing on /workspace. */
export function buildWorkspaceDetectCommand(preferred = SBX_WORKSPACE_PRIMARY) {
  const cleanPref = cleanString(preferred) || SBX_WORKSPACE_PRIMARY;
  const safePref = /^\/[A-Za-z0-9._/-]+$/.test(cleanPref) ? cleanPref : SBX_WORKSPACE_PRIMARY;
  return [
    `WS="${safePref}"`,
    `if [ ! -d "$WS" ]; then for d in ${SBX_WORKSPACE_FALLBACKS.map((d) => `"${d}"`).join(' ')}; do [ -d "$d" ] && WS="$d" && break; done; fi`,
    'printf "%s\\n" "$WS"',
  ].join('; ');
}

/** Guard apt-get calls cleanly for non-root or locked /var/lib/apt/lists/lock environments. */
export function buildGuardedAptCommand(packages = []) {
  const list = Array.isArray(packages) ? packages : [packages];
  const cleanPkgs = [];
  for (const p of list) {
    const name = cleanString(p);
    if (!name) continue;
    if (!APT_PACKAGE_RE.test(name)) {
      throw new Error(`Invalid apt package name "${name}"`);
    }
    cleanPkgs.push(name);
  }
  if (cleanPkgs.length === 0) return 'true';
  const joined = cleanPkgs.join(' ');
  return [
    'if [ "$(id -u)" -eq 0 ] && [ -w /var/lib/apt/lists ]; then',
    `  apt-get -o DPkg::Lock::Timeout=10 update -qq && apt-get install -y --no-install-recommends ${joined};`,
    'elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then',
    `  sudo -n apt-get -o DPkg::Lock::Timeout=10 update -qq && sudo -n apt-get install -y --no-install-recommends ${joined};`,
    'else',
    '  echo "[apt-guarded] skipped: non-root or locked /var/lib/apt/lists/lock";',
    'fi',
  ].join(' ');
}

const FAILURE_SPECS = Object.freeze([
  {
    failureClass: 'unknown_agent',
    g1Status: 'failed',
    test: (text) => /\berror:\s*unknown agent\b/i.test(text),
    reason: 'sandbox CLI rejected an unsupported agent name',
    actionableReason: 'Map unsupported agent names (antigravity, gemini, muse, ergo) to a valid sbx workload (codex, claude, shell) before dispatch.',
  },
  {
    failureClass: 'inference_credits_402',
    g1Status: 'blocked',
    test: (text) =>
      /\bAPI Error:\s*402\b/i.test(text) ||
      /\b402\s+Payment Required\b/i.test(text) ||
      /\bNo Docker Inference credits\b/i.test(text) ||
      (/inference\.docker\.com\/v1\/responses/i.test(text) && /\b402\b/.test(text)),
    reason: 'Docker Inference returned 402 (no credits available)',
    actionableReason: 'Omit the docker/inference kit by default and route inference through an authorized provider/account instead of https://inference.docker.com/v1/responses.',
  },
  {
    failureClass: 'auth_401',
    g1Status: 'blocked',
    test: (text) =>
      /\bunexpected status 401 Unauthorized\b/i.test(text) ||
      /\b401\s+Unauthorized\b/i.test(text) ||
      (/app\.cammut\.cc/i.test(text) && /\bunauthorized\b/i.test(text)),
    reason: 'provider or Cammut endpoint returned 401 Unauthorized',
    actionableReason: 'Verify Cammut/provider credentials and prioritize healthy sandbox accounts ahead of credential-dropping kit templates.',
  },
  {
    failureClass: 'docker_not_signed_in',
    g1Status: 'blocked',
    test: (text) => /\bnot signed in to Docker\b/i.test(text),
    reason: 'Docker sandbox CLI is not signed in',
    actionableReason: 'Sign in with sbx login inside the isolated account home or route to a healthy cloud account.',
  },
  {
    failureClass: 'unrecognized_or_restricted_model',
    g1Status: 'blocked',
    test: (text) =>
      /\[claude-code:unrecognized_model\]/i.test(text) ||
      /is restricted by your organization(?:'s|’s)? settings/i.test(text),
    reason: 'model id was restricted or unrecognized by the sandbox runtime',
    actionableReason: 'Select an allowed model id supported by the target sandbox runtime or remove the restricting kit override.',
  },
  {
    failureClass: 'timeout',
    g1Status: 'failed',
    test: (text) => /\bRequest timed out\b/i.test(text) || /\bETIMEDOUT\b/i.test(text),
    reason: 'sandbox execution timed out',
    actionableReason: 'Use selectHealthySandboxEngine to avoid stalled local engine=docker calls when sandboxd, /dev/kvm, or mkfs.erofs are unavailable.',
  },
  {
    failureClass: 'context_canceled',
    g1Status: 'failed',
    test: (text) => /\bcontext canceled\b/i.test(text),
    reason: 'sandbox execution context was canceled',
    actionableReason: 'Re-run on a healthy cloud account with bounded per-lane timeouts.',
  },
  {
    failureClass: 'kit_credential_drop',
    g1Status: 'blocked',
    test: (text) => /optional credential requests for [a-z0-9_-]+ are not routed when launching an uploaded or imported kit image/i.test(text),
    reason: 'uploaded or imported kit image dropped optional provider credentials',
    actionableReason: 'Prioritize healthy accounts (such as acct3) ahead of credential-dropping acct1/acct2 uploaded kit templates.',
  },
  {
    failureClass: 'apt_lock_permission_denied',
    g1Status: 'blocked',
    test: (text) =>
      /E:\s*Could not open lock file \/var\/lib\/apt\/lists\/lock/i.test(text) ||
      /E:\s*Unable to lock directory \/var\/lib\/apt\/lists\//i.test(text),
    reason: 'apt-get failed with permission denied on /var/lib/apt/lists/lock',
    actionableReason: 'Guard apt-get calls for non-root or locked state with buildGuardedAptCommand before running inside sandbox microVMs.',
  },
  {
    failureClass: 'missing_workspace_mount',
    g1Status: 'blocked',
    test: (text) =>
      /ls:\s*cannot access '\/workspace'/i.test(text) ||
      /cannot access '\/workspace':\s*No such file or directory/i.test(text) ||
      /cd:\s*\/workspace:\s*No such file or directory/i.test(text),
    reason: 'command referenced missing /workspace mount',
    actionableReason: 'Normalize workspace mount to /home/agent/workspace with fallback detection instead of assuming /workspace.', // privacy-scan: allow
  },
]);

const KNOWN_STUB_RE = /^(?:spec-planner ready|oss-lane-ready|lido-lane-ready|se3-chirality-check ready|expand=)$/i;
const GENERIC_READY_STUB_RE = /^[a-z][a-z0-9_-]{2,40}[-\s]+ready[.!]?$/i;

function isPlaceholderStubOutput(rawOutput) {
  const trimmed = String(rawOutput ?? '').trim();
  if (!trimmed) return false;
  if (trimmed.length > 80 || trimmed.includes('\n')) return false;
  if (KNOWN_STUB_RE.test(trimmed)) return true;
  if (GENERIC_READY_STUB_RE.test(trimmed)) return true;
  return false;
}

/**
 * Compute a deterministic failure fingerprint so runners suppress unchanged retries
 * across the same failure class, engine, account, workload, and model.
 */
export function computeSandboxFailureFingerprint({ failureClass = '', accountId = '', engine = '', workload = '', model = '' } = {}) {
  const payload = JSON.stringify({
    failureClass: String(failureClass || '').trim().toLowerCase(),
    accountId: String(accountId || '').trim().toLowerCase(),
    engine: String(engine || '').trim().toLowerCase(),
    workload: String(workload || '').trim().toLowerCase(),
    model: String(model || '').trim().toLowerCase(),
  });
  return `sha256:${crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16)}`;
}

/**
 * Semantic Docker Sandbox lane outcome classifier.
 * Never returns ok: true or g1Status: 'verified' on exit code 0 when stdout/stderr/error
 * contains known credit/auth/model/agent/apt/mount failures or placeholder stub outputs.
 */
export function classifySandboxLaneOutcome(lane = {}, { allowEmpty = false, requireArtifact = false } = {}) {
  const item = typeof lane === 'string' ? { output: lane } : (lane && typeof lane === 'object' ? lane : {});
  const exitRaw = item.exit_code ?? item.exitCode ?? item.status;
  const rawExitCode = typeof exitRaw === 'number' && Number.isFinite(exitRaw) ? exitRaw : null;
  const stdoutText = String(item.compacted_output ?? item.output ?? item.stdout ?? '');
  const stderrText = String(item.stderr ?? '');
  const errorText = String(item.error ?? '');
  const combined = redactReasonText([stdoutText, stderrText, errorText].filter(Boolean).join('\n').trim());
  const nonErrorOut = [stdoutText, stderrText].filter(Boolean).join('\n').trim();
  const hasExplicitZeroBytes = typeof item.raw_bytes === 'number' && item.raw_bytes === 0;
  const hasArtifactHash = Boolean(cleanString(item.raw_sha256 ?? item.rawSha256));

  const matches = [];
  for (const spec of FAILURE_SPECS) {
    if (spec.test(combined)) {
      matches.push(spec);
    }
  }

  // Flag empty/stub outputs when exit code is 0 or unspecified
  const noFatalClass = matches.length === 0;
  const isStub = isPlaceholderStubOutput(nonErrorOut || stdoutText);
  if (isStub) {
    matches.push({
      failureClass: 'placeholder_stub',
      g1Status: 'failed',
      reason: `lane emitted placeholder stub output "${redactReasonText(nonErrorOut || stdoutText).slice(0, 60)}"`,
      actionableReason: 'Replace placeholder lane echo stubs with real tool execution and verified artifacts before marking G1 verified.',
    });
  } else if (!allowEmpty && ((!combined || hasExplicitZeroBytes) && (rawExitCode === 0 || (rawExitCode === null && item.ok !== false)))) {
    matches.push({
      failureClass: 'empty_output',
      g1Status: 'failed',
      reason: 'lane exited with empty output and no artifact evidence',
      actionableReason: 'Require non-empty substantive execution output or artifact hashes before marking G1 verified.',
    });
  }
  if (requireArtifact && !hasArtifactHash) {
    matches.push({
      failureClass: 'missing_artifact_hash',
      g1Status: 'blocked',
      reason: 'lane is missing raw_sha256 artifact hash required by evidence predicate',
      actionableReason: 'Record raw_sha256 and raw_bytes for sandbox output before marking G1 verified.',
    });
  }

  // Non-zero exit or explicit ok: false without a more specific class
  const explicitFailed = item.ok === false || (rawExitCode !== null && rawExitCode !== 0);
  if (explicitFailed && noFatalClass && matches.length === 0) {
    matches.push({
      failureClass: 'nonzero_exit',
      g1Status: 'failed',
      reason: rawExitCode !== null ? `sandbox exited with code ${rawExitCode}` : 'sandbox lane reported failure',
      actionableReason: 'Inspect redacted stderr and retry on a healthy sandbox engine/account.',
    });
  }

  const evidence = {
    exitCodeOk: rawExitCode === null ? item.ok !== false : rawExitCode === 0,
    nonEmptyOutput: Boolean(nonErrorOut) && !hasExplicitZeroBytes && !isStub,
    noFatalDiagnostics: noFatalClass,
    hasArtifactHash,
  };

  if (matches.length === 0) {
    return {
      ok: true,
      rawExitCode,
      g1Status: 'verified',
      failureClass: null,
      failureClasses: [],
      reasons: [],
      actionableReason: null,
      semanticFailure: false,
      failureFingerprint: null,
      evidence,
    };
  }

  const primary = matches[0];
  const hasBlocked = matches.some((m) => m.g1Status === 'blocked');
  const g1Status = primary.g1Status === 'blocked' || (hasBlocked && primary.failureClass !== 'unknown_agent')
    ? 'blocked'
    : 'failed';
  const semanticFailure = rawExitCode === 0 && matches.some((m) => m.failureClass !== 'nonzero_exit');

  return {
    ok: false,
    rawExitCode,
    g1Status,
    failureClass: primary.failureClass,
    failureClasses: matches.map((m) => m.failureClass),
    reasons: matches.map((m) => m.reason),
    actionableReason: primary.actionableReason,
    semanticFailure,
    failureFingerprint: computeSandboxFailureFingerprint({
      failureClass: primary.failureClass,
      accountId: item.account_id ?? item.accountId,
      engine: item.engine ?? item.mode,
      workload: item.workload ?? item.agent,
      model: item.model_hint ?? item.model,
    }),
    evidence,
  };
}

/** Check credential-slot parity across enrolled cloud sandbox accounts (e.g. acct1/acct2/acct3). */
export function checkAccountCredentialParity(accounts = {}) {
  const list = Array.isArray(accounts) ? accounts : Object.values(accounts || {});
  const cloud = list.filter((a) => a && a.enabled !== false && a.cloud !== false);
  const healthy = [];
  const degraded = [];
  const missingCred = [];
  for (const a of cloud) {
    if (!a.hasCredential) missingCred.push(a.id);
    if (a.credentialDrop === true || a.healthStatus === 'degraded') degraded.push(a.id);
    else if (a.hasCredential) healthy.push(a.id);
  }
  return {
    parityOk: cloud.length > 0 && missingCred.length === 0 && degraded.length === 0,
    cloudCount: cloud.length,
    healthy,
    degraded,
    missingCred,
  };
}

/** Evaluate swarm-level G1 gate status from lane outcomes, preventing false-green verified marks. */
export function evaluateSwarmGateG1(lanes = [], opts = {}) {
  const list = Array.isArray(lanes) ? lanes : [];
  if (list.length === 0) {
    return {
      ok: false,
      g1Status: 'blocked',
      passedCount: 0,
      failedCount: 0,
      totalCount: 0,
      note: 'No sandbox lanes executed',
      outcomes: [],
    };
  }
  const outcomes = list.map((lane) => classifySandboxLaneOutcome(lane, opts));
  const passedCount = outcomes.filter((o) => o.ok).length;
  const failedCount = outcomes.length - passedCount;
  if (failedCount === 0) {
    return {
      ok: true,
      g1Status: 'verified',
      passedCount,
      failedCount: 0,
      totalCount: outcomes.length,
      note: `${passedCount}/${outcomes.length} isolated Docker Sandbox microVM lanes verified semantically`,
      outcomes,
    };
  }
  const anyBlocked = outcomes.some((o) => o.g1Status === 'blocked');
  const classes = [...new Set(outcomes.flatMap((o) => o.failureClasses))];
  return {
    ok: false,
    g1Status: anyBlocked ? 'blocked' : 'failed',
    passedCount,
    failedCount,
    totalCount: outcomes.length,
    failureClasses: classes,
    note: `${passedCount}/${outcomes.length} lanes passed semantic checks; G1 downgraded (${classes.join(', ')})`,
    outcomes,
  };
}

function parseLocalDiagnostics(diagnostics) {
  const blockers = [];
  if (!diagnostics) return { known: false, localHealthy: true, blockers };
  if (typeof diagnostics === 'string' || Array.isArray(diagnostics)) {
    const text = Array.isArray(diagnostics) ? diagnostics.join('\n') : diagnostics;
    if (/sandboxd\s+not\s+running|daemon:\s*FAIL/i.test(text)) blockers.push('sandboxd_not_running');
    if (/\/dev\/kvm.*permission denied|virtualization:\s*FAIL/i.test(text)) blockers.push('kvm_permission_denied');
    if (/mkfs\.erofs.*not found|mkfs\.erofs:\s*FAIL/i.test(text)) blockers.push('mkfs_erofs_missing');
    if (/not signed in to Docker/i.test(text)) blockers.push('docker_not_signed_in');
    return { known: true, localHealthy: blockers.length === 0, blockers };
  }
  if (typeof diagnostics === 'object') {
    if (diagnostics.daemonOk === false || diagnostics.sandboxdRunning === false) blockers.push('sandboxd_not_running');
    if (diagnostics.kvmOk === false) blockers.push('kvm_permission_denied');
    if (diagnostics.mkfsErofsOk === false) blockers.push('mkfs_erofs_missing');
    if (diagnostics.dockerSignedIn === false) blockers.push('docker_not_signed_in');
    if (Array.isArray(diagnostics.failures)) {
      for (const f of diagnostics.failures) {
        const s = String(f || '').trim();
        if (s && !blockers.includes(s)) blockers.push(s);
      }
    }
    return { known: true, localHealthy: blockers.length === 0, blockers };
  }
  return { known: false, localHealthy: true, blockers };
}

/**
 * Select a healthy sandbox engine to avoid synchronous local engine=docker timeouts
 * when sandboxd, /dev/kvm, or mkfs.erofs are unavailable.
 */
export function selectHealthySandboxEngine({
  requestedEngine = 'auto',
  diagnostics = null,
  cloudAccounts = [],
  preferCloud = true,
  degradedAccounts = [],
} = {}) {
  const req = cleanString(requestedEngine).toLowerCase() || 'auto';
  const diag = parseLocalDiagnostics(diagnostics);
  const degradedSet = new Set((Array.isArray(degradedAccounts) ? degradedAccounts : []).map((a) => cleanString(a).toLowerCase()));
  const healthyCloud = (Array.isArray(cloudAccounts) ? cloudAccounts : [])
    .map((a) => (typeof a === 'string' ? { id: a, healthy: !degradedSet.has(a.toLowerCase()) } : a))
    .filter((a) => a && a.id && a.enabled !== false && a.healthy !== false && a.credentialDrop !== true && !degradedSet.has(String(a.id).toLowerCase()));

  healthyCloud.sort((a, b) => {
    const idxA = DEFAULT_HEALTHY_ACCOUNT_ORDER.indexOf(String(a.id).toLowerCase());
    const idxB = DEFAULT_HEALTHY_ACCOUNT_ORDER.indexOf(String(b.id).toLowerCase());
    return (idxA === -1 ? 99 : idxA) - (idxB === -1 ? 99 : idxB);
  });
  const recommendedAccount = healthyCloud[0]?.id || null;

  if (req === 'docker' || req === 'local') {
    if (diag.known && !diag.localHealthy) {
      if (healthyCloud.length > 0) {
        return {
          ok: true,
          engine: 'sbx',
          mode: 'cloud',
          fallbackUsed: true,
          avoidedTimeout: true,
          localHealthy: false,
          localBlockers: diag.blockers,
          recommendedAccount,
          reason: `local engine=docker unavailable (${diag.blockers.join(', ')}); switched to cloud sbx (${recommendedAccount})`,
        };
      }
      return {
        ok: false,
        engine: 'none',
        mode: 'unavailable',
        fallbackUsed: false,
        avoidedTimeout: true,
        localHealthy: false,
        localBlockers: diag.blockers,
        recommendedAccount: null,
        reason: `local engine=docker unavailable (${diag.blockers.join(', ')}) and no healthy cloud sbx account is configured`,
      };
    }
    return {
      ok: true,
      engine: 'docker',
      mode: 'local',
      fallbackUsed: false,
      avoidedTimeout: false,
      localHealthy: true,
      localBlockers: [],
      recommendedAccount: 'local',
      reason: 'local engine=docker selected',
    };
  }

  if (req === 'sbx' || req === 'cloud') {
    const hasExplicitAccounts = Array.isArray(cloudAccounts) && cloudAccounts.length > 0;
    return {
      ok: !hasExplicitAccounts || healthyCloud.length > 0,
      engine: hasExplicitAccounts && healthyCloud.length === 0 ? 'none' : 'sbx',
      mode: hasExplicitAccounts && healthyCloud.length === 0 ? 'unavailable' : 'cloud',
      fallbackUsed: false,
      avoidedTimeout: false,
      localHealthy: diag.localHealthy,
      localBlockers: diag.blockers,
      recommendedAccount,
      reason: !hasExplicitAccounts || healthyCloud.length > 0
        ? `cloud sbx selected${recommendedAccount ? ` (${recommendedAccount})` : ''}`
        : 'no healthy cloud sbx accounts available',
    };
  }

  // auto
  if (preferCloud && healthyCloud.length > 0) {
    return {
      ok: true,
      engine: 'sbx',
      mode: 'cloud',
      fallbackUsed: diag.known && !diag.localHealthy,
      avoidedTimeout: diag.known && !diag.localHealthy,
      localHealthy: diag.localHealthy,
      localBlockers: diag.blockers,
      recommendedAccount,
      reason: `auto selected healthy cloud sbx (${recommendedAccount})`,
    };
  }
  if (!diag.known || diag.localHealthy) {
    return {
      ok: true,
      engine: 'docker',
      mode: 'local',
      fallbackUsed: false,
      avoidedTimeout: false,
      localHealthy: true,
      localBlockers: [],
      recommendedAccount: 'local',
      reason: 'auto selected local engine=docker',
    };
  }
  if (healthyCloud.length > 0) {
    return {
      ok: true,
      engine: 'sbx',
      mode: 'cloud',
      fallbackUsed: true,
      avoidedTimeout: true,
      localHealthy: false,
      localBlockers: diag.blockers,
      recommendedAccount,
      reason: `local engine=docker unavailable (${diag.blockers.join(', ')}); auto selected cloud sbx (${recommendedAccount})`,
    };
  }
  return {
    ok: false,
    engine: 'none',
    mode: 'unavailable',
    fallbackUsed: false,
    avoidedTimeout: true,
    localHealthy: false,
    localBlockers: diag.blockers,
    recommendedAccount: null,
    reason: `no healthy sandbox engine available (${diag.blockers.join(', ')})`,
  };
}

/**
 * Preflight check catching empty target directories (files=0, dirs=0 or files=0)
 * before spawning multi-lane swarms.
 */
export function checkWorkspaceTargetReadiness(targetPath, {
  scope,
  arcModeOn,
  allowEmpty = false,
  maxEntries = 1000,
  ignoreNames = ['.git', '.DS_Store', 'Thumbs.db', 'desktop.ini'],
  requireScope = false,
} = {}) {
  const norm = normalizeLocalPath(targetPath);
  if (!norm) {
    return {
      ready: false,
      exists: false,
      files: 0,
      dirs: 0,
      empty: true,
      canonical: null,
      reason: 'invalid_target_path',
      actionableReason: 'Provide a valid absolute local target path (Windows drive, UNC, POSIX, or file://).',
    };
  }

  let scopeCheck = null;
  if (requireScope || scope !== undefined) {
    scopeCheck = checkOffsecPreflight({
      target: targetPath,
      scope,
      arcModeOn: arcModeOn === true,
    });
    if (!scopeCheck.allowed) {
      return {
        ready: false,
        exists: fs.existsSync(norm.canonical),
        files: 0,
        dirs: 0,
        empty: false,
        canonical: norm.canonical,
        scopeCheck,
        reason: 'scope_preflight_failed',
        actionableReason: scopeCheck.reasons.join('; '),
      };
    }
  }

  let stat;
  try {
    stat = fs.statSync(norm.canonical);
  } catch {
    return {
      ready: false,
      exists: false,
      files: 0,
      dirs: 0,
      empty: true,
      canonical: norm.canonical,
      ...(scopeCheck ? { scopeCheck } : {}),
      reason: 'target_missing',
      actionableReason: `Target path does not exist: ${norm.canonical}`,
    };
  }

  if (stat.isFile()) {
    return {
      ready: true,
      exists: true,
      isFile: true,
      isDirectory: false,
      files: 1,
      dirs: 0,
      empty: false,
      canonical: norm.canonical,
      ...(scopeCheck ? { scopeCheck } : {}),
      reason: null,
      actionableReason: null,
    };
  }

  if (!stat.isDirectory()) {
    return {
      ready: false,
      exists: true,
      isFile: false,
      isDirectory: false,
      files: 0,
      dirs: 0,
      empty: true,
      canonical: norm.canonical,
      ...(scopeCheck ? { scopeCheck } : {}),
      reason: 'target_not_directory_or_file',
      actionableReason: 'Target path must be a regular file or readable directory.',
    };
  }

  const ignore = new Set(ignoreNames);
  let files = 0;
  let dirs = 0;
  let seen = 0;
  let truncated = false;
  const stack = [norm.canonical];

  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ignore.has(ent.name)) continue;
      seen += 1;
      if (seen > maxEntries) {
        truncated = true;
        break;
      }
      if (ent.isDirectory()) {
        dirs += 1;
        stack.push(path.join(current, ent.name));
      } else if (ent.isFile() || ent.isSymbolicLink()) {
        files += 1;
      }
    }
    if (truncated) break;
  }

  const empty = files === 0;
  if (empty && !allowEmpty) {
    return {
      ready: false,
      exists: true,
      isFile: false,
      isDirectory: true,
      files,
      dirs,
      empty: true,
      truncated,
      canonical: norm.canonical,
      ...(scopeCheck ? { scopeCheck } : {}),
      reason: dirs === 0 ? 'empty_workspace_target' : 'no_target_files',
      actionableReason: dirs === 0
        ? `Target directory is empty (files=0, dirs=0): ${norm.canonical}. Populate target files before spawning multi-lane swarms.`
        : `Target directory contains no files (files=0, dirs=${dirs}): ${norm.canonical}. Populate target files before spawning multi-lane swarms.`,
    };
  }

  return {
    ready: true,
    exists: true,
    isFile: false,
    isDirectory: true,
    files,
    dirs,
    empty,
    truncated,
    canonical: norm.canonical,
    ...(scopeCheck ? { scopeCheck } : {}),
    reason: null,
    actionableReason: null,
  };
}
