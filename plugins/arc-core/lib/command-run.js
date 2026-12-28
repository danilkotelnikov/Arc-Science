/**
 * Loopback command runner for the coding view and chat command cards.
 * A click in the local app starts pwsh, bash, cmd, or a named shell and returns the output.
 */
import { spawn } from 'node:child_process';
import { redactSecrets } from './memory-policy.js';

const MAX_COMMAND = 16000;
const MAX_OUTPUT = 200000;
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_TIMEOUT_MS = 120000;

export function resolveShell(shell) {
  const raw = String(shell || '').trim().toLowerCase();
  if (raw === 'bash' || raw === 'sh' || raw === 'zsh') {
    return process.platform === 'win32'
      ? { file: 'bash.exe', args: (command) => ['-lc', command] }
      : { file: raw === 'zsh' ? 'zsh' : 'bash', args: (command) => ['-lc', command] };
  }
  if (raw === 'cmd' || raw === 'cmd.exe') {
    return {
      file: process.platform === 'win32' ? 'cmd.exe' : 'bash',
      args: (command) => (process.platform === 'win32' ? ['/d', '/s', '/c', `chcp 65001>nul & ${command}`] : ['-lc', command]),
    };
  }
  if (raw === 'python' || raw === 'py') {
    return { file: process.platform === 'win32' ? 'py' : 'python3', args: (command) => (process.platform === 'win32' ? ['-3', '-X', 'utf8', '-c', command] : ['-c', command]) };
  }
  if (raw === 'node' || raw === 'javascript' || raw === 'js') {
    return { file: process.execPath, args: (command) => ['-e', command], isNode: true };
  }
  return {
    file: process.platform === 'win32' ? 'pwsh.exe' : 'bash',
    args: (command) => (
      process.platform === 'win32'
        ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ${command}`]
        : ['-lc', command]
    ),
  };
}

export function inferShell(language, command) {
  const lang = String(language || '').trim().toLowerCase();
  if (lang) return lang;
  const text = String(command || '');
  if (/^\s*(pwsh|powershell)\b/i.test(text) || /\$[A-Za-z_]/.test(text)) return 'pwsh';
  if (/^\s*(cmd|cmd\.exe)\b/i.test(text)) return 'cmd';
  if (/^\s*(python|py)\b/i.test(text)) return 'python';
  if (/^\s*node\b/i.test(text)) return 'node';
  return process.platform === 'win32' ? 'pwsh' : 'bash';
}

function clip(text) {
  const clean = redactSecrets(String(text || '')).clean;
  if (clean.length <= MAX_OUTPUT) return clean;
  return `${clean.slice(0, MAX_OUTPUT)}\n[truncated]`;
}

export function runLocalCommand({ command, shell, cwd, timeoutMs } = {}) {
  const text = String(command || '').trim();
  if (!text) return Promise.resolve({ ok: false, error: 'The command is empty.' });
  if (text.length > MAX_COMMAND) return Promise.resolve({ ok: false, error: 'The command is longer than 16000 characters.' });
  const chosen = resolveShell(inferShell(shell, text));
  const timeout = Math.min(MAX_TIMEOUT_MS, Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  const workdir = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : process.cwd();
  const childEnv = chosen.isNode ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(chosen.file, chosen.args(text), {
      cwd: workdir,
      windowsHide: true,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
    });
    const killTree = () => new Promise((done) => {
      if (process.platform === 'win32' && child.pid) {
        try {
          const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          const cap = setTimeout(() => {
            try { child.kill(); } catch { /* already gone */ }
            done();
          }, 2500);
          cap.unref?.();
          const settle = () => { clearTimeout(cap); done(); };
          killer.once('close', settle);
          killer.once('error', () => {
            try { child.kill(); } catch { /* already gone */ }
            settle();
          });
          return;
        } catch {
          try { child.kill(); } catch { /* already gone */ }
        }
      } else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        if (child.exitCode === null && child.signalCode === null) {
          const cap = setTimeout(done, 500);
          cap.unref?.();
          child.once('close', () => { clearTimeout(cap); done(); });
          return;
        }
      }
      done();
    });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      killTree().then(() => {
        finish({ ok: false, error: `The command timed out after ${timeout} ms.`, stdout: clip(stdout), stderr: clip(stderr), shell: chosen.file });
      });
    }, timeout);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length <= MAX_OUTPUT + 4096) stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length <= MAX_OUTPUT + 4096) stderr += String(chunk);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, error: String(err?.message || err).slice(0, 200), shell: chosen.file });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish({
        ok: code === 0,
        exitCode: code,
        stdout: clip(stdout),
        stderr: clip(stderr),
        shell: chosen.file,
      });
    });
  });
}
