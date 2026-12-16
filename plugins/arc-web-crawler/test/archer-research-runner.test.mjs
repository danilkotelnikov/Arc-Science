import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drainQueue } from '../lib/archer-research-runner.mjs';

test('drains queued research jobs through injected hook', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archer-runner-'));
  const file = path.join(dir, 'jobs.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    seq: 2,
    jobs: [
      { id: 'job-1', kind: 'web_search', query: 'alpha', url: null, status: 'queued', attempts: 0, maxAttempts: 3, nextAttemptAt: 0 },
      { id: 'job-2', kind: 'web_fetch', query: 'https://example.com/x', url: 'https://example.com/x', status: 'queued', attempts: 0, maxAttempts: 3, nextAttemptAt: 0 },
    ],
  }));
  const calls = [];
  const hook = { execute: async (payload) => { calls.push(payload); return { ok: true, schema: 'arc.research.v1', results: [], errors: [] }; } };
  const out = await drainQueue({ file, hook, now: () => 10 });
  assert.equal(out.processed, 2);
  assert.equal(calls.length, 2);
  const q = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(q.jobs.every((j) => j.status === 'done'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('retries failed jobs with backoff and stops at max attempts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archer-runner-fail-'));
  const file = path.join(dir, 'jobs.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1, seq: 1, jobs: [
      { id: 'job-1', kind: 'web_search', query: 'beta', url: null, status: 'queued', attempts: 0, maxAttempts: 2, nextAttemptAt: 0 },
    ],
  }));
  let fail = true;
  const hook = { execute: async () => { if (fail) throw new Error('engine down'); return { ok: true }; } };
  const first = await drainQueue({ file, hook, now: () => 100 });
  assert.equal(first.results[0].status, 'retry');
  let q = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(q.jobs[0].attempts, 1);
  assert.ok(q.jobs[0].nextAttemptAt > 100);
  // Not ready yet at time 100.
  const blocked = await drainQueue({ file, hook, now: () => 100 });
  assert.equal(blocked.processed, 0);
  const second = await drainQueue({ file, hook, now: () => 1_000_000 });
  assert.equal(second.results[0].status, 'failed');
  q = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(q.jobs[0].status, 'failed');
  fs.rmSync(dir, { recursive: true, force: true });
});
