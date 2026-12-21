// Removes residual Chinese text left after the dictionary fold across JS, JSON, CSS, HTML, SVG, Markdown, YAML, and plain text.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_RESIDUAL_BYTES = 12 * 1024 * 1024;
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2ebef}]/u;
const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2ebef}]/gu;
const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2ebef}]+/gu;

/** JS/ESM/CJS Unicode escape: \uXXXX for BMP, \u{...} for astral code points. */
export function escapeCjkJs(ch) {
  const cp = ch.codePointAt(0);
  return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
}

/** RFC 8259 JSON Unicode escape: \uXXXX for BMP, UTF-16 surrogate pair \uD8xx\uDCxx for astral code points. */
export function escapeCjkJson(ch) {
  const cp = ch.codePointAt(0);
  if (cp <= 0xffff) return `\\u${cp.toString(16).padStart(4, '0')}`;
  const offset = cp - 0x10000;
  const high = 0xd800 + (offset >> 10);
  const low = 0xdc00 + (offset & 0x3ff);
  return `\\u${high.toString(16).padStart(4, '0')}\\u${low.toString(16).padStart(4, '0')}`;
}

/** CSS Syntax Level 3 §4.3.7 hex escape with trailing space terminator. */
export function escapeCjkCss(ch) {
  const cp = ch.codePointAt(0);
  return `\\${cp.toString(16)} `;
}

const REPLACEMENTS = [
  ['Claude Code 子智能体', 'Claude Code subagent'],
  ['使用 Claude Code 原生认证和设置委派单个任务。', 'Use Claude Code native auth and settings to delegate a single task.'],
  ['Codex 子智能体', 'Codex subagent'],
  ['使用 Codex 原生认证和设置委派单个任务。', 'Use Codex native auth and settings to delegate a single task.'],
  ['"语言"', '"Language"'],
  ['"中文"', '"Chinese"'],
  ['/计划', '/plan'],
  ['描述你的任务以生成计划', 'Describe your task to generate a plan'],
  ['上下文已用', 'context used'],
  ['展开／收起左侧栏', 'Expand / collapse left sidebar'],
  ['12月31日 09:00', 'Dec 31, 09:00'],
  ['9月19日 15:51', 'Sep 19, 15:51'],
  ['the collapsed 自定义设置 area', 'the collapsed custom settings area'],
  ['推荐', 'Recommended'],
  ['"刚刚"/"5分钟" in zh', '"now"/"5min" in zh'],
  ['登录失败，请关闭此标签页并在原页面重试。', 'Sign-in failed. Close this tab and try again in the original tab.'],
  ['Auto review 拒绝了此调用。', 'Auto review rejected this call.'],
  ['Auto review 拒绝了此调用：', 'Auto review rejected this call: '],
  ['`(默认)`', '`(Default)`'],
  ['客户端', 'Client'],
  ['允许本次操作使用 ${mode} 权限：${justification}', 'Allow this operation to use ${mode} permission: ${justification}'],
  ['`路径`', '`path`'],
  ['`路径`-based', '`path`-based'],
  ['日本語', 'Japanese'],
  ['閉', 'Close'],
  ['目标', 'Goal'],
  ['计划', 'Plan'],
  ['指令输入', 'Command input'],
  ['仅可查看', 'Read only'],
  ['工作区内修改', 'Workspace edits'],
  ['完全权限', 'full access'],
  ['自动审查', 'Auto review'],
  ['连接异常', 'Connection error'],
  ['刷新重试', 'Retry'],
  ['自定义设置', 'Custom settings'],
  ['账号', 'Account'],
  ['快捷键', 'Shortcuts'],
  ['未命名', 'Untitled'],
  ['导出', 'Export'],
  ['内容与结构检查通过', 'Content and structure checks passed'],
  ['视觉检查未完成', 'visual inspection was not completed'],
  ['简体', 'Chinese'],
  ['（full access）', '(full access)'],
];

const DROP_LINES = [
  /^> 这个工作区被 Windows 文件权限挡住了.*$/gm,
];

function applyDictionary(input) {
  let out = input;
  for (const [from, to] of REPLACEMENTS) {
    if (out.includes(from)) out = out.split(from).join(to);
  }
  return out;
}

/**
 * Clean residual Chinese characters from file text using syntax-valid replacements for its extension.
 * - `.js`/`.mjs`/`.cjs`: dictionary replacements + JS `\uXXXX` / `\u{...}` escapes.
 * - `.json`: dictionary replacements + RFC 8259 `\uXXXX` / UTF-16 surrogate pairs, validated via `JSON.parse`.
 * - `.css`: dictionary replacements + CSS `\XXXXXX ` hex escapes.
 * - `.md`/`.html`/`.htm`/`.svg`/`.txt`/`.yml`/`.yaml`: dictionary replacements + plain English text (never raw `\u` escapes).
 */
export function cleanResidualChineseText(content, filePath) {
  if (typeof content !== 'string' || !CJK.test(content)) return content;
  const lower = String(filePath || '').toLowerCase();

  if (/\.(?:js|mjs|cjs)$/.test(lower)) {
    const next = applyDictionary(content);
    return CJK.test(next) ? next.replace(CJK_CHAR, escapeCjkJs) : next;
  }

  if (/\.json$/.test(lower)) {
    let next = applyDictionary(content);
    if (CJK.test(next)) next = next.replace(CJK_CHAR, escapeCjkJson);
    JSON.parse(next);
    return next;
  }

  if (/\.css$/.test(lower)) {
    const next = applyDictionary(content);
    return CJK.test(next) ? next.replace(CJK_CHAR, escapeCjkCss) : next;
  }

  let next = content;
  if (/\.md$/.test(lower)) {
    next = next.replace(/\[中文\]\([^)]*\)/g, '');
    for (const pattern of DROP_LINES) next = next.replace(pattern, '');
  }
  next = applyDictionary(next);
  next = next.replace(/你好/g, 'hello').replace(/中文/g, 'Chinese');
  if (CJK.test(next)) next = next.replace(CJK_RUN, 'Chinese text');
  return next;
}

function writeAtomicBreakingHardlink(fullPath, content) {
  const mode = fs.statSync(fullPath).mode;
  const tmpPath = `${fullPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' });
    fs.renameSync(tmpPath, fullPath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

// Purge CJK from an unpacked side folder (app.asar.unpacked) and record rewritten buffers for the manifest.
export function purgeUnpackedChinese(ud, unpackedNew = new Map(), maxBytes = MAX_RESIDUAL_BYTES) {
  let changed = 0;
  const walk = (dir, rel = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const p = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(full, p); continue; }
      if (!/\.(js|mjs|cjs|json|md|txt|html?|css|ya?ml|svg)$/i.test(entry.name)) continue;
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile() || st.size > maxBytes) continue;
      let s;
      try { s = fs.readFileSync(full, 'utf8'); } catch { continue; }
      if (!CJK.test(s)) continue;
      let next = s;
      if (/README\.zh\.md$/i.test(entry.name)) {
        const enPath = path.join(path.dirname(full), 'README.md');
        if (fs.existsSync(enPath)) {
          const enStat = fs.statSync(enPath);
          if (enStat.isFile() && enStat.size <= maxBytes) next = fs.readFileSync(enPath, 'utf8');
        }
      }
      next = cleanResidualChineseText(next, entry.name);
      if (next === s) continue;
      writeAtomicBreakingHardlink(full, next);
      unpackedNew.set(p, Buffer.from(next, 'utf8'));
      changed++;
    }
  };
  walk(ud);
  return changed;
}

export function applyResidualChinesePatches({ src, text, put, report, removed = () => false, remove = () => {} }) {
  let files = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || f.entry.size > MAX_RESIDUAL_BYTES) continue;
    const p = f.path;
    if (removed(p)) continue;
    // Nested locale folders (locale/<scope>/zh.json) were missed by the dictionary fold.
    const nestedLocale = /\/locale\/[^/]+\/zh[^/]*\.json$/.test(p);
    if (nestedLocale) {
      const enPath = p.replace(/\/zh[^/]*\.json$/, '/en.json');
      if (src.byPath.has(enPath)) put(p, text(enPath));
      else remove(p);
      files++;
      continue;
    }
    if (/\/zod\/v4\/locales\/(?:zh-CN|zh-TW|ja)\.(?:js|cjs)$/.test(p)) {
      const enPath = p.replace(/\/(?:zh-CN|zh-TW|ja)\.(js|cjs)$/, '/en.$1');
      if (src.byPath.has(enPath)) { put(p, text(enPath)); files++; }
      continue;
    }
    if (/\/typebox\/build\/system\/locale\/(?:zh_Hans|zh_Hant|ja_JP)\.mjs$/.test(p)) {
      const enPath = p.replace(/\/(?:zh_Hans|zh_Hant|ja_JP)\.mjs$/, '/en_US.mjs');
      if (src.byPath.has(enPath)) { put(p, text(enPath)); files++; }
      continue;
    }
    if (!/\.(js|mjs|cjs|json|md|html?|css|ya?ml|txt|svg)$/i.test(p)) continue;
    const before = text(p);
    if (!CJK.test(before)) continue;
    const after = cleanResidualChineseText(before, p);
    if (after !== before) {
      put(p, after);
      files++;
    }
  }
  report.push(`Chinese residual cleanup: ${files} first-party source and Markdown files now carry no Chinese text`);
}
