// Install or roll back the Arc Harness build in the app folder.
//   node tools/install.mjs install      swap in build/app.asar, brand icons, switch the update feed off
//   node tools/install.mjs rollback     put every pristine file back
//   node tools/install.mjs status       say which one is installed
// The pristine files in pristine/ are never touched. A swap is a rename, so a running app keeps its open copy until it restarts.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { arcText } from '../lib/arcnames.mjs';
import { makeArcCopy, homeRewrite } from '../lib/arcunpacked.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The app folder was called "DeepSeek Harness" before the rename. Look for the archive under both names, so a
// build can still be installed after the rename, and an old name does not send the build to a folder nobody runs.
function findResources() {
  if (process.env.ARC_RESOURCES) return process.env.ARC_RESOURCES;
  const base = path.join(process.env.LOCALAPPDATA || '', 'Programs');
  for (const name of ['Arc Harness', 'DeepSeek Harness']) {
    const dir = path.join(base, name, 'resources');
    if (fs.existsSync(path.join(dir, 'app.asar'))) return dir;
  }
  return path.join(base, 'Arc Harness', 'resources');
}
function checkHostExecutable(resourcesDir) {
  const appDir = path.dirname(resourcesDir);
  const found = ['Arc Harness.exe', 'DeepSeek Harness.exe'].find((n) => fs.existsSync(path.join(appDir, n)));
  return { appDir, found: found ? path.join(appDir, found) : null };
}
const res = findResources();
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const pristineSums = Object.fromEntries(
  fs.readFileSync(path.join(root, 'pristine', 'SHA256SUMS.txt'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => { const [h, n] = l.trim().split(/\s+\*?/); return [n, h]; }),
);
const live = (n) => path.join(res, n);
const pristine = (n) => path.join(root, 'pristine', n);
const sweepStale = (dir) => {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    if (/\.(?:arc-backup|stale-\d+)$/.test(f)) {
      try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); } catch { /* still open */ }
    }
  }
};
const swap = (from, to) => {
  const tmp = to + '.arc-new';
  fs.copyFileSync(from, tmp);
  try {
    fs.renameSync(tmp, to);
  } catch (e) {
    if (['EPERM', 'EBUSY', 'EACCES'].includes(e.code) && fs.existsSync(to)) {
      const stale = `${to}.stale-${Date.now()}`;
      let movedTarget = false;
      try {
        fs.renameSync(to, stale);
        movedTarget = true;
        fs.renameSync(tmp, to);
      } catch {
        if (movedTarget && !fs.existsSync(to) && fs.existsSync(stale)) {
          try { fs.renameSync(stale, to); } catch {}
        }
        const pending = `${to}.pending`;
        try { fs.rmSync(pending, { force: true }); } catch {}
        fs.renameSync(tmp, pending);
        console.log(`staged ${path.basename(pending)} (live ${path.basename(to)} is open in running app; swap completes on restart)`);
        sweepStale(path.dirname(to));
        return false;
      }
    } else {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }
  try { fs.rmSync(`${to}.pending`, { force: true }); } catch {}
  sweepStale(path.dirname(to));
  return true;
};

// The build keeps its data in ~/.arc (or ARC_HOME). The first install makes a clean-room copy of the old ~/.dsh there
// (lib/arcunpacked.mjs: Arc names in settings, profiles, local plugins and skills; conversations, logs and keys byte for byte)
// and leaves ~/.dsh untouched, so a rollback finds the original data where the original app expects it.
// A ~/.arc without profiles (for example only the arc-hoh ledger) still gets the copy; the files already there win.
export function migrateHome(home = process.env.ARC_HOME?.trim() || path.join(os.homedir(), '.arc'), old = path.join(os.homedir(), '.dsh')) {
  if (fs.existsSync(path.join(home, 'profiles')) || !fs.existsSync(old)) return console.log('data folder:', home, fs.existsSync(home) ? '(already there)' : '(new)');
  const tmp = home + '.arc-new';
  if (fs.existsSync(tmp)) throw new Error('an unfinished copy is in the way: ' + tmp + '; look at it, then remove it');
  let st;
  try { st = makeArcCopy(old, tmp, { rewrite: homeRewrite(old), link: false }); }
  catch (err) { fs.rmSync(tmp, { recursive: true, force: true }); throw err; } // ~/.dsh stays as it was, and the next install can try again
  if (fs.existsSync(home)) {
    for (const e of fs.readdirSync(home)) fs.cpSync(path.join(home, e), path.join(tmp, e), { recursive: true, force: true });
    const staleHome = `${home}.stale-${Date.now()}`;
    fs.renameSync(home, staleHome);
    fs.renameSync(tmp, home);
    fs.rmSync(staleHome, { recursive: true, force: true });
  } else {
    fs.renameSync(tmp, home);
  }
  console.log(`data folder: ${old} copied to ${home} (${st.copied} files, ${st.rewritten} rewritten, ${st.renamed} names changed); ${old} stays as it was`);
  for (const l of st.skippedLinks) console.log('  not copied (a link):', l);
}

// Refresh any first-party plugins inside ~/.arc/local-plugins and ~/.arc/profiles/*/node_modules so profile copies never shadow a newer app.asar.
export function syncInstalledProfilePlugins(home = process.env.ARC_HOME?.trim() || path.join(os.homedir(), '.arc')) {
  const profilesDir = path.join(home, 'profiles');
  const localPluginsDir = path.join(home, 'local-plugins');
  const pluginsDir = path.join(root, 'plugins');
  if (!fs.existsSync(pluginsDir)) return 0;
  const repoPlugins = fs.readdirSync(pluginsDir).filter((d) => fs.existsSync(path.join(pluginsDir, d, 'package.json')));
  let refreshed = 0;
  const syncTarget = (src, dst, createMissing = false) => {
    if (!createMissing && !fs.existsSync(dst)) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.arc-new`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.cpSync(src, tmp, {
      recursive: true,
      filter: (s) => !/[\\/](?:test|_scratch|node_modules|__pycache__)(?:[\\/]|$)/.test(s.slice(src.length)),
    });
    if (fs.existsSync(dst)) {
      const stale = `${dst}.stale-${Date.now()}`;
      let moved = false;
      try {
        fs.renameSync(dst, stale);
        moved = true;
        fs.renameSync(tmp, dst);
      } catch (e) {
        if (moved && !fs.existsSync(dst) && fs.existsSync(stale)) {
          try { fs.renameSync(stale, dst); } catch {}
        }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
        throw e;
      }
      try { fs.rmSync(stale, { recursive: true, force: true }); } catch {}
    } else {
      fs.renameSync(tmp, dst);
    }
    sweepStale(path.dirname(dst));
    refreshed += 1;
  };
  for (const plug of repoPlugins) {
    syncTarget(path.join(pluginsDir, plug), path.join(localPluginsDir, plug), true);
  }
  if (fs.existsSync(profilesDir)) {
    for (const prof of fs.readdirSync(profilesDir)) {
      const nm = path.join(profilesDir, prof, 'node_modules');
      if (!fs.existsSync(nm)) continue;
      for (const plug of repoPlugins) {
        const src = path.join(pluginsDir, plug);
        for (const dst of [path.join(nm, plug), path.join(nm, '@arc-harness', plug)]) {
          syncTarget(src, dst, false);
        }
      }
    }
  }
  return refreshed;
}

// Install compiled pure-Rust workspace binaries into <appDir>/bin, ~/.arc/bin, and %LOCALAPPDATA%/Programs/ArcGateway/arc-gateway.exe.
export function installNativeBinaries({
  home = process.env.ARC_HOME?.trim() || path.join(os.homedir(), '.arc'),
  appDir = path.dirname(res),
  gatewayDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'ArcGateway'),
} = {}) {
  const rustDir = path.join(root, 'build', 'rust');
  if (!fs.existsSync(rustDir)) return 0;
  const ext = process.platform === 'win32' ? '.exe' : '';
  const stems = [
    'arc',
    'arc-validators',
    'arc-runtime',
    'arc-ui',
    'arc-gateway-rs',
    'arc-kit-mcp',
    'archer',
    'donut-browser-daemon',
    'donutbrowser',
  ];
  const appBin = path.join(appDir, 'bin');
  const homeBin = path.join(home, 'bin');
  fs.mkdirSync(appBin, { recursive: true });
  fs.mkdirSync(homeBin, { recursive: true });
  let installed = 0;
  const placeExe = (src, dst) => {
    const tmp = `${dst}.arc-new`;
    fs.copyFileSync(src, tmp);
    try {
      fs.renameSync(tmp, dst);
    } catch (e) {
      if (['EPERM', 'EBUSY', 'EACCES'].includes(e.code) && fs.existsSync(dst)) {
        const stale = `${dst}.stale-${Date.now()}`;
        let movedDst = false;
        try {
          fs.renameSync(dst, stale);
          movedDst = true;
          fs.renameSync(tmp, dst);
        } catch {
          if (movedDst && !fs.existsSync(dst) && fs.existsSync(stale)) {
            try { fs.renameSync(stale, dst); } catch {}
          }
          const pending = `${dst}.pending`;
          try { fs.rmSync(pending, { force: true }); } catch {}
          fs.renameSync(tmp, pending);
          console.log(`staged ${path.basename(pending)} (live ${path.basename(dst)} is locked; completes on restart)`);
          return;
        }
      } else {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
    }
    installed += 1;
  };
  for (const stem of stems) {
    const file = `${stem}${ext}`;
    const src = path.join(rustDir, file);
    if (!fs.existsSync(src)) continue;
    placeExe(src, path.join(appBin, file));
    placeExe(src, path.join(homeBin, file));
    if (stem === 'arc-gateway-rs' && process.platform === 'win32') {
      fs.mkdirSync(gatewayDir, { recursive: true });
      placeExe(src, path.join(gatewayDir, `arc-gateway${ext}`));
      sweepStale(gatewayDir);
    }
  }
  const manifestSrc = path.join(rustDir, 'RELEASE-MANIFEST.json');
  if (fs.existsSync(manifestSrc)) {
    try { fs.copyFileSync(manifestSrc, path.join(appBin, 'RELEASE-MANIFEST.json')); } catch {}
    try { fs.copyFileSync(manifestSrc, path.join(homeBin, 'RELEASE-MANIFEST.json')); } catch {}
  }
  try { fs.rmSync(path.join(homeBin, 'SHA256SUMS.txt'), { force: true }); } catch {}
  sweepStale(appBin);
  sweepStale(homeBin);
  return installed;
}

// Idempotently register mcp-archer (~/.arc/bin/archer[.exe] mcp) in ~/.arc/profiles/desktop/cordis.patch.yml
// without altering any existing user credentials, headers, or model configurations.
export function ensureDesktopArcherMcp(home = process.env.ARC_HOME?.trim() || path.join(os.homedir(), '.arc')) {
  const patchFile = path.join(home, 'profiles', 'desktop', 'cordis.patch.yml');
  if (!fs.existsSync(patchFile)) return false;
  let raw = fs.readFileSync(patchFile, 'utf8');
  let changed = false;
  if (/progressiveTools:\s*true\b/.test(raw)) {
    raw = raw.replace(/progressiveTools:\s*true\b/g, 'progressiveTools: false');
    changed = true;
  }
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  if (!/^\s*-\s*id:\s*mcp-archer\b/m.test(raw)) {
    const exe = path.join(home, 'bin', process.platform === 'win32' ? 'archer.exe' : 'archer');
    const stanza = [
      '    - id: mcp-archer',
      "      name: '@arc-harness/arc-mcp-client'",
      '      config:',
      '        serverName: archer',
      '        transport: stdio',
      `        command: ${exe}`,
      '        args:',
      '          - mcp',
      '        toolCallTimeoutMs: 120000',
    ].join(eol);
    const lines = raw.split(/\r?\n/);
    const insertIdx = lines.findIndex((line, idx) => (
      /^- insert:\s*$/.test(line)
      && idx + 1 < lines.length
      && /^\s{4}-\s+id:\s+mcp-/.test(lines[idx + 1])
    ));
    if (insertIdx !== -1) {
      lines.splice(insertIdx + 1, 0, stanza);
      raw = lines.join(eol);
      changed = true;
    }
  }
  // Retire legacy Playwright mcp-browser stanza in favor of pure-Rust mcp-archer (Arc Donut + Skydive).
  const legacyBrowserRe = /^(\s{4}-\s+id:\s+mcp-browser\r?\n\s{6}name:\s+'@arc-harness\/arc-mcp-client'\r?\n)(?!\s{6}disabled:\s+true\b)/m;
  if (legacyBrowserRe.test(raw)) {
    raw = raw.replace(legacyBrowserRe, `$1      disabled: true${eol}`);
    changed = true;
  }
  const windowsMcpRe = /^(\s{4}-\s+id:\s+mcp-windows\r?\n\s{6}name:\s+'@arc-harness\/arc-mcp-client'\r?\n)(?!\s{6}disabled:\s+true\b)/m;
  if (windowsMcpRe.test(raw)) {
    raw = raw.replace(windowsMcpRe, `$1      disabled: true${eol}`);
    changed = true;
  }
  if (!changed) return false;
  const tmp = `${patchFile}.arc-new`;
  fs.writeFileSync(tmp, raw, 'utf8');
  fs.renameSync(tmp, patchFile);
  return true;
}

export async function ensureSecurityAndThreatIntelState(home = process.env.ARC_HOME?.trim() || path.join(os.homedir(), '.arc')) {
  const donutDir = path.join(home, 'donut');
  const profilesFile = path.join(donutDir, 'profiles.json');
  fs.mkdirSync(donutDir, { recursive: true });
  let store = { version: 1, profiles: [] };
  let profilesCorrupt = false;
  if (fs.existsSync(profilesFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(profilesFile, 'utf8'));
      if (parsed && Array.isArray(parsed.profiles)) {
        store = parsed;
      } else {
        profilesCorrupt = true;
      }
    } catch {
      profilesCorrupt = true;
    }
    if (profilesCorrupt) {
      try { fs.copyFileSync(profilesFile, `${profilesFile}.corrupt-${Date.now()}.bak`); } catch {}
      console.warn(`warning: preserving unreadable ${profilesFile} without overwrite`);
    }
  }
  const romans = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];
  const now = new Date();
  const romanDate = `${now.getUTCDate()}.${romans[now.getUTCMonth()] || 'XII'}.${now.getUTCFullYear()}`;
  let profilesChanged = false;
  if (!profilesCorrupt) {
    if (!store.profiles.some((p) => p && p.id === 'persistent')) {
      store.profiles.unshift({
        id: 'persistent',
        name: 'persistent',
        label: 'Persistent Arc Donut Profile',
        class: 'persistent',
        headless: false,
        running: false,
        lastUrl: 'http://127.0.0.1:10108/ui',
        origins: [],
        cookies: [],
        updatedRoman: romanDate,
      });
      profilesChanged = true;
    }
    if (!store.profiles.some((p) => p && p.id === 'darkwebinformer')) {
      store.profiles.push({
        id: 'darkwebinformer',
        name: 'Dark Web Informer IOC Feed',
        label: 'Threat Intel & IOC Feed',
        class: 'threat-intel',
        headless: false,
        running: false,
        lastUrl: 'https://darkwebinformer.com/ioc-feed/',
        origins: ['https://darkwebinformer.com'],
        cookies: [],
        updatedRoman: romanDate,
      });
      profilesChanged = true;
    }
    if (!store.profiles.some((p) => p && p.id === 'tor')) {
      store.profiles.push({
        id: 'tor',
        name: 'tor',
        label: 'Tor Onion Research Profile',
        class: 'tor',
        headless: true,
        running: false,
        lastUrl: 'http://2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion/',
        origins: [],
        cookies: [],
        updatedRoman: romanDate,
      });
      profilesChanged = true;
    }
  }
  if (profilesChanged) {
    const tmp = `${profilesFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, profilesFile);
  }
  // Replace legacy Playwright browser-mcp-launcher.mjs with pure-Rust Arc Donut launcher
  const donutLauncherSrc = path.join(root, 'tools', 'donut-browser-launcher.mjs');
  if (fs.existsSync(donutLauncherSrc)) {
    const launcherDst = path.join(home, 'browser-mcp-launcher.mjs');
    const tmpLauncher = `${launcherDst}.${process.pid}.tmp`;
    fs.copyFileSync(donutLauncherSrc, tmpLauncher);
    fs.renameSync(tmpLauncher, launcherDst);
  }
  // Rework ~/.arc/skills/persistent-browser/SKILL.md from legacy Playwright MCP onto pure-Rust Arc Donut
  const persistentSkillDir = path.join(home, 'skills', 'persistent-browser');
  fs.mkdirSync(persistentSkillDir, { recursive: true });
  const persistentSkillDoc = [
    '---',
    'name: persistent-browser',
    'description: Operate persistent isolated Arc Donut browser profiles through pure-Rust Archer MCP (donut_profiles, donut_run, donut_observe, donut_act, donut_close, donut_storage_state) with Skydive (archer_windows, archer_observe, archer_act) for native Windows controls. Replaces legacy Playwright MCP.',
    '---',
    '',
    '# Persistent Arc Donut Browser',
    '',
    '1. Inspect available persistent profiles first with `donut_profiles` (`persistent`, `personal`, `a2api`, `darkwebinformer`, `research`, `tor`) and inspect session readiness with `donut_storage_state` (cookie values stay redacted).',
    '2. Default authenticated workflows to `profileId: "persistent"` (stored under `~/.arc/donut/profiles/persistent`) or the dedicated service profile (`a2api` for Google, `darkwebinformer` for IOC feeds). Keep cookies and localStorage inside the Arc Donut profile directory; never export raw cookies into chat, memory, logs, or source files.',
    '3. Call `donut_run` to open a profile, then `donut_observe` to capture snapshot-scoped `d<seq>:<index>` tokens and compact ARIA/DOM state over loopback CDP, then execute multi-step form fills, clicks, navigation, and extractions in one compiled `donut_act` call. Close idle profiles with `donut_close`.',
    '4. Reuse the open tab and persistent Arc Donut session; never re-enter populated fields or resubmit an ambiguous payment or submission before re-reading page state with `donut_observe`.',
    '5. Use Archer Skydive (`archer_windows`, `archer_observe`, `archer_act`) for native Windows dialogs and non-DOM surfaces.',
    '6. Stop at CAPTCHA, SMS, phone, TOTP, passkey, recovery, card authorization, 3DS, and purchase confirmation. Ask Danil to complete the check directly; never claim to bypass it.',
    '7. Do not create an account, buy a number, authorize a payment, submit a bounty, or purchase a subscription without Danil approval for that action.',
    '8. Use Arc Crawler (`web_search`, `web_fetch`, `web_metasearch`, `research_buried`, `tor_status`) for public and buried research. Use Donut profile `tor` for instrumented `.onion` browsing through local Tor SOCKS. Closed groups need an already authenticated `persistent` or `personal` profile after `donut_storage_state`. Do not create accounts, export cookies, or bypass login.',
    '',
  ].join('\n');
  const skillFile = path.join(persistentSkillDir, 'SKILL.md');
  const tmpSkill = `${skillFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmpSkill, persistentSkillDoc, 'utf8');
  fs.renameSync(tmpSkill, skillFile);
  const { syncRedteamPackDescriptor } = await import('../plugins/arc-redroom/lib/redteam-stack.mjs');
  const { syncArtexPlatformDescriptor } = await import('../plugins/arc-core/lib/artex-policy.js');
  syncArtexPlatformDescriptor({ arcHome: home });
  return syncRedteamPackDescriptor({ arcHome: home });
}

// The folder beside the archive: the original (with its dsh folder) moves into pristine/ (same drive, so a rename),
// and the Arc copy from the build (hard links and rewritten texts) takes its place.
function installUnpacked() {
  const liveU = live('app.asar.unpacked'), keep = pristine('app.asar.unpacked'), built = path.join(root, 'build', 'app.asar.unpacked');
  if (!fs.existsSync(path.join(built, 'arc'))) throw new Error('no build/app.asar.unpacked/arc; run tools/build.mjs first');
  if (fs.existsSync(path.join(liveU, 'dsh'))) {
    if (fs.existsSync(keep)) throw new Error('pristine/app.asar.unpacked exists already; look before installing');
    fs.renameSync(liveU, keep);
  } else if (fs.existsSync(liveU)) {
    try {
      fs.rmSync(liveU, { recursive: true });
    } catch (e) {
      if (['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(e.code)) {
        try {
          fs.renameSync(liveU, `${liveU}.stale-${Date.now()}`);
        } catch {
          console.log('app.asar.unpacked in use by running app; keeping open side folder until restart');
          sweepStale(res);
          return false;
        }
      } else {
        throw e;
      }
    }
  }
  makeArcCopy(built, liveU, { rewrite: () => false });
  sweepStale(res);
  return true;
}

// The command and skill files of the runtime: dsh.cmd becomes arc.cmd, old names in their texts move to Arc.
// Every original goes to pristine/runtime first; pristine/runtime-plan.json lists what changed, for the rollback.
const RT = ['runtime/cli', 'runtime/office-skills', 'runtime/bin'];
function installRuntime() {
  const planFile = pristine('runtime-plan.json');
  const plan = fs.existsSync(planFile) ? JSON.parse(fs.readFileSync(planFile, 'utf8')) : [];
  const done = new Set(plan.map((x) => x.rel));
  const files = [];
  for (const r of RT) if (fs.existsSync(live(r))) (function walk(rel) {
    for (const e of fs.readdirSync(live(rel), { withFileTypes: true })) { const p = rel + '/' + e.name; if (e.isDirectory()) walk(p); else files.push(p); }
  })(r);
  for (const rel of files) {
    if (done.has(rel)) continue;
    const buf = fs.readFileSync(live(rel));
    if (buf.includes(0)) continue; // a program, not a text
    const [t, n] = arcText(buf.toString('utf8'));
    const nn = arcText(rel)[0];
    if (!n && nn === rel) continue;
    fs.mkdirSync(path.dirname(pristine(rel)), { recursive: true });
    fs.copyFileSync(live(rel), pristine(rel));
    plan.push({ rel, nn });
    if (nn !== rel && fs.existsSync(live(nn)) && !done.has(nn)) {
      fs.mkdirSync(path.dirname(pristine(nn)), { recursive: true });
      fs.copyFileSync(live(nn), pristine(nn));
      plan.push({ rel: nn, nn });
      done.add(nn);
    }
    fs.writeFileSync(planFile, JSON.stringify(plan, null, 2)); // saved before the change, so a failed install can still roll back
    fs.mkdirSync(path.dirname(live(nn)), { recursive: true });
    fs.writeFileSync(live(nn), n ? t : buf);
    if (nn !== rel) fs.unlinkSync(live(rel));
  }
  fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
  return plan.length;
}
function rollbackRuntime() {
  const planFile = pristine('runtime-plan.json');
  if (!fs.existsSync(planFile)) return 0;
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  for (let i = plan.length - 1; i >= 0; i--) {
    const { rel, nn } = plan[i];
    const dst = live(rel);
    const tmp = `${dst}.arc-new`;
    fs.copyFileSync(pristine(rel), tmp);
    fs.renameSync(tmp, dst);
    if (nn !== rel && fs.existsSync(live(nn))) {
      try { fs.chmodSync(live(nn), 0o666); } catch {}
      fs.unlinkSync(live(nn));
    }
  }
  fs.unlinkSync(planFile);
  return plan.length;
}
function rollbackUnpacked() {
  const liveU = live('app.asar.unpacked'), keep = pristine('app.asar.unpacked');
  if (!fs.existsSync(keep)) return false;
  if (fs.existsSync(liveU)) {
    try {
      fs.rmSync(liveU, { recursive: true });
    } catch (e) {
      if (['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(e.code)) {
        fs.renameSync(liveU, `${liveU}.stale-${Date.now()}`);
      } else {
        throw e;
      }
    }
  }
  fs.renameSync(keep, liveU);
  sweepStale(res);
  return true;
}

const cmd = path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url) ? process.argv[2] : null; // imported by a test: no command
if (cmd === 'status') {
  const host = checkHostExecutable(res);
  console.log('resources folder:', res);
  console.log('host executable:', host.found || `MISSING in ${host.appDir} (quarantined or removed)`);
  const now = sha(live('app.asar'));
  const build = fs.existsSync(path.join(root, 'build', 'app.asar')) ? sha(path.join(root, 'build', 'app.asar')) : null;
  console.log(now === pristineSums['app.asar'] ? 'installed: original DeepSeek Harness archive' : now === build ? 'installed: current Arc Harness build' : 'installed: an archive that matches neither the original nor the current build');
  console.log('update feed file present:', fs.existsSync(live('app-update.yml')));
} else if (cmd === 'install') {
  for (const n of Object.keys(pristineSums)) if (sha(pristine(n)) !== pristineSums[n]) throw new Error('pristine file changed: ' + n);
  const built = path.join(root, 'build', 'app.asar');
  if (!fs.existsSync(built)) throw new Error('no build/app.asar; run tools/build.mjs first');
  const now = sha(live('app.asar'));
  const known = new Set([pristineSums['app.asar'], sha(built)]);
  const prev = path.join(root, 'build', 'INSTALLED.sha');
  if (fs.existsSync(prev)) known.add(fs.readFileSync(prev, 'utf8').trim());
  if (!known.has(now)) throw new Error('the live app.asar is neither the original nor a known Arc build; stop and look');
  migrateHome(); // first: a failed copy must not leave a new app without its data
  const syncedPlugins = syncInstalledProfilePlugins();
  const asarSwapped = swap(built, live('app.asar'));
  swap(path.join(root, 'brand', 'dist', 'icon.png'), live('icon.png'));
  swap(path.join(root, 'brand', 'dist', 'tray.ico'), live('tray.ico'));
  if (fs.existsSync(live('app-update.yml'))) fs.unlinkSync(live('app-update.yml')); // no update feed: the app checks that this file exists
  installUnpacked();
  const rt = installRuntime();
  const nativeBins = installNativeBinaries();
  const archerMcpAdded = ensureDesktopArcherMcp();
  await ensureSecurityAndThreatIntelState();
  if (asarSwapped) fs.writeFileSync(prev, sha(live('app.asar')));
  console.log('installed Arc Harness build', sha(live('app.asar')).slice(0, 16), `(side folder with Arc names; ${rt} runtime files with Arc names; ${syncedPlugins} plugin copies synced; ${nativeBins} pure-Rust binaries installed; 22 OffsiteDark + DWI IOC feed synced${archerMcpAdded ? '; mcp-archer registered' : ''})`);
} else if (cmd === 'rollback') {
  for (const n of Object.keys(pristineSums)) { swap(pristine(n), live(n)); }
  const u = rollbackUnpacked(), rt = rollbackRuntime();
  console.log('restored the original files:', Object.keys(pristineSums).join(', '), u ? '+ app.asar.unpacked' : '', rt ? `+ ${rt} runtime files` : '');
} else if (cmd !== null) {
  console.log('usage: node tools/install.mjs install | rollback | status');
  process.exit(2);
}
