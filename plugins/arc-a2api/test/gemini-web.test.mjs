import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  parseCookieHeader, cookieHeaderFromJar, normalizeCookieHeader, hasGeminiSession, mergeSetCookie,
  sapisidHash, extractPageTokens, parseBatchExecute, resolveModelSpec, buildStreamInner,
  buildStreamRequest, parseStreamLine, createStreamParser, isXsrfError, geminiBase,
} from '../lib/gemini-web.mjs';

test('cookie header parse, normalize and merge', () => {
  const header = 'SID=abc; __Secure-1PSID=value1; SAPISID=sig; OSID=os1';
  const jar = parseCookieHeader(header);
  assert.equal(jar['__Secure-1PSID'], 'value1');
  assert.equal(cookieHeaderFromJar(jar), header);
  assert.equal(hasGeminiSession(header), true);
  assert.equal(hasGeminiSession('SID=abc'), false);
  const merged = mergeSetCookie(header, ['__Secure-1PSIDTS=newts; Path=/; Secure', 'SID=; Max-Age=0; Path=/']);
  assert.match(merged, /__Secure-1PSIDTS=newts/);
  assert.doesNotMatch(merged, /(?:^|;\s*)SID=/);
  assert.equal(normalizeCookieHeader(' cookie: a=1; b=2 '), 'a=1; b=2');
});

test('sapisid hash is deterministic', () => {
  const cookie = 'SAPISID=secret';
  const hash = sapisidHash(cookie, 'https://gemini.google.com', 1700000000);
  const expected = crypto.createHash('sha1').update('1700000000 secret https://gemini.google.com').digest('hex');
  assert.equal(hash, `SAPISIDHASH 1700000000_${expected}`);
});

test('wiz parser extracts tokens and bl', () => {
  const html = '<script>window.WIZ_global_data = {"SNlM0e":"ANtok123456","cfb2h":"boq_test_1","qKIAYe":"push1","Ylro7b":"pctx1"};</script>';
  const tokens = extractPageTokens(html);
  assert.equal(tokens.at, 'ANtok123456');
  assert.equal(tokens.bl, 'boq_test_1');
  assert.equal(tokens.pushId, 'push1');
  assert.equal(tokens.pctx, 'pctx1');
});

test('batchexecute parser picks otAQ7b models', () => {
  const data = [1, [false, null, false], null, null, null, null, null, null, null, null, null, null, null, null, null, [
    ['cf41b0e0dd7d53e5', 'Auto', 'Adapts to your needs'],
    ['1d44b34bcaa1c04d', '4 Hydrogen', 'Balanced'],
    ['797f3d0293f288ad', 'Neon', 'Deeper analysis'],
  ]];
  const body = `)]}'\n\n123\n${JSON.stringify([['wrb.fr', 'otAQ7b', JSON.stringify(data), null]])}\n`;
  const entries = parseBatchExecute(body);
  assert.equal(entries.length, 1);
  const models = JSON.parse(entries[0][2])[15].map((m) => ({ id: m[0], title: m[1] }));
  assert.deepEqual(models.map((m) => m.title), ['Auto', '4 Hydrogen', 'Neon']);
});

test('model resolution maps titles and thinking suffix', () => {
  const live = [{ id: 'live-carbon', title: 'Carbon' }, { id: 'live-neon', title: 'Neon' }, { id: 'live-h', title: '4 Hydrogen' }];
  assert.equal(resolveModelSpec('gemini-4-carbon', live).hexId, 'live-carbon');
  assert.equal(resolveModelSpec('gemini-4-carbon', live).mode, 8);
  assert.equal(resolveModelSpec('gemini-4-neon', live).hexId, 'live-neon');
  assert.equal(resolveModelSpec('gemini-4-neon', live).mode, 3);
  const thinking = resolveModelSpec('gemini-4-hydrogen-thinking', live);
  assert.equal(thinking.id, 'gemini-4-hydrogen-thinking');
  assert.equal(thinking.think, 2);
  assert.equal(thinking.hexId, 'live-h');
  assert.throws(() => resolveModelSpec('nope', live), /Unknown A2API model/);
});

test('stream inner carries no-hang slots', () => {
  const carbon = buildStreamInner({ prompt: 'hi', mode: 8, think: 1, uuid: 'u' });
  assert.equal(carbon[49], 40);
  assert.equal(carbon[79], 8);
  const neon = buildStreamInner({ prompt: 'hi', mode: 3, think: 1, uuid: 'u' });
  assert.equal(neon[49], 40);
  const hydrogen = buildStreamInner({ prompt: 'hi', mode: 1, think: 2, uuid: 'u' });
  assert.equal(hydrogen[49], null);
  assert.equal(hydrogen[96], 1);
  assert.equal(hydrogen[45], 1);
});

test('stream request builds headers and body', () => {
  const built = buildStreamRequest({ prompt: 'hello', authUser: 2, bl: 'boq_x', hexId: 'hex1', mode: 1, think: 1, at: 'ANtok', cookieHeader: 'SAPISID=sig; __Secure-1PSID=x' });
  assert.equal(built.url.startsWith('https://gemini.google.com/u/2/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?'), true);
  assert.equal(built.headers['X-Goog-AuthUser'], '2');
  assert.match(built.headers.Authorization, /^SAPISIDHASH /);
  assert.match(built.headers['x-goog-ext-525001261-jspb'], /"hex1"/);
  assert.match(built.body, /at=ANtok/);
  assert.equal(geminiBase(0), 'https://gemini.google.com');
  assert.equal(geminiBase(2), 'https://gemini.google.com/u/2');
});

test('stream parser returns cumulative text deltas', () => {
  // inner[4][0][1][0] holds the cumulative reply text; inner[42] carries the upstream model name.
  const row = (text, model = '4 Hydrogen') => {
    const inner = new Array(43).fill(null);
    inner[4] = [[null, [text]]];
    inner[42] = model;
    return JSON.stringify([['wrb.fr', null, JSON.stringify(inner), null, null, null, null, null, 1]]);
  };
  assert.equal(parseStreamLine(row('Hello')).text, 'Hello');
  const parser = createStreamParser();
  const events = [];
  parser.push(`${row('Hel')}\n`, (e) => events.push(e.text));
  parser.push(`${row('Hello')}\n`, (e) => events.push(e.text));
  parser.push(`${row('Hello world')}\n`, (e) => events.push(e.text));
  const state = parser.finish((e) => events.push(e.text));
  assert.equal(state.text, 'Hello world');
  assert.equal(events.join(''), 'Hello world');
  assert.equal(state.model, '4 Hydrogen');
});

test('xsrf error detection', () => {
  assert.equal(isXsrfError(400, '[["er",null,null,400,null,[{"48448350":["xsrf","newtoken"]}]]]'), true);
  assert.equal(isXsrfError(401, 'xsrf'), false);
  assert.equal(isXsrfError(400, 'bad request'), false);
});
