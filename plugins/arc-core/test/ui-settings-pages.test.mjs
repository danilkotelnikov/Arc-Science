// arc-core console rewrite (S065): the Settings pages built from the approved prototype on what the app reports today.
// Memory comes first. Its fixtures are read from a real store and from the real Cammut console code in front of a
// stand-in gateway, so they cannot drift from the backend unseen. Nothing here reaches 127.0.0.1:7424 or the real ~/.arc.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createResearchSessionStore } from '../lib/index.js';
import { serveConsoleRoute } from '../lib/console.js';
import { createCammutConsole } from '../lib/cammut-console.js';
import { serveCammutRoute } from '../lib/components.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '../ui/panel.js'), 'utf8');
const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) });

function loadPanel(React, globals = {}) {
  let loaded;
  const { window: win = {}, ...rest } = globals;
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: (m) => { loaded = m; } }, ...win }, ...rest });
  return loaded.factory((name) => (name === 'react' ? React : {}));
}
const still = { createElement, Fragment: 'fragment', useState: (v) => [v, () => {}], useEffect: () => {}, useRef: () => ({ current: null }) };
const mod = loadPanel(still);
const t = (key, vars = {}) => String(mod.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));

function expand(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node;
  if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }));
  return { ...node, children: (node.children || []).map(expand).flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) };
}
// a page that keeps its state between renders, so a test can click and look again; `hooks` counts the hooks of one render
function mount(pick, props, { globals = {} } = {}) {
  const states = {}, refs = {}, seenDeps = {}; let i = 0, j = 0, e = 0, effects = [];
  const React = { createElement, Fragment: 'fragment',
    useState: (v) => { const k = i++; if (!(k in states)) states[k] = v; return [states[k], (n) => { states[k] = typeof n === 'function' ? n(states[k]) : n; }]; },
    useRef: (v) => { const k = j++; if (!(k in refs)) refs[k] = { current: v }; return refs[k]; },
    useEffect: (fn, deps) => { const k = e++, was = seenDeps[k]; seenDeps[k] = deps; if (!deps || !was || deps.length !== was.length || deps.some((d, n) => d !== was[n])) effects.push(fn); } };
  const m = loadPanel(React, globals);
  const live = { t, ...props };
  const render = () => { i = 0; j = 0; e = 0; effects = []; const tree = expand({ type: pick(m), props: { ...live }, children: [] }); for (const f of effects) f(); return tree; };
  return { render, set: (more) => Object.assign(live, more), hooks: () => [i, j, e] };
}
const tick = () => new Promise((r) => setImmediate(r));
const all = (node, pred, out = []) => { if (node && typeof node === 'object') { if (pred(node)) out.push(node); for (const c of node.children || []) all(c, pred, out); } return out; };
const text = (node) => (node === null || node === undefined ? '' : typeof node !== 'object' ? String(node) : node.type === 'style' ? '' : (node.children || []).map(text).join(' ')).replace(/\s+/g, ' ').trim();
const has = (node, cls) => String(node.props?.className || '').split(/\s+/).includes(cls);
const rowsOf = (tree, kind) => all(tree, (n) => n.props?.['data-row'] === kind);
const button = (node, label) => all(node, (n) => n.type === 'button' && text(n) === label)[0];
const tabs = (tree) => all(tree, (n) => n.props?.role === 'tab');
const nameOf = (row) => text(all(row, (n) => has(n, 'name'))[0]);
const subOf = (row) => text(all(row, (n) => has(n, 'sub'))[0]);
const endOf = (row) => text(all(row, (n) => has(n, 'end'))[0]);
const alerts = (tree) => all(tree, (n) => n.props?.role === 'alert').map(text);
const click = (node, e = {}) => node.props.onClick({ currentTarget: null, ...e });
const nodes = (tree) => all(tree, (n) => n.props?.['data-node'] !== undefined);
const node = (tree, id) => nodes(tree).find((n) => n.props['data-node'] === id);
const wires = (tree) => Object.fromEntries(all(tree, (n) => n.props?.['data-wire'] !== undefined).map((n) => [n.props['data-wire'], n.props.d]));
const wireIds = (tree) => all(tree, (n) => n.props?.['data-wire'] !== undefined).map((n) => n.props['data-wire']);
const detail = (tree) => all(tree, (n) => n.props?.['data-detail'] !== undefined)[0];

const tmpStore = (t0, opts = {}) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-pages-'));
  t0.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return createResearchSessionStore({ arcHome: tmp, molecullageRoot: path.join(tmp, 'no-library'), live: false, ...opts });
};
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
// A stand-in gateway with the two read routes of the real one. `seen` holds what the gateway says about each server:
// an empty text for a server that answered, a sentence for one that failed, nothing for one it never tried.
function gateway({ upstreams = ['https://memory.example.org', 'http://127.0.0.1:7421'], auth = { 'https://memory.example.org': 'MEMORY_KEY' }, seen = null, down = false } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push([init.method || 'GET', u.pathname]);
    if (down) throw new Error('connect ECONNREFUSED');
    if (u.pathname === '/health') return json({ status: 'ok', version: '0.9.1', cammutUpstreams: seen || Object.fromEntries(upstreams.map((x) => [x, ''])) });
    if (u.pathname === '/api/config' && (init.method || 'GET') === 'GET') return json({ keys: {}, cammut: { upstreams, auth, keyPresent: Object.fromEntries(Object.entries(auth).map(([k, v]) => [k, Boolean(v)])), authFile: true } });
    return json({ error: 'nope' }, 404);
  };
  return { fetch, calls };
}
const cammut = (gw, extra = {}) => createCammutConsole({ fetch: gw.fetch, gatewayHost: '127.0.0.1:7424', readToken: () => null, ...extra });
const builtin = { tools: ['retain', 'recall', 'list_memories', 'list_tags'] };
const camState = async (opts = {}, extra = { embedded: builtin }) => JSON.parse(JSON.stringify(await cammut(gateway(opts), extra).state()));
const Fake = () => createElement('div', { 'data-fake-cammut': 'true' });
const page = (props) => mount((m) => m.kit.MemoryPage, props);
const many = (n) => Array.from({ length: n }, (_, k) => `https://m${k + 1}.example.org`);

test('Memory: one kit page with its title, the views Map, Cammut and Rules, and the map first', (t0) => {
  const data = tmpStore(t0).snapshot();
  const tree = page({ data, Cammut: Fake }).render();
  assert.equal(tree.props['data-arc-settings'], 'memory');
  assert.equal(tree.props['data-arc-kit'], 'true');
  assert.equal(text(all(tree, (n) => n.type === 'h1')[0]), 'Memory');
  assert.equal(text(all(tree, (n) => n.type === 'p')[0]), 'Notes the agents save and read back in later sessions.');
  assert.deepEqual(tabs(tree).map(text), ['Map', 'Cammut', 'Rules']);
  assert.deepEqual(tabs(tree).map((n) => n.props['aria-selected']), [true, false, false]);
  assert.equal(all(tree, (n) => n.props?.role === 'tablist')[0].props['aria-label'], 'Parts of the Memory page');
  assert.equal(all(tree, (n) => n.props?.role === 'tabpanel')[0].props['aria-labelledby'], tabs(tree)[0].props.id);
  // without the Cammut console the page has no view for it
  assert.deepEqual(tabs(page({ data }).render()).map(text), ['Map', 'Rules']);
});

test('Memory, Map: the parts the app reports stand in three lanes on one grid, each with its state', async (t0) => {
  const data = tmpStore(t0).snapshot();
  const cam = await camState({ seen: { 'https://memory.example.org': '', 'http://127.0.0.1:7421': 'dial tcp 127.0.0.1:7421: connection refused' } });
  const tree = page({ data: { ...data, memory: { ...data.memory, reachable: true } }, cam }).render();
  assert.deepEqual(nodes(tree).map((n) => n.props['data-node']), ['arc', 'gateway', 'store', 'server:0', 'server:1']);
  assert.deepEqual(all(tree, (n) => has(n, 'lane')).map(text), ['Apps', 'This computer', 'Server']);
  // three columns of three tracks; a part takes one column, and the columns of all lanes are the same
  assert.deepEqual(nodes(tree).map((n) => n.props.style.gridColumn), ['1 / span 3', '1 / span 3', '4 / span 3', '1 / span 3', '4 / span 3']);
  assert.deepEqual(nodes(tree).map(text), ['Arc Harness', 'Local gateway', 'Local notes', 'memory.example.org', '127.0.0.1:7421']);
  assert.deepEqual(nodes(tree).map((n) => n.props['aria-label']), [
    'Arc Harness', 'Local gateway, Running', 'Local notes', 'memory.example.org, Reachable', '127.0.0.1:7421, No answer']);
  const dots = (id) => all(node(tree, id), (n) => has(n, 'ak-dot')).map((n) => n.props.className);
  assert.deepEqual([dots('arc'), dots('gateway'), dots('server:0'), dots('server:1')], [[], ['ak-dot on'], ['ak-dot on'], ['ak-dot warn']]);
  assert.ok(nodes(tree).every((n) => n.type === 'button' && n.props.type === 'button'));
  // the gateway is the part in view at first
  assert.deepEqual(nodes(tree).map((n) => n.props['aria-pressed']), [false, true, false, false, false]);
  // a gateway that does not answer says so on its part
  const off = page({ data, cam }).render();
  assert.equal(node(off, 'gateway').props['aria-label'], 'Local gateway, Not reached');
});

test('Memory, Map: a wire is a straight drop in a column, or one turn on the line above its target', async (t0) => {
  const data = tmpStore(t0).snapshot();
  const tree = page({ data, cam: await camState() }).render();
  assert.deepEqual(wires(tree), {
    'arc-gateway': 'M75.5 36V61',
    'arc-store': 'M75.5 36V48.5H237.5V61',
    'gateway-server:0': 'M75.5 97V122',
    'gateway-server:1': 'M75.5 97V109.5H237.5V122',
  });
  const svg = all(tree, (n) => n.type === 'svg' && has(n, 'ak-wires'))[0];
  assert.equal(svg.props['aria-hidden'], true);
  assert.equal(svg.props.viewBox, '0 0 475 158'); // three rows of 36 with two gaps of 25
  // every number of a wire is a whole pixel plus a half, so a 1 px line stays sharp
  for (const d of Object.values(wires(tree))) for (const x of d.match(/-?\d+(\.\d+)?/g)) assert.ok(Number.isInteger(Number(x)) || /\.5$/.test(x), d);
  // without the store on this computer its part and its wire are gone
  const bare = page({ data, cam: await camState({}, {}) }).render();
  assert.deepEqual(wireIds(bare), ['arc-gateway', 'gateway-server:0', 'gateway-server:1']);
});

test('Memory, Map: a fourth server starts a new row, and its wire passes beside the parts above it', async (t0) => {
  const data = tmpStore(t0).snapshot();
  const tree = page({ data, cam: await camState({ upstreams: many(5), auth: {} }) }).render();
  assert.deepEqual(nodes(tree).slice(3).map((n) => n.props.style.gridColumn), ['1 / span 3', '4 / span 3', '7 / span 3', '1 / span 3', '4 / span 3']);
  const w = wires(tree);
  assert.equal(w['gateway-server:2'], 'M75.5 97V109.5H399.5V122');
  assert.equal(w['gateway-server:3'], 'M75.5 97V109.5H-4.5V170.5H75.5V183');
  assert.equal(w['gateway-server:4'], 'M75.5 97V109.5H-4.5V170.5H237.5V183');
  // the lane is named once, on its first row
  assert.deepEqual(all(tree, (n) => has(n, 'lane')).map(text), ['Apps', 'This computer', 'Server']);
  assert.equal(all(tree, (n) => n.type === 'svg' && has(n, 'ak-wires'))[0].props.viewBox, '0 0 475 219');
});

test('Memory, Map: a part in view shows what it is, its state and its facts; Manage on a server opens the Cammut view', async (t0) => {
  const data = tmpStore(t0).snapshot();
  const p = page({ data: { ...data, memory: { ...data.memory, reachable: true } }, cam: await camState(), Cammut: Fake });
  const facts = (tree) => rowsOf(detail(tree), 'fact').map((r) => [nameOf(r), endOf(r)]);
  let tree = p.render();
  assert.equal(detail(tree).props['data-detail'], 'gateway');
  const head = rowsOf(detail(tree), 'node')[0];
  assert.equal(nameOf(head), 'Local gateway');
  assert.equal(subOf(head), 'Passes each memory request of this app to the memory servers.');
  assert.equal(endOf(head), 'Running');
  assert.deepEqual(facts(tree), [['Address', '127.0.0.1:7424'], ['Version', '0.9.1'], ['Memory servers', '2']]);
  click(node(tree, 'arc')); tree = p.render();
  assert.equal(subOf(rowsOf(detail(tree), 'node')[0]), 'This app. Its agents read notes before work and save new ones.');
  assert.deepEqual(facts(tree), [['Read notes before work', 'Not set up yet']]);
  click(node(tree, 'store')); tree = p.render();
  assert.equal(subOf(rowsOf(detail(tree), 'node')[0]), 'Keeps notes in a file on this computer, without a server.');
  assert.deepEqual(facts(tree), [['Tools', '4']]);
  click(node(tree, 'server:0')); tree = p.render();
  assert.deepEqual(nodes(tree).map((n) => n.props['aria-pressed']), [false, false, false, true, false]);
  assert.equal(nameOf(rowsOf(detail(tree), 'node')[0]), 'memory.example.org');
  assert.deepEqual(facts(tree), [['Address', 'https://memory.example.org'], ['State', 'Reachable'], ['Key', 'Key set']]);
  // the second server has no key of its own, so the key file of the owner covers it
  click(node(tree, 'server:1')); tree = p.render();
  assert.deepEqual(facts(tree), [['Address', 'http://127.0.0.1:7421'], ['State', 'Reachable'], ['Key', 'Owner key file']]);
  // only a server has an action, and it leads to the view that manages servers
  assert.deepEqual(all(detail(tree), (n) => n.type === 'button').map(text), ['Manage']);
  click(button(detail(tree), 'Manage')); tree = p.render();
  assert.deepEqual(tabs(tree).filter((n) => n.props['aria-selected']).map(text), ['Cammut']);
  assert.equal(all(tree, (n) => n.props?.['data-fake-cammut']).length, 1);
  assert.equal(nodes(tree).length, 0);
});

test('Memory, Map: without the Cammut console a server has no Manage, since nothing could manage it', async (t0) => {
  const p = page({ data: tmpStore(t0).snapshot(), cam: await camState(), node: 'server:0' });
  assert.deepEqual(all(detail(p.render()), (n) => n.type === 'button'), []);
});

test('Memory, Map: when the list of servers cannot be read the map keeps the app and the gateway, and one line says why', async (t0) => {
  const data = tmpStore(t0).snapshot();
  const tree = page({ data, cam: null, camError: 'The gateway is not running.' }).render();
  assert.deepEqual(nodes(tree).map((n) => n.props['data-node']), ['arc', 'gateway']);
  assert.deepEqual(alerts(tree), ['The gateway is not running.']);
  assert.deepEqual(Object.keys(wires(tree)), ['arc-gateway']);
  // an older gateway answers but cannot list its servers: the reason of the Cammut console shows as that line
  const old = JSON.parse(JSON.stringify(await cammut({ fetch: async (url) => (new URL(url).pathname === '/health' ? json({ status: 'ok' }) : json({ keys: {} })) }).state()));
  assert.equal(old.canManage, false);
  const oldTree = page({ data, cam: old }).render();
  assert.deepEqual(alerts(oldTree), ['The running gateway is older. Update it in the Updates tab.']);
  // a list that could not be read is no list of zero servers: the gateway states no count
  assert.deepEqual(rowsOf(detail(oldTree), 'fact').map(nameOf), ['Address']);
  assert.deepEqual(wireIds(tree), ['arc-gateway']);
  // a long failure is cut to one line
  const long = alerts(page({ data, cam: null, camError: 'x'.repeat(200) }).render())[0];
  assert.ok(long.length <= 90);
});

test('Memory, Map: a part that left takes its detail with it, and the gateway is in view again', async (t0) => {
  const data = tmpStore(t0).snapshot();
  const p = page({ data, cam: await camState() });
  click(node(p.render(), 'server:1'));
  assert.equal(detail(p.render()).props['data-detail'], 'server:1');
  p.set({ cam: await camState({ upstreams: ['https://memory.example.org'] }) });
  assert.equal(detail(p.render()).props['data-detail'], 'gateway');
});

test('Memory, Rules: recall reads On, Off or Not set up yet as a word, never as a switch; the labels show as chips', (t0) => {
  const data = tmpStore(t0).snapshot();
  const rules = (memory) => page({ data: { ...data, memory: { ...data.memory, ...memory } }, tab: 'rules' }).render();
  const first = rules({});
  assert.deepEqual(rowsOf(first, 'rule').map(nameOf), ['Read notes before work', 'Labels on each note']);
  assert.equal(text(all(rowsOf(first, 'rule')[0], (n) => has(n, 'ak-status'))[0]), 'Not set up yet');
  assert.equal(text(all(rowsOf(rules({ configured: true, recall: true }), 'rule')[0], (n) => has(n, 'ak-status'))[0]), 'On');
  assert.equal(text(all(rowsOf(rules({ configured: true, recall: false }), 'rule')[0], (n) => has(n, 'ak-status'))[0]), 'Off');
  assert.deepEqual(all(rowsOf(first, 'rule')[1], (n) => has(n, 'ak-chip')).map(text), data.memory.labels);
  // the app has no way to change these values, so the page offers none
  assert.equal(all(first, (n) => n.props?.role === 'switch' || n.type === 'input' || n.type === 'select').length, 0);
  assert.equal(nodes(first).length, 0);
});

test('Memory: Check again asks for both reads; an action that failed shows its line', (t0) => {
  let again = 0;
  const tree = page({ data: tmpStore(t0).snapshot(), actionError: 'The console could not be read.', onRefresh: () => { again++; } }).render();
  assert.deepEqual(alerts(tree), ['The console could not be read.']);
  click(button(tree, 'Check again'));
  assert.equal(again, 1);
});

test('Memory: a return to the map reads again, since the Cammut view may have changed the servers', (t0) => {
  let again = 0;
  const p = page({ data: tmpStore(t0).snapshot(), Cammut: Fake, onRefresh: () => { again++; } });
  const tab = (name) => tabs(p.render()).find((n) => text(n) === name);
  click(tab('Map'));
  assert.equal(again, 0, 'the view that is open already reads nothing');
  click(tab('Cammut')); click(tab('Rules'));
  assert.equal(again, 0);
  click(tab('Map'));
  assert.equal(again, 1);
});

test('Memory: before the state arrives the page says so, a failed read offers one retry, and the hooks stay the same', async (t0) => {
  const loading = page({ data: null });
  const first = loading.render();
  assert.equal(text(all(first, (n) => n.props?.role === 'status')[0]), 'Reading the memory state…');
  assert.equal(tabs(first).length, 0);
  const before = loading.hooks();
  loading.set({ data: tmpStore(t0).snapshot(), cam: await camState() });
  loading.render();
  assert.deepEqual(loading.hooks(), before);
  let again = 0;
  const failed = page({ data: null, failed: true, onRefresh: () => { again++; } }).render();
  assert.deepEqual(alerts(failed), [t('state.error')]);
  click(button(failed, 'Try again'));
  assert.equal(again, 1);
});

// The page that Settings registers for its Memory entry, on the real routes: the console state of a real store and the
// state of the real Cammut console, which reads the stand-in gateway.
function registered(store, gw) {
  const posts = [];
  const inst = cammut(gw, { embedded: builtin });
  const host = { get: async () => inst, list: () => [], has: () => false };
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body); posts.push([String(url), body]);
    const out = await serveConsoleRoute(String(url), body, store, { cammut: (req) => serveCammutRoute(req, host) });
    return { ok: Boolean(out) && out.ok !== false, json: async () => JSON.parse(JSON.stringify(out)) };
  };
  let section = null;
  const p = mount((m) => {
    if (!section) {
      const sections = [];
      const slots = { inject: (name, fn) => { fn(); return () => {}; }, register: (opts, comp) => { if (opts.name === 'settings.section') sections.push({ ...opts, comp }); return () => {}; } };
      m.apply({ effect: () => {}, locale: { register: () => {}, bind: () => t }, slots, inject: () => {} });
      section = sections.find((s) => s.id === 'memory');
    }
    return section.comp;
  }, {}, { globals: { fetch } });
  const settle = async () => { for (let k = 0; k < 8; k++) await tick(); };
  return { p, posts, settle, label: () => section.label() };
}

test('Settings draws the new page for its Memory entry: it reads the console state and the servers of the gateway', async (t0) => {
  const gw = gateway();
  const r = registered(tmpStore(t0), gw);
  const first = r.p.render();
  assert.equal(r.label(), 'Memory');
  assert.equal(first.props['data-arc-settings'], 'memory');
  assert.equal(first.props['data-arc-kit'], 'true');
  await r.settle();
  const tree = r.p.render();
  await r.settle();
  assert.ok(r.posts.some(([url]) => url === 'api/arc-core/console/state'), 'the page reads the console state');
  assert.ok(r.posts.some(([url]) => url === 'api/arc-core/cammut/state'), 'the page reads the servers through the Cammut route');
  assert.ok(gw.calls.every(([method]) => method === 'GET'), 'reading the page changes nothing on the gateway');
  assert.deepEqual(nodes(tree).map((n) => n.props['data-node']), ['arc', 'gateway', 'store', 'server:0', 'server:1']);
  assert.deepEqual(tabs(tree).map(text), ['Map', 'Rules']);
  // Check again sends the refresh of the console and reads the servers once more
  const seen = r.posts.length;
  click(button(tree, 'Check again'));
  await r.settle();
  r.p.render(); await r.settle(); // the new console state is drawn, and the read of the servers follows it
  const later = r.posts.slice(seen);
  assert.ok(later.some(([url, body]) => url === 'api/arc-core/console/action' && body.kind === 'refresh'));
  assert.ok(later.some(([url]) => url === 'api/arc-core/cammut/state'));
});

test('Settings, Memory: a gateway that does not answer leaves the app and the gateway on the map, with one line', async (t0) => {
  const r = registered(tmpStore(t0), gateway({ down: true }));
  r.p.render(); await r.settle();
  const tree = r.p.render(); await r.settle();
  assert.deepEqual(nodes(tree).map((n) => n.props['data-node']), ['arc', 'gateway', 'store']);
  assert.deepEqual(alerts(tree), ['The gateway is not running.']);
});

test('texts of the Memory page follow the writing rules', () => {
  const keys = Object.keys(mod.en).filter((k) => k.startsWith('mem.'));
  assert.ok(keys.length >= 20);
  for (const k of keys) {
    const s = mod.en[k];
    assert.ok(!s.includes('·') && !/!!!/.test(s), k);
    assert.ok(s.length <= 90, `${k} has ${s.length} characters`);
    assert.match(s, /^[A-Z]/, k);
    assert.doesNotMatch(s, /\b(leverage|seamless|unlock|robust|powerful)\b/i, k);
  }
});

test('the map styles live in the kit: one grid for all lanes, parts that cover the wires, colours from the theme only', () => {
  const css = mod.kit.CSS;
  assert.match(css, /\[data-arc-kit\] \.ak-map\{[^}]*grid-template-columns:minmax\(0,1fr\) 475px/);
  assert.match(css, /\[data-arc-kit\] \.ak-map \.cells\{[^}]*grid-template-columns:repeat\(9,43px\);column-gap:11px/);
  assert.match(css, /\[data-arc-kit\] \.ak-node\{[^}]*height:36px[^}]*background:var\(--ak-layer\)/);
  assert.match(css, /\[data-arc-kit\] \.ak-wires\{[^}]*width:475px[^}]*pointer-events:none/);
});

// ---- Connections and Add-ons (S065, parts 2 and 3)
const conn = (props) => mount((m) => m.kit.ConnectionsPage, props);
const withRoutes = (data, routes, reachable = true) => { assert.ok('routes' in data.memory && 'reachable' in data.memory, 'the store still sends these fields'); return { ...data, memory: { ...data.memory, reachable, routes } }; };
const groups = (tree) => all(tree, (n) => has(n, 'ak-group')).map(text);
const section = (id, store, gw, globals = {}) => {
  const posts = [], refuse = { cammut: '', state: false };
  const inst = cammut(gw, { embedded: builtin });
  const host = { get: async () => inst, list: () => [], has: () => false };
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body); posts.push([String(url), body]);
    if (refuse.cammut && String(url).includes('/cammut/')) return { ok: false, json: async () => ({ ok: false, error: refuse.cammut }) };
    if (refuse.state && String(url).endsWith('/console/state')) return { ok: false, json: async () => ({ ok: false }) };
    const out = await serveConsoleRoute(String(url), body, store, { cammut: (req) => serveCammutRoute(req, host) });
    return { ok: Boolean(out) && out.ok !== false, json: async () => JSON.parse(JSON.stringify(out)) };
  };
  let found = null;
  const p = mount((m) => {
    if (!found) {
      const sections = [];
      const slots = { inject: (name, fn) => { fn(); return () => {}; }, register: (opts, comp) => { if (opts.name === 'settings.section') sections.push({ ...opts, comp }); return () => {}; } };
      m.apply({ effect: () => {}, locale: { register: () => {}, bind: () => t }, slots, inject: () => {} });
      found = sections.find((s) => s.id === id);
    }
    return found.comp;
  }, {}, { globals: { fetch, ...globals } });
  const settle = async () => { for (let k = 0; k < 8; k++) await tick(); };
  return { p, posts, settle, refuse, label: () => found.label() };
};

test('Connections: one kit page with the gateway on top and the views Providers and Tool servers', (t0) => {
  const data = tmpStore(t0).snapshot();
  const tree = conn({ data }).render();
  assert.equal(tree.props['data-arc-settings'], 'connectors');
  assert.equal(tree.props['data-arc-kit'], 'true');
  assert.equal(text(all(tree, (n) => n.type === 'h1')[0]), 'Connections');
  assert.equal(text(all(tree, (n) => n.type === 'p')[0]), 'Model providers and tool servers this app can use.');
  assert.deepEqual(tabs(tree).map(text), ['Providers', 'Tool servers']);
  const gw = rowsOf(tree, 'gateway')[0];
  assert.equal(nameOf(gw), 'Local gateway');
  assert.equal(subOf(gw), '127.0.0.1:7424');
  assert.equal(text(all(gw, (n) => has(n, 'ak-status'))[0]), 'Not reached');
  assert.equal(text(all(rowsOf(conn({ data: withRoutes(data, []) }).render(), 'gateway')[0], (n) => has(n, 'ak-status'))[0]), 'Running');
  // the app has no way to add, switch or remove a connection, so the page offers none
  assert.equal(all(tree, (n) => n.props?.role === 'switch' || n.type === 'input' || n.props?.['aria-haspopup'] === 'menu').length, 0);
  assert.deepEqual(all(tree, (n) => n.type === 'button' && !n.props.role && !n.props['data-hint']).map(text), ['Ask in a session', 'Check again']);
});

test('Connections, Providers: one row for each provider the gateway lists; an empty or silent gateway says so', (t0) => {
  const data = tmpStore(t0).snapshot();
  const tree = conn({ data: withRoutes(data, ['/anthropic', '/vertex/v1']) }).render();
  assert.deepEqual(rowsOf(tree, 'provider').map(nameOf), ['/anthropic', '/vertex/v1']);
  assert.ok(rowsOf(tree, 'provider').every((r) => has(all(r, (n) => has(n, 'name'))[0], 'mono')));
  const none = conn({ data: withRoutes(data, []) }).render();
  assert.deepEqual(all(none, (n) => has(n, 'ak-empty')).map(text), ['The gateway lists no provider.']);
  const silent = conn({ data: withRoutes(data, ['/kept-from-before'], false) }).render();
  assert.equal(rowsOf(silent, 'provider').length, 0, 'a list from an earlier answer is not shown as the present one');
  assert.deepEqual(all(silent, (n) => has(n, 'ak-empty')).map(text), ['The gateway does not answer, so its providers are not known.']);
});

test('Connections, Tool servers: the servers of this app and the memory servers behind the gateway, each with its state', async (t0) => {
  const data = tmpStore(t0).snapshot();
  const cam = await camState({ seen: { 'https://memory.example.org': '', 'http://127.0.0.1:7421': 'dial tcp: connection refused' } });
  const tree = conn({ data, cam, tab: 'servers' }).render();
  assert.deepEqual(groups(tree), ['In this app', 'Behind the gateway']);
  const rows = rowsOf(tree, 'server');
  // the gateway has its own row on top, so the list of servers does not repeat it
  assert.deepEqual(rows.map(nameOf), [...data.connectorsDetail.Servers.filter((s) => s.id !== 'srv-cammut').map((s) => s.label), 'memory.example.org Memory', '127.0.0.1:7421 Memory']);
  assert.equal(subOf(rows[0]), data.connectorsDetail.Servers[1].status);
  assert.equal(endOf(rows[0]), data.connectorsDetail.Servers[1].endpoint);
  assert.deepEqual(rows.slice(-2).map(subOf), ['https://memory.example.org', 'http://127.0.0.1:7421']);
  assert.deepEqual(rows.slice(-2).map(endOf), ['Reachable', 'No answer']);
  assert.deepEqual(rows.slice(-2).map((r) => all(r, (n) => has(n, 'ak-dot'))[0].props.className), ['ak-dot on', 'ak-dot warn']);
  // without an answer about the memory servers the second group is gone and one line says why
  const bare = conn({ data, cam: null, camError: 'The gateway is not running.', tab: 'servers' }).render();
  assert.deepEqual(groups(bare), ['In this app']);
  assert.deepEqual(alerts(bare), ['The gateway is not running.']);
  assert.deepEqual(alerts(conn({ data, cam: null, camError: 'The gateway is not running.' }).render()), [], 'the line belongs to the view of the servers');
});

test('Connections: Ask in a session writes the task of the open view into the chat box and says so; it never asks for a key', (t0) => {
  const box = { tagName: 'TEXTAREA', value: '', disabled: false, readOnly: false, offsetParent: {}, closest: () => null, dispatchEvent() {}, focus() {} };
  const p = mount((m) => m.kit.ConnectionsPage, { data: tmpStore(t0).snapshot() }, { globals: { document: { querySelectorAll: () => [box] } } });
  click(button(p.render(), 'Ask in a session'));
  assert.match(box.value, /^Add a model provider to the Arc gateway\./);
  assert.match(box.value, /Never ask me for the key itself\.$/);
  // Settings stays open over the chat box, and the add-on cannot close it, so the line says what to do next
  assert.deepEqual(all(p.render(), (n) => n.props?.role === 'status').map(text), ['The task is in the chat box. Close Settings to read and send it.']);
  click(tabs(p.render()).find((n) => text(n) === 'Tool servers'));
  assert.deepEqual(all(p.render(), (n) => n.props?.role === 'status').map(text), [], 'the line leaves with the view');
  box.value = '';
  click(button(p.render(), 'Ask in a session'));
  assert.match(box.value, /^Attach a tool server to Arc Harness\./);
  assert.match(box.value, /never for the key itself\.$/, 'a command or an address of a server is a usual place for a key');
});

test('Connections: Check again reads again; before the state the page says so; a failed read offers one retry; same hooks', async (t0) => {
  let again = 0;
  const p = conn({ data: null, onRefresh: () => { again++; } });
  assert.equal(text(all(p.render(), (n) => n.props?.role === 'status')[0]), 'Reading the connections…');
  const before = p.hooks();
  p.set({ data: tmpStore(t0).snapshot(), cam: await camState(), actionError: 'The console could not be read.' });
  const tree = p.render();
  // the page has two states of its own in every render; the hint of the gateway row is a part with one state of its own
  assert.deepEqual(before, [2, 0, 0]);
  assert.deepEqual(p.hooks(), [3, 0, 0]);
  assert.deepEqual(alerts(tree), ['The console could not be read.']);
  click(button(tree, 'Check again'));
  assert.equal(again, 1);
  const failed = conn({ data: null, failed: true, onRefresh: () => { again++; } }).render();
  assert.deepEqual(alerts(failed), [t('state.error')]);
  click(button(failed, 'Try again'));
  assert.equal(again, 2);
});

test('Settings draws the new page for its Connections entry on the real routes, under the icon of the approved look', async (t0) => {
  const gw = gateway();
  const r = section('connectors', tmpStore(t0), gw);
  r.p.render(); await r.settle();
  assert.equal(r.label(), 'Connections');
  assert.equal(mod.SETTINGS_ICON.connectors, 'link');
  let tree = r.p.render(); await r.settle();
  assert.equal(tree.props['data-arc-settings'], 'connectors');
  assert.equal(tree.props['data-arc-kit'], 'true');
  click(tabs(tree).find((n) => text(n) === 'Tool servers'));
  tree = r.p.render();
  assert.deepEqual(rowsOf(tree, 'server').slice(-2).map(subOf), ['https://memory.example.org', 'http://127.0.0.1:7421']);
  assert.ok(gw.calls.every(([method]) => method === 'GET'), 'reading the page changes nothing on the gateway');
  const seen = r.posts.length;
  click(button(tree, 'Check again'));
  await r.settle();
  r.p.render(); await r.settle(); // the new console state is drawn, and the read of the servers follows it
  assert.ok(r.posts.slice(seen).some(([url, body]) => url === 'api/arc-core/console/action' && body.kind === 'refresh'));
  assert.ok(r.posts.slice(seen).some(([url]) => url === 'api/arc-core/cammut/state'));
});

const addonHome = (t0, list) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-pages-'));
  t0.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const [name, pkg] of list) {
    fs.mkdirSync(path.join(tmp, 'local-plugins', name), { recursive: true });
    if (pkg) fs.writeFileSync(path.join(tmp, 'local-plugins', name, 'package.json'), JSON.stringify({ name, ...pkg }));
  }
  return createResearchSessionStore({ arcHome: tmp, molecullageRoot: path.join(tmp, 'no-library'), live: false });
};
const LONG_LINE = 'Shared console for research sessions, with memory, figures and text checks, and a very long tail that goes on and on.';

test('Add-ons: one row for each installed add-on with its own icon, its version and one line; nothing to switch', (t0) => {
  const data = addonHome(t0, [['arc-core', { version: '0.6.2', description: LONG_LINE }], ['arc-theme', null], ['some-other', { version: '1.0.0', description: 'A part from elsewhere.' }]]).snapshot();
  const tree = mount((m) => m.kit.AddonsPage, { data }).render();
  assert.equal(tree.props['data-arc-settings'], 'add-ons');
  assert.equal(tree.props['data-arc-kit'], 'true');
  assert.equal(text(all(tree, (n) => n.type === 'h1')[0]), 'Add-ons');
  assert.equal(text(all(tree, (n) => n.type === 'p')[0]), 'Parts that add tools and screens to this app.');
  const rows = rowsOf(tree, 'addon');
  assert.deepEqual(rows.map((r) => r.props['data-id']), ['arc-core', 'arc-theme', 'some-other']);
  assert.deepEqual(rows.map(nameOf), ['arc-core 0.6.2', 'arc-theme', 'some-other 1.0.0']);
  assert.deepEqual(rows.map((r) => all(r, (n) => n.props?.['data-ic'])[0].props['data-ic']), ['cube', 'theme', 'blocks']);
  assert.equal(subOf(rows[0]), LONG_LINE, 'the full add-on description is shown');
  assert.equal(all(rows[1], (n) => has(n, 'sub')).length, 0, 'an add-on without a line shows none');
  assert.equal(all(tree, (n) => n.type === 'button' || n.type === 'input' || n.props?.role === 'switch').length, 0, 'the app cannot switch an add-on, so the page has no control');
  const none = mount((m) => m.kit.AddonsPage, { data: tmpStore(t0).snapshot() }).render();
  assert.deepEqual(all(none, (n) => has(n, 'ak-empty')).map(text), [t('empty.addons')]);
});

test('Add-ons: before the state the page says so, a failed read offers one retry, and Settings draws the new page', async (t0) => {
  assert.equal(text(all(mount((m) => m.kit.AddonsPage, { data: null }).render(), (n) => n.props?.role === 'status')[0]), 'Reading the add-ons…');
  let again = 0;
  const failed = mount((m) => m.kit.AddonsPage, { data: null, failed: true, onRefresh: () => { again++; } }).render();
  assert.deepEqual(alerts(failed), [t('state.error')]);
  click(button(failed, 'Try again'));
  assert.equal(again, 1);
  const r = section('add-ons', addonHome(t0, [['arc-core', { version: '0.6.2', description: 'Shared console.' }]]), gateway());
  r.p.render(); await r.settle();
  const tree = r.p.render();
  assert.equal(r.label(), 'Add-ons');
  assert.equal(tree.props['data-arc-kit'], 'true');
  assert.deepEqual(rowsOf(tree, 'addon').map(nameOf), ['arc-core 0.6.2']);
  assert.ok(!r.posts.some(([url]) => url.includes('cammut')), 'the page of the add-ons reads no server list');
});

test('every page of Settings is a page of the rewrite now, and their texts follow the writing rules', () => {
  assert.doesNotMatch(source, /h\(SettingsSectionView,/, 'the older section view is no longer mounted');
  const keys = Object.keys(mod.en).filter((k) => k.startsWith('conn.') || k.startsWith('addons.'));
  assert.ok(keys.length >= 10);
  for (const k of keys) {
    const s = mod.en[k];
    assert.ok(!s.includes('·') && !/!!!/.test(s), k);
    assert.ok(s.length <= 90, `${k} has ${s.length} characters`);
    assert.match(s, /^[A-Z]/, k);
  }
});

// ---- after the isolated review of b1609d5
const focusWindow = () => { const handlers = []; return { handlers, window: { addEventListener: (name, fn) => { if (name === 'focus') handlers.push(fn); }, removeEventListener() {} } }; };
const camReads = (r) => r.posts.filter(([url]) => url === 'api/arc-core/cammut/state').length;

test('Memory and Connections read the servers again with every new console state, so one screen never mixes two ages', async (t0) => {
  for (const id of ['memory', 'connectors']) {
    const w = focusWindow();
    const r = section(id, tmpStore(t0), gateway(), { window: w.window });
    r.p.render(); await r.settle(); r.p.render(); await r.settle();
    const before = camReads(r);
    r.p.render(); await r.settle();
    assert.equal(camReads(r), before, `${id}: a redraw alone reads nothing`);
    assert.equal(w.handlers.length, 1, `${id}: the page listens for the focus of the window`);
    w.handlers[0](); await r.settle(); // the window got the focus back, so the console state is read again
    r.p.render(); await r.settle();
    assert.equal(camReads(r), before + 1, `${id}: the servers follow the console state`);
  }
});

test('Memory: a read of the servers that fails drops the earlier list, so no old server stays on the map', async (t0) => {
  const r = section('memory', tmpStore(t0), gateway());
  r.p.render(); await r.settle();
  let tree = r.p.render(); await r.settle();
  assert.equal(nodes(tree).filter((n) => n.props['data-node'].startsWith('server:')).length, 2);
  r.refuse.cammut = 'The part could not load.';
  click(button(tree, 'Check again')); await r.settle();
  r.p.render(); await r.settle(); // the new console state is drawn, the read of the servers follows and is refused
  tree = r.p.render();
  assert.deepEqual(nodes(tree).map((n) => n.props['data-node']), ['arc', 'gateway']);
  assert.deepEqual(alerts(tree), ['The part could not load.']);
});

test('a server that the gateway has not tried yet says so, on the map and in the list of servers', async (t0) => {
  const data = tmpStore(t0).snapshot();
  const cam = await camState({ seen: {} }); // a gateway names only the servers it already tried
  assert.deepEqual(cam.servers.map((s) => s.status), ['Not tried yet', 'Not tried yet']);
  const map = page({ data, cam }).render();
  assert.equal(node(map, 'server:0').props['aria-label'], 'memory.example.org, Not tried yet');
  assert.deepEqual(all(node(map, 'server:0'), (n) => has(n, 'ak-dot')).map((n) => n.props.className), ['ak-dot']);
  const rows = rowsOf(conn({ data, cam, tab: 'servers' }).render(), 'server').slice(-2);
  assert.deepEqual(rows.map(endOf), ['Not tried yet', 'Not tried yet']);
  assert.deepEqual(rows.map((r) => all(r, (n) => has(n, 'ak-dot'))[0].props.className), ['ak-dot', 'ak-dot']);
});

test('Settings, Flags: the Flags page lists workflow flags and slash flags, and a toggle saves the change', async (t0) => {
  const store = tmpStore(t0);
  const r = section('flags', store, gateway());
  r.p.render(); await r.settle();
  assert.equal(r.label(), 'Flags');
  const tree = r.p.render();
  assert.equal(tree.props['data-arc-settings'], 'flags');
  assert.deepEqual(rowsOf(tree, 'flag').map((n) => n.props['data-id'] || n.props.id), ['persistent', 'swarm', 'preqa', 'plan', 'free', 'artex', 'defsec', 'offsec', 'science']);
  assert.deepEqual(all(tree, (n) => n.props?.['data-slash-flag']).map((n) => n.props['data-slash-flag']), ['/muse', '/gpt', '/goal', '/plan', '/grill-me', '/boost', '/learn']);
  const swarm = rowsOf(tree, 'flag').find((n) => (n.props['data-id'] || n.props.id) === 'swarm');
  click(button(swarm, 'Off'));
  await r.settle();
  r.p.render(); await r.settle();
  assert.ok(r.posts.some(([url, body]) => url === 'api/arc-core/console/action' && body.kind === 'flags' && body.flag === 'swarm' && body.enabled === true));
  assert.equal(store.snapshot().workflow.flags.swarm, true);
  assert.equal(store.snapshot().workflow.flags.preqa, true);
});

test('Settings, Releases: standalone Releases page promotes 0.8.0 capabilities out of Add-ons and mounts 7 SVG slash flags', async (t0) => {
  const r = section('releases', tmpStore(t0), gateway());
  r.p.render(); await r.settle();
  assert.equal(r.label(), 'Releases');
  assert.equal(mod.SETTINGS_ICON.releases, 'sliders');
  assert.equal(mod.SETTINGS_ICON.flags, 'flag');
  const tree = r.p.render();
  assert.equal(tree.props['data-arc-settings'], 'releases');
  assert.equal(tree.props['data-arc-kit'], 'true');
  assert.equal(rowsOf(tree, 'capability').length, 7);
  assert.deepEqual(all(tree, (n) => n.props?.['data-slash-flag']).map((n) => n.props['data-slash-flag']), ['/muse', '/gpt', '/goal', '/plan', '/grill-me', '/boost', '/learn']);
  assert.ok(!r.posts.some(([url]) => url.includes('cammut')), 'the Releases page reads no Cammut server list');
});

const controls = (tree) => all(tree, (n) => ['input', 'select', 'textarea'].includes(n.type) || ['switch', 'checkbox', 'menuitem', 'option'].includes(n.props?.role) || n.props?.['aria-haspopup']);
const panel = (tree) => all(tree, (n) => n.props?.role === 'tabpanel')[0];

test('no view offers a control for something the app cannot write: the map with each part in view, and the list of servers', async (t0) => {
  const data = tmpStore(t0).snapshot();
  const cam = await camState();
  for (const id of ['arc', 'gateway', 'store', 'server:0', 'server:1']) {
    const tree = page({ data, cam, node: id, Cammut: Fake }).render();
    assert.deepEqual(controls(tree), [], id);
    // the only buttons below the tabs are the parts themselves and, for a server, the way to the Cammut view
    const buttons = all(panel(tree), (n) => n.type === 'button');
    assert.deepEqual(buttons.filter((n) => n.props['data-node'] === undefined).map(text), id.startsWith('server:') ? ['Manage'] : [], id);
  }
  const servers = conn({ data, cam, tab: 'servers' }).render();
  assert.deepEqual(controls(servers), []);
  assert.deepEqual(all(panel(servers), (n) => n.type === 'button'), [], 'a row of the list has no button, menu or switch');
});

// every text that reaches the screen, as the older Settings tests read it: no leaf over one line, no middle dot, no secret field
const leaves = (n, out = [], hidden = false) => {
  if (n === null || n === undefined) return out;
  if (typeof n !== 'object') { if (!hidden && String(n).trim()) out.push(String(n)); return out; }
  for (const c of n.children || []) leaves(c, out, hidden || n.type === 'style' || n.props?.role === 'note');
  return out;
};
const LONG = (word) => `${word} ${'very long text that goes on '.repeat(14)}end`;
test('texts that arrive at run time stay one line on every page: long names, addresses, states and descriptions are cut', async (t0) => {
  const base = tmpStore(t0).snapshot();
  const real = await camState();
  for (const k of ['label', 'endpoint', 'status', 'state', 'id']) assert.ok(k in base.connectorsDetail.Servers[1], `the store still sends ${k}`);
  for (const k of ['url', 'status', 'ownKey', 'keyRef', 'keySet', 'legacyAuth']) assert.ok(k in real.servers[0], `the Cammut console still sends ${k}`);
  const data = { ...base,
    memory: { ...base.memory, reachable: true, gateway: LONG('gateway'), routes: [LONG('/route'), '/short'], labels: [LONG('label')] },
    connectorsDetail: { ...base.connectorsDetail, Servers: [base.connectorsDetail.Servers[0], { ...base.connectorsDetail.Servers[1], label: LONG('Server'), endpoint: LONG('endpoint'), status: LONG('Status') }] },
    addons: { ok: true, items: [{ id: LONG('addon'), version: LONG('1.0.0'), description: LONG('Description') }] } };
  const cam = { ...real, gateway: { ...real.gateway, version: LONG('0.9') }, servers: [{ ...real.servers[0], url: `https://${'long-host-name-'.repeat(12)}example.org/${'path/'.repeat(40)}`, status: LONG('dial tcp') }] };
  const trees = {
    'Memory, map, gateway': page({ data, cam, Cammut: Fake }).render(),
    'Memory, map, server': page({ data, cam, node: 'server:0', Cammut: Fake }).render(),
    'Memory, map, failed read': page({ data, cam: null, camError: LONG('The read failed') }).render(),
    'Memory, rules': page({ data, cam, tab: 'rules' }).render(),
    'Connections, providers': conn({ data, cam, actionError: LONG('The action failed') }).render(),
    'Connections, servers': conn({ data, cam, tab: 'servers' }).render(),
    'Add-ons': mount((m) => m.kit.AddonsPage, { data }).render(),
  };
  for (const [name, tree] of Object.entries(trees)) {
    const words = leaves(tree);
    assert.ok(words.length > 3, name);
    for (const w of words) assert.ok(w.length <= 90, `${name}: "${w.slice(0, 40)}…" has ${w.length} characters`);
    assert.ok(!words.some((w) => w.includes('·')), `${name}: no middle dot`);
    assert.equal(all(tree, (n) => n.type === 'input' && /password|secret|key|token/i.test(`${n.props.type} ${n.props.name} ${n.props['aria-label']}`)).length, 0, `${name}: no secret field`);
    assert.equal(all(tree, (n) => typeof n.props?.style?.border === 'string' && n.props.style.border !== 'none').length, 0, `${name}: no box drawn by hand`);
  }
});

test('an address with a user name and a password shows without them, in the name, the facts and the rows', async (t0) => {
  const data = tmpStore(t0).snapshot();
  const real = await camState();
  // the Cammut console cleans the addresses it knows how to read; the pages clean once more, also for a form it does not read
  const cam = { ...real, servers: [{ ...real.servers[0], url: ['owner:PW-MARK', 'plain.example.org/mcp'].join('@') }, { ...real.servers[1], url: ['https://owner:PW-MARK', 'schemed.example.org/mcp'].join('@') }] };
  const trees = [page({ data, cam, node: 'server:0', Cammut: Fake }).render(), page({ data, cam, node: 'server:1', Cammut: Fake }).render(), conn({ data, cam, tab: 'servers' }).render()];
  for (const tree of trees) assert.doesNotMatch(JSON.stringify(tree, (k, v) => (typeof v === 'function' ? undefined : v)), /PW-MARK|owner:/);
  assert.equal(text(node(trees[0], 'server:0')), 'plain.example.org');
  assert.equal(text(node(trees[1], 'server:1')), 'schemed.example.org');
  assert.deepEqual(rowsOf(trees[2], 'server').slice(-2).map(subOf), ['plain.example.org/mcp', 'https://schemed.example.org/mcp']);
});

test('the syntax check of the repository reads the .js files too, where the interface of the add-on lives', () => {
  const script = fs.readFileSync(path.join(here, '../../../scripts/check-syntax.mjs'), 'utf8');
  assert.match(script, /\(mjs\|cjs\|js\)\$/);
});

// ---- after the independent read of a05167d
test('Check again reads the servers also when the console state cannot be read again', async (t0) => {
  for (const id of ['memory', 'connectors']) {
    const r = section(id, tmpStore(t0), gateway());
    r.p.render(); await r.settle();
    const tree = r.p.render(); await r.settle();
    const before = camReads(r);
    r.refuse.state = true; // the action is taken, and the read of the state that follows fails
    click(button(tree, 'Check again')); await r.settle();
    assert.ok(r.posts.some(([url, body]) => url === 'api/arc-core/console/action' && body.kind === 'refresh'), id);
    assert.equal(camReads(r), before + 1, `${id}: the servers are read although no new console state arrived`);
  }
});

test('an address without a scheme loses its user name and password in the Cammut console itself, so no page and no view shows them', async (t0) => {
  const data = tmpStore(t0).snapshot();
  // an older build or a hand-edited settings file of the gateway could hold such an address
  const cam = await camState({ upstreams: [['owner:PW-MARK', 'plain.example.org/mcp'].join('@'), 'plain.example.org:8080'], auth: {} });
  assert.deepEqual(cam.servers.map((s) => s.url), ['plain.example.org/mcp', 'plain.example.org:8080']);
  const strip = (tree) => JSON.stringify(tree, (k, v) => (typeof v === 'function' ? undefined : v));
  const trees = [page({ data, cam, node: 'server:0', Cammut: Fake }).render(), conn({ data, cam, tab: 'servers' }).render(),
    expand({ type: mod.CammutView, props: { info: { ...cam, components: [] }, tab: 'servers', t }, children: [] })];
  for (const tree of trees) assert.doesNotMatch(strip(tree), /PW-MARK|owner/);
  assert.equal(text(node(trees[0], 'server:0')), 'plain.example.org');
  assert.equal(text(node(page({ data, cam, node: 'server:1' }).render(), 'server:1')), 'plain.example.org:8080', 'a port is no password');
  // the list of the Cammut console cleans once more, for a form that its own cleaner could miss
  const raw = { ...cam, components: [], servers: [{ ...cam.servers[0], url: ['https://owner:PW-MARK', 'schemed.example.org/mcp'].join('@') }] };
  assert.doesNotMatch(strip(expand({ type: mod.CammutView, props: { info: raw, tab: 'servers', t }, children: [] })), /PW-MARK|owner:/);
});

test('Desktop UI surfaces the ARTEX V0.6.5 OffSec platform and Mobile Telegram sync across Releases, Connections, and Status with unique SVG icons', (t0) => {
  assert.ok(typeof mod.kit.ICONS.artex === 'string' && mod.kit.ICONS.artex.includes('<path'), 'ICONS.artex SVG path exists');
  assert.ok(typeof mod.kit.ICONS.telegram === 'string' && mod.kit.ICONS.telegram.includes('<path'), 'ICONS.telegram SVG path exists');
  assert.notEqual(mod.kit.ICONS.artex, mod.kit.ICONS.telegram);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-artex-tg-ui-'));
  t0.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'artex'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'artex', 'pack.json'),
    JSON.stringify({ name: 'artex-platform', version: 'V0.6.5', role: 'autonomous-red-team-execution', enabled: true }),
    'utf8',
  );
  fs.mkdirSync(path.join(tmp, 'telegram'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'telegram', 'config.json'),
    JSON.stringify({ botToken: ['123456789', 'AAF_uiUnitProbeToken0000000000001'].join(':'), allowedUserIds: [4242] }),
    'utf8',
  );

  const store = createResearchSessionStore({ arcHome: tmp, molecullageRoot: path.join(tmp, 'no-library'), live: false });
  const data = store.snapshot();

  // Never leaks botToken into UI snapshot
  assert.equal(JSON.stringify(data).includes('AAF_uiUnitProbeToken'), false);

  // 1. Releases page renders 7 core capabilities + ARTEX platform & Mobile Telegram integration cards
  const relTree = mount((m) => m.kit.ReleasesPage, { data }).render();
  assert.equal(rowsOf(relTree, 'capability').length, 7);
  const integrations = rowsOf(relTree, 'integration');
  assert.deepEqual(integrations.map((r) => r.props['data-id']), ['artex', 'telegram']);
  assert.equal(all(integrations[0], (n) => n.props?.['data-ic'] === 'artex').length, 1);
  assert.equal(all(integrations[1], (n) => n.props?.['data-ic'] === 'telegram').length, 1);

  // 2. Connections -> Tool servers lists the ARTEX V0.6.5 OffSec platform (8787) and Mobile Telegram sync bridge (7430)
  const connTree = conn({ data, tab: 'servers' }).render();
  const srvNames = rowsOf(connTree, 'server').map(nameOf);
  assert.ok(srvNames.includes('ARTEX V0.6.5 OffSec platform'));
  assert.ok(srvNames.includes('Mobile Telegram sync bridge'));

  // 3. ConsolePanel -> Status renders ARTEX platform and Mobile Telegram status rows with dedicated icons
  const statusTree = mount((m) => m.kit.ConsolePanel, { data, view: 'status' }).render();
  const statusMap = Object.fromEntries(rowsOf(statusTree, 'statusline').map((r) => [nameOf(r), text(all(r, (n) => has(n, 'ak-status'))[0])]));
  assert.equal(statusMap['ARTEX platform'], 'On (--artex)');
  assert.equal(statusMap['Mobile Telegram'], 'Paired');
});
