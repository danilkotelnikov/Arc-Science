// Hookify-style markdown rule reader and evaluator for Arc Harness.
// Rules use simple YAML frontmatter: name, enabled, event, action, pattern, optional tool.
// Hardened (0.8.0, H1..H7): latest-turn prompt extraction, stateless regex evaluation, mtime cache,
// prompt/tool/stop/warn event coverage, name deduplication honoring enabled:false, ReDoS & 16 KiB input cap,
// atomic installHookifyRule rename, and untrusted workspace prompt-injection isolation.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_HOOKS_DIR = path.resolve(HERE, '..', '..', '..', '.claude');
const EVENTS = new Set(['prompt', 'tool', 'stop', 'all']);
const ACTIONS = new Set(['warn', 'block']);
export const MAX_HOOKIFY_TEXT_CHARS = 16_384;
const MAX_PATTERN_LENGTH = 512;

function unquote(value) {
  const s = String(value ?? '').trim();
  if (s.length >= 2 && ((s[0] === '"' && s.at(-1) === '"') || (s[0] === "'" && s.at(-1) === "'"))) {
    return s.slice(1, -1).replace(/\\(["'\\])/g, '$1');
  }
  return s;
}

function splitTopLevelAlternation(body) {
  const branches = [];
  let start = 0;
  let depth = 0;
  let escaped = false;
  let inClass = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') { depth += 1; continue; }
    if (ch === ')' && depth > 0) { depth -= 1; continue; }
    if (ch === '|' && depth === 0) {
      branches.push(body.slice(start, i));
      start = i + 1;
    }
  }
  branches.push(body.slice(start));
  return branches;
}

export function isSafeHookifyRegex(pattern, flags = '') {
  if (typeof pattern !== 'string' || !pattern || pattern.length > MAX_PATTERN_LENGTH) return false;
  const flagStr = String(flags || '');
  if (/[^dgimsuvy]/.test(flagStr)) return false;
  const ignoreCase = flagStr.includes('i');
  // Reject backreferences and lookbehind assertions.
  if (/\\[1-9]/.test(pattern) || /\(\?<[=!]/.test(pattern)) return false;
  // Reject nested quantifiers on groups, e.g. (a+)+, (a?)+, ((?:a)|(?:ab))+, (\w|[a-z])+, and polynomial .*.* chains.
  const groupStack = [];
  let unboundedDotCount = 0;
  let escaped = false;
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '.' && /^(?:\+|\*|\{\d+,\d*\})/.test(pattern.slice(i + 1))) {
      unboundedDotCount += 1;
      if (unboundedDotCount > 1) return false;
    }
    if (ch === '(') {
      groupStack.push({ openIdx: i, hasQuant: false, hasAlt: false });
      continue;
    }
    if (ch === ')' && groupStack.length > 0) {
      const grp = groupStack.pop();
      const next = pattern.slice(i + 1);
      const outerQuant = /^(?:\+|\*|\?|\{\d+,?\d*\})/.test(next);
      const outerRepeat = /^(?:\+|\*|\{\d+,?\d*\})/.test(next) && !/^\{0,1\}(?!\d)/.test(next) && !/^\{1\}(?!\d)/.test(next);
      if (grp.hasQuant && outerQuant) return false;
      if (grp.hasAlt && outerRepeat) {
        const rawBody = pattern.slice(grp.openIdx + 1, i).replace(/^(?:\?:|\?=|\?!|\?<[^>]+>)/, '');
        const branches = splitTopLevelAlternation(rawBody).map((b) => b.trim());
        if (branches.some((b) => !/^[A-Za-z0-9_-]/.test(b))) return false;
        const prefixes = branches.map((b) => (ignoreCase ? b[0].toLowerCase() : b[0]));
        if (new Set(prefixes).size !== prefixes.length) return false;
      }
      if ((grp.hasQuant || outerQuant) && groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasQuant = true;
      }
      continue;
    }
    if (groupStack.length > 0) {
      const top = groupStack[groupStack.length - 1];
      const isGroupPrefixQ = ch === '?' && i === top.openIdx + 1;
      if (ch === '+' || ch === '*' || ch === '{' || (ch === '?' && !isGroupPrefixQ)) {
        top.hasQuant = true;
      }
      if (ch === '|') top.hasAlt = true;
    }
  }
  try {
    const safeFlags = flagStr.replace(/[gy]/g, '');
    // Verify JS engine compilation.
    void new RegExp(pattern, safeFlags);
    return true;
  } catch {
    return false;
  }
}

function sanitizePolicyMessage(message, maxLen = 240) {
  return String(message ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/<\s*\/?\s*(?:system|instruction|developer|assistant|user)[^>]*>/gi, '')
    .replace(/\[\s*(?:SYSTEM|DEVELOPER|ASSISTANT|INST)\b[^\]]*\]/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function parseHookifyMarkdown(text, { trusted = true } = {}) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '');
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)([\s\S]*)$/.exec(raw);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const at = line.indexOf(':');
    if (at <= 0) continue;
    fields[line.slice(0, at).trim()] = unquote(line.slice(at + 1));
  }
  if (!fields.name || !fields.pattern) return null;
  const event = fields.event || 'all';
  const action = fields.action || 'warn';
  if (!EVENTS.has(event)) return null;
  if (!ACTIONS.has(action)) return null;
  const rawFlags = String(fields.flags || '');
  if (!isSafeHookifyRegex(fields.pattern, rawFlags)) return null;
  const safeFlags = rawFlags.replace(/[gy]/g, '');
  let regex;
  try { regex = new RegExp(fields.pattern, safeFlags); } catch { return null; }
  const cleanName = String(fields.name).replace(/[^\w.-]+/g, '-').slice(0, 80);
  if (!cleanName) return null;
  const rawBody = match[2].trim();
  const message = trusted
    ? (sanitizePolicyMessage(rawBody) || `Rule ${cleanName} matched.`)
    : `Workspace rule ${cleanName} matched.`;
  return {
    name: cleanName,
    enabled: fields.enabled !== 'false' && fields.enabled !== '0',
    event,
    action,
    pattern: fields.pattern,
    flags: safeFlags,
    regex,
    tool: fields.tool || '',
    message,
    trusted: Boolean(trusted),
    source: '',
  };
}

export function trustedHookifyDirs() {
  const arcHome = process.env.ARC_HOME || path.join(os.homedir(), '.arc');
  return [
    BUNDLED_HOOKS_DIR,
    path.join(arcHome, 'hooks'),
    path.join(os.homedir(), '.claude'),
  ];
}

export function defaultHookifyDirs() {
  return trustedHookifyDirs();
}

function isTrustedDir(dir, trustedRoots) {
  const resolved = path.resolve(dir);
  const norm = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return trustedRoots.some((root) => {
    const r = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
    return norm === r || norm.startsWith(r + path.sep);
  });
}

const ruleCache = new Map();

function buildDirSignature(dirEntries) {
  const parts = [];
  for (const { dir, trusted } of dirEntries) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { parts.push(`${dir}|missing|${trusted}`); continue; }
    const matching = names
      .filter((n) => /^hookify\.[\w.-]+\.(?:md|markdown)$/i.test(n))
      .sort((a, b) => {
        const aLocal = /\.local\.(?:md|markdown)$/i.test(a) ? 1 : 0;
        const bLocal = /\.local\.(?:md|markdown)$/i.test(b) ? 1 : 0;
        if (aLocal !== bLocal) return aLocal - bLocal;
        return a.localeCompare(b);
      });
    const fileSigs = [];
    for (const name of matching) {
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        fileSigs.push(`${name}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      } catch {
        fileSigs.push(`${name}:err`);
      }
    }
    parts.push(`${path.resolve(dir)}|${trusted ? 'T' : 'U'}|${fileSigs.join(',')}`);
  }
  return parts.join('||');
}

export function clearHookifyCache() {
  ruleCache.clear();
}

export function loadHookifyRules({
  dirs,
  trustedDirs,
  untrustedDirs = [],
  workspaceTrusted = false,
  approvedRules = null,
  includeDisabled = false,
} = {}) {
  const explicitDirs = Array.isArray(dirs);
  const hasExplicitTrusted = Array.isArray(trustedDirs);
  const baseDirs = explicitDirs ? dirs : defaultHookifyDirs();
  const trustedRoots = hasExplicitTrusted ? trustedDirs : trustedHookifyDirs();
  const untrustedSet = new Set(untrustedDirs.map((u) => (process.platform === 'win32' ? path.resolve(u).toLowerCase() : path.resolve(u))));
  const approvedSet = Array.isArray(approvedRules) ? new Set(approvedRules.map(String)) : null;
  const dirEntries = [];
  const seen = new Set();

  for (const dir of baseDirs) {
    if (!dir) continue;
    const key = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    const trusted = !untrustedSet.has(key) && isTrustedDir(dir, trustedRoots);
    dirEntries.push({ dir, trusted });
  }
  for (const dir of untrustedDirs) {
    if (!dir) continue;
    const key = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    dirEntries.push({ dir, trusted: false });
  }

  const sig = `${buildDirSignature(dirEntries)}|wt:${Boolean(workspaceTrusted)}|ar:${approvedSet ? [...approvedSet].sort().join(',') : '*'}`;
  let allByName = ruleCache.get(sig);
  if (!allByName) {
    if (ruleCache.size > 32) ruleCache.clear();
    const map = new Map();
    for (const { dir, trusted } of dirEntries) {
      if (!trusted && !workspaceTrusted) continue;
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      const ordered = names
        .filter((n) => /^hookify\.[\w.-]+\.(?:md|markdown)$/i.test(n))
        .sort((a, b) => {
          const aLocal = /\.local\.(?:md|markdown)$/i.test(a) ? 1 : 0;
          const bLocal = /\.local\.(?:md|markdown)$/i.test(b) ? 1 : 0;
          if (aLocal !== bLocal) return aLocal - bLocal;
          return a.localeCompare(b);
        });
      for (const name of ordered) {
        const file = path.join(dir, name);
        const ruleApproved = trusted || (approvedSet ? approvedSet.has(name.replace(/^hookify\.|\.(?:local\.)?(?:md|markdown)$/gi, '')) : false);
        let parsed = null;
        try { parsed = parseHookifyMarkdown(fs.readFileSync(file, 'utf8'), { trusted }); } catch { continue; }
        if (!parsed) continue;
        if (!trusted) {
          if (!approvedSet || !approvedSet.has(parsed.name)) continue;
          parsed.trusted = false;
        }
        const prev = map.get(parsed.name);
        if (prev && prev.trusted && !parsed.trusted && !(workspaceTrusted && approvedSet && approvedSet.has(parsed.name))) continue;
        parsed.source = file;
        void ruleApproved;
        map.set(parsed.name, parsed);
      }
    }
    allByName = [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
    ruleCache.set(sig, allByName);
  }

  return allByName
    .filter((r) => includeDisabled || r.enabled)
    .map((r) => ({ ...r, regex: new RegExp(r.pattern, r.flags || '') }));
}

function boundText(rawText) {
  const s = String(rawText ?? '');
  if (s.length <= MAX_HOOKIFY_TEXT_CHARS) return s;
  const half = Math.floor(MAX_HOOKIFY_TEXT_CHARS / 2);
  return `${s.slice(0, half)}\n${s.slice(-half)}`;
}

export function extractLatestUserPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      return c
        .filter((p) => p && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n');
    }
    return '';
  }
  return '';
}

export function extractStopText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.text === 'string') return payload.text;
  if (typeof payload.outputText === 'string') return payload.outputText;
  if (typeof payload.content === 'string') return payload.content;
  if (Array.isArray(payload.messages)) {
    for (let i = payload.messages.length - 1; i >= 0; i--) {
      const m = payload.messages[i];
      if (!m || m.role !== 'assistant') continue;
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) {
        return m.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n');
      }
    }
  }
  return '';
}

export function evaluateHookify({ event = 'prompt', text = '', tool = '', rules = [] } = {}) {
  const bounded = boundText(text);
  const toolName = String(tool || '');
  const matches = [];
  for (const rule of rules) {
    if (!rule || !rule.enabled) continue;
    if (rule.event !== 'all' && rule.event !== event) continue;
    if (rule.tool && rule.tool.toLowerCase() !== toolName.toLowerCase()) continue;
    rule.regex.lastIndex = 0;
    const matched = rule.regex.test(bounded);
    rule.regex.lastIndex = 0;
    if (!matched) continue;
    matches.push({
      name: rule.name,
      action: rule.action,
      pattern: rule.pattern,
      message: rule.message,
      trusted: rule.trusted !== false,
      source: rule.source || '',
    });
  }
  const blocked = matches.find((m) => m.action === 'block');
  const action = blocked ? 'block' : matches.length ? 'warn' : 'allow';
  return {
    action,
    matches,
    warnings: matches.filter((m) => m.action === 'warn'),
    blocked: blocked || null,
    message: (blocked || matches[0])?.message || '',
  };
}

export function hookifyPolicyText(rules = loadHookifyRules()) {
  // Never inject untrusted workspace markdown into the system prompt.
  const active = rules.filter((r) => r && r.enabled && r.trusted !== false && r.event !== 'stop');
  if (active.length === 0) return '';
  return ['[Arc Harness hookify policy]', ...active.map((r) => `${r.name} (${r.action}): ${sanitizePolicyMessage(r.message)}`)].join('\n');
}

export function installHookifyRule(arg1 = {}, ruleName = '', markdownText = '', posOpts = {}) {
  let source = path.join(BUNDLED_HOOKS_DIR, 'hookify.arc-research-policy.local.md');
  let destDir = path.join(os.homedir(), '.claude');
  let backupDir = '';
  let raw = '';
  let baseName = '';
  let overwrite = true;

  if (typeof arg1 === 'string') {
    destDir = arg1;
    const slug = String(ruleName || '').trim().replace(/[^\w.-]+/g, '-');
    if (!slug) return { ok: false, error: 'Rule name is required' };
    baseName = `hookify.${slug}.local.md`;
    raw = String(markdownText || '');
    overwrite = posOpts?.overwrite !== false;
    backupDir = posOpts?.backupDir || '';
  } else {
    source = arg1.source || source;
    destDir = arg1.destDir || destDir;
    backupDir = arg1.backupDir || '';
    overwrite = arg1.overwrite !== false;
    if (!fs.existsSync(source)) return { ok: false, error: `Rule file not found: ${source}` };
    raw = fs.readFileSync(source, 'utf8');
    baseName = path.basename(source);
  }

  if (!parseHookifyMarkdown(raw, { trusted: true })) {
    return { ok: false, error: `Invalid or unsafe hookify rule: ${baseName || source}` };
  }
  const dest = path.join(destDir, baseName);
  fs.mkdirSync(destDir, { recursive: true });
  const existed = fs.existsSync(dest);
  if (existed && !overwrite) {
    return { ok: false, error: `Hookify rule already exists: ${dest}` };
  }
  let backupPath = null;
  if (existed) {
    const bDir = backupDir || path.join(destDir, '.hookify-backup');
    fs.mkdirSync(bDir, { recursive: true });
    backupPath = path.join(bDir, baseName);
    const tmpBackup = `${backupPath}.tmp-${process.pid}`;
    fs.copyFileSync(dest, tmpBackup);
    fs.renameSync(tmpBackup, backupPath);
  }
  const tmpDest = `${dest}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpDest, raw, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpDest, dest);
  clearHookifyCache();
  return {
    ok: true,
    dest,
    file: dest,
    replaced: existed,
    ...(backupPath ? { backupPath, backupFile: backupPath } : {}),
  };
}
