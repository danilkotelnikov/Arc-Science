#!/usr/bin/env node
// Archer <-> Arc Crawler research hook.
// Reads one JSON request from stdin (or --json <payload>) and writes one JSON response.
//
// Schema arc.research.v1:
//   request:  {"schema":"arc.research.v1","queries":["..."],"urls":["https://..."],"max_results":8,"concurrency":4,"donut_cdp_port":9222}
//   response: {"ok":true,"schema":"arc.research.v1","queries":[...],"results":[{url,title,snippet,source,markdown?}],"errors":[...],"runtime":{...}}
//
// The hook reuses the bundled Arc Crawler engine, canonicalizes every input and final URL,
// deduplicates across search and fetch results, and fails closed (`ok: false`) when all requested work fails.
import net from 'node:net';
import { runCrawlerCommand } from './runner.js';

export const SCHEMA = 'arc.research.v1';

function isPrivateIpv4Octets(a, b, c) {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && (b & 0xc0) === 64) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(raw) {
  let s = String(raw || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIP(s) !== 6) return null;
  const v4Tail = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4Tail) {
    const o0 = Number(v4Tail[2]), o1 = Number(v4Tail[3]), o2 = Number(v4Tail[4]), o3 = Number(v4Tail[5]);
    s = `${v4Tail[1]}${((o0 << 8) | o1).toString(16)}:${((o2 << 8) | o3).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if ((halves.length === 1 && left.length !== 8) || fill < 0) return null;
  const words = [...left, ...Array(fill).fill('0'), ...right];
  if (words.length !== 8) return null;
  const out = new Uint16Array(8);
  for (let i = 0; i < 8; i++) {
    const v = parseInt(words[i], 16);
    if (!Number.isInteger(v) || v < 0 || v > 0xffff) return null;
    out[i] = v;
  }
  return out;
}

function isPrivateHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const fam = net.isIP(h);
  if (fam === 4) {
    const [a, b, c] = h.split('.').map(Number);
    return isPrivateIpv4Octets(a, b, c);
  }
  if (fam === 6) {
    const g = parseIpv6Groups(h);
    if (!g) return true;
    const z04 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
    if (z04 && g[4] === 0 && g[5] === 0) return true;
    if (z04 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff);
    }
    if (z04 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 1) return true;
      if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        return isPrivateIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff);
      }
    }
    if (g[0] === 0x2002) {
      return isPrivateIpv4Octets((g[1] >> 8) & 0xff, g[1] & 0xff, (g[2] >> 8) & 0xff);
    }
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    if (g[0] === 0x2001) {
      if (g[1] === 0x0db8) return true;
      if (g[1] === 0x0002 && g[2] === 0) return true;
      if (g[1] === 0x0000) {
        const inv6 = (~g[6]) & 0xffff, inv7 = (~g[7]) & 0xffff;
        return isPrivateIpv4Octets((inv6 >> 8) & 0xff, inv6 & 0xff, (inv7 >> 8) & 0xff);
      }
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return false;
}

export function normalizeUrl(raw) {
  const text = String(raw || '').trim();
  if (!text || text.length > 2048) throw new Error('invalid URL');
  let u;
  try { u = new URL(text); } catch { throw new Error('invalid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http and https URLs are allowed');
  if (u.username || u.password) throw new Error('credentials in URL are not allowed');
  if (!u.hostname || isPrivateHost(u.hostname)) throw new Error('URL host is private or local');
  if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) {
    u.port = '';
  }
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
    const hadExplicitQueryInput = (Array.isArray(payload.queries) && payload.queries.length > 0)
      || (typeof payload.query === 'string' && !Array.isArray(payload.queries));
    const queries = Array.isArray(payload.queries)
      ? payload.queries.map((q) => String(q || '').trim()).filter(Boolean).slice(0, 20)
      : (typeof payload.query === 'string' && payload.query.trim() ? [payload.query.trim()] : []);
    const rawUrls = Array.isArray(payload.urls) ? payload.urls.map(String).slice(0, 100) : [];
    const maxResults = Math.max(1, Math.min(Number(payload.max_results) || 8, 50));
    const requestedConc = Number(payload.concurrency) || defaultConcurrency;
    const concurrency = Math.max(1, Math.min(requestedConc, 8));
    const urls = [];
    const errors = [];
    if (hadExplicitQueryInput && queries.length === 0) {
      errors.push({ stage: 'query', target: '', error: 'query must not be empty' });
    }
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
        const canonicalFinalUrl = normalizeUrl(res.final_url || url);
        return {
          kind: 'fetch',
          url: canonicalFinalUrl,
          title: cleanText(res.metadata?.title || '', 300),
          status_code: res.status_code || 200,
          tier: res.tier || 'http_impersonate',
          markdown: cleanText(res.markdown || res.text || '', 8000),
          source: 'arc-crawler',
        };
      });
    }
    const outcomes = tasks.length > 0 ? await runPool(tasks, concurrency) : [];
    const results = [];
    const indexByUrl = new Map();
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
    for (const s of searchSources) {
      if (!indexByUrl.has(s.url)) {
        indexByUrl.set(s.url, results.length);
        results.push(s);
      }
    }
    for (const f of fetched) {
      if (indexByUrl.has(f.url)) {
        const prevIdx = indexByUrl.get(f.url);
        const prev = results[prevIdx];
        results[prevIdx] = {
          ...prev,
          ...f,
          title: f.title || prev.title || '',
        };
      } else {
        indexByUrl.set(f.url, results.length);
        results.push(f);
      }
    }
    const totalRequested = queries.length + rawUrls.length + (hadExplicitQueryInput && queries.length === 0 ? 1 : 0);
    const ok = totalRequested === 0 ? true : (results.length > 0 || errors.length === 0);
    return {
      ok,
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
    .then((out) => {
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      if (!out.ok) process.exitCode = 1;
    })
    .catch((err) => {
      process.stdout.write(JSON.stringify({ ok: false, schema: SCHEMA, error: err && err.message ? err.message : String(err) }) + '\n');
      process.exit(1);
    });
}
