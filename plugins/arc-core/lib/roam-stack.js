/**
 * Pi Roam capability acquisitions for `arc-core` (28.XII.2026).
 * Pure Node 24 built-ins (`node:vm`, `node:sqlite`, `node:crypto`) plus Arc memory redaction.
 *
 * Includes:
 * - CodeMode lazy `api(namespace)` discovery and isolated script composition broker
 * - Hierarchical Places/Things/Ticks no-existence-oracle RBAC, timed Elevations, and Kept IDs
 * - Derived SQLite FTS5 session search index (pre-index R007 scrubbing) and sanitized handoff
 * - Multi-surface anchored ReviewBatcher with stale-revision conflict rejection
 * - Origin-isolated HTML WidgetHost envelopes and redacted reverse error telemetry
 * - Section-addressable HarnessDocsCatalog
 */
import crypto from 'node:crypto';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from './memory-policy.js';

export const ROAM_TAINT_ORDER = Object.freeze([
  'clean',
  'tool_output',
  'untrusted_subagent',
  'untrusted_web',
  'secret_risk',
]);

export const ROAM_ROLE_RUNGS = Object.freeze({
  none: 0,
  viewer: 1,
  participant: 2,
  editor: 3,
  admin: 4,
});

export const ROAM_TICK_MIN_RUNG = Object.freeze({
  read: ROAM_ROLE_RUNGS.viewer,
  use: ROAM_ROLE_RUNGS.participant,
  write: ROAM_ROLE_RUNGS.editor,
  share: ROAM_ROLE_RUNGS.admin,
  manage: ROAM_ROLE_RUNGS.admin,
});

export const STRICT_WIDGET_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'";

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function taintRank(level) {
  const idx = ROAM_TAINT_ORDER.indexOf(String(level || 'clean'));
  return idx >= 0 ? idx : 0;
}

function scrubText(value) {
  return redactSecrets(String(value ?? '')).clean;
}

function scrubDeep(value) {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) return value.map(scrubDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubDeep(v);
    return out;
  }
  return value;
}

function serializeBounded(value, maxBytes) {
  const scrubbed = scrubDeep(value);
  const raw = typeof scrubbed === 'string' ? scrubbed : JSON.stringify(scrubbed ?? null);
  const buf = Buffer.from(String(raw), 'utf8');
  if (buf.length <= maxBytes) return { text: String(raw), truncated: false };
  return { text: buf.subarray(0, maxBytes).toString('utf8'), truncated: true };
}

/**
 * Deterministic domain-separated resource identity (analogous to Pi Roam UUIDv5 keyed makes).
 */
export function deriveKeptThingId(instanceNs, kind, key) {
  const sNs = String(instanceNs ?? '');
  const sKind = String(kind ?? '');
  const sKey = String(key ?? '');
  return `thing-${sha256Hex(`arc.kept.v1\0${sNs.length}:${sNs}\0${sKind.length}:${sKind}\0${sKey.length}:${sKey}`).slice(0, 32)}`;
}

// ---- 1. CodeMode lazy api(namespace) & sandboxed script broker ----

export function createCodeModeBroker({ namespaces = {}, limits = {} } = {}) {
  const maxNestedCalls = Number.isInteger(limits.maxNestedCalls) ? limits.maxNestedCalls : 32;
  const maxReturnBytes = Number.isInteger(limits.maxReturnBytes) ? limits.maxReturnBytes : 65_536;
  const timeoutMs = Number.isInteger(limits.timeoutMs) ? limits.timeoutMs : 15_000;
  const maxIntermediateBytes = Number.isInteger(limits.maxIntermediateBytes)
    ? limits.maxIntermediateBytes
    : 8 * 1024 * 1024;

  const catalog = new Map();
  for (const [ns, entries] of Object.entries(namespaces)) {
    const toolMap = new Map();
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry || typeof entry.name !== 'string' || typeof entry.execute !== 'function') continue;
      toolMap.set(entry.name, {
        namespace: ns,
        name: entry.name,
        description: String(entry.description || ''),
        taint: ROAM_TAINT_ORDER.includes(entry.taint) ? entry.taint : 'tool_output',
        inputSchema: entry.inputSchema || { type: 'object' },
        execute: entry.execute,
      });
    }
    catalog.set(ns, toolMap);
  }

  function api(namespace, allowedNamespaces = []) {
    const ns = String(namespace || '');
    const allowed = new Set(Array.isArray(allowedNamespaces) ? allowedNamespaces : []);
    if (!allowed.has(ns) || !catalog.has(ns)) {
      return { ok: false, code: 'denied' };
    }
    const items = [];
    for (const spec of catalog.get(ns).values()) {
      items.push({
        namespace: spec.namespace,
        name: spec.name,
        description: spec.description,
        taint: spec.taint,
        inputSchema: spec.inputSchema,
      });
    }
    return { ok: true, namespace: ns, tools: items };
  }

  async function executeScript({ code, allowedNamespaces = [], initialTaint = 'clean' } = {}) {
    if (typeof code !== 'string' || !code.trim()) {
      return { ok: false, error: 'empty_script', receipts: [] };
    }
    const allowed = new Set(Array.isArray(allowedNamespaces) ? allowedNamespaces : []);
    const outputTexts = [];
    const receipts = [];
    const kv = new Map();
    const maxEntries = 256;
    let callCount = 0;
    let intermediateBytes = 0;
    let currentTaintRank = taintRank(initialTaint);
    let aborted = false;

    const chargeBytes = (bytes) => {
      intermediateBytes += bytes;
      if (intermediateBytes > maxIntermediateBytes) {
        return 'intermediate_budget_exceeded';
      }
      return null;
    };

    const hApi = (nsRaw) => {
      try {
        if (aborted) return JSON.stringify({ ok: false, code: 'script_timeout' });
        return JSON.stringify(api(String(nsRaw ?? ''), allowedNamespaces));
      } catch {
        return JSON.stringify({ ok: false, code: 'denied' });
      }
    };

    const hInvoke = (nsRaw, nameRaw, argsJsonRaw, doneCb) => {
      const ns = String(nsRaw ?? '');
      const name = String(nameRaw ?? '');
      if (aborted) return 'script_timeout';
      if (!allowed.has(ns) || !catalog.has(ns)) return 'denied';
      const spec = catalog.get(ns).get(name);
      if (!spec) return 'denied';
      if (callCount >= maxNestedCalls) return 'call_budget_exceeded';
      const argsJson = typeof argsJsonRaw === 'string' ? argsJsonRaw : '{}';
      const argsErr = chargeBytes(Buffer.byteLength(argsJson, 'utf8'));
      if (argsErr) return argsErr;
      let parsedArgs;
      try {
        parsedArgs = JSON.parse(argsJson);
      } catch {
        return 'invalid_args';
      }
      callCount += 1;
      const stepNum = callCount;
      Promise.resolve()
        .then(() => {
          if (aborted) throw new Error('script_timeout');
          return spec.execute(parsedArgs ?? {});
        })
        .then((result) => {
          if (aborted) {
            doneCb('script_timeout', null);
            return;
          }
          const outJson = JSON.stringify(result ?? null);
          const outErr = chargeBytes(Buffer.byteLength(outJson, 'utf8'));
          if (outErr) {
            doneCb(outErr, null);
            return;
          }
          const nextTaint = Math.max(currentTaintRank, taintRank(spec.taint));
          currentTaintRank = nextTaint;
          receipts.push({
            step: stepNum,
            namespace: ns,
            tool: name,
            argsSha256: sha256Hex(argsJson),
            outputSha256: sha256Hex(outJson),
            taint: ROAM_TAINT_ORDER[nextTaint],
          });
          doneCb(null, outJson);
        })
        .catch((err) => {
          doneCb(scrubText(err?.message || String(err)), null);
        });
      return null;
    };

    const hText = (msgRaw) => {
      if (aborted) return 'script_timeout';
      if (outputTexts.length >= maxEntries) return 'text_budget_exceeded';
      const { text } = serializeBounded(String(msgRaw ?? ''), maxReturnBytes);
      const err = chargeBytes(Buffer.byteLength(text, 'utf8'));
      if (err) return err;
      outputTexts.push(text);
      return null;
    };

    const hStore = (keyRaw, valJsonRaw) => {
      if (aborted) return 'script_timeout';
      const key = String(keyRaw ?? '');
      if (!kv.has(key) && kv.size >= maxEntries) return 'store_budget_exceeded';
      const valJson = typeof valJsonRaw === 'string' ? valJsonRaw : 'null';
      const err = chargeBytes(Buffer.byteLength(key, 'utf8') + Buffer.byteLength(valJson, 'utf8'));
      if (err) return err;
      kv.set(key, valJson);
      return null;
    };

    const hLoad = (keyRaw) => {
      if (aborted) return undefined;
      return kv.get(String(keyRaw ?? ''));
    };

    const nsSpec = {};
    for (const [ns, toolMap] of catalog.entries()) {
      if (!allowed.has(ns)) continue;
      nsSpec[ns] = [...toolMap.keys()];
    }

    const context = vm.createContext(Object.create(null), {
      name: 'arc-codemode',
      codeGeneration: { strings: false, wasm: false },
    });

    const bootstrapSrc = `
      (function(hApi, hInvoke, hText, hStore, hLoad, nsSpecJson) {
        "use strict";
        const spec = JSON.parse(nsSpecJson);
        const mkErr = (m) => new Error(String(m || 'error'));
        const apiFn = Object.freeze((ns) => JSON.parse(hApi(String(ns ?? ''))));
        const textFn = Object.freeze((msg) => {
          const e = hText(String(msg ?? ''));
          if (e) throw mkErr(e);
        });
        const storeFn = Object.freeze((k, v) => {
          const e = hStore(String(k), JSON.stringify(v === undefined ? null : v));
          if (e) throw mkErr(e);
        });
        const loadFn = Object.freeze((k) => {
          const raw = hLoad(String(k));
          return raw === undefined ? undefined : JSON.parse(raw);
        });
        const toolsObj = Object.create(null);
        for (const ns of Object.keys(spec)) {
          const nsObj = Object.create(null);
          for (const name of spec[ns]) {
            nsObj[name] = (args) => new Promise((resolve, reject) => {
              let argsJson;
              try { argsJson = JSON.stringify(args === undefined ? {} : args); }
              catch { reject(mkErr('invalid_args')); return; }
              const reqErr = hInvoke(ns, name, argsJson, (errStr, okJson) => {
                if (errStr) reject(mkErr(errStr));
                else {
                  try { resolve(JSON.parse(okJson)); }
                  catch { reject(mkErr('invalid_output')); }
                }
              });
              if (reqErr) reject(mkErr(reqErr));
            });
          }
          toolsObj[ns] = Object.freeze(nsObj);
        }
        return Object.freeze({
          api: apiFn,
          tools: Object.freeze(toolsObj),
          text: textFn,
          store: storeFn,
          load: loadFn,
        });
      })
    `;

    let returnedValue;
    try {
      const bootstrap = vm.runInContext(bootstrapSrc, context, { timeout: timeoutMs });
      const vmEnv = bootstrap(hApi, hInvoke, hText, hStore, hLoad, JSON.stringify(nsSpec));
      const userScript = new vm.Script(
        `(async (api, tools, text, store, load) => { "use strict";\n${code}\n})`,
        { filename: 'arc-codemode-script.js' },
      );
      const userFn = userScript.runInContext(context, { timeout: timeoutMs });
      const promise = userFn(vmEnv.api, vmEnv.tools, vmEnv.text, vmEnv.store, vmEnv.load);
      let timer;
      try {
        returnedValue = await Promise.race([
          promise,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              aborted = true;
              reject(new Error('script_timeout'));
            }, timeoutMs);
          }),
        ]);
      } finally {
        aborted = true;
        clearTimeout(timer);
      }
    } catch (err) {
      aborted = true;
      return {
        ok: false,
        error: scrubText(err?.message || String(err)),
        callCount,
        taint: ROAM_TAINT_ORDER[currentTaintRank],
        receipts,
      };
    }

    const boundedReturn = serializeBounded(returnedValue, maxReturnBytes);
    const finalBytes = Buffer.byteLength(boundedReturn.text, 'utf8');
    return {
      ok: true,
      returned: boundedReturn.text,
      truncated: boundedReturn.truncated,
      output: outputTexts,
      callCount,
      omittedIntermediateBytes: Math.max(0, intermediateBytes - finalBytes),
      taint: ROAM_TAINT_ORDER[currentTaintRank],
      receipts,
    };
  }

  return { api, executeScript };
}

// ---- 2. Places, Things, Ticks RBAC, Timed Elevations & Kept locks ----

export function createPlacesAuthority() {
  const places = new Map();
  const things = new Map();
  const grants = new Map();
  const denials = new Set();
  const elevations = new Map();

  const pKey = (placeId, principalKey) => `${placeId}\0${principalKey}`;
  const principalId = (principal) => {
    if (!principal) return JSON.stringify(['anon', '', '']);
    if (principal.kind === 'owner') return JSON.stringify(['owner', principal.id || 'host', '']);
    if (principal.kind === 'session_agent') {
      return JSON.stringify(['session_agent', principal.id || 'a', principal.sessionPlaceId || '']);
    }
    return JSON.stringify(['user', principal.id || 'u', '']);
  };

  function addPlace({ id, parentId = null, kind = 'workspace', isPrivate = false }) {
    if (parentId === id) return { ok: false, code: 'place_cycle' };
    let cursor = parentId;
    let hops = 0;
    const seen = new Set([id]);
    while (cursor) {
      if (seen.has(cursor) || hops >= 16) return { ok: false, code: 'place_cycle' };
      seen.add(cursor);
      const node = places.get(cursor);
      if (!node) break;
      cursor = node.parentId;
      hops += 1;
    }
    places.set(id, { id, parentId, kind, isPrivate: Boolean(isPrivate) });
    return { ok: true };
  }

  function putThing({ id, placeId, kind = 'resource', keptLayer = null }) {
    const existing = things.get(id);
    if (existing && existing.keptLayer === 'device_policy') {
      return { ok: false, code: 'kept_stays' };
    }
    things.set(id, { id, placeId, kind, keptLayer });
    return { ok: true, id };
  }

  function removeThing(id) {
    const existing = things.get(id);
    if (!existing) return { ok: false, code: 'denied' };
    if (existing.keptLayer === 'device_policy') return { ok: false, code: 'kept_stays' };
    things.delete(id);
    return { ok: true };
  }

  /** Trusted host setup method; use setRoleAs for caller-authorized mutations. */
  function setRole(placeId, principal, rungName) {
    const key = pKey(placeId, principalId(principal));
    const rung = ROAM_ROLE_RUNGS[String(rungName || 'none').toLowerCase()] ?? 0;
    if (rung === 0) {
      grants.delete(key);
      denials.add(key);
    } else {
      denials.delete(key);
      grants.set(key, rung);
    }
  }

  function setRoleAs(actor, placeId, targetPrincipal, rungName, nowMs = Date.now()) {
    if (effectiveRung(actor, placeId, nowMs) < ROAM_ROLE_RUNGS.admin) {
      return { ok: false, code: 'denied' };
    }
    setRole(placeId, targetPrincipal, rungName);
    return { ok: true };
  }

  function deny(placeId, principal) {
    denials.add(pKey(placeId, principalId(principal)));
  }

  function elevate({ id, principal, placeId, rung = 'admin', expiresAtMs, receiptId = '' }) {
    elevations.set(id, {
      id,
      principalKey: principalId(principal),
      placeId,
      rung: ROAM_ROLE_RUNGS[String(rung).toLowerCase()] ?? ROAM_ROLE_RUNGS.none,
      expiresAtMs: Number(expiresAtMs) || 0,
      revoked: false,
      receiptId,
    });
  }

  function takeBack(elevationId) {
    const ev = elevations.get(elevationId);
    if (!ev) return false;
    ev.revoked = true;
    return true;
  }

  function effectiveRung(principal, placeId, nowMs = Date.now()) {
    if (principal?.kind === 'owner') return ROAM_ROLE_RUNGS.admin;
    const pid = principalId(principal);
    let cursor = placeId;
    let baseRung = ROAM_ROLE_RUNGS.none;
    let elevationRung = ROAM_ROLE_RUNGS.none;
    let depth = 0;
    let crossedPrivate = false;
    const visited = new Set();
    const isAgent = principal?.kind === 'session_agent';
    while (cursor) {
      if (visited.has(cursor) || depth >= 16) return ROAM_ROLE_RUNGS.none;
      visited.add(cursor);
      const k = pKey(cursor, pid);
      if (denials.has(k)) return ROAM_ROLE_RUNGS.none;
      if (!crossedPrivate) {
        if (grants.has(k)) {
          const g = grants.get(k);
          baseRung = Math.max(
            baseRung,
            isAgent && cursor !== principal.sessionPlaceId
              ? Math.min(g, ROAM_ROLE_RUNGS.participant)
              : g,
          );
        }
        if (isAgent && cursor === principal.sessionPlaceId) {
          baseRung = Math.max(baseRung, ROAM_ROLE_RUNGS.editor);
        }
        for (const ev of elevations.values()) {
          if (!ev.revoked && nowMs < ev.expiresAtMs && ev.placeId === cursor && ev.principalKey === pid) {
            elevationRung = Math.max(elevationRung, ev.rung);
          }
        }
      }
      const node = places.get(cursor);
      if (!node) break;
      if (node.isPrivate) crossedPrivate = true;
      depth += 1;
      cursor = node.parentId;
    }
    return Math.max(baseRung, elevationRung);
  }

  function authorizeThing(principal, thingId, tick = 'read', nowMs = Date.now()) {
    const thing = things.get(thingId);
    if (!thing) return { ok: false, code: 'denied' };
    const needed = ROAM_TICK_MIN_RUNG[String(tick || '').toLowerCase()];
    if (needed === undefined) return { ok: false, code: 'denied' };
    return effectiveRung(principal, thing.placeId, nowMs) >= needed
      ? { ok: true }
      : { ok: false, code: 'denied' };
  }

  return {
    addPlace,
    putThing,
    removeThing,
    setRole,
    setRoleAs,
    deny,
    elevate,
    takeBack,
    authorizeThing,
  };
}

// ---- 3. Derived SQLite FTS5 Session Search & Sanitized Handoff ----

const ALLOWED_INDEX_KINDS = new Set(['message', 'claim', 'note', 'summary', 'artifact', 'tool_result']);

export function createSessionSearchIndex({ dbPath = ':memory:' } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE VIRTUAL TABLE IF NOT EXISTS session_fts USING fts5(session_id UNINDEXED, record_id UNINDEXED, kind UNINDEXED, body)',
  );
  const insertStmt = db.prepare(
    'INSERT INTO session_fts(session_id, record_id, kind, body) VALUES (?, ?, ?, ?)',
  );
  const searchStmt = db.prepare(
    'SELECT session_id, record_id, kind, body, bm25(session_fts) AS rank FROM session_fts WHERE session_fts MATCH ? ORDER BY rank ASC, record_id ASC LIMIT ?',
  );
  const searchScopedStmt = db.prepare(
    'SELECT session_id, record_id, kind, body, bm25(session_fts) AS rank FROM session_fts WHERE session_fts MATCH ? AND session_id = ? ORDER BY rank ASC, record_id ASC LIMIT ?',
  );

  function indexRecord({ sessionId, recordId, kind = 'message', text = '' }) {
    const cleanKind = String(kind || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
    if (!ALLOWED_INDEX_KINDS.has(cleanKind)) return false;
    const redacted = scrubText(text);
    insertStmt.run(String(sessionId || ''), String(recordId || ''), cleanKind, redacted);
    return true;
  }

  function rebuild(records = []) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM session_fts');
      for (const rec of records) indexRecord(rec);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function search(query, { limit = 10, sessionId = null } = {}) {
    const tokens = String(query || '')
      .toLowerCase()
      .match(/[a-z0-9_-]{2,}/g);
    if (!tokens || tokens.length === 0) return [];
    const safeMatch = tokens.map((t) => `"${t}"`).join(' OR ');
    const clamped = Math.max(1, Math.min(50, Number(limit) || 10));
    const rows =
      sessionId !== null && sessionId !== undefined
        ? searchScopedStmt.all(safeMatch, String(sessionId), clamped)
        : searchStmt.all(safeMatch, clamped);
    return rows.map((r) => ({
      sessionId: r.session_id,
      recordId: r.record_id,
      kind: r.kind,
      snippet: String(r.body || '').slice(0, 240),
      score: Number(r.rank),
    }));
  }

  function close() {
    db.close();
  }

  return { indexRecord, rebuild, search, close };
}

export function createSanitizedHandoff({
  sourceSession,
  revision = 0,
  goal = '',
  openClaims = [],
  artifacts = [],
  pendingReviews = [],
  constraints = [],
} = {}) {
  return {
    schema: 1,
    sourceSession: String(sourceSession || ''),
    revision: Number(revision) || 0,
    goal: scrubText(goal),
    openClaims: openClaims.map((x) => scrubText(x)),
    artifacts: artifacts.map((x) => scrubText(x)),
    pendingReviews: pendingReviews.map((x) => scrubText(x)),
    constraints: constraints.map((x) => scrubText(x)),
    transfersPermissions: false,
    transfersCredentials: false,
    transfersElevations: false,
  };
}

// ---- 4. Multi-surface ReviewBatcher & Isolated WidgetHost ----

export function createReviewBatcher() {
  const drafts = [];
  function addDraft({ id, artifactId, baseRevision, surface = 'markdown', anchor = '', body = '' }) {
    drafts.push({
      id: String(id),
      artifactId: String(artifactId),
      baseRevision: String(baseRevision),
      surface: String(surface),
      anchor: String(anchor),
      body: scrubText(body),
    });
  }
  function submitBatch(artifactId, currentRevision) {
    const matching = drafts.filter((d) => d.artifactId === artifactId);
    if (matching.length === 0) return { ok: false, code: 'empty_batch' };
    if (matching.some((d) => d.baseRevision !== String(currentRevision))) {
      return { ok: false, code: 'stale_anchor_conflict' };
    }
    for (let i = drafts.length - 1; i >= 0; i--) {
      if (drafts[i].artifactId === artifactId) drafts.splice(i, 1);
    }
    const ids = matching.map((d) => d.id);
    return {
      ok: true,
      artifactId,
      revision: String(currentRevision),
      commentIds: ids,
      comments: matching,
      batchSha256: sha256Hex(JSON.stringify([artifactId, String(currentRevision), matching])),
    };
  }
  return { addDraft, submitBatch, count: () => drafts.length };
}

export function buildIsolatedWidgetEnvelope({ widgetId, revision = 1, html = '' } = {}) {
  const rawId = String(widgetId || 'widget');
  const safeId = rawId.replace(/[^a-zA-Z0-9-]/g, '') || 'w';
  const idHash8 = sha256Hex(rawId).slice(0, 8);
  const rev = Math.max(1, Number(revision) || 1);
  return {
    widgetId: safeId,
    revision: rev,
    origin: `arc-widget://${safeId}-${idHash8}-r${rev}.sandbox.invalid`,
    csp: STRICT_WIDGET_CSP,
    sandbox: 'allow-scripts',
    downloadRequiresConsent: true,
    html: String(html || ''),
  };
}

export function createWidgetErrorCollector({ maxEntries = 128 } = {}) {
  const queue = [];
  function record({ widgetId, revision, reporter = 'viewer', error = '' }) {
    if (queue.length >= maxEntries) queue.shift();
    queue.push({
      widgetId: scrubText(widgetId).slice(0, 128),
      revision: Number(revision) || 1,
      reporter: scrubText(reporter || 'viewer').slice(0, 64),
      message: scrubText(error).slice(0, 2048),
    });
  }
  function drain() {
    return queue.splice(0, queue.length);
  }
  return { record, drain };
}

// ---- 5. Section-addressable HarnessDocsCatalog ----

export function createHarnessDocsCatalog(initialDocs = []) {
  const map = new Map();
  for (const d of initialDocs) {
    if (d && typeof d.id === 'string') {
      map.set(d.id, { id: d.id, title: String(d.title || d.id), markdown: String(d.markdown || '') });
    }
  }
  function parseSections(md) {
    const sections = [];
    let heading = '';
    let lines = [];
    for (const line of String(md || '').split(/\r?\n/)) {
      const m = /^#{1,3}\s+(.+)$/.exec(line);
      if (m) {
        if (heading) sections.push({ heading, body: lines.join('\n').trim() });
        heading = m[1].trim();
        lines = [];
      } else {
        lines.push(line);
      }
    }
    if (heading) sections.push({ heading, body: lines.join('\n').trim() });
    return sections;
  }
  return {
    listDocs: () => [...map.values()].map((d) => ({ id: d.id, title: d.title })),
    readDoc: ({ doc, outline = false, section = null }) => {
      const entry = map.get(String(doc || ''));
      if (!entry) return { ok: false, code: 'not_found' };
      const sections = parseSections(entry.markdown);
      if (outline) return { ok: true, id: entry.id, title: entry.title, outline: sections.map((s) => s.heading) };
      if (section) {
        const hit = sections.find((s) => s.heading.toLowerCase() === String(section).trim().toLowerCase());
        if (!hit) return { ok: false, code: 'not_found' };
        return { ok: true, id: entry.id, title: entry.title, section: hit.heading, body: hit.body };
      }
      return { ok: true, id: entry.id, title: entry.title, markdown: entry.markdown };
    },
  };
}

export function buildRoamToolDefinitions() {
  return [
    { name: 'roam.codemode', description: 'Run a bounded script over authorized lazy tool namespaces.' },
    { name: 'roam.search', description: 'Search redacted FTS5 session records.' },
    { name: 'roam.handoff', description: 'Build a sanitized session handoff without credentials or elevations.' },
    { name: 'roam.docs_list', description: 'List harness documentation entries.' },
    { name: 'roam.docs_read', description: 'Read a documentation outline or one section.' },
  ];
}

// ---- 6. Dual-surface SessionWorkerSupervisor, TerminalKeeper & PluginApplyEngine ----

const MAX_TERMINAL_CHUNK_BYTES = 16_384;
const TERMINAL_REDACT_TAIL_BYTES = 96;

function truncateUtf8Bytes(input, maxBytes) {
  const buf = Buffer.from(String(input ?? ''), 'utf8');
  if (buf.length <= maxBytes) return String(input ?? '');
  return buf.subarray(0, maxBytes).toString('utf8');
}

export function createSessionWorkerSupervisor({ maxRestarts = 3 } = {}) {
  const workers = new Map();
  const limit = Math.max(0, Number.isInteger(maxRestarts) ? maxRestarts : 3);

  function spawnOrAttach(sessionId, nowMs = Date.now()) {
    const id = String(sessionId || '');
    let entry = workers.get(id);
    if (!entry) {
      entry = {
        sessionId: id,
        state: 'running',
        restarts: 0,
        lastActivityMs: Number(nowMs) || 0,
        generation: 1,
      };
      workers.set(id, entry);
      return { ...entry };
    }
    if (entry.state === 'idle_hibernated') {
      entry.state = 'running';
      entry.generation += 1;
    }
    if (entry.state !== 'crashed') {
      entry.lastActivityMs = Number(nowMs) || 0;
    }
    return { ...entry };
  }

  function recordCrash(sessionId) {
    const entry = workers.get(String(sessionId || ''));
    if (!entry) return { ok: false, code: 'unknown_session' };
    entry.state = 'crashed';
    return { ok: true, state: entry.state, entry: { ...entry } };
  }

  function stopSession(sessionId) {
    const entry = workers.get(String(sessionId || ''));
    if (!entry) return { ok: false, code: 'unknown_session' };
    entry.state = 'stopped';
    return { ok: true, state: entry.state, entry: { ...entry } };
  }

  function retrySession(sessionId, nowMs = Date.now()) {
    const entry = workers.get(String(sessionId || ''));
    if (!entry) return { ok: false, code: 'unknown_session' };
    if (entry.state === 'running') return { ok: false, code: 'already_running' };
    if (entry.restarts >= limit) return { ok: false, code: 'restart_limit_exceeded' };
    entry.restarts += 1;
    entry.state = 'running';
    entry.generation += 1;
    entry.lastActivityMs = Number(nowMs) || 0;
    return { ok: true, entry: { ...entry } };
  }

  function hibernateIdle(nowMs = Date.now(), idleTimeoutMs = 60_000) {
    const now = Number(nowMs) || 0;
    const timeout = Math.max(0, Number(idleTimeoutMs) || 0);
    const hibernated = [];
    for (const [id, entry] of workers.entries()) {
      if (entry.state === 'running' && now - entry.lastActivityMs >= timeout) {
        entry.state = 'idle_hibernated';
        hibernated.push(id);
      }
    }
    return hibernated;
  }

  function stateOf(sessionId) {
    const entry = workers.get(String(sessionId || ''));
    return entry ? entry.state : null;
  }

  return { spawnOrAttach, recordCrash, stopSession, retrySession, hibernateIdle, stateOf };
}

export function createTerminalKeeper() {
  const terminals = new Map();

  function openTerminal(id, placeId = 'default', maxChunks = 128) {
    const key = String(id || '');
    if (!terminals.has(key)) {
      terminals.set(key, {
        placeId: String(placeId || 'default'),
        nextSeq: 1,
        maxChunks: Math.max(1, Number.isInteger(maxChunks) ? maxChunks : 128),
        rawTail: '',
        chunks: [],
      });
    }
  }

  function appendOutput(id, rawChunk = '') {
    const term = terminals.get(String(id || ''));
    if (!term) return { ok: false, code: 'unknown_terminal' };
    const bounded = truncateUtf8Bytes(rawChunk, MAX_TERMINAL_CHUNK_BYTES);
    const chunkRedacted = scrubText(bounded);
    const combinedRedacted = scrubText(`${term.rawTail}${bounded}`);
    const seq = term.nextSeq;
    term.nextSeq += 1;

    let finalText;
    if (combinedRedacted !== `${term.rawTail}${chunkRedacted}`) {
      const prev = term.chunks[term.chunks.length - 1];
      if (prev && term.rawTail && prev.text.endsWith(term.rawTail)) {
        prev.text = prev.text.slice(0, prev.text.length - term.rawTail.length);
      }
      term.rawTail = '';
      finalText = combinedRedacted;
    } else {
      const buf = Buffer.from(chunkRedacted, 'utf8');
      term.rawTail = buf.length <= TERMINAL_REDACT_TAIL_BYTES
        ? chunkRedacted
        : buf.subarray(buf.length - TERMINAL_REDACT_TAIL_BYTES).toString('utf8');
      finalText = chunkRedacted;
    }

    if (term.chunks.length >= term.maxChunks) term.chunks.shift();
    term.chunks.push({ seq, text: finalText });
    return { ok: true, seq, text: finalText };
  }

  function reconnectSince(id, lastSeq = 0) {
    const term = terminals.get(String(id || ''));
    if (!term) return { ok: false, code: 'unknown_terminal' };
    const after = Number(lastSeq) || 0;
    return {
      ok: true,
      placeId: term.placeId,
      chunks: term.chunks.filter((c) => c.seq > after).map((c) => ({ ...c })),
    };
  }

  function reconnectAuthorized(auth, principal, id, lastSeq = 0, nowMs = Date.now()) {
    const term = terminals.get(String(id || ''));
    if (!term || !auth || typeof auth.authorizeThing !== 'function') {
      return { ok: false, code: 'denied' };
    }
    const probeId = deriveKeptThingId('terminal', 'buffer', `${term.placeId}:${id}`);
    auth.putThing({ id: probeId, placeId: term.placeId, kind: 'terminal' });
    const verdict = auth.authorizeThing(principal, probeId, 'read', nowMs);
    if (!verdict.ok) return { ok: false, code: 'denied' };
    const after = Number(lastSeq) || 0;
    const gapDetected = term.chunks.length > 0 && term.chunks[0].seq > after + 1;
    return {
      ok: true,
      gapDetected,
      chunks: term.chunks.filter((c) => c.seq > after).map((c) => ({ ...c })),
    };
  }

  return { openTerminal, appendOutput, reconnectSince, reconnectAuthorized };
}

export function createPluginApplyEngine(initialPlugins = []) {
  let activeGeneration = 1;
  const generations = new Map([[1, new Set(initialPlugins.map(String))]]);
  const pinnedSessions = new Map();

  function pinSession(sessionId) {
    const id = String(sessionId || '');
    pinnedSessions.set(id, activeGeneration);
    return activeGeneration;
  }

  function pluginsForSession(sessionId) {
    const genId = pinnedSessions.has(String(sessionId || ''))
      ? pinnedSessions.get(String(sessionId || ''))
      : activeGeneration;
    const set = generations.get(genId);
    return set ? [...set] : [];
  }

  function applyGeneration({ nextGenId, plugins = [], baseChangedFiles = [], healthOk = true } = {}) {
    const gen = Number(nextGenId);
    const pinnedSnapshot = Object.fromEntries(pinnedSessions.entries());
    if (!Number.isInteger(gen) || gen <= activeGeneration || generations.has(gen)) {
      return {
        committed: false,
        activeGeneration,
        restartNeeded: false,
        restartNeededFiles: [],
        rolledBackFrom: null,
        pinnedSessions: pinnedSnapshot,
      };
    }
    if (Array.isArray(baseChangedFiles) && baseChangedFiles.length > 0) {
      return {
        committed: false,
        activeGeneration,
        restartNeeded: true,
        restartNeededFiles: [...baseChangedFiles],
        rolledBackFrom: null,
        pinnedSessions: pinnedSnapshot,
      };
    }
    if (!healthOk) {
      return {
        committed: false,
        activeGeneration,
        restartNeeded: false,
        restartNeededFiles: [],
        rolledBackFrom: gen,
        pinnedSessions: pinnedSnapshot,
      };
    }
    generations.set(gen, new Set(plugins.map(String)));
    activeGeneration = gen;
    return {
      committed: true,
      activeGeneration,
      restartNeeded: false,
      restartNeededFiles: [],
      rolledBackFrom: null,
      pinnedSessions: pinnedSnapshot,
    };
  }

  return { pinSession, pluginsForSession, applyGeneration, getActiveGeneration: () => activeGeneration };
}
