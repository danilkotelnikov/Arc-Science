// Which files speak for the author, and which text is no prose. One copy for the gate's command line (tools/prose-gate.mjs)
// and the HoH accept gate (arc-hoh); arc-harness tools/lint_prose.py keeps a Python copy of VOICE.
// The list follows the voice rule of the house rules: every slide, caption, README, proposal and talk (D-20261122-50).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VOICE = /(^|[\\/])(readme[^\\/]*\.(md|markdown|rst|txt)|index\.html?|site\.json|content\.json|abstract[^\\/]*\.(md|tex|txt)|(pitch|proposal|talk)[^\\/]*\.(md|txt)|about[^\\/]*\.(md|html)|(slides?|decks?|deck_src)[\\/][^\\/]+\.html?)$/i;
// Folders read relative to the project root: code dependencies, tests and fixtures hold no author voice.
export const NOT_PROSE = /(^|[\\/])(node_modules|test|tests|fixtures?|__fixtures__|testdata)[\\/]/i;

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—' };
/** The visible text of an HTML page: scripts and styles keep their line count, tags become spaces, entities become characters. */
export const visibleText = (raw) => raw
  .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, (m) => '\n'.repeat((m.match(/\n/g) || []).length))
  .replace(/<[^>]+>/g, ' ')
  .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
    return NAMED[e.toLowerCase()] ?? m;
  });

const DEFAULT_LEXICON_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../arc-harness/shared/lexicon');
const LEXICON_CACHE = new Map();

const keepNewlines = (m) => m.replace(/[^\n]/g, ' ');

/**
 * Strip fenced code blocks, inline code spans, URLs, and Windows/POSIX file paths while keeping
 * exact line offsets for prose diagnostics.
 */
export function stripProseCodeAndUrls(raw, { stripInlineCode = true, stripPaths = true } = {}) {
  let out = String(raw ?? '').replace(/^\uFEFF/, '');
  out = out.replace(/^(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?^(?:`{3,}|~{3,})[ \t]*$/gm, keepNewlines);
  if (stripInlineCode) out = out.replace(/`[^`\n]+`/g, keepNewlines);
  out = out.replace(/https?:\/\/\S+/g, keepNewlines);
  if (stripPaths) {
    out = out.replace(/[A-Za-z]:[\\/][^\s"'`,;)\]]+/g, keepNewlines);
    out = out.replace(/(?<![A-Za-z0-9_])\/(?:[^\s/"'`,;)\]]+\/)+[^\s/"'`,;)\]]*/g, keepNewlines);
  }
  return out;
}

const GOST_STRUCT_LINE_RE = /^\s*(?:#{1,6}\s+|\d+[.)]\s+|[-*+]\s+)?[*_]{0,2}(?:Рисунок|Таблица|Примечание|Слайд|Этап|Веха|Цель\s+работы)\b/i;
const GOST_BIB_RE = /\.\s+\u2013\s+\S/;
const GOST_TERM_RE = /^\s*(?:[-*+]\s+)?(?:[*_]{1,2}[^*_\n]{1,55}[*_]{1,2}|\$[^$\n]{1,40}\$|[A-ZА-ЯЁ0-9()/.-]{2,24})\s+\u2013\s+\S/;
const GOST_RANGE_RE = /[\dA-Za-zА-Яа-яЁё\])]\u2013[\dA-Za-zА-Яа-яЁё\[(]/;

/**
 * Return true when a line uses U+2013 en-dash inside a GOST 7.32 / 7.0.5 structural slot,
 * glossary entry, or bibliography area (spaced en-dash allowed there).
 */
export function isGostStructuralLine(line) {
  const s = String(line ?? '');
  return GOST_STRUCT_LINE_RE.test(s) || GOST_BIB_RE.test(s) || GOST_TERM_RE.test(s);
}

/** Return true when an en-dash span is an unspaced GOST numeric, citation, or compound range. */
export function isGostRangeAt(line, idx) {
  const s = String(line ?? '');
  if (s[idx] !== '\u2013') return false;
  if (idx > 0 && idx + 1 < s.length && GOST_RANGE_RE.test(s.slice(idx - 1, idx + 2))) return true;
  return false;
}

function readCleanLines(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    return fs.readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
  } catch {
    return [];
  }
}

function readTsvRows(filePath) {
  const lines = readCleanLines(filePath);
  if (lines.length < 2) return [];
  const head = lines[0].split('\t').map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split('\t');
    const row = {};
    for (let j = 0; j < head.length; j += 1) row[head[j]] = (cols[j] ?? '').trim();
    rows.push(row);
  }
  return rows;
}

/**
 * Load shared EN/RU lexicons from arc-harness/shared/lexicon (or a caller-supplied directory).
 * Safe when the directory is missing: returns empty arrays without throwing.
 */
export function loadSharedLexicon(lexiconDir = DEFAULT_LEXICON_DIR, { useCache = true } = {}) {
  const dir = path.resolve(lexiconDir || DEFAULT_LEXICON_DIR);
  if (useCache && LEXICON_CACHE.has(dir)) return LEXICON_CACHE.get(dir);
  const refusedEn = readCleanLines(path.join(dir, 'refused.en.txt')).map((s) => s.toLowerCase());
  const refusedRu = readCleanLines(path.join(dir, 'refused.ru.txt')).map((s) => s.toLowerCase());
  const avoidEn = [];
  const avoidRu = [];
  for (const row of readTsvRows(path.join(dir, 'terms.en-ru.tsv'))) {
    if (row.avoid_en) {
      for (const term of row.avoid_en.split('|').map((s) => s.trim()).filter((s) => s.length >= 3)) {
        avoidEn.push({ term, preferred: row.english || '' });
      }
    }
    if (row.avoid_ru) {
      for (const term of row.avoid_ru.split('|').map((s) => s.trim()).filter((s) => s.length >= 3)) {
        avoidRu.push({ term, preferred: row.russian || '' });
      }
    }
  }
  const anglicismsRu = [];
  for (const row of readTsvRows(path.join(dir, 'anglicisms.ru.tsv'))) {
    if (row.anglicism && row.anglicism.length >= 3) {
      anglicismsRu.push({ stem: row.anglicism.toLowerCase(), preferred: row.russian || '' });
    }
  }
  const loaded = { dir, exists: fs.existsSync(dir), refusedEn, refusedRu, avoidEn, avoidRu, anglicismsRu };
  if (useCache) LEXICON_CACHE.set(dir, loaded);
  return loaded;
}
