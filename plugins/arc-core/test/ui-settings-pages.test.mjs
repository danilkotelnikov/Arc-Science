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
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: (m) => { loaded = m; } } }, ...globals });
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
  const states = {}, refs = {}; let i = 0, j = 0, effects = [];
  const React = { createElement, Fragment: 'fragment',
    useState: (v) => { const k = i++; if (!(k in states)) states[k] = v; return [states[k], (n) => { states[k] = typeof n === 'function' ? n(states[k]) : n; }]; },
    useRef: (v) => { const k = j++; if (!(k in refs)) refs[k] = { current: v }; return refs[k]; },
    useEffect: (fn) => { effects.push(fn); } };
  const m = loadPanel(React, globals);
  const live = { t, ...props };
  const render = () => { i = 0; j = 0; effects = []; const tree = expand({ type: pick(m), props: { ...live }, children: [] }); for (const f of effects) f(); return tree; };
  return { render, set: (more) => Object.assign(live, more), hooks: () => [i, j, effects.length] };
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
  assert.deepEqual(tabs(tree).map(text), ['Map', 'Cammut', 'Rules']);
  // Check again sends the refresh of the console and reads the servers once more
  const seen = r.posts.length;
  click(button(tree, 'Check again'));
  await r.settle();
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
