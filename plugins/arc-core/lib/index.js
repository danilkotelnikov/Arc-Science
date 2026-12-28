/**
 * arc-core 0.1.0 (2026-11-08)
 * Shared Arc Kit MCP server and core tools for shelf search, claim recording,
 * deterministic gate checks, scope-gated toolpack loading and memory.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check as proseGateCheck, repair as proseGateRepair, verifyRewrite as proseGateVerify } from './prose-gate.js';
import { evaluateHookify, extractLatestUserPrompt, extractStopText, hookifyPolicyText, loadHookifyRules } from './hookify.js';
import { redactSecrets } from './memory-policy.js';
import {
  analyzeScientificGates,
  appraiseScientificSource,
  buildScienceToolDefinitions,
  clopperPearsonInterval,
  conformalRiskQuantile,
  deliverScientificRecords,
  pairedBootstrapComparison,
} from './science-stack.js';
import { ARC_DIRECT_ROUTING_POLICY, POLICY_TOOL_ROUTES } from './policy-routing.js';
import { getModelFamilyProfile, renderModelFamilyProfileSection, resolveModelFamily } from './model-profiles.js';
import {
  ARC_LAYER0_IDENTITY,
  ARC_LAYER1_OPERATING_POLICY,
  ARC_LAYER2_TOOL_DISPATCH,
  PROTECTED_POLICY_SECTION_IDS,
  applyPolicySearchPrefix,
  buildPolicyToolDefinitions,
  composeArcMainSystemPrompt,
  inspectSessionPolicyState,
} from './session-policy.js';

export const name = 'arc-core';
export const version = '1.0.0';
export const inject = ['tools'];

export const DEFAULT_SHELF = Object.freeze([
  Object.freeze({
    id: 'molecullage-core',
    name: 'Molecullage Figure Engine',
    domain: '2d',
    license: 'MIT',
    status: 'verified',
  }),
  Object.freeze({
    id: 'chimerax-struct',
    name: 'ChimeraX Structure Renderer',
    domain: 'structure',
    license: 'BSD-3-Clause',
    status: 'verified',
  }),
  Object.freeze({
    id: 'blender-scene',
    name: 'Blender Studio Scene Pipeline',
    domain: '3d',
    license: 'GPL-3.0-or-later',
    status: 'verified',
  }),
  Object.freeze({
    id: 'openscad-cad',
    name: 'Parametric CAD Assembly Shelf',
    domain: 'cad',
    license: 'GPL-2.0-only',
    status: 'verified',
  }),
  Object.freeze({
    id: 'alphafold-metrics',
    name: 'AlphaFold Confidence and Domain Shelf',
    domain: 'science',
    license: 'CC-BY-4.0',
    status: 'verified',
  }),
  Object.freeze({
    id: 'cammut-hindsight',
    name: 'Cammut Shared Memory Client',
    domain: 'memory',
    license: 'MIT',
    status: 'verified',
  }),
  Object.freeze({
    id: 'arc-bench-runner',
    name: 'Arc Startup and Calibration Bench',
    domain: 'app',
    license: 'MIT',
    status: 'verified',
  }),
  Object.freeze({
    id: 'asar-inspect',
    name: 'Scoped Archive Inspector',
    domain: 'inspect',
    license: 'MIT',
    status: 'verified',
  }),
  Object.freeze({
    id: 'docker-sandboxes-swarm',
    name: 'Docker Sandboxes Multi-Quota Swarm Orchestrator',
    domain: 'sandboxes',
    license: 'MIT',
    status: 'verified',
  }),
]);

export const TOOLPACKS = Object.freeze({
  inspect: Object.freeze({
    id: 'inspect',
    name: 'Scoped Archive and Binary Inspector',
    domain: 'inspect',
    requiresScope: true,
    tools: Object.freeze(['inspect.asar', 'inspect.headers', 'inspect.strings']),
  }),
  molecullage: Object.freeze({
    id: 'molecullage',
    name: 'Molecullage Figure and Structure Pack',
    domain: '2d',
    requiresScope: false,
    tools: Object.freeze(['build_figure', 'qa_figure', 'render_structure', 'palette_check']),
  }),
  bench: Object.freeze({
    id: 'bench',
    name: 'Startup and Calibration Benchmark Pack',
    domain: 'app',
    requiresScope: false,
    tools: Object.freeze(['bench.start', 'bench.brier', 'bench.report']),
  }),
  deploy: Object.freeze({
    id: 'deploy',
    name: 'Memory Server SSH Deploy Pack',
    domain: 'memory',
    requiresScope: false,
    tools: Object.freeze(['deploy.preflight', 'deploy.service', 'deploy.verify']),
  }),
  science: Object.freeze({
    id: 'science',
    name: 'Primary Literature Delivery, Source Appraisal, and Statistical Gates Pack',
    domain: 'science',
    requiresScope: false,
    tools: Object.freeze(['science_deliver', 'science_appraise_source', 'science_analyze_gates']),
  }),
  skydive: Object.freeze({
    id: 'skydive',
    name: 'Archer Skydive Computer Use and Arc Donut CDP Browser Pack',
    domain: 'desktop',
    requiresScope: false,
    tools: Object.freeze([
      'archer_status',
      'archer_stop',
      'archer_windows',
      'archer_observe',
      'archer_act',
      'archer_run',
      'skydive_windows',
      'skydive_observe',
      'skydive_act',
      'donut_profiles',
      'donut_observe',
      'donut_act',
      'donut_run',
      'donut_close',
      'donut_storage_state',
    ]),
  }),
  redteam: Object.freeze({
    id: 'redteam',
    name: 'OFFSITE.DARK 22-Tool Reference, Dark Web Informer IOC Feed, and Trust-Boundary Pack',
    domain: 'security',
    requiresScope: false,
    tools: Object.freeze([
      'redroom_status',
      'redroom_classify_shield',
      'redteam_catalog',
      'redteam_ioc_feed',
      'redteam_trust_boundary_gate',
      'redteam_blue_triage',
      'redteam_evidence_verify',
    ]),
  }),
  sandboxes: Object.freeze({
    id: 'sandboxes',
    name: 'Docker Sandboxes Multi-Quota MicroVM Swarms via Cammut MCP',
    domain: 'sandboxes',
    requiresScope: false,
    tools: Object.freeze([
      'sandboxes/sandboxes_accounts',
      'sandboxes/sandboxes_stacks',
      'sandboxes/sandboxes_swarm_launch',
      'sandboxes/sandboxes_swarm_status',
      'sandboxes/sandboxes_exec',
    ]),
  }),
});

const PLACEHOLDER_IDS = new Set([
  '', 'none', 'null', 'undefined', 'todo', 'tbd', 'n/a', 'na', 'unverified', 'placeholder',
]);

const NON_PUBLISHED_LEVELS = new Set(['measured', 'simulated', 'architecture', 'target']);

function isValidSourceValue(val, kind) {
  if (typeof val !== 'string') return false;
  const s = val.trim();
  if (!s || PLACEHOLDER_IDS.has(s.toLowerCase())) return false;
  if (kind === 'doi') return /^(doi:?\s*)?10\.\d{4,9}\/\S+$/i.test(s);
  if (kind === 'pmid') return /^(pmid:?\s*)?\d{4,10}$/i.test(s);
  if (kind === 'arxiv') return /^(arxiv:?\s*)?(\d{4}\.\d{4,5}|[a-z-]+\/\d{7})(v\d+)?$/i.test(s);
  if (kind === 'url') return /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(s);
  return false;
}

function extractSourceIdentifier(input = {}) {
  const { doi, pmid, arxiv, url, evidence } = input;
  for (const [kind, val] of [['doi', doi], ['pmid', pmid], ['arxiv', arxiv], ['url', url]]) {
    if (val !== undefined && val !== null && val !== '') {
      if (!isValidSourceValue(String(val), kind)) return { valid: false, invalidField: kind };
      return { valid: true, kind, value: String(val).trim() };
    }
  }
  if (evidence && typeof evidence === 'object' && !Array.isArray(evidence)) {
    for (const kind of ['doi', 'pmid', 'arxiv', 'url']) {
      if (evidence[kind]) {
        if (!isValidSourceValue(String(evidence[kind]), kind)) return { valid: false, invalidField: kind };
        return { valid: true, kind, value: String(evidence[kind]).trim() };
      }
    }
  }
  if (typeof evidence === 'string' && evidence.trim()) {
    const s = evidence.trim();
    const doiMatch = s.match(/\b10\.\d{4,9}\/[^\s,;]+/i);
    if (doiMatch) return { valid: true, kind: 'doi', value: doiMatch[0] };
    const pmidMatch = s.match(/\bPMID:?\s*\d{4,10}\b/i);
    if (pmidMatch) return { valid: true, kind: 'pmid', value: pmidMatch[0] };
    const arxivMatch = s.match(/\barXiv:?\s*\d{4}\.\d{4,5}(v\d+)?\b/i);
    if (arxivMatch) return { valid: true, kind: 'arxiv', value: arxivMatch[0] };
    const urlMatch = s.match(/\bhttps?:\/\/[^\s,;]+/i);
    if (urlMatch) return { valid: true, kind: 'url', value: urlMatch[0] };
  }
  return { valid: false, invalidField: null };
}

export function normalizeCandidateHash(candidateHash) {
  if (typeof candidateHash !== 'string') return '';
  return candidateHash.trim().replace(/^sha256:/i, '').trim();
}

function isTargetWithinRoots(target, allowedRoots) {
  if (typeof target !== 'string' || !target.trim()) return false;
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) return false;
  const resolvedTarget = path.resolve(target);
  const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  for (const root of allowedRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const resolvedRoot = path.resolve(root);
    const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
    const rel = path.relative(normRoot, normTarget);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function validateMemoryTags(tags) {
  if (!Array.isArray(tags)) {
    return { ok: false, error: 'Memory tags must be an array of strings' };
  }
  const strTags = tags.filter((t) => typeof t === 'string').map((t) => t.trim());
  const hasProject = strTags.some((t) => /^project:[a-zA-Z0-9._-]+$/.test(t));
  const hasDate = strTags.some((t) => /^date:\d{4}-\d{2}-\d{2}$/.test(t));
  const hasSource = strTags.some((t) => /^source:[a-zA-Z0-9._-]+$/.test(t));
  if (!hasProject || !hasDate || !hasSource) {
    const missing = [];
    if (!hasProject) missing.push('project:<name>');
    if (!hasDate) missing.push('date:YYYY-MM-DD');
    if (!hasSource) missing.push('source:<agent>');
    return {
      ok: false,
      error: `Missing mandatory memory tags: ${missing.join(', ')}`,
    };
  }
  return { ok: true, tags: strTags };
}

function loadShelfIndex(opts = {}) {
  if (Array.isArray(opts.shelf)) {
    return opts.shelf.map((item) => ({
      id: String(item.id || ''),
      name: String(item.name || ''),
      domain: String(item.domain || 'general'),
      license: String(item.license || 'MIT'),
      status: String(item.status || 'verified'),
    }));
  }
  if (typeof opts.shelfPath === 'string' && opts.shelfPath.trim() && fs.existsSync(opts.shelfPath)) {
    const raw = JSON.parse(fs.readFileSync(opts.shelfPath, 'utf8'));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw.items) ? raw.items : [];
    return list.map((item) => ({
      id: String(item.id || ''),
      name: String(item.name || ''),
      domain: String(item.domain || 'general'),
      license: String(item.license || 'MIT'),
      status: String(item.status || 'verified'),
    }));
  }
  return DEFAULT_SHELF.map((item) => ({ ...item }));
}

export function createArcCoreServer(opts = {}) {
  const shelfIndex = loadShelfIndex(opts);
  const claims = [];
  const memoryStore = [];
  const storePath = typeof opts.storePath === 'string' && opts.storePath.trim() ? path.resolve(opts.storePath) : null;

  if (storePath && fs.existsSync(storePath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      if (Array.isArray(existing)) memoryStore.push(...existing);
    } catch {
      // start with empty memory store if unreadable
    }
  }

  function persistMemory() {
    if (!storePath) return;
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, JSON.stringify(memoryStore, null, 2) + '\n', 'utf8');
  }

  function shelfSearch({ query = '', domain = '', limit = 20 } = {}) {
    const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    const dom = typeof domain === 'string' ? domain.trim().toLowerCase() : '';
    const max = Number.isInteger(limit) && limit > 0 ? limit : 20;

    const scored = [];
    for (const item of shelfIndex) {
      if (dom && item.domain.toLowerCase() !== dom) continue;
      const hay = `${item.id} ${item.name} ${item.domain} ${item.license} ${item.status}`.toLowerCase();
      if (terms.length > 0 && !terms.every((t) => hay.includes(t))) continue;
      let score = 0;
      for (const t of terms) {
        if (item.id.toLowerCase() === t || item.name.toLowerCase() === t) score += 3;
        else if (item.id.toLowerCase().includes(t) || item.name.toLowerCase().includes(t)) score += 2;
        else score += 1;
      }
      scored.push({
        score,
        card: {
          id: item.id,
          name: item.name,
          domain: item.domain,
          license: item.license,
          status: item.status,
        },
      });
    }

    scored.sort((a, b) => b.score - a.score || a.card.id.localeCompare(b.card.id));
    const cards = scored.slice(0, max).map((s) => s.card);
    Object.defineProperties(cards, {
      ok: { value: true, enumerable: false },
      items: { value: cards, enumerable: false },
      count: { value: cards.length, enumerable: false },
    });
    return cards;
  }

  function claimRecord(input = {}) {
    const {
      id,
      text,
      evidence = null,
      level = 'published',
      doi,
      pmid,
      arxiv,
      url,
      dependsOn = [],
    } = input || {};

    if (typeof text !== 'string' || !text.trim()) {
      return { ok: false, rule: 'R006', error: 'Claim text is required' };
    }

    const normLevel = typeof level === 'string' && level.trim() ? level.trim().toLowerCase() : 'published';
    const sourceInfo = extractSourceIdentifier(input);

    if (sourceInfo.invalidField) {
      return {
        ok: false,
        rule: 'R006',
        error: `Invalid source identifier in ${sourceInfo.invalidField}`,
      };
    }

    const requiresCitation =
      normLevel === 'published' ||
      normLevel === 'literature' ||
      normLevel === 'scientific' ||
      !NON_PUBLISHED_LEVELS.has(normLevel) ||
      (!sourceInfo.valid && (typeof evidence !== 'string' || !evidence.trim()));

    if (requiresCitation && !sourceInfo.valid) {
      return {
        ok: false,
        rule: 'R006',
        error: 'Published or scientific claim requires a real source identifier (doi, pmid, arxiv or url)',
      };
    }

    const record = {
      id: typeof id === 'string' && id.trim() ? id.trim() : `claim-${claims.length + 1}`,
      text: text.trim(),
      level: normLevel,
      evidence,
      doi: sourceInfo.kind === 'doi' ? sourceInfo.value : (doi || null),
      pmid: sourceInfo.kind === 'pmid' ? sourceInfo.value : (pmid || null),
      arxiv: sourceInfo.kind === 'arxiv' ? sourceInfo.value : (arxiv || null),
      url: sourceInfo.kind === 'url' ? sourceInfo.value : (url || null),
      dependsOn: Array.isArray(dependsOn) ? [...dependsOn] : [],
    };
    claims.push(record);
    return { ok: true, id: record.id, claim: record, count: claims.length };
  }

  // The text of a candidate is measured here. A count that the caller reports can add a failure; it cannot remove one.
  function proseCheck({ text, zone = 'public', facts = '', rewrite } = {}) {
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'Text is required' };
    // A caller cannot exempt a whole text by naming the limits zone (R006; review of PR 35): a limits section is found by
    // its heading or label inside the text, and any other zone reads as public.
    const z = ['public', 'report'].includes(zone) ? zone : 'public';
    const f = typeof facts === 'string' ? facts : '';
    const r = proseGateCheck(text, { zone: z, facts: f });
    const out = { ok: r.ok, zone: z, points: r.points, words: r.words, per100: r.per100, findings: r.findings };
    if (!r.ok) { const fix = proseGateRepair(text); out.repair = { text: fix.text, changed: fix.changed, unresolved: fix.unresolved, removed: fix.removed, cut: fix.cut }; }
    if (typeof rewrite === 'string') out.rewrite = proseGateVerify(text, rewrite, { zone: z, facts: f });
    return out;
  }

  function gateCheck({ candidateHash, checks = [], proseErrors = 0, texts = [] } = {}) {
    const normalizedHash = normalizeCandidateHash(candidateHash);
    const failedChecks = [];
    const prose = { points: 0, findings: [] };
    if (texts != null && !Array.isArray(texts)) failedChecks.push('texts');
    if (Array.isArray(texts)) {
      texts.forEach((entry, idx) => {
        const id = (entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.trim()) || `text-${idx + 1}`;
        // The gate reads every text as public. The caller cannot pick a zone (R006; F092). A limits heading or label written
        // inside the text is trusted: the gate reads it as the zone it names.
        const r = proseCheck(entry && typeof entry === 'object' ? { text: entry.text, facts: entry.facts, zone: 'public' } : {});
        if (r.error) { failedChecks.push(`prose:${id}`); return; }
        prose.points += r.points;
        for (const f of r.findings) prose.findings.push({ id, ...f });
        if (!r.ok) failedChecks.push(`prose:${id}`);
      });
    }

    if (!normalizedHash) {
      failedChecks.push('candidateHash');
    }

    if (!Array.isArray(checks) || checks.length === 0) {
      failedChecks.push('checks');
    } else {
      checks.forEach((chk, idx) => {
        const label =
          (chk && typeof chk === 'object' && (chk.id || chk.name)) || `check-${idx + 1}`;
        let passed = false;
        if (typeof chk === 'boolean') {
          passed = chk === true;
        } else if (chk && typeof chk === 'object') {
          const explicitPass =
            chk.ok === true || chk.passed === true || chk.exit === 0 || chk.status === 'pass';
          const explicitFail =
            chk.ok === false || chk.passed === false || (typeof chk.exit === 'number' && chk.exit !== 0) || chk.status === 'fail';
          passed = explicitPass && !explicitFail;
        }
        if (!passed) failedChecks.push(String(label));
      });
    }

    if (typeof proseErrors === 'number' && proseErrors > 0) {
      failedChecks.push('proseErrors');
    } else if (Array.isArray(proseErrors) && proseErrors.length > 0) {
      failedChecks.push('proseErrors');
    }

    const ok = failedChecks.length === 0;
    return {
      ok,
      verdict: ok ? 'accepted' : 'unmet',
      candidateHash: normalizedHash,
      failedChecks,
      ...(Array.isArray(texts) && texts.length ? { prose } : {}),
    };
  }

  function toolpackLoad({ pack, target, scope } = {}) {
    const key = typeof pack === 'string' ? pack.trim().toLowerCase() : '';
    const def = TOOLPACKS[key];
    if (!def) {
      return { ok: false, error: `Unknown toolpack: ${String(pack || '')}` };
    }

    if (def.id === 'inspect') {
      const authorized = Boolean(scope && scope.authorized === true);
      const inRoots = isTargetWithinRoots(target, scope && scope.allowedRoots);
      if (!authorized || !inRoots) {
        return {
          ok: false,
          rule: 'R009',
          error: 'Target is outside authorized scope',
        };
      }
    }

    return {
      ok: true,
      pack: def.id,
      name: def.name,
      domain: def.domain,
      tools: [...def.tools],
      target: typeof target === 'string' && target.trim() ? path.resolve(target) : null,
    };
  }

  function memoryRetain({ text, context = '', tags = [] } = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      return { ok: false, error: 'Memory text is required' };
    }
    const tagCheck = validateMemoryTags(tags);
    if (!tagCheck.ok) {
      return { ok: false, error: tagCheck.error };
    }
    const cleanText = redactSecrets(text).clean;
    const cleanContext = typeof context === 'string' ? redactSecrets(context).clean.trim() : '';
    // The prose gate at retain time. A note tagged voice:public speaks for the author and is refused on an error, with
    // the place, the sentence and an allowed sentence. Any other note reports to the owner and is kept with a tag.
    const isPublic = tagCheck.tags.includes('voice:public');
    const prose = proseCheck({ text: cleanText, zone: isPublic ? 'public' : 'report' });
    if (isPublic && !prose.ok) return { ok: false, error: 'The prose gate refused this public note', prose };
    const noted = prose.findings.some((f) => f.rule === 'SELF_UNDERCUT') ? ['prose:undercut'] : [];

    const entry = {
      id: `mem-${memoryStore.length + 1}`,
      text: cleanText.trim(),
      context: cleanContext,
      tags: [...tagCheck.tags, ...noted.filter((t) => !tagCheck.tags.includes(t))],
      createdAt: new Date().toISOString(),
    };
    memoryStore.push(entry);
    persistMemory();
    return { ok: true, id: entry.id, entry, prose: { points: prose.points, findings: prose.findings } };
  }

  function memoryRecall({ query = '', tags = [], budget = 'mid' } = {}) {
    const reqTags = Array.isArray(tags) ? tags.filter((t) => typeof t === 'string').map((t) => t.trim()) : [];
    if (reqTags.length > 0 && !reqTags.some((t) => /^project:[a-zA-Z0-9._-]+$/.test(t))) {
      return { ok: false, error: 'Recall tags must include project:<name>' };
    }
    const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    const limits = { low: 3, mid: 10, high: 25 };
    const max = limits[budget] || limits.mid;

    const matched = [];
    for (const entry of memoryStore) {
      if (reqTags.length > 0 && !reqTags.every((t) => entry.tags.includes(t))) continue;
      const hay = `${entry.text} ${entry.context} ${entry.tags.join(' ')}`.toLowerCase();
      if (terms.length > 0 && !terms.every((t) => hay.includes(t))) continue;
      matched.push(entry);
    }

    const items = matched.slice(-max).reverse();
    return {
      ok: true,
      budget: budget in limits ? budget : 'mid',
      count: items.length,
      items,
    };
  }

  const tools = {
    'shelf.search': shelfSearch,
    'claim.record': claimRecord,
    'gate.check': gateCheck,
    'toolpack.load': toolpackLoad,
    'memory.retain': memoryRetain,
    'memory.recall': memoryRecall,
    'prose.check': proseCheck,
  };

  return {
    name,
    version,
    shelf: { search: shelfSearch },
    claim: { record: claimRecord, list: () => [...claims] },
    gate: { check: gateCheck },
    prose: { check: proseCheck },
    toolpack: { load: toolpackLoad },
    memory: { retain: memoryRetain, recall: memoryRecall, list: () => [...memoryStore] },
    science: {
      deliver: (args) => deliverScientificRecords(args, { fetchImpl: opts.scienceFetch || opts.fetch }),
      appraise: appraiseScientificSource,
      analyzeGates: analyzeScientificGates,
    },
    policy: {
      compose: (args = {}) => composeArcMainSystemPrompt({ arcHome: opts.arcHome, ...args }),
      inspect: (args = {}) => inspectSessionPolicyState({ arcHome: opts.arcHome, ...args }),
      applySearchPrefix: (query) => applyPolicySearchPrefix(query, { arcHome: opts.arcHome }),
    },
    tools,
    callTool(toolName, args = {}) {
      const fn = tools[toolName];
      if (typeof fn !== 'function') {
        throw new Error(`Unknown arc-core tool: ${String(toolName)}`);
      }
      return fn(args);
    },
    listTools() {
      return Object.keys(tools);
    },
  };
}

const defaultServer = createArcCoreServer();

export const shelf = defaultServer.shelf;
export const claim = defaultServer.claim;
export const gate = defaultServer.gate;
export const toolpack = defaultServer.toolpack;
export const memory = defaultServer.memory;

export const shelfSearch = defaultServer.shelf.search;
export const claimRecord = defaultServer.claim.record;
export const gateCheck = defaultServer.gate.check;
export const toolpackLoad = defaultServer.toolpack.load;
export const memoryRetain = defaultServer.memory.retain;
export const memoryRecall = defaultServer.memory.recall;

import { cammutCall, createResearchSessionStore, registerConsoleRoutes } from './console.js';
import { createUpdater } from './updater.js';
import { createComponentHost, serveCammutRoute } from './components.js';
import { createMemoryPolicyStore, createEmbeddedMemoryServer } from './memory-policy.js';
import { activeWorkflowPrompt, defaultWorkflowStateFile, registerWorkflowCommands } from './workflow.js';

function jsonRender(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value === undefined ? null : value, null, 2) }];
}

const normalizeJson = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
const s = (description, extra = {}) => (description ? { type: 'string', description, ...extra } : { type: 'string', ...extra });
const int = (description) => (description ? { type: 'integer', description } : { type: 'integer' });
const bool = () => ({ type: 'boolean' });
const arr = (items, description) => (description ? { type: 'array', items, description } : { type: 'array', items });
const obj = (properties, required, additionalProperties = false) => ({
  type: 'object',
  properties,
  ...(required && required.length ? { required } : {}),
  additionalProperties,
});
const memEntry = () => obj({ id: s(), text: s(), context: s(), tags: arr(s()), createdAt: s() }, ['id', 'text', 'tags', 'createdAt']);
const proseFinding = () => obj({ id: s(), line: int(), rule: s(), form: s(), severity: s(), sentence: s(), span: s(), allowed: s() }, ['line', 'rule', 'severity', 'sentence', 'span', 'allowed']);
const proseRepair = () => obj({ text: s(), changed: int(), unresolved: int(), removed: arr(obj({ line: int(), sentence: s() }, ['line', 'sentence'])), cut: arr(obj({ line: int(), sentence: s(), now: s() }, ['line', 'sentence', 'now'])) }, ['text', 'changed', 'unresolved', 'removed', 'cut']);

const HOST_TOOL_SPECS = {
  'shelf.search': {
    safeName: 'shelf_search',
    description: 'Search verified tool shelf entries.',
    parameters: obj({ query: s('Query terms.'), domain: s('Domain filter.'), limit: int('Max results.') }),
    outputSchema: obj({ ok: bool(), count: int(), items: arr(obj({ id: s(), name: s(), domain: s(), license: s(), status: s() }, ['id', 'name', 'domain', 'license', 'status'])) }, ['ok', 'count', 'items']),
    adaptExecute: (fn) => (args) => {
      const cards = fn(args);
      if (!Array.isArray(cards)) return { ok: false, count: 0, items: [] };
      return { ok: true, count: cards.length, items: cards.map((c) => ({ id: String(c.id), name: String(c.name), domain: String(c.domain), license: String(c.license), status: String(c.status) })) };
    },
  },
  'claim.record': {
    safeName: 'claim_record',
    description: 'Record a claim with R006 source verification.',
    parameters: obj({ id: s('Claim id.'), text: s('Claim text.'), evidence: s('Evidence summary.'), level: s('Evidence level.'), doi: s('DOI.'), pmid: s('PMID.'), arxiv: s('arXiv ID.'), url: s('Source URL.'), dependsOn: arr(s(), 'Parent claim IDs.') }, ['text']),
    outputSchema: obj({ ok: bool(), rule: s(), error: s(), id: s(), count: int(), claim: { type: 'object', additionalProperties: true } }, ['ok']),
  },
  'gate.check': {
    safeName: 'gate_check',
    description: 'Verify candidate digest and checks, and measure the texts of the candidate with the prose gate.',
    parameters: obj({ candidateHash: s('Candidate sha256.'), checks: arr(obj({ passed: bool(), name: s() }, ['passed'], true), 'Check items.'), proseErrors: int('Prose error count from the caller. It can add a failure and cannot remove one.'), texts: arr(obj({ id: s('Text id.'), text: s('Text of the candidate.'), zone: s('Ignored: the gate reads every text as public. A limits heading or label inside the text still opens its section.', { enum: ['public', 'report', 'limits'] }), facts: s('Sentences that say what is not done.') }, ['text']), 'Texts that the gate measures itself.') }, ['candidateHash', 'checks']),
    outputSchema: obj({ ok: bool(), verdict: s('', { enum: ['accepted', 'unmet'] }), candidateHash: s(), failedChecks: arr(s()), prose: obj({ points: int(), findings: arr(proseFinding()) }, ['points', 'findings']) }, ['ok', 'verdict', 'candidateHash', 'failedChecks']),
  },
  'toolpack.load': {
    safeName: 'toolpack_load',
    alwaysAdapt: true,
    description: 'Load an authorized Arc Harness toolpack.',
    parameters: obj({ pack: s('Toolpack id.'), target: s('Target path.') }, ['pack']),
    outputSchema: obj({ ok: bool(), rule: s(), error: s(), pack: s(), name: s(), domain: s(), tools: arr(s()), target: s() }, ['ok']),
    adaptExecute: (fn, { hostScope }) => (args) => {
      if (!hostScope || hostScope.authorized !== true) {
        return { ok: false, rule: 'R009', error: 'Toolpack loading requires an authorized host scope' };
      }
      const cleanArgs = args && typeof args === 'object' ? { ...args } : {};
      delete cleanArgs.scope;
      const out = normalizeJson(fn({ ...cleanArgs, scope: hostScope }));
      if (out && out.target === null) delete out.target;
      return out;
    },
  },
  'memory.retain': {
    safeName: 'memory_retain',
    description: 'Retain a factual note with project, date, and source tags.',
    parameters: obj({ text: s('Memory note.'), context: s('Context line.'), tags: arr(s(), 'Mandatory tags.') }, ['text', 'tags']),
    outputSchema: obj({ ok: bool(), error: s(), id: s(), entry: memEntry(), prose: obj({ ok: bool(), error: s(), zone: s(), points: int(), words: int(), per100: { type: 'number' }, findings: arr(proseFinding()), repair: proseRepair() }, ['points', 'findings']) }, ['ok']),
    adaptExecute: (fn, { cammutMemory }) => (cammutMemory ? (args) => cammutMemory.retain(fn, args) : (args) => normalizeJson(fn(args))),
  },
  'memory.recall': {
    safeName: 'memory_recall',
    description: 'Recall stored facts by query and tags.',
    parameters: obj({ query: s('Search query.'), tags: arr(s(), 'Filter tags.'), budget: s('Budget tier.', { enum: ['low', 'mid', 'high'] }) }),
    outputSchema: obj({ ok: bool(), error: s(), budget: s('', { enum: ['low', 'mid', 'high'] }), count: int(), items: arr(memEntry()) }, ['ok']),
    adaptExecute: (fn, { cammutMemory }) => (cammutMemory ? (args) => cammutMemory.recall(fn, args) : (args) => normalizeJson(fn(args))),
  },
  'prose.check': {
    safeName: 'prose_check',
    description: 'Check a text for a sentence that announces what the author has not done, and for a claim that the facts deny. Returns the place, the sentence and an allowed sentence.',
    parameters: obj({ text: s('Text to check.'), zone: s('public: speaks for the author. report: a status report. A limits section is found by its heading or label in the text.', { enum: ['public', 'report'] }), facts: s('Sentences that say what is not done.'), rewrite: s('A rewrite of the text to verify against it.') }, ['text']),
    outputSchema: obj({ ok: bool(), error: s(), zone: s(), points: int(), words: int(), per100: { type: 'number' }, findings: arr(proseFinding()), repair: proseRepair(), rewrite: obj({ ok: bool(), reasons: arr(s()), before: int(), after: int() }, ['ok', 'reasons']) }, ['ok']),
  },
};

function createCammutMemoryBridge(server, opts = {}) {
  if (opts.cammut === false) return null;
  const hasCammutOpt = Boolean(opts.cammut && typeof opts.cammut === 'object') || Boolean(opts.console && typeof opts.console === 'object');
  if (!hasCammutOpt && !opts.enableCammutBridge) return null;
  const cc = { ...(opts.console || {}), ...(opts.cammut && typeof opts.cammut === 'object' ? opts.cammut : {}) };
  const explicitGateway = typeof cc.gatewayHost === 'string' && cc.gatewayHost.trim();
  const explicitFetch = typeof cc.fetch === 'function';
  if (process.env.NODE_TEST_CONTEXT && !explicitGateway && !explicitFetch) return null;
  const gatewayHost = explicitGateway ? cc.gatewayHost.trim() : '127.0.0.1:7424';
  const fetchImpl = explicitFetch ? cc.fetch : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchImpl) return null;
  const timeoutMs = Number.isInteger(cc.timeoutMs) && cc.timeoutMs > 0 ? cc.timeoutMs : 8000;
  const limits = { low: 3, mid: 10, high: 25 };

  return {
    async retain(rawRetain, args = {}) {
      const local = normalizeJson(rawRetain(args));
      if (!local || !local.ok) return local;
      const r = await cammutCall(
        gatewayHost,
        'hindsight/retain',
        { content: local.entry.text, context: local.entry.context || 'arc-core memory_retain', tags: local.entry.tags },
        { fetchImpl, timeoutMs },
      );
      if (!r.ok || r.toolError) {
        return { ok: false, error: String(r.error || 'Cammut retain failed'), prose: local.prose };
      }
      return local;
    },
    async recall(rawRecall, args = {}) {
      const budget = args && typeof args.budget === 'string' && args.budget in limits ? args.budget : 'mid';
      const max = limits[budget];
      const reqTags = Array.isArray(args?.tags) ? args.tags.filter((t) => typeof t === 'string').map((t) => t.trim()).filter(Boolean) : [];
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      const payload = { query, budget, ...(reqTags.length > 0 ? { tags: reqTags } : {}) };
      const r = await cammutCall(gatewayHost, 'hindsight/recall', payload, { fetchImpl, timeoutMs });
      if (r.ok && !r.toolError) {
        let parsed = null;
        try { parsed = JSON.parse(r.text); } catch { parsed = null; }
        const rawItems = Array.isArray(parsed?.results)
          ? parsed.results
          : Array.isArray(parsed?.facts)
            ? parsed.facts
            : Array.isArray(parsed)
              ? parsed
              : null;
        if (rawItems) {
          const items = rawItems.slice(0, max).map((item, idx) => ({
            id: String(item?.id || `cammut-${idx + 1}`),
            text: redactSecrets(String(item?.text || item?.content || item?.summary || '')).clean,
            context: redactSecrets(String(item?.context || item?.type || item?.fact_type || 'cammut')).clean,
            tags: Array.isArray(item?.tags) ? item.tags.map(String) : [],
            createdAt: String(item?.createdAt || item?.mentioned_at || item?.date || ''),
          }));
          return { ok: true, budget, count: items.length, items };
        }
      }
      if (server.memory.list().length > 0) {
        const local = normalizeJson(rawRecall(args));
        if (local && local.ok && Array.isArray(local.items) && local.items.length > 0) return local;
      }
      return { ok: false, error: String(r.error || 'Cammut recall failed'), budget, count: 0, items: [] };
    },
  };
}

export function buildHostToolDefinitions(server, providerSafeNames = false, opts = {}) {
  const hostScope = opts.toolpackScope && typeof opts.toolpackScope === 'object' ? opts.toolpackScope : { authorized: false, allowedRoots: [] };
  const cammutMemory = createCammutMemoryBridge(server, opts);
  return Object.entries(server.tools).map(([toolName, rawExecute]) => {
    const spec = HOST_TOOL_SPECS[toolName];
    if (!spec) {
      return { name: providerSafeNames ? toolName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) : toolName, description: toolName, parameters: obj({}, undefined, true), output: { schema: {}, render: jsonRender }, execute: rawExecute };
    }
    const exec = spec.adaptExecute ? spec.adaptExecute(rawExecute, { hostScope, cammutMemory }) : (args) => normalizeJson(rawExecute(args));
    return {
      name: providerSafeNames ? spec.safeName : toolName,
      description: spec.description,
      parameters: spec.parameters,
      output: { schema: providerSafeNames ? spec.outputSchema : {}, render: jsonRender },
      execute: (providerSafeNames || spec.alwaysAdapt) ? exec : rawExecute,
    };
  });
}

function registerHostTool(toolsSvc, definition) {
  try {
    toolsSvc.register(definition);
  } catch (err) {
    const message = String(err && err.message || err);
    if (!/already registered/i.test(message)) throw err;
  }
}

export function apply(ctx, opts = {}) {
  const server = createArcCoreServer(opts);
  const consoleStore = createResearchSessionStore(opts.console || {});
  server.console = consoleStore;
  // updates of plugins and native programs (updater.js); opts.updater === false turns the feature off
  const updater = opts.updater === false ? null : (opts.updater && typeof opts.updater.getState === 'function' ? opts.updater : createUpdater(opts.updater || {}));
  server.updater = updater;
  // the timer never runs under the test runner or with ARC_UPDATE_DISABLE=1, so a test cannot reach GitHub or the real ~/.arc
  if (updater && typeof updater.start === 'function' && !process.env.NODE_TEST_CONTEXT && process.env.ARC_UPDATE_DISABLE !== '1') updater.start();
  // The Cammut console is a part that loads on first use and can be swapped while the app runs (components.js).
  // Under the test runner it never reads the real data home: notes stay in memory and only a fake fetch reaches the gateway.
  const components = createComponentHost();
  const cc = { ...(opts.console || {}), ...(opts.cammut || {}) };
  const arcHome = cc.arcHome || process.env.ARC_HOME || path.join(os.homedir(), '.arc');
  const persist = cc.live !== false && !process.env.NODE_TEST_CONTEXT;
  let embedded = null;
  components.register('cammut-console', {
    load: async (gen) => {
      const mod = await import(`./cammut-console.js?g=${gen}`);
      embedded = embedded || createEmbeddedMemoryServer(createMemoryPolicyStore(persist ? { persistFile: path.join(arcHome, 'memory', 'notes.json') } : {}));
      return mod.createCammutConsole({ fetch: cc.fetch, gatewayHost: cc.gatewayHost, arcHome, embedded });
    },
  });
  server.components = components;
  // Console routes must mount even when a later tool registration fails, or Settings pages cannot read state.
  if (ctx && typeof ctx.inject === 'function') {
    registerConsoleRoutes(ctx, consoleStore, { updater, cammut: (req) => serveCammutRoute(req, components) });
  }
  const readOptionalCtxProp = (target, key) => {
    if (!target || typeof target !== 'object') return undefined;
    try {
      const getFn = target.get;
      if (typeof getFn === 'function') {
        const viaGet = getFn.call(target, key, true);
        if (viaGet !== undefined) return viaGet;
      }
    } catch { /* fall through */ }
    try {
      return target[key];
    } catch {
      return undefined;
    }
  };
  const toolsSvc = readOptionalCtxProp(ctx, 'tools');
  if (toolsSvc && typeof toolsSvc.register === 'function') {
    const providerSafeNames = opts.providerSafeNames !== undefined
      ? Boolean(opts.providerSafeNames)
      : (typeof toolsSvc.schemas === 'function' || typeof toolsSvc.restrict === 'function' || (toolsSvc.layers !== null && typeof toolsSvc.layers === 'object'));
    for (const definition of buildHostToolDefinitions(server, providerSafeNames, { ...opts, enableCammutBridge: opts.cammut !== false })) {
      registerHostTool(toolsSvc, definition);
    }
    if (opts.includeScienceTools !== false) {
      for (const sciDef of buildScienceToolDefinitions(opts)) {
        registerHostTool(toolsSvc, sciDef);
      }
    }
    if (opts.includePolicyTools !== false) {
      for (const polDef of buildPolicyToolDefinitions(opts)) {
        registerHostTool(toolsSvc, polDef);
      }
    }
  }
  server.hookifyWarnings = [];
  const recordWarnings = (event, res, payload) => {
    if (!res || !Array.isArray(res.warnings) || res.warnings.length === 0) return;
    for (const w of res.warnings) {
      const entry = { event, name: w.name, message: w.message, matches: res.warnings, atMs: Date.now() };
      server.hookifyWarnings.push(entry);
      if (server.hookifyWarnings.length > 100) server.hookifyWarnings.splice(0, server.hookifyWarnings.length - 100);
      if (payload && Array.isArray(payload.warnings)) payload.warnings.push(entry);
    }
    const emitFn = readOptionalCtxProp(ctx, 'emit');
    if (typeof emitFn === 'function') {
      try { emitFn.call(ctx, 'arc-hookify/warn', { event, warnings: res.warnings }); } catch { /* ignore */ }
    }
  };
  const resolveRules = () => {
    if (opts.hookify && typeof opts.hookify === 'object') {
      return loadHookifyRules(opts.hookify);
    }
    const dirs = readOptionalCtxProp(ctx, 'hookifyDirs');
    const trustedDirs = readOptionalCtxProp(ctx, 'hookifyTrustedDirs');
    return loadHookifyRules(dirs || trustedDirs ? { dirs, trustedDirs } : {});
  };
  if (ctx && typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', async (payload, next) => {
      const messages = Array.isArray(payload?.messages) ? payload.messages : [];
      const latestPrompt = extractLatestUserPrompt(messages);
      const res = evaluateHookify({ event: 'prompt', text: latestPrompt, rules: resolveRules() });
      recordWarnings('prompt', res, payload);
      if (res.action === 'block' && res.blocked) {
        return { kind: 'reject', reason: `Hookify policy ${res.blocked.name}: ${res.blocked.message}` };
      }
      return typeof next === 'function' ? next() : undefined;
    });
    ctx.on('agent/pre-tool', async (payload, next) => {
      const tool = String(payload?.tool || payload?.toolName || payload?.name || '');
      const rawArgs = payload?.args ?? payload?.input ?? '';
      const text = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
      const res = evaluateHookify({ event: 'tool', tool, text, rules: resolveRules() });
      recordWarnings('tool', res, payload);
      if (res.action === 'block' && res.blocked) {
        return { kind: 'reject', reason: `Hookify policy ${res.blocked.name}: ${res.blocked.message}` };
      }
      return typeof next === 'function' ? next() : undefined;
    });
    ctx.on('agent/stop', async (payload, next) => {
      const stopText = extractStopText(payload);
      const res = evaluateHookify({ event: 'stop', text: stopText, rules: resolveRules() });
      recordWarnings('stop', res, payload);
      if (res.action === 'block' && res.blocked) {
        return { kind: 'reject', reason: `Hookify policy ${res.blocked.name}: ${res.blocked.message}` };
      }
      return typeof next === 'function' ? next() : undefined;
    });
  }
  if (ctx && typeof ctx.inject === 'function') {
    const workflowStateFile = opts.workflowStateFile || defaultWorkflowStateFile();
    ctx.inject(['systemPrompt'], (c) => {
      if (!c?.systemPrompt || typeof c.systemPrompt.variable !== 'function' || typeof c.systemPrompt.section !== 'function') {
        console.warn('[arc-core] systemPrompt surface lacks variable/section methods; direct tool-routing policy was not attached.');
        return;
      }
      c.systemPrompt.section({
        name: 'arc-core:main-system-prompt',
        order: 9470,
        text: `${ARC_LAYER0_IDENTITY}\n\n${ARC_LAYER1_OPERATING_POLICY}`,
        interpolate: false,
      });
      c.systemPrompt.section({ name: 'arc-core:tool-routing-policy', order: 9460, text: ARC_LAYER2_TOOL_DISPATCH, interpolate: false });
      c.systemPrompt.variable('arc_model_family_profile', () => {
        const modelInfo = readOptionalCtxProp(c, 'model') || readOptionalCtxProp(ctx, 'model') || readOptionalCtxProp(c, 'activeModel') || '';
        const modelId = typeof modelInfo === 'string' ? modelInfo : (modelInfo?.id || modelInfo?.model || '');
        const effort = typeof modelInfo === 'object' && modelInfo ? (modelInfo.effort || modelInfo.reasoningEffort || '') : '';
        return renderModelFamilyProfileSection(modelId, effort);
      });
      c.systemPrompt.section({ name: 'arc-core:model-family-profile', order: 9455, text: '{{arc_model_family_profile}}' });
      c.systemPrompt.variable('arc_workflow_rules', () => activeWorkflowPrompt(workflowStateFile));
      c.systemPrompt.section({ name: 'arc-workflow:policy', order: 9450, text: '{{arc_workflow_rules}}' });
      c.systemPrompt.variable('arc_hookify_rules', () => hookifyPolicyText(resolveRules()));
      c.systemPrompt.section({ name: 'arc-hookify:policy', order: 9440, text: '{{arc_hookify_rules}}' });
    });
    ctx.inject(['commands'], (c) => {
      const service = c?.commands || c?.get?.('commands');
      if (service) registerWorkflowCommands(service, { stateFile: workflowStateFile });
    });
  }
  return server;
}

export * from './memory-policy.js';
export * from './deploy.js';
export * from './shelf.js';
export * from './workshop.js';
export * from './console.js';
export * from './updater.js';
export * from './components.js';
export * from './science-stack.js';
export * from './session-policy.js';
export * from './model-profiles.js';
export * from './roam-stack.js';
export { ARC_DIRECT_ROUTING_POLICY, POLICY_TOOL_ROUTES };


