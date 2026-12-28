// Regression tests for startup responsiveness, Esc themed compact shell dismissal, Taskbar/Alt+Tab window icon,
// broken-pipe EPIPE resilience, Zstd session header memoization, workspace realpath deduplication,
// unified slash-menu & Settings brand iconography (/gpt OpenAI, /muse Meta Muse, all 19 slash specs),
// and cohesive Console / Trace / Arc Donut Browser / Molecullage sidebar icons.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { openAsar } from '../lib/asar.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

function loadModuleLoaderPlugin(relPath) {
  const source = fs.readFileSync(path.join(root, relPath), 'utf8');
  let loaded;
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (m) => { loaded = m; } } },
  });
  const createElement = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  });
  const React = {
    createElement,
    Fragment: 'fragment',
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
  };
  const mod = loaded.factory((name) => (name === 'react' ? React : {}));
  return { mod, source, React };
}

function extractPathDs(svgInner) {
  return [...String(svgInner).matchAll(/<path\s+d="([^"]+)"\s*\/>/g)].map((m) => m[1]);
}

test('slash-menu icons match Settings (Flags, Connections, Models, Releases) and all 19 slash.rs specs with genuine OpenAI (/gpt) and Muse (/muse) logos', () => {
  const { mod: coreMod, source: panelSrc } = loadModuleLoaderPlugin('plugins/arc-core/ui/panel.js');
  const slashRs = fs.readFileSync(path.join(root, 'native', 'arc-runtime', 'src', 'slash.rs'), 'utf8');
  const buildSrc = fs.readFileSync(path.join(root, 'tools', 'build.mjs'), 'utf8');
  const oauthPatchSrc = fs.readFileSync(path.join(root, 'lib', 'oauth-patches.mjs'), 'utf8');

  // 1. /gpt must carry the water-tight 6-petal interwoven OpenAI blossom with open hexagonal aperture (6 symmetric A2.42 2.42 arc lobes)
  const gptPaths = extractPathDs(coreMod.kit.SLASH_ICONS['/gpt']);
  assert.equal(gptPaths.length, 6, '/gpt must render all 6 interwoven OpenAI blossom petals in Settings');
  assert.ok(gptPaths.every((d) => d.includes('A2.42 2.42 0 0 1')), 'every /gpt petal uses exact r=2.42 outer blossom arc with open aperture');

  // 2. /muse must carry the point-symmetric 3D over-under Meta Muse Mobius ribbon
  const musePaths = extractPathDs(coreMod.kit.SLASH_ICONS['/muse']);
  assert.ok(musePaths.length >= 1 && musePaths[0].startsWith('M6.95 9.35C') && musePaths[0].endsWith('9.05 6.65'), '/muse renders the symmetric Meta Muse Mobius ribbon in Settings');

  // 3. Settings -> Models OAuthProvidersSection shares the exact same OpenAI & Muse vector geometry (zero hardcoded hex)
  for (const d of gptPaths) {
    assert.ok(oauthPatchSrc.includes(JSON.stringify(d)), `oauth-patches.mjs OpenAI mark includes path ${d}`);
  }
  assert.ok(oauthPatchSrc.includes(JSON.stringify(musePaths[0])), 'oauth-patches.mjs Muse mark matches /muse SVG path');
  assert.ok(oauthPatchSrc.includes('_arcOAuthBrandSvg(row.entry.provider, 15)'), 'Settings -> Models OAuthProvidersSection renders provider brand icon');

  // 4. Settings -> Flags renders matching slash icons on all 9 workflow flag rows, and Releases uses donut icon
  for (const flagId of ['persistent', 'swarm', 'preqa', 'plan', 'free', 'artex', 'defsec', 'offsec', 'science']) {
    assert.ok(panelSrc.includes(`${flagId}:`), `FLAG_ICON_KEY maps workflow flag ${flagId}`);
  }
  assert.ok(panelSrc.includes('FLAG_ICON_KEY[item.id]') && panelSrc.includes('id === "donut" ? "donut"'), 'FlagsPage and ReleasesBody wire matching workflow/donut icons');

  // 5. Stroke-width parity between Settings .ak-ic and slash-menu _arcSlashCommandIcon
  assert.ok(panelSrc.includes('stroke-width:1.2') && buildSrc.includes('strokeWidth: 1.2,'), 'Settings and slash-menu icons share strokeWidth 1.2');

  // 6. All 7 Settings workflow commands match tools/build.mjs and native slash.rs
  for (const cmd of ['/muse', '/gpt', '/goal', '/plan', '/grill-me', '/boost', '/learn']) {
    const key = cmd.slice(1);
    const panelPaths = extractPathDs(coreMod.kit.SLASH_ICONS[cmd]);
    assert.ok(panelPaths.length >= 1, `${cmd} has path data in panel.js`);
    for (const d of panelPaths) {
      assert.ok(buildSrc.includes(JSON.stringify(d)), `tools/build.mjs _ARC_SLASH_SVG_PATHS["${key}"] includes path ${d}`);
      assert.ok(slashRs.includes(JSON.stringify(d)), `native slash.rs "${key}" includes path ${d}`);
    }
  }

  // 7. All 19 slash_command_specs() in slash.rs have exact path parity in tools/build.mjs, and artex differs from preqa
  const rsSpecs = [...slashRs.matchAll(/SlashCommandSpec\s*\{\s*name:\s*"([^"]+)"[\s\S]*?svg_paths:\s*&\[([\s\S]*?)\]\s*,?\s*\}/g)];
  assert.equal(rsSpecs.length, 19, 'slash.rs defines all 19 SlashCommandSpec entries');
  for (const [, name, rawPaths] of rsSpecs) {
    const paths = [...rawPaths.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(paths.length >= 1, `slash.rs "${name}" has paths`);
    for (const d of paths) {
      assert.ok(buildSrc.includes(JSON.stringify(d)), `tools/build.mjs includes slash.rs "${name}" path ${d}`);
    }
  }
  assert.ok(!buildSrc.includes('"artex": ["M8 1.8 13 3.6v4.1c0 3-2 5.3-5 6.5-3-1.2-5-3.5-5-6.5V3.6Z", "M5.8 8l1.6 1.6 2.9-3.2"]'), 'artex uses distinct reticle-shield glyph instead of duplicating preqa');
});

test('sidebar icons for Console, Trace, Browser (Donut), and Molecullage form a distinct, centered vector family', () => {
  const coreIconSvg = fs.readFileSync(path.join(root, 'plugins', 'arc-core', 'icon.svg'), 'utf8');
  const hohIconSvg = fs.readFileSync(path.join(root, 'plugins', 'arc-hoh', 'icon.svg'), 'utf8');
  const molIconSvg = fs.readFileSync(path.join(root, 'plugins', 'arc-molecullage', 'icon.svg'), 'utf8');
  const buildSrc = fs.readFileSync(path.join(root, 'tools', 'build.mjs'), 'utf8');

  assert.ok(!coreIconSvg.includes('M12 3.5v17M3.5 12h17'), 'Console icon replaces legacy crosshair circle');
  assert.ok(!coreIconSvg.includes('M7 9.5 10.2 12 7 14.5'), 'Console icon uses split operator cockpit without colliding with New terminal >_');
  assert.ok(coreIconSvg.includes('M8.5 3.5v17') && coreIconSvg.includes('cx="18.2" cy="15"'), 'Console icon renders split control rail and live status node');

  const hohClient = fs.readFileSync(path.join(root, 'plugins', 'arc-hoh', 'lib', 'client.js'), 'utf8');
  assert.ok(!hohClient.includes('M4 5v6M5.3 4.3l5.4 2.9'), 'Trace sidebar tab replaces legacy Android-share triangle');
  assert.ok(!hohIconSvg.includes('M12 3.5L20.5 12L12 20.5'), 'arc-hoh icon.svg matches the reworked ledger DAG');

  const molClient = fs.readFileSync(path.join(root, 'plugins', 'arc-molecullage', 'lib', 'client.js'), 'utf8');
  assert.ok(!molClient.includes('points: "12 3 20 7.5'), 'Molecullage sidebar tab replaces legacy hex-nut polygon');
  assert.ok(molIconSvg.includes('cx="12" cy="2.45"') && molIconSvg.includes('cx="20.25" cy="16.8"') && molIconSvg.includes('cx="3.75" cy="16.8"'), 'Molecullage icon uses symmetric C3v 1,3,5-coordinated aromatic ring');
  assert.doesNotMatch(molClient, /#[0-9a-f]{3,8}\b/i, 'Molecullage client keeps pure currentColor');
  assert.doesNotMatch(molIconSvg, /#[0-9a-f]{3,8}\b/i, 'Molecullage icon.svg keeps pure currentColor');

  assert.ok(buildSrc.includes('M13.35 5.8A5.8 5.8 0 1 1 10.2 2.65A2.5 2.5 0 0 0 13.35 5.8Z'), 'Arc Donut icon renders bite-cutout torus silhouette');
});

const asarPath = path.join(root, 'build', 'app.asar');

test('built app.asar wires EPIPE guards, parallel boot, session header cache, workspace batch realpath, Taskbar/Alt+Tab icon, and themed Esc compact shell', { skip: !fs.existsSync(asarPath) && 'build/app.asar is local-only' }, async () => {
  const built = openAsar(asarPath);
  const get = (p) => {
    const f = built.byPath.get(p);
    return f ? built.read(f).toString('utf8') : '';
  };

  // 1. Electron main process: EPIPE stdio guards, parallel Promise.all([navigateMain, backend.start]), themed backgroundColor, Taskbar/Alt+Tab icon, self-detaching Esc
  const mainJs = get('lib/main.js');
  assert.ok(mainJs.includes('_arcErr.code === "EPIPE"'), 'main.js guards process.stdout and process.stderr against EPIPE crashes');
  assert.ok(mainJs.includes('backgroundColor: nativeTheme.shouldUseDarkColors ? "#171614" : "#faf9f6"'), 'main.js sets themed BrowserWindow backgroundColor');
  assert.ok(/Promise\.all\(\[\s*navigateMain\(applicationUrl\),\s*backend\.start\(/.test(mainJs), 'main.js parallelizes frontend navigation with backend startup');
  assert.ok(mainJs.includes('setAppUserModelId("com.arc-science.arc-harness")'), 'main.js pins AppUserModelId');
  assert.ok(mainJs.includes('setAppDetails(') && mainJs.includes('tray.ico'), 'main.js sets BrowserWindow icon and Windows AppDetails for Taskbar & Alt+Tab');
  assert.ok(mainJs.includes('removeListener("before-input-event", _arcBootEsc)'), 'main.js detaches native Escape forwarder after boot');

  // 2. Backend startup bottlenecks: credentials-local depth:0, hmr caller-first spread, mcp-client observed bound, session-persistence header memo, workspace cwd batching
  const credLocal = get('arc/node_modules/@arc-harness/arc-credentials-local/lib/index.js');
  assert.ok(credLocal.includes('depth: 0'), 'credentials-local bounds chokidar watch to depth: 0');

  const hmrJs = get('arc/node_modules/@arc-harness/arc-hmr/lib/index.js');
  const spreadIdx = hmrJs.indexOf('...watchOptions,');
  const awfIdx = hmrJs.indexOf('awaitWriteFinish: _arcAwf,');
  assert.ok(spreadIdx > 0 && awfIdx > spreadIdx, 'arc-hmr spreads watchOptions before applying default awaitWriteFinish and ignoreInitial');

  const mcpJs = get('arc/node_modules/@arc-harness/arc-mcp-client/lib/index.js');
  assert.ok(mcpJs.includes('_arcMcpObserved') && mcpJs.includes('deferred startup rejection'), 'arc-mcp-client observes deferred connection.ready rejections');

  const spJs = get('arc/node_modules/@arc-harness/arc-session-persistence-jsonl/lib/index.js');
  assert.ok(spJs.includes('_arcHeaderMemo') && spJs.includes('session-headers-v1.json'), 'arc-session-persistence-jsonl caches Zstd generation headers keyed by size+mtimeNs');

  const wsJs = get('arc/node_modules/@arc-harness/arc-workspace/lib/index.js');
  assert.ok(wsJs.includes('_arcCwdBatch') && wsJs.includes('_arcResolveCwd'), 'arc-workspace deduplicates realpathNormalize+stat across unique session cwds');

  // 3. Behavioral execution of zZ boot screen extracted from frontend bundle (including dark-mode detection and .as-compact-shell on Esc)
  const feJs = get('arc/node_modules/@arc-harness/arc-web-frontend/dist/assets/index-BXV-oxvX.js');
  assert.ok(!feJs.includes('tRatio*0.78+pRatio*0.22'), 'removed fake 82.4% time-ratio progress formula');
  assert.ok(feJs.includes('as-compact-shell') && !feJs.includes('[data-compact="true"]{background:transparent'), 'compact mode renders themed workbench shell instead of empty transparent void');
  assert.ok(feJs.includes('l.rel="preload";l.as="script"'), 'UZ preloads script-src bundles in parallel');

  const zzStart = feJs.indexOf('var zZ=class{');
  const zzEnd = feJs.indexOf('async function EZ(', zzStart);
  assert.ok(zzStart > 0 && zzEnd > zzStart, 'located zZ class in frontend bundle');
  const zzCode = feJs.slice(zzStart, zzEnd);

  function makeDom({ prefersDark = true } = {}) {
    const winListeners = new Map();
    const docListeners = new Map();
    const mkEl = (tag) => {
      const attrs = new Map();
      const elListeners = new Map();
      const el = {
        tagName: String(tag).toUpperCase(),
        className: '',
        id: '',
        textContent: '',
        dataset: {},
        children: [],
        style: {
          props: new Map(),
          transform: '',
          setProperty(k, v) { this.props.set(k, v); },
        },
        offsetWidth: 44,
        ownerDocument: null,
        hasAttribute(k) { return attrs.has(k); },
        setAttribute(k, v) {
          attrs.set(k, String(v));
          if (k === 'data-state') this.dataset.state = String(v);
        },
        getAttribute(k) { return attrs.get(k) ?? null; },
        removeAttribute(k) { attrs.delete(k); },
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren(...nodes) { this.children = [...nodes]; },
        remove() { this.removed = true; },
        addEventListener(type, fn) {
          if (!elListeners.has(type)) elListeners.set(type, new Set());
          elListeners.get(type).add(fn);
        },
      };
      return el;
    };
    const doc = {
      head: mkEl('head'),
      body: mkEl('body'),
      getElementById: () => null,
      createElement: (t) => { const n = mkEl(t); n.ownerDocument = doc; return n; },
      createElementNS: (_ns, t) => { const n = mkEl(t); n.ownerDocument = doc; return n; },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    };
    doc.body.ownerDocument = doc;
    const win = {
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
      dispatchKey(key) {
        const ev = {
          key,
          defaultPrevented: false,
          stopped: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.stopped = true; },
        };
        for (const fn of [...(winListeners.get('keydown') || [])]) fn(ev);
        for (const fn of [...(docListeners.get('keydown') || [])]) fn(ev);
        return ev;
      },
    };
    const Yn = (cls, txt) => {
      const n = doc.createElement('div');
      n.className = cls ?? '';
      if (txt !== undefined) n.textContent = txt;
      return n;
    };
    const Kn = { boot: '_boot_u7vgf_3', card: '_card_u7vgf_24', wordmark: '_wordmark_u7vgf_31', spinner: '_spinner_u7vgf_35', hint: '_hint_u7vgf_39', failed: 'failed', failedTitle: 'failedTitle', failedItem: 'failedItem' };
    const ctx = vm.createContext({
      window: win,
      document: doc,
      matchMedia: () => ({ matches: prefersDark }),
      performance: { now: () => 1200 },
      setTimeout,
      clearTimeout,
      Yn,
      Kn,
    });
    vm.runInContext(`${zzCode}; globalThis.BootClass = zZ;`, ctx);
    return { BootClass: ctx.BootClass, doc, win };
  }

  // Case A: Dark-mode auto-detection + real signal-bound checkpoints + Esc shows .as-compact-shell and detaches Escape listener
  {
    const { BootClass, doc, win } = makeDom({ prefersDark: true });
    const boot = new BootClass(doc.body);
    assert.equal(boot.root.dataset.arcDark, 'true', 'zZ detects OS dark theme immediately on frame 0 before ui-theme loads');
    assert.ok(boot.root.children.some((c) => c.className === 'as-compact-shell'), 'zZ mounts .as-compact-shell skeleton inside boot root');
    assert.equal(boot.progBar.style.transform, 'scaleX(0.080)', 'host wait uses static measured marker without fake time crawl');
    assert.equal(boot.cpRows.get('host').row.dataset.state, 'active');
    assert.equal(boot.cpRows.get('stores').row.dataset.state, 'pending');

    boot.setTotal(3);
    assert.equal(boot.cpRows.get('host').row.dataset.state, 'done', 'host checkpoint completes on setTotal');
    boot.setState('@arc-harness/arc-client-store', 'active');
    assert.equal(boot.cpRows.get('stores').row.dataset.state, 'done', 'stores checkpoint tracks real store plugin activation');
    assert.equal(boot.cpRows.get('models').row.dataset.state, 'pending');

    boot.setState('@arc-harness/arc-client-ui-model-selection', 'active');
    assert.equal(boot.cpRows.get('models').row.dataset.state, 'done', 'models checkpoint tracks real model plugin activation');

    const esc1 = win.dispatchKey('Escape');
    assert.equal(esc1.defaultPrevented, true, 'first Escape during boot triggers skip');
    assert.equal(boot.root.getAttribute('data-compact'), 'true', 'Escape switches full-screen overlay into themed compact shell mode');

    const esc2 = win.dispatchKey('Escape');
    assert.equal(esc2.defaultPrevented, false, 'Escape listener is detached after skip so normal app menus receive Escape');

    boot.setState('@arc-harness/arc-molecullage', 'active');
    await boot.waitUntilReady();
    await boot.finish();
    assert.equal(boot.disposed, true);
  }

  // Case B: Boot failure removes data-compact and releases Escape listener so error dialogs/menus still work
  {
    const { BootClass, doc, win } = makeDom({ prefersDark: false });
    const boot = new BootClass(doc.body);
    assert.equal(boot.root.dataset.arcDark, undefined, 'light mode omits data-arc-dark');
    boot.fail('plugin load failure');
    assert.equal(boot.root.getAttribute('data-compact'), null, 'fail clears data-compact so error UI is visible');
    const escAfterFail = win.dispatchKey('Escape');
    assert.equal(escAfterFail.defaultPrevented, false, 'fail detaches boot Escape listener so Escape is never trapped');
    boot.dispose();
  }

  // 4. Sidebar Browser (Arc Donut): bite-cutout torus ArcDonutIcon bound to guide and tab title
  const browserSb = get('arc/node_modules/@arc-harness/arc-client-ui-sidebar-browser/lib/client.js');
  assert.ok(browserSb.includes('data-arc-donut-icon') && browserSb.includes('M13.35 5.8A5.8 5.8 0 1 1 10.2 2.65'), 'sidebar browser uses bite-cutout ArcDonutIcon in tab title and guide');
});
