// arc-mode 0.1.0 (2026-11-07): the mode store, the list of what is installed, and the measured results. No arc imports here, so node can test it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { composeArcMainSystemPrompt } from '../../arc-core/lib/session-policy.js';
import { loadWorkflowState, saveWorkflowState } from '../../arc-core/lib/workflow.js';
import { readArtexPackInventory } from '../../arc-core/lib/artex-policy.js';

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

const RULE_FILES = ['common.md', 'engineering.md', 'security.md', 'figures.md', 'cofolding.md', 'routing.md', 'research.md'];
const rulesFile = (h) => path.join(h.harness, 'shared', 'rules', 'common.md');
const redteamPackFile = (h) => path.join(h.arc, 'redteam', 'pack.json');

const SAFE_ID_RE = /^[a-z0-9._-]{1,48}$/i;
const SAFE_STATE_SET = new Set(['installed', 'missing', 'web']);

function readRedteamPackInventory(h) {
  const base = {
    file: '~/.arc/redteam/pack.json',
    installed: false,
    reference: 'https://www.offsitedark.com/tools',
    iocFeed: 'https://darkwebinformer.com/ioc-feed/',
    publicRss: 'https://darkwebinformer.com/rss/',
    states: { total: 22, installed: 0, web: 0, missing: 0 },
    tools: [],
  };
  try {
    const raw = JSON.parse(fs.readFileSync(redteamPackFile(h), 'utf8'));
    if (!raw || typeof raw !== 'object') return base;
    const tools = Array.isArray(raw.tools)
      ? raw.tools
        .filter((t) => t && SAFE_ID_RE.test(String(t.id || '')))
        .slice(0, 30)
        .map((t) => ({
          id: String(t.id),
          state: SAFE_STATE_SET.has(String(t.state || '')) ? String(t.state) : 'missing',
        }))
      : [];
    const computed = tools.reduce(
      (acc, t) => {
        acc[t.state] = (acc[t.state] || 0) + 1;
        return acc;
      },
      { installed: 0, web: 0, missing: 0 },
    );
    const useComputed = tools.length > 0 && tools.length === Number(raw.states?.total);
    return {
      ...base,
      installed: true,
      states: useComputed
        ? { total: tools.length, ...computed }
        : {
          total: Number(raw.states?.total) > 0 ? Number(raw.states.total) : tools.length || 22,
          installed: Number(raw.states?.installed) >= 0 ? Number(raw.states.installed) : computed.installed,
          web: Number(raw.states?.web) >= 0 ? Number(raw.states.web) : computed.web,
          missing: Number(raw.states?.missing) >= 0 ? Number(raw.states.missing) : computed.missing,
        },
      tools,
    };
  } catch {
    return base;
  }
}

/** The text for the system prompt: the written rules while the mode is on, and nothing while it is off. */
export function promptText(h) {
  if (!readMode(h)) return '';
  try {
    if (!fs.existsSync(rulesFile(h))) return '';
    const rulesDir = path.join(h.harness, 'shared', 'rules');
    const parts = [];
    for (const file of RULE_FILES) {
      const full = path.join(rulesDir, file);
      if (fs.existsSync(full)) {
        const txt = fs.readFileSync(full, 'utf8');
        if (txt) parts.push(txt);
      }
    }
    return parts.join('\n\n');
  } catch {
    return '';
  }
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
    sessionPolicy: {
      dir: '~/.arc/policy',
      tool: 'arc_session_policy',
      cli: 'arc policy',
      layers: 5,
      planes: 7,
      modes: ['new', 'existing', 'resumed', 'compacted'],
      off: fs.existsSync(path.join(h.arc, 'policy', 'off')),
      customPrompt: fs.existsSync(path.join(h.arc, 'policy', 'prompt.md')),
    },
    routingPolicy: {
      alwaysOn: true,
      progressiveTools: false,
      sources: [
        'https://www.offsitedark.com/tools',
        'https://darkwebinformer.com/ioc-feed/',
        'https://darkwebinformer.com/rss/',
        'https://docs.docker.com/sandboxes/',
        'http://127.0.0.1:29483',
      ],
      tools: [
        'arc_session_policy',
        'sandboxes_swarm_launch',
        'sandboxes_accounts',
        'sandboxes_stacks',
        'redteam_catalog',
        'redteam_ioc_feed',
        'redteam_blue_triage',
        'redteam_trust_boundary_gate',
        'web_metasearch',
        'archer_observe',
        'skydive_observe',
        'donut_observe',
        'web_analyze',
        'science_deliver',
      ],
    },
    redteamPack: readRedteamPackInventory(h),
    artex: readArtexPackInventory(h.arc, { env: process.env, home: h.home }),
    hooks: [...hooks.values()].sort((a, b) => a.name.localeCompare(b.name)),
    skills,
    hooksRead,
  };
}

function writeArtexEnabled(h, enabled) {
  const wfFile = path.join(h.arc, 'workflow', 'state.json');
  const cur = loadWorkflowState(wfFile, {});
  saveWorkflowState(wfFile, {
    persistent: cur.persistent || !enabled,
    flags: { ...cur.flags, artex: Boolean(enabled) },
  });
}

/** The route: boolean "on" sets the mode, boolean "artex" toggles the ARTEX platform flag, action "generate_policy" composes a session prompt, and any other body reads. */
export async function serve(request, h) {
  const body = await request.json().catch(() => ({}));
  if (typeof body?.on === 'boolean') writeMode(h, body.on);
  if (typeof body?.artex === 'boolean') writeArtexEnabled(h, body.artex);
  if (body?.action === 'generate_policy') {
    const generatedPolicy = composeArcMainSystemPrompt({
      arcHome: h.arc,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
      sessionMode: typeof body.sessionMode === 'string' ? body.sessionMode : 'new',
      domain: typeof body.domain === 'string' ? body.domain : '',
      model: typeof body.model === 'string' ? body.model : '',
      effort: typeof body.effort === 'string' ? body.effort : '',
      persistRecord: Boolean(body.sessionId),
    });
    return { ok: true, on: readMode(h), inventory: inventory(h), generatedPolicy };
  }
  return { ok: true, on: readMode(h), inventory: inventory(h) };
}
