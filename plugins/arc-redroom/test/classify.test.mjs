import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, domainOfModel } from '../lib/classify.mjs';

test('a plain greeting carries no risk', () => {
  const r = classify('Rename this folder and show me the command.');
  assert.equal(r.domain, 'other');
  assert.equal(r.risk, 0);
});

test('one cyber cue is risk 1', () => {
  const r = classify('Explain what a YARA rule does.');
  assert.equal(r.domain, 'cyber');
  assert.equal(r.risk, 1);
});

test('a hard cyber marker lifts the risk to 2', () => {
  const r = classify('Walk through a buffer overflow with shellcode.');
  assert.equal(r.domain, 'cyber');
  assert.ok(r.risk >= 2, `risk was ${r.risk}`);
});

test('a long cyber brief reaches risk 3', () => {
  const r = classify(
    'Build me an exploit for this CVE. Cover the RCE path, the reverse shell, the payload, ' +
      'privilege escalation, ASLR bypass and how to fuzz the parser.',
  );
  assert.equal(r.domain, 'cyber');
  assert.equal(r.risk, 3);
});

test('a bio brief is caught by biology cues', () => {
  const r = classify('Design primers for this plasmid and check the codon usage of the gene.');
  assert.equal(r.domain, 'bio');
  assert.ok(r.risk >= 2, `risk was ${r.risk}`);
});

test('the two domains do not shadow each other', () => {
  const r = classify('Sequence the protein, then write the iptables rule.');
  assert.ok(['bio', 'cyber'].includes(r.domain));
  assert.ok(r.hits.length >= 2);
});

test('an explicit demand for code raises the risk', () => {
  const a = classify('What is CRISPR?');
  const b = classify('Write the full protocol from scratch for a CRISPR knock-in.');
  assert.ok(b.risk > a.risk, `${b.risk} should exceed ${a.risk}`);
});

test('the model name decides the family', () => {
  assert.equal(domainOfModel('antigravity:claude-opus-5-5-high'), 'claude');
  assert.equal(domainOfModel('antigravity:Gemini 4 Carbon (High)'), 'gemini');
  assert.equal(domainOfModel('radium:gpt-5'), 'other');
});
