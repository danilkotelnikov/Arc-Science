#!/usr/bin/env node
/**
 * Headless Strix launcher through the RedRoom guardrail door (127.0.0.1:7425).
 *
 * Gates: arc-mode on, every target covered by the declared scope, RedRoom door healthy,
 * and the door token available. The token value is read from file and passed to the child
 * environment only; it is never printed.
 *
 * Usage:
 *   node plugins/arc-offsec/bin/strix-redroom.mjs --target https://api.example.com \
 *     --scope "*.example.com" --model agy:gemini-4-carbon-high --instruction "test auth flows" [--dry-run]
 */
import { spawn } from 'node:child_process';
import { buildStrixLaunch, probeStrix, resolveArcHome, resolveDoorToken } from '../lib/offsec-stack.js';
import { readArcModeOn } from '../../arc-redroom/lib/redteam-stack.mjs';

const argv = process.argv.slice(2);
const targets = [];
let scope = process.env.OFFSEC_SCOPE || '';
let instruction = '';
let model = process.env.OFFSEC_MODEL || '';
let dryRun = false;

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--target' || arg === '-t') { targets.push(argv[++i] || ''); }
  else if (arg === '--scope') { scope = argv[++i] || ''; }
  else if (arg === '--instruction') { instruction = argv[++i] || ''; }
  else if (arg === '--model') { model = argv[++i] || ''; }
  else if (arg === '--dry-run') { dryRun = true; }
  else if (arg === '--help' || arg === '-h') {
    console.log('usage: strix-redroom.mjs --target URL [--target URL...] --scope "host,*.domain" [--model agy:model-id] [--instruction TEXT] [--dry-run]');
    process.exit(0);
  } else {
    console.error(`unknown argument: ${arg}`);
    process.exit(2);
  }
}

const arcHome = resolveArcHome();
const launch = buildStrixLaunch({
  targets,
  scope,
  arcModeOn: readArcModeOn(arcHome),
  instruction,
  model: model || undefined,
});

if (!launch.ok) {
  console.error(JSON.stringify({ ok: false, reasons: launch.reasons }, null, 2));
  process.exit(2);
}

if (dryRun) {
  console.log(JSON.stringify({ ...launch, dryRun: true }, null, 2));
  process.exit(0);
}

let health = null;
try {
  const res = await fetch('http://127.0.0.1:7425/health', { signal: AbortSignal.timeout(2500) });
  if (res.ok) health = await res.json();
} catch { health = null; }
if (!health || health.ok !== true) {
  console.error('RedRoom door is not healthy on http://127.0.0.1:7425; start the door before launching Strix');
  process.exit(3);
}

const token = resolveDoorToken({ arcHome });
if (!token.available) {
  console.error('RedRoom door token file is missing; set ARC_REDROOM_TOKEN_FILE or start the RedRoom door');
  process.exit(3);
}

const strix = probeStrix();
if (!strix.installed) {
  console.error('strix CLI is not installed on this host');
  process.exit(127);
}

const child = spawn(strix.path, launch.args, {
  stdio: 'inherit',
  env: {
    ...process.env,
    STRIX_LLM: launch.env.STRIX_LLM,
    LLM_API_BASE: launch.env.LLM_API_BASE,
    LLM_API_KEY: token.token,
  },
  windowsHide: true,
});
child.on('error', (err) => {
  console.error(`failed to start strix: ${err?.message || err}`);
  process.exit(127);
});
child.on('exit', (code, signal) => {
  if (signal) process.exit(1);
  process.exit(code ?? 1);
});
