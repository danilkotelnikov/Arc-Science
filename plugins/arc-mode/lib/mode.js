// arc-mode 0.1.0 (2026-11-07): the mode store, the list of what is installed, and the measured results. No arc imports here, so node can test it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = (v, fallback) => (v && v.trim()) || fallback;

export function homes(env = process.env, home = os.homedir()) {
  return {
    home,
    arc: dir(env.ARC_HOME, path.join(home, '.arc')),
    claude: dir(env.CLAUDE_CONFIG_DIR, path.join(home, '.claude')),
    harness: dir(env.ARC_HARNESS, path.join(home, 'arc-harness')),
  };
}

const modeFile = (h) => path.join(h.arc, 'arc-mode', 'mode.json');

/** Off when the file is missing or unreadable, so a broken file never adds rules to a prompt. */
export function readMode(h) {
  try { return JSON.parse(fs.readFileSync(modeFile(h), 'utf8')).on === true; } catch { return false; }
}

export function writeMode(h, on) {
  const f = modeFile(h);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + '.new', JSON.stringify({ on }) + '\n');
  fs.renameSync(f + '.new', f);
}

const rulesFile = (h) => path.join(h.harness, 'shared', 'rules', 'common.md');

/** The text for the system prompt: the written rules while the mode is on, and nothing while it is off. */
export function promptText(h) {
  if (!readMode(h)) return '';
  try { return fs.readFileSync(rulesFile(h), 'utf8'); } catch { return ''; }
}

const SCRIPT = /"([^"]+\.(?:mjs|cjs|js|py))"|(\S+\.(?:mjs|cjs|js|py))(?=\s|$)/;

/** The script of a hook command, or null for an inline command. */
export function hookScript(command) {
  const m = String(command).match(SCRIPT);
  return m ? m[1] || m[2] : null;
}

/**
 * What the mode contains, read from disk on every call. Only names, events and home-relative paths leave this
 * function: the settings file can hold other values, so its raw commands and fields never reach the browser.
 */
export function inventory(h) {
  const tilde = (f) => {
    const rel = path.relative(h.home, f);
    return rel.startsWith('..') || path.isAbsolute(rel) ? path.basename(f) : '~/' + rel.split(path.sep).join('/');
  };
  const hooks = new Map();
  let hooksRead = true;
  try {
    const conf = JSON.parse(fs.readFileSync(path.join(h.claude, 'settings.json'), 'utf8'));
    for (const [event, groups] of Object.entries(conf.hooks ?? {})) {
      for (const hook of groups.flatMap((g) => g.hooks ?? [])) {
        const f = hookScript(hook.command ?? '');
        if (!f) continue;
        const name = path.basename(f).replace(/\.\w+$/, '');
        const row = hooks.get(name) ?? { name, file: tilde(f), installed: fs.existsSync(f), events: [] };
        if (!row.events.includes(event)) row.events.push(event);
        hooks.set(name, row);
      }
    }
  } catch { hooksRead = false; }
  let skills = [];
  try { skills = fs.readdirSync(path.join(h.claude, 'skills')).filter((n) => !n.startsWith('.')).sort(); } catch { /* no skills folder */ }
  return {
    rules: { file: 'shared/rules/common.md', installed: fs.existsSync(rulesFile(h)) },
    hooks: [...hooks.values()].sort((a, b) => a.name.localeCompare(b.name)),
    skills,
    hooksRead,
  };
}

/** The route: a boolean "on" sets the mode, and any other body only reads. */
export async function serve(request, h) {
  const body = await request.json().catch(() => ({}));
  if (typeof body?.on === 'boolean') writeMode(h, body.on);
  return { ok: true, on: readMode(h), inventory: inventory(h) };
}
