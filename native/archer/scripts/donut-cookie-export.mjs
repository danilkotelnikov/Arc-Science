#!/usr/bin/env node
// Export Google session cookies from the embedded Arc Donut profile for A2API import.
// Usage:
//   node native/archer/scripts/donut-cookie-export.mjs --profile a2api --out ./.arc/cookies.txt
// Requires ARC_DONUT_API_TOKEN and a running Arc Donut local API (default 127.0.0.1:10108).
import fs from 'node:fs';
import path from 'node:path';

const API_BASE = process.env.ARC_DONUT_API_BASE || 'http://127.0.0.1:10108';
const TOKEN = process.env.ARC_DONUT_API_TOKEN || '';

function arg(name, fallback) {
  const args = process.argv.slice(2);
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

async function api(method, pathname) {
  if (!TOKEN) throw new Error('ARC_DONUT_API_TOKEN is required');
  const res = await fetch(`${API_BASE}${pathname}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Donut API ${res.status}: ${(await res.text()).slice(0, 400)}`);
  return res.json();
}

function normalizeDomain(domain) {
  return String(domain || '').toLowerCase().replace(/^\./, '');
}

function isGoogleDomain(domain) {
  const d = normalizeDomain(domain);
  return d === 'google.com' || d.endsWith('.google.com');
}

export async function exportDonutCookies({ profileName = 'a2api', outFile } = {}) {
  const profiles = await api('GET', '/v1/profiles');
  const profile = (profiles.profiles || []).find((p) => p.name === profileName);
  if (!profile) throw new Error(`Donut profile not found: ${profileName}`);
  const state = await api('GET', `/v1/profiles/${profile.id}/storage-state`);
  const cookies = (state.cookies || []).filter((c) => isGoogleDomain(c.domain) && c.name);
  const byName = new Map();
  for (const c of cookies) byName.set(c.name, c.value);
  const header = [...byName.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(outFile, header, { encoding: 'utf8', mode: 0o600 });
  }
  return {
    profileId: profile.id,
    profileName: profile.name,
    totalCookies: cookies.length,
    googleCookieNames: [...byName.keys()],
    hasGoogleSession: ['SID', '__Secure-1PSID', '__Secure-3PSID', 'HSID', 'SSID', 'SAPISID'].some((n) => byName.has(n)),
    outFile: outFile ? path.resolve(outFile) : null,
  };
}

if (process.argv[1] && new URL(import.meta.url).pathname === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).pathname) {
  const profileName = arg('--profile', 'a2api');
  const outFile = arg('--out', null);
  exportDonutCookies({ profileName, outFile })
    .then((result) => {
      process.stdout.write(JSON.stringify({ ok: true, ...result }) + '\n');
      process.exit(result.hasGoogleSession ? 0 : 2);
    })
    .catch((err) => {
      process.stderr.write(JSON.stringify({ ok: false, error: err.message }) + '\n');
      process.exit(1);
    });
}
