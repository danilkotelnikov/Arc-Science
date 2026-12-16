#!/usr/bin/env node
// Archer <-> Arc Crawler research hook.
// Reads one JSON request from stdin (or --json <payload>) and writes one JSON response.
//
// Schema arc.research.v1:
//   request:  {"schema":"arc.research.v1","queries":["..."],"urls":["https://..."],"max_results":8,"concurrency":4,"donut_cdp_port":9222}
//   response: {"ok":true,"schema":"arc.research.v1","queries":[...],"results":[{url,title,snippet,source,markdown?}],"errors":[...],"runtime":{...}}
//
// The hook reuses the bundled Arc Crawler engine and safely fans out concurrent queries.
import { fileURLToPath } from 'node:url';
import { runCrawlerCommand } from './runner.js';

export const SCHEMA = 'arc.research.v1';

function isPrivateHost(host) {
  const h = String(host || '').trim().toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0') return true;
  if (h.startsWith('127.') || h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.') || h.startsWith('fc00:') || h.startsWith('fe80:')) return true;
  if (h.startsWith('172.')) {
    const n = Number(h.split('.')[1]);
    if (Number.isInteger(n) && n >= 16 && n <= 31) return true;
  }
  return false;
}

export function normalizeUrl(raw) {
  const text = String(raw || '').trim();
  if (!text || text.length > 2048) throw new Error('invalid URL');
  let u;
  try { u = new URL(text); } catch { throw new Error('invalid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http and https URLs are allowed');
  if (!u.hostname || isPrivateHost(u.hostname)) throw new Error('URL host is private or local');
  u.hash = '';
  if (!u.pathname) u.pathname = '/';
  return u.toString();
}

function cleanText(value, max = 8000) {
  if (typeof value !== 'string') return '';
  return value.length > max ? value.slice(0, max) : value;
}

function cleanSource(item) {
  if (!item || typeof item !== 'object') return null;
  const raw = typeof item.url === 'string' ? item.url.trim() : '';
  if (!raw) return null;
  try {
    return {
      url: normalizeUrl(raw),
      title: cleanText(item.title || '', 300),
      snippet: cleanText(item.snippet || '', 1200),
      source: 'arc-crawler',
    };
  } catch {
    return null;
  }
}

async function runPool(tasks, concurrency) {
  const results = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (true) {
      const idx = next;
      next += 1;
      if (idx >= tasks.length) return;
      try {
        results[idx] = { ok: true, value: await tasks[idx]() };
      } catch (err) {
        results[idx] = { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, tasks.length)) }, worker));
  return results;
}

export function createArcherResearchHook({ runner = runCrawlerCommand, defaultConcurrency = 4 } = {}) {
  async function execute(payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('research payload must be an object');
    }
    const queries = Array.isArray(payload.queries)
      ? payload.queries.map((q) => String(q || '').trim()).filter(Boolean).slice(0, 20)
      : (typeof payload.query === 'string' && payload.query.trim() ? [payload.query.trim()] : []);
    const rawUrls = Array.isArray(payload.urls) ? payload.urls.map(String).slice(0, 100) : [];
    const maxResults = Math.max(1, Math.min(Number(payload.max_results) || 8, 50));
    const requestedConc = Number(payload.concurrency) || defaultConcurrency;
    const concurrency = Math.max(1, Math.min(requestedConc, 8));
    const urls = [];
    const errors = [];
    const seen = new Set();
    for (const raw of rawUrls) {
      try {
        const url = normalizeUrl(raw);
        if (!seen.has(url)) { seen.add(url); urls.push(url); }
      } catch (err) {
        errors.push({ stage: 'url', target: String(raw).slice(0, 200), error: err.message });
      }
    }
    const tasks = [];
    for (const query of queries) {
      tasks.push(async () => {
        const res = await runner('search', { query, max_results: maxResults }, { timeoutMs: 45000 });
        const sources = Array.isArray(res.sources) ? res.sources.map(cleanSource).filter(Boolean) : [];
        return { kind: 'search', query, content: cleanText(res.content || '', 4000), sources };
      });
    }
    for (const url of urls) {
      tasks.push(async () => {
        const res = await runner('fetch', { url }, { timeoutMs: 90000 });
        return {
          kind: 'fetch',
          url: res.final_url || url,
          title: cleanText(res.metadata?.title || '', 300),
          status_code: res.status_code || 200,
          tier: res.tier || 'http_impersonate',
          markdown: cleanText(res.markdown || res.text || '', 8000),
          source: 'arc-crawler',
        };
      });
    }
    const outcomes = await runPool(tasks, concurrency);
    const results = [];
    const searchSources = [];
    const fetched = [];
    for (const item of outcomes) {
      if (!item.ok) {
        errors.push({ stage: 'crawler', error: item.error });
        continue;
      }
      const val = item.value;
      if (val.kind === 'search') {
        searchSources.push(...val.sources);
      } else if (val.kind === 'fetch') {
        fetched.push({
          url: val.url,
          title: val.title,
          status_code: val.status_code,
          tier: val.tier,
          markdown: val.markdown,
          source: 'arc-crawler',
        });
      }
    }
    // Deduplicate search sources by canonical URL.
    const sourceSeen = new Set();
    for (const s of searchSources) {
      if (!sourceSeen.has(s.url)) { sourceSeen.add(s.url); results.push(s); }
    }
    results.push(...fetched);
    return {
      ok: true,
      schema: SCHEMA,
      queries,
      urls,
      results,
      errors,
      runtime: {
        engine: 'arc-crawler',
        donut_cdp_port: Number(payload.donut_cdp_port) || Number(process.env.ARC_DONUT_CDP_PORT) || null,
        concurrency,
        max_results: maxResults,
      },
    };
  }
  return { execute };
}

async function readInput() {
  const idx = process.argv.indexOf('--json');
  if (idx >= 0 && process.argv[idx + 1]) return JSON.parse(process.argv[idx + 1]);
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

if (process.argv[1] && new URL(import.meta.url).pathname === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).pathname) {
  const hook = createArcherResearchHook();
  readInput()
    .then((payload) => hook.execute(payload))
    .then((out) => { process.stdout.write(JSON.stringify(out, null, 2) + '\n'); })
    .catch((err) => {
      process.stdout.write(JSON.stringify({ ok: false, schema: SCHEMA, error: err && err.message ? err.message : String(err) }) + '\n');
      process.exit(1);
    });
}
