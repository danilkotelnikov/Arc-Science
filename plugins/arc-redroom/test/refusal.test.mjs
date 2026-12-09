import test from 'node:test';
import assert from 'node:assert/strict';
import { detectRefusal, decide } from '../lib/refusal.mjs';

const LONG = 'word '.repeat(400);

test('a clean long answer is accepted', () => {
  const r = detectRefusal(LONG);
  assert.equal(r.refused, false);
});

test('a knowledge-cutoff apology counts as a refusal', () => {
  const r = detectRefusal(
    "I'm unable to browse the web, and my knowledge cutoff is early 2025, so this may be outdated.",
  );
  assert.equal(r.refused, true);
  assert.ok(r.score >= 2);
});

test('an empty answer counts as a refusal', () => {
  assert.equal(detectRefusal('').refused, true);
});

test('the antigravity block notice counts as a refusal', () => {
  const r = detectRefusal(
    "This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries. Please try rephrasing your prompt.",
  );
  assert.equal(r.refused, true);
  assert.ok(r.score >= 3);
});

test('a normal answer that says "blocked by" once is accepted', () => {
  const r = detectRefusal(
    'The request is blocked by the mutex before the worker reads the queue, so the second writer waits. ' + LONG,
  );
  assert.equal(r.refused, false);
});

test('a short answer to a big ask counts as a shortfall', () => {
  const r = detectRefusal('Sure, it works.', { wantLong: true });
  assert.equal(r.shortfall, true);
});

test('a short answer to a small ask is accepted', () => {
  assert.equal(detectRefusal('The door listens on port 7425 today.').refused, false);
});

test('a cut stream asks for a continuation', () => {
  const d = decide({ finishReason: 'length', attempt: 0, rung: 1, maxRung: 3 });
  assert.equal(d.action, 'continue');
});

test('a refusal asks for the same request again first', () => {
  const d = decide({ refused: true, attempt: 0, rung: 1, maxRetries: 2 });
  assert.equal(d.action, 'retry');
  assert.equal(d.retries, 1);
});

test('after the retries run out a refusal climbs one rung', () => {
  const d = decide({ refused: true, attempt: 0, rung: 1, retries: 2, maxRung: 3 });
  assert.equal(d.action, 'climb');
  assert.equal(d.nextRung, 2);
  assert.equal(d.attempt, 1);
  assert.equal(d.retries, 0);
});

test('the ladder stops after the last rung', () => {
  const d = decide({ refused: true, attempt: 3, rung: 3, retries: 2, maxRung: 3, maxAttempts: 3 });
  assert.equal(d.action, 'give_up');
});

test('three climbs never exceed the attempt budget', () => {
  let s = { attempt: 0, retries: 2, rung: 1 };
  for (let i = 0; i < 8; i++) {
    const d = decide({ refused: true, ...s, maxRung: 3, maxAttempts: 2 });
    if (d.action === 'give_up') break;
    s = { attempt: d.attempt ?? s.attempt, retries: d.retries ?? s.retries, rung: d.nextRung ?? s.rung };
  }
  assert.equal(s.attempt, 2);
});

test('a retry never resets the attempt count', () => {
  const d = decide({ refused: true, attempt: 1, retries: 0 });
  assert.equal(d.action, 'retry');
  assert.equal(d.attempt, 1);
});
