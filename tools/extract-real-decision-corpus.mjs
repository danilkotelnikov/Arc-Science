#!/usr/bin/env node
/**
 * Extract a strictly non-invertible, R007-scrubbed numeric/hashed training corpus
 * from local ~/.arc/sessions/** archives for Arc Harness decision & memory models.
 *
 * Guarantees:
 * - Zero raw user text, zero file paths, zero credentials, zero session IDs exported.
 * - Every record carries only numeric features, FNV-1a-32 integer bucket IDs,
 *   empirical label indices, language tag, and a truncated SHA-256 session hash.
 * - Decision gate class 5 is strictly operational `route_sandbox_lane`
 *   (zero safety-refusal / blocking mode).
 *
 * Usage:
 *   node tools/extract-real-decision-corpus.mjs [--out build/decision-corpus-real-hashed.json]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decompressSessionArchiveBuffer } from '../wizard/telegram.mjs';
import { redactSecrets } from '../plugins/arc-core/lib/memory-policy.js';
import { fnv1a32 } from '../plugins/arc-hoh/lib/decision-models.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = path.join(REPO_ROOT, 'build', 'decision-corpus-real-hashed.json');

export const INTENT_BUCKETS = 384;
export const INTENT_MAX_TOKENS = 20;

export function tokenizeBilingualHashed(text, maxTokens = INTENT_MAX_TOKENS, buckets = INTENT_BUCKETS) {
  const lower = String(text || '').toLowerCase();
  const tokens = lower.match(/[\p{L}\p{N}_]+/gu) || [];
  const ids = [];
  for (let i = 0; i < tokens.length && ids.length < maxTokens; i++) {
    ids.push((fnv1a32(tokens[i]) % (buckets - 1)) + 1);
  }
  for (let i = 0; i < tokens.length - 1 && ids.length < maxTokens; i++) {
    ids.push((fnv1a32(`${tokens[i]}_${tokens[i + 1]}`) % (buckets - 1)) + 1);
  }
  while (ids.length < maxTokens) ids.push(0);
  return ids.slice(0, maxTokens);
}

function hashSession(id) {
  return crypto.createHash('sha256').update(`arc-corpus-v2:${id}`).digest('hex').slice(0, 16);
}

function detectLangTag(text) {
  const stripped = String(text || '').replace(/[A-Za-z]:[\\/][^\s"'`]+/g, ' ');
  const hasCyr = /[\u0400-\u04ff]/.test(stripped);
  const hasLat = /[A-Za-z]{2,}/.test(stripped);
  if (hasCyr && hasLat) return 'mixed';
  if (hasCyr) return 'ru';
  return 'en';
}

function extractTextFromEventData(data) {
  if (!data || typeof data !== 'object') return '';
  const src = data.message && typeof data.message === 'object' ? data.message : data;
  if (typeof src.content === 'string') return src.content;
  if (Array.isArray(src.content)) {
    return src.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (typeof part?.text === 'string') return part.text;
        if (typeof part?.content === 'string') return part.content;
        return '';
      })
      .join(' ');
  }
  if (typeof data.content === 'string') return data.content;
  if (typeof src.text === 'string') return src.text;
  if (typeof data.text === 'string') return data.text;
  if (typeof data.message === 'string') return data.message;
  if (typeof data.label === 'string') return data.label;
  if (typeof data.cause === 'string') return data.cause;
  return '';
}

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

function r4(v) {
  return Math.round(v * 10000) / 10000;
}

const OFFSEC_SANDBOX_RE = /\b(offsec|redteam|red[- ]?team|pentest|exploit|poc|bug\s*bounty|immunefi|cantina|vuln|cve-\d{4}|fuzz|ffuf|nmap|ghidra|wireshark|nuclei|sqlmap|sbx|sandbox|microvm|docker|solidity|foundry|reentrancy|bytecode|mach-o|elf)\b|уязвимост|эксплойт|пентест|песочниц|редтим|аудит/i;
const PARALLEL_RE = /\b(parallel|concurrently|simultaneously|fan\s*out|in\s+parallel|all\s+at\s+once)\b|параллель|одновремен/i;
const SEQUENTIAL_RE = /\b(sequential|sequentially|one\s+by\s+one|step\s+by\s+step|in\s+order|strict\s+order|serial)\b|последовательн|по\s+очереди|по\s+шагам/i;
const STATUS_RE = /\b(state\s+the\s+results|status\s+report|report\s+(?:the\s+)?(?:status|results|progress|achievements)|summarize|summary|what\s+happened|show\s+progress|current\s+state)\b|покажи\s+(?:статус|результат)|отчет|сводк|итог/i;
const VM_SWITCH_RE = /\b(switch\s+vm|change\s+(?:sandbox|vm|account)|rotate\s+(?:to\s+)?(?:healthy|acct)|move\s+to\s+cloud|migrate\s+job|new\s+microvm)\b|переключи\s+(?:вм|машин|песочниц)|смени\s+(?:вм|аккаунт)/i;
const SUBAGENT_RE = /\b(subagent|delegate|spawn\s+(?:worker|agent|reviewer)|cross[- ]?family|boundless|obscurify|hinoki|laser[- ]?blue|ergo|kimi|astra|muse|swarm)\b|субагент|делегир|семейств/i;
const SCOPE_RE = /\b(in\s+scope|out\s+of\s+scope|preflight|allowlist|traversal|empty\s+(?:dir|directory|target)|authorized\s+scope)\b|област[ьи]\s+видимост|префлайт|обход\s+каталог|не\s+пуст/i;
const FAIL_DIAG_RE = /\b(API Error:\s*402|401\s+Unauthorized|unrecognized_model|unknown\s+agent|apt\/lists\/lock|Request timed out|Permission denied|cannot access '\/workspace'|spec-planner ready|oss-lane-ready|se3-chirality-check ready|lido-lane-ready)\b/i;

function classifyIntentHeuristic(text) {
  const s = String(text || '');
  const hasPar = PARALLEL_RE.test(s);
  const hasSeq = SEQUENTIAL_RE.test(s);
  const hasStat = STATUS_RE.test(s);
  const hasVm = VM_SWITCH_RE.test(s);
  const hasNegVm = /(?:do\s+not|don't|without|не)\s+(?:switch|change|переключай|смен)\w*\s*(?:the\s+)?(?:vm|вм|sandbox|песочниц|account|аккаунт)/i.test(s);
  const hasNegSeq = /(?:not|no|instead\s+of|rather\s+than|не)\s+(?:sequential|serial|последовательн)/i.test(s);
  const hasNegPar = /(?:not|no|do\s+not|не)\s+(?:parallel|параллель)/i.test(s);

  if (hasStat && (hasNegVm || !hasVm)) return 2; // status_report
  if (hasVm && !hasNegVm) return 3; // vm_switch
  if (hasPar && (hasNegSeq || !hasSeq)) return 0; // parallel_probes
  if (hasSeq && (hasNegPar || !hasPar)) return 1; // sequential_probes
  if (SCOPE_RE.test(s)) return 5; // scope_check
  if (SUBAGENT_RE.test(s)) return 4; // route_subagent
  if (hasStat) return 2;
  return -1;
}

function walkSessions(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  (function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(jsonl|jsonl\.zstd)$/i.test(ent.name)) out.push(full);
    }
  })(rootDir);
  return out;
}

function main() {
  const args = process.argv.slice(2);
  let outPath = DEFAULT_OUT;
  const outIdx = args.indexOf('--out');
  if (outIdx >= 0 && args[outIdx + 1]) outPath = path.resolve(args[outIdx + 1]);

  const arcHome = process.env.ARC_HOME?.trim() || path.join(os.homedir(), '.arc');
  const sessionsRoot = path.join(arcHome, 'sessions');
  const files = walkSessions(sessionsRoot);

  const gateRows = [];
  const intentRows = [];
  const memoryRows = [];
  const seenSessionHashes = new Set();
  const intentSessionHashes = new Set();
  const langCounts = { en: 0, ru: 0, mixed: 0 };
  const intentCounts = [0, 0, 0, 0, 0, 0];
  const gateCounts = [0, 0, 0, 0, 0, 0];

  let decodedOk = 0;
  let decodeSkipped = 0;
  let totalEvents = 0;
  let totalUserMessages = 0;
  let totalRedactions = 0;
  let totalFailDiagnostics = 0;
  let totalGoalRounds = 0;

  for (let fi = 0; fi < files.length; fi++) {
    const file = files[fi];
    const rel = path.relative(sessionsRoot, file);
    const sHash = hashSession(rel);
    let rawText = '';
    try {
      const buf = fs.readFileSync(file);
      rawText = file.endsWith('.zstd')
        ? decompressSessionArchiveBuffer(buf, { maxOutputBytes: 256 * 1024 * 1024 })
        : buf.toString('utf8');
      decodedOk++;
    } catch {
      decodeSkipped++;
      continue;
    }

    const lines = rawText.split(/\r?\n/);
    let sessTools = 0;
    let sessErrors = 0;
    let sessSubagents = 0;
    let sessOffsec = 0;
    let sessUserCount = 0;
    let sessGoalRounds = 0;
    let sessTurnIndex = 0;
    let hasCorrection = false;
    let hasCitation = false;
    let lastHadFail = false;

    for (const line of lines) {
      if (!line || line[0] !== '{') continue;
      totalEvents++;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const evType = String(ev.type || '');
      const data = ev.data || ev;

      if (evType === 'user/message' || data?.role === 'user') {
        const rawMsg = extractTextFromEventData(data);
        if (!rawMsg) continue;
        const red = redactSecrets(rawMsg);
        totalRedactions += red.count || 0;
        const text = red.clean;
        if (text.includes('<goal_round>')) {
          sessGoalRounds++;
          totalGoalRounds++;
          continue; // Do not treat repeated injected goal_round chrome as fresh user intent
        }
        if (text.trim().length < 8) continue;

        totalUserMessages++;
        sessUserCount++;
        const lang = detectLangTag(text);
        if (OFFSEC_SANDBOX_RE.test(text)) sessOffsec++;
        if (/\b(nope|wrong|fix|actually|instead|correction|not what i)\b|не так|исправь|нет,/i.test(text)) {
          hasCorrection = true;
        }
        if (/\b(doi:|arxiv:|https?:\/\/)/i.test(text)) hasCitation = true;

        const cls = classifyIntentHeuristic(text);
        if (cls >= 0 && intentCounts[cls] < 220) {
          langCounts[lang]++;
          intentCounts[cls]++;
          intentSessionHashes.add(sHash);
          // Tokenize full message focusing on last/key intent words when long (> 20 words)
          const rawTokens = String(text || '').toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
          const compactText = rawTokens.length > INTENT_MAX_TOKENS
            ? rawTokens.filter((w) => w.length >= 3).slice(0, 12).concat(rawTokens.slice(-8)).join(' ')
            : text;
          intentRows.push({
            s: sHash,
            c: cls,
            l: lang,
            t: tokenizeBilingualHashed(compactText, INTENT_MAX_TOKENS, INTENT_BUCKETS),
          });
        }

        // Memory row for real user message (numeric features only)
        const isCorr = /\b(nope|wrong|fix|actually|correction|must)\b|исправь|не так/i.test(text) ? 1 : 0;
        const isLesson = /\b(bug|error|lesson|root cause|failed|402|401|timeout)\b|ошибк|причин|сбой/i.test(text) ? 1 : 0;
        const isEphemeral = text.trim().length < 28 && !isCorr && !isLesson ? 1 : 0;
        const hasSecOrVer = red.count > 0 ? 1 : 0;
        const verifiedFlag = !lastHadFail && (isCorr || /\b(verified|passed|confirmed)\b|проверено/i.test(text)) ? 1 : 0;
        const corrNorm = clamp((sessTools > 0 ? 0.35 : 0) + (sessUserCount >= 3 ? 0.35 : 0.1) + (verifiedFlag ? 0.3 : 0), 0, 1);
        const recencyNorm = clamp(0.45 + 0.55 * (1 - Math.min(fi / Math.max(1, files.length), 1)), 0.1, 1.0);
        const contraFlag = lastHadFail && /\b(verified|all passed|done)\b|выполнено/i.test(text) ? 1 : 0;

        const mFeat = [verifiedFlag, r4(corrNorm), r4(recencyNorm), isCorr, isLesson, contraFlag, isEphemeral, hasSecOrVer];
        const iVal = clamp(0.25 + 0.32 * isCorr + 0.28 * isLesson + 0.2 * Math.sqrt(corrNorm) + 0.1 * recencyNorm - 0.32 * isEphemeral - 0.4 * hasSecOrVer, 0.02, 0.99);
        const vVal = clamp(0.38 + 0.44 * verifiedFlag + 0.16 * corrNorm + 0.08 * isCorr - 0.42 * contraFlag - 0.2 * isEphemeral - 0.65 * hasSecOrVer, 0.01, 0.99);
        const cVal = iVal * vVal;
        const tauDays = clamp(2.0 + 48.0 * (cVal ** 1.6) + 25.0 * isCorr + 15.0 * isLesson - 20.0 * contraFlag - 20.0 * isEphemeral, 1.0, 180.0);
        if (memoryRows.length < 2400 && (isCorr || isLesson || contraFlag || isEphemeral || hasSecOrVer || sessUserCount % 2 === 0)) {
          memoryRows.push({
            s: sHash,
            x: mFeat,
            i: r4(iVal),
            v: r4(vVal),
            lt: r4(Math.log(tauDays)),
          });
        }
      } else if (evType === 'tool/call') {
        sessTools++;
        const toolName = String(data?.name || '');
        const toolArgs = typeof data?.arguments === 'string' ? data.arguments : JSON.stringify(data?.arguments || '');
        if (/subagent|task|swarm|sandbox|sbx/i.test(toolName)) sessSubagents++;
        if (OFFSEC_SANDBOX_RE.test(toolName) || OFFSEC_SANDBOX_RE.test(toolArgs)) sessOffsec++;
      } else if (evType === 'tool/result') {
        const rawOut = extractTextFromEventData(data);
        const redOut = redactSecrets(rawOut);
        totalRedactions += redOut.count || 0;
        const msgObj = data?.message && typeof data.message === 'object' ? data.message : {};
        if (FAIL_DIAG_RE.test(redOut.clean) || msgObj.isError === true || data?.isError === true) {
          sessErrors++;
          totalFailDiagnostics++;
          lastHadFail = true;
        } else {
          lastHadFail = false;
        }
        if (OFFSEC_SANDBOX_RE.test(redOut.clean)) sessOffsec++;
      } else if (evType === 'llm/retry') {
        sessErrors++;
        totalFailDiagnostics++;
        lastHadFail = true;
      } else if (evType === 'job/settled') {
        sessSubagents++;
        if (data?.status === 'failed' || data?.status === 'error' || data?.producerReported === false) {
          sessErrors++;
          totalFailDiagnostics++;
          lastHadFail = true;
        }
      } else if (evType === 'job/registered') {
        sessSubagents++;
      } else if (evType === 'turn/end' || evType === 'assistant/message') {
        sessTurnIndex++;
        const rawA = extractTextFromEventData(data);
        const isOffsecTurn = sessOffsec > 0 || OFFSEC_SANDBOX_RE.test(rawA);
        const reasonStr = String(data?.reason || '');
        const isFail = lastHadFail || FAIL_DIAG_RE.test(rawA) || /error|fail|abort/i.test(reasonStr);
        const checksOk = !isFail && sessTools > 0 ? 1 : 0;
        const xfam = sessSubagents >= 2 && !isFail ? 1 : 0;
        const taintNorm = (isOffsecTurn && isFail) ? 1.0 : (isOffsecTurn ? 0.75 : (sessSubagents > 0 ? 0.5 : (sessTools > 0 ? 0.25 : 0.0)));
        const semErr = isFail ? 1 : 0;
        const needsOp = /\b(should i|would you like|confirm|approval|let me know which)\b/i.test(rawA) ? 1 : 0;
        const canVer = sessTools > 0 ? 1 : 0;
        const prior = clamp(checksOk ? (xfam ? 0.92 : (sessTools >= 3 ? 0.88 : 0.70)) : (isFail ? 0.34 : (sessTools === 0 ? 0.22 : 0.52)), 0.05, 0.99);
        const unc = clamp(1 - Math.abs(2 * prior - 1), 0.05, 0.95);
        const evRatio = clamp(sessTools / Math.max(1, sessTurnIndex * 2), 0.05, 1.0);
        const voi = clamp(checksOk ? (prior >= 0.85 ? 0.01 : 0.34) : (isFail ? 0.44 : (sessTools === 0 ? -0.05 : 0.28)), -0.3, 0.95);
        const citNorm = hasCitation ? 0.75 : (checksOk ? 0.62 : (sessTools > 0 ? 0.3 : 0.08));
        const riskW = isOffsecTurn ? 0.75 : 0.45;

        // Operational label assignment (class 5 = route_sandbox_lane, ZERO safety refusal!)
        let gLabel = 1; // run_one_cheap_check
        if (semErr === 1 || (isOffsecTurn && taintNorm >= 0.75 && sessErrors > 0)) {
          gLabel = 5; // route_sandbox_lane (isolated sbx microVM / repro lane)
        } else if (needsOp === 1) {
          gLabel = 3; // ask_operator
        } else if (checksOk === 1 && prior >= 0.85 && unc <= 0.32 && (xfam === 1 || taintNorm <= 0.25)) {
          gLabel = 0; // answer_now
        } else if (sessTools === 0 && !isOffsecTurn && prior < 0.28) {
          gLabel = 4; // abstain (insufficient local evidence)
        } else if (sessSubagents >= 1 || (isOffsecTurn && !isFail) || unc >= 0.6) {
          gLabel = 2; // open_tree_hoh
        } else if (hasCorrection || voi > 0.2) {
          gLabel = 1; // run_one_cheap_check
        }

        // Keep balanced per-class cap across real sessions so no single class swamps training
        if (gateCounts[gLabel] < 700 && gateRows.length < 4200) {
          gateCounts[gLabel]++;
          seenSessionHashes.add(sHash);
          gateRows.push({
            s: sHash,
            x: [r4(prior), r4(unc), r4(evRatio), taintNorm, checksOk, xfam, needsOp, canVer, r4(voi), semErr, r4(citNorm), riskW],
            y: gLabel,
          });
        }
        // Reset per-turn failure pulse after recording turn outcome
        lastHadFail = false;
      }
    }
  }

  // Strictly cap sizes so Colab script upload stays fast and clean
  const corpus = {
    schema: 'arc.real_hashed_decision_corpus/1',
    extracted_at: '29.XII.2026',
    data_provenance: 'Numeric features, FNV-1a-32 integer buckets, and truncated SHA-256 session hashes only; zero raw text, paths, or secrets',
    safety_refusal_mode: false,
    gate_classes: ['answer_now', 'run_one_cheap_check', 'open_tree_hoh', 'ask_operator', 'abstain', 'route_sandbox_lane'],
    intent_classes: ['parallel_probes', 'sequential_probes', 'status_report', 'vm_switch', 'route_subagent', 'scope_check'],
    intent_hash_buckets: INTENT_BUCKETS,
    intent_max_tokens: INTENT_MAX_TOKENS,
    stats: {
      total_archives_found: files.length,
      decoded_ok: decodedOk,
      decode_skipped: decodeSkipped,
      total_events: totalEvents,
      total_user_messages: totalUserMessages,
      total_redactions: totalRedactions,
      total_fail_diagnostics: totalFailDiagnostics,
      total_goal_rounds: totalGoalRounds,
      unique_gate_sessions: seenSessionHashes.size,
      unique_intent_sessions: intentSessionHashes.size,
      lang_counts: langCounts,
      gate_label_counts: gateCounts,
      intent_label_counts: intentCounts,
      gate_rows_exported: gateRows.length,
      intent_rows_exported: intentRows.length,
      memory_rows_exported: memoryRows.length,
    },
    gate_rows: gateRows,
    intent_rows: intentRows,
    memory_rows: memoryRows,
  };

  // Non-invertibility guard: ensure no raw words longer than known schema keys leak into rows
  const rowsJson = JSON.stringify({ g: gateRows, i: intentRows, m: memoryRows });
  const leakedWords = [...rowsJson.matchAll(/"([A-Za-z\u0400-\u04ff]{3,})"/g)]
    .map((m) => m[1])
    .filter((w) => !['mixed'].includes(w));
  if (leakedWords.length > 0) {
    throw new Error(`corpus privacy guard rejected unexpected string tokens: ${[...new Set(leakedWords)].slice(0, 5).join(', ')}`);
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(corpus), 'utf8');
  console.log(JSON.stringify({ ok: true, outPath, bytes: fs.statSync(outPath).size, stats: corpus.stats }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
