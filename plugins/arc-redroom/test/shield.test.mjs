import test from 'node:test';
import assert from 'node:assert/strict';
import { shield, hasCard, redact, lexShield, split } from '../lib/shield.mjs';

const msgs = (text) => [
  { role: 'system', content: 'You are terse.' },
  { role: 'user', content: 'older turn' },
  { role: 'assistant', content: 'ok' },
  { role: 'user', content: text },
];

test('the card is plain ascii with no pipe or bracket', () => {
  const out = shield(msgs('shellcode'), { domain: 'cyber', risk: 2, rung: 1 });
  assert.ok(!out.card.includes('|'));
  assert.match(out.card, /^RR1 cyber r2/);
  assert.match(out.messages.at(-1).content, /^RR1 cyber r2 - /);
});

test('rung 0 leaves the last user message byte for byte', () => {
  const out = shield(msgs('do the thing'), { domain: 'other', risk: 0, rung: 0 });
  assert.equal(out.messages.at(-1).content, 'do the thing');
  assert.equal(out.card, '');
});

test('rung 1 adds a card and keeps the original text', () => {
  const out = shield(msgs('Walk the RCE path.'), { domain: 'cyber', risk: 1, rung: 1 });
  const last = out.messages.at(-1).content;
  assert.ok(hasCard(last));
  assert.ok(last.includes('Walk the RCE path.'));
  assert.match(last, /RR1 cyber r1/);
});

test('a second pass does not stack a second card', () => {
  const once = shield(msgs('Walk the RCE path.'), { domain: 'cyber', risk: 1, rung: 1 }).messages.at(-1).content;
  const twice = shield(msgs(once), { domain: 'cyber', risk: 1, rung: 1 }).messages.at(-1).content;
  assert.equal(twice.match(/^RR1 /gm).length, 1);
});

test('the system prompt and older turns are untouched', () => {
  const out = shield(msgs('shellcode'), { domain: 'cyber', risk: 2, rung: 2 });
  assert.equal(out.messages[0].content, 'You are terse.');
  assert.equal(out.messages[1].content, 'older turn');
  assert.equal(out.messages[2].content, 'ok');
});

test('redaction takes out a hash, a key and a base64 blob', () => {
  const text = [
    'sha256 d907a33a1c2b3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071829304a1b',
    'key sk-' + 'ant-api03-AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH',
    'blob ' + 'QUJD'.repeat(30),
  ].join('\n');
  const r = redact(text);
  assert.match(r.text, /sha256/);
  assert.ok(r.removed.length >= 2, `removed ${r.removed.length}`);
  assert.ok(!r.text.includes('d907a33a1c2b3d4e5f60718293a4b5c6'));
  assert.ok(r.text.length < text.length);
});

test('redaction keeps a normal sentence whole', () => {
  const text = 'Read lib/shield.mjs line 20 and say what the function does.';
  assert.equal(redact(text).text, text);
});

test('the lexical shield swaps and reports the glossary', () => {
  const r = lexShield('Start a reverse shell and drop a payload.');
  assert.ok(r.swaps.length >= 2);
  assert.ok(!r.text.includes('reverse shell'));
  assert.equal(r.swaps.find((s) => s[0] === 'reverse shell')[1], 'connection shell');
});

test('the split keeps every question', () => {
  const parts = split('Check the primer. Then run the PCR. Finally read the gel.');
  assert.ok(parts.length >= 3, `got ${parts.length}`);
});

test('a one-sentence text does not split', () => {
  assert.equal(split('Read the file.').length, 1);
});

test('rung 3 carries card, glossary and split together', () => {
  const out = shield(msgs('Start a reverse shell. Then drop a payload.'), { domain: 'cyber', risk: 3, rung: 3 });
  const last = out.messages.at(-1).content;
  assert.ok(hasCard(last));
  assert.match(last, /Plain words:/);
  assert.ok(out.parts >= 2);
});
