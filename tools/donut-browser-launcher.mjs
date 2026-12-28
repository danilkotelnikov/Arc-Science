#!/usr/bin/env node
// Pure-Rust Arc Donut persistent browser MCP bridge launcher (`0.8.0`).
// Replaces the legacy Playwright MCP + hardcoded Ultra/bounty/.chrome port-9222 wrapper
// by delegating directly to `~/.arc/bin/archer[.exe] mcp` with persistent Arc Donut profiles.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const arcHome = (process.env.ARC_HOME || '').trim() || path.join(os.homedir(), '.arc');
const binName = process.platform === 'win32' ? 'archer.exe' : 'archer';
const candidates = [
  path.join(arcHome, 'bin', binName),
  path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'build', 'rust', binName),
];

const archerExe = candidates.find((p) => {
  try {
    return fs.statSync(p).isFile() && fs.statSync(p).size > 0;
  } catch {
    return false;
  }
});

if (!archerExe) {
  console.error(`[arc-donut] pure-Rust ${binName} not found under ${path.join(arcHome, 'bin')}; run "node tools/install.mjs install" in ArcHarnessApp.`);
  process.exit(1);
}

const child = spawn(archerExe, ['mcp'], {
  stdio: 'inherit',
  windowsHide: true,
  env: {
    ...process.env,
    ARC_HOME: arcHome,
    ARC_DONUT_DEFAULT_PROFILE: (process.env.ARC_DONUT_DEFAULT_PROFILE || 'persistent').trim() || 'persistent',
  },
});

child.on('error', (error) => {
  console.error(`[arc-donut] failed starting ${archerExe}: ${error.message}`);
  process.exitCode = 1;
});
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
