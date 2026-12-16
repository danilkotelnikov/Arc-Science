#!/usr/bin/env node
// Archer research worker: drains the persistent Archer research queue through Arc Crawler.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createArcherResearchHook } from './archer-research-hook.mjs';

const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 500;

function defaultQueuePath() {
  const home = (process.env.ARC_HOME || '').trim() || path.join(os.homedir(), '.arc');
  return path.join(home, 'archer-research-jobs.json');
}

function loadQueue(file) {
  if (!fs.existsSync(file)) return { version: 1, seq: 0, jobs: [] };
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || !Array.isArray(data.jobs)) throw new Error('invalid research queue');
  return data;
}

function saveQueue(file, queue) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + `.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(queue, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function claimNext(queue, now = Date.now()) {
  for (const job of queue.jobs) {
    if ((job.status === 'queued' || job.status === 'retry') && Number(job.nextAttemptAt || 0) <= now) {
      job.status = 'running';
      job.attempts = Number(job.attempts || 0) + 1;
      job.startedAt = now;
      return job;
    }
  }
  return null;
}

function completeJob(job, result) {
  job.status = 'done';
  job.result = result;
  job.finishedAt = Date.now();
}

function failJob(job, error, now = Date.now()) {
  job.error = String(error && error.message ? error.message : error).slice(0, 1000);
  const attempts = Number(job.attempts || 0);
  const maxAttempts = Number(job.maxAttempts || 3);
  if (attempts >= maxAttempts) {
    job.status = 'failed';
    job.finishedAt = now;
  } else {
    const shift = Math.min(Math.max(attempts - 1, 0), 5);
    const delay = Math.min(BASE_BACKOFF_MS * (2 ** shift), MAX_BACKOFF_MS);
    job.status = 'retry';
    job.nextAttemptAt = now + delay;
  }
}

export async function drainQueue({ file, hook = createArcherResearchHook(), maxJobs = 20, now = Date.now } = {}) {
  const queuePath = file || defaultQueuePath();
  const results = [];
  for (let i = 0; i < maxJobs; i++) {
    const queue = loadQueue(queuePath);
    const job = claimNext(queue, now());
    if (!job) break;
    saveQueue(queuePath, queue);
    try {
      const payload = {
        schema: 'arc.research.v1',
        queries: job.kind === 'web_search' ? [job.query] : [],
        urls: job.url ? [job.url] : (job.kind === 'web_fetch' && job.query.startsWith('http') ? [job.query] : []),
        max_results: 8,
        concurrency: 4,
      };
      if (job.kind === 'web_fetch' && !payload.urls.length) payload.urls = [job.query];
      const result = await hook.execute(payload);
      completeJob(job, result);
      results.push({ id: job.id, status: 'done' });
    } catch (err) {
      failJob(job, err, now());
      results.push({ id: job.id, status: job.status, error: job.error });
    }
    const next = loadQueue(queuePath);
    const target = next.jobs.find((j) => j.id === job.id);
    if (target) Object.assign(target, job);
    saveQueue(queuePath, next);
  }
  return { ok: true, processed: results.length, results };
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const file = flag('--queue') || defaultQueuePath();
  const watch = args.includes('--watch');
  const hook = createArcherResearchHook();
  do {
    const out = await drainQueue({ file, hook });
    process.stdout.write(JSON.stringify(out) + '\n');
    if (!watch) break;
    await new Promise((r) => setTimeout(r, 1000));
  } while (true);
}

if (process.argv[1] && new URL(import.meta.url).pathname === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).pathname) {
  main().catch((err) => {
    process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  });
}

export { claimNext, failJob, loadQueue, saveQueue };
