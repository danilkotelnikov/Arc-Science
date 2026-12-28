import test from 'node:test';
import assert from 'node:assert/strict';
import { inferShell, resolveShell, runLocalCommand } from '../lib/command-run.js';
import { serveConsoleRoute } from '../lib/console.js';

test('command runner picks pwsh on Windows and bash elsewhere, and infers the shell from the command', () => {
  const shell = resolveShell('pwsh');
  if (process.platform === 'win32') assert.equal(shell.file, 'pwsh.exe');
  else assert.equal(shell.file, 'bash');
  assert.equal(inferShell('', 'Get-ChildItem'), process.platform === 'win32' ? 'pwsh' : 'bash');
  assert.equal(inferShell('python', 'print(1)'), 'python');
});

test('command runner executes a short local command and the console route stays loopback-only', async () => {
  const command = process.platform === 'win32' ? 'Write-Output arc-ok' : 'printf arc-ok';
  const ran = await runLocalCommand({ command, shell: process.platform === 'win32' ? 'pwsh' : 'bash', timeoutMs: 15000 });
  assert.equal(ran.ok, true, ran.error || ran.stderr);
  assert.match(ran.stdout, /arc-ok/);

  const denied = await serveConsoleRoute(new Request('http://example.com/api/arc-core/command/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: 'example.com' },
    body: JSON.stringify({ command: 'Write-Output no' }),
  }));
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 403);

  const local = await serveConsoleRoute(new Request('http://127.0.0.1/api/arc-core/command/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: '127.0.0.1' },
    body: JSON.stringify({ command, shell: process.platform === 'win32' ? 'pwsh' : 'bash' }),
  }));
  assert.equal(local.ok, true, local.error || local.stderr);
  assert.match(local.stdout, /arc-ok/);
});

test('command runner preserves Cyrillic UTF-8 output and kills grandchild tree on timeout', async () => {
  const utf = await runLocalCommand({
    command: process.platform === 'win32' ? 'Write-Output "Проверка"' : 'printf "Проверка\\n"',
    shell: process.platform === 'win32' ? 'pwsh' : 'bash',
    timeoutMs: 15000,
  });
  assert.equal(utf.ok, true, utf.error || utf.stderr);
  assert.match(utf.stdout, /Проверка/);

  const timed = await runLocalCommand({
    command: 'const cp=require("node:child_process");const c=cp.spawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{windowsHide:true,stdio:"ignore"});console.log("GPID="+c.pid);setTimeout(()=>{},30000);',
    shell: 'node',
    timeoutMs: 1200,
  });
  assert.equal(timed.ok, false);
  const m = /GPID=(\d+)/.exec(timed.stdout);
  if (m) {
    const gpid = Number(m[1]);
    await new Promise((r) => setTimeout(r, 900));
    let alive = true;
    try { process.kill(gpid, 0); } catch { alive = false; }
    assert.equal(alive, false, `grandchild PID ${gpid} must be terminated with parent tree`);
  }
});
