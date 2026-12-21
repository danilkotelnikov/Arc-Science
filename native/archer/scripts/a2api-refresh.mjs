#!/usr/bin/env node
// One-shot refresh: export the Google session cookies from Arc Donut's a2api profile,
// import into A2API, and verify only the expected account remains.
// Requires ARC_DONUT_API_TOKEN in the environment and a signed-in a2api profile.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exportDonutCookies } from './donut-cookie-export.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const localCli = path.resolve(here, '../../../plugins/arc-a2api/bin/arc-a2api.mjs');
const fallbackCli = path.resolve(here, '../../../../ArcHarnessApp/plugins/arc-a2api/bin/arc-a2api.mjs');
const defaultCli = fs.existsSync(localCli) ? localCli : fallbackCli;
const cli = process.env.ARC_A2API_CLI || defaultCli;
const allowedEmail = (process.env.ARC_A2API_EXPECTED_EMAIL || '').trim();

export function runA2ApiRefresh({ cliPath = cli, profileName = 'a2api', authUser = '2' } = {}) {
  const tmp = path.join(os.tmpdir(), `arc-donut-cookie-${process.pid}.txt`);
  try {
    const exported = spawnSync(process.execPath, [path.join(here, 'donut-cookie-export.mjs'), '--profile', profileName, '--out', tmp], {
      encoding: 'utf8',
      env: process.env,
      timeout: 60000,
      windowsHide: true,
    });
    if (exported.status !== 0) {
      return { ok: false, stage: 'export', detail: (exported.stdout || exported.stderr || '').trim().slice(0, 500) };
    }
    if (!fs.existsSync(cliPath)) {
      return { ok: false, stage: 'import', detail: `A2API CLI not found: ${cliPath}` };
    }
    const imported = spawnSync(process.execPath, [cliPath, 'import', '--cookie-file', tmp, '--authuser', String(authUser)], {
      encoding: 'utf8',
      env: process.env,
      timeout: 120000,
      windowsHide: true,
    });
    if (imported.status !== 0) {
      return { ok: false, stage: 'import', detail: (imported.stderr || imported.stdout || '').trim().slice(0, 500) };
    }
    const storeFile = path.join(os.homedir(), '.arc', 'a2api', 'accounts.json');
    const store = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    const emails = [...new Set((store.accounts || []).map((a) => a.email || a.name).filter(Boolean))];
    const unexpected = allowedEmail ? emails.filter((e) => e !== allowedEmail) : [];
    return {
      ok: emails.length > 0 && unexpected.length === 0 && (!allowedEmail || emails.includes(allowedEmail)),
      stage: 'verify',
      accounts: emails,
      unexpected,
      imported: (imported.stdout || '').trim().split(/\r?\n/).slice(0, 5),
    };
  } catch (err) {
    return { ok: false, stage: 'exception', detail: String(err && err.message ? err.message : err).slice(0, 500) };
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

if (process.argv[1] && new URL(import.meta.url).pathname === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).pathname) {
  const result = runA2ApiRefresh();
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exit(result.ok ? 0 : 1);
}
