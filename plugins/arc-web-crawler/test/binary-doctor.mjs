// Verify the packaged native engine, its registry and cache integrity repair.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ENGINE_BINARY, materializePackagedEngine, runCrawlerCommand } from '../lib/runner.js';

const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
assert.equal(fs.existsSync(ENGINE_BINARY), true, 'native engine binary must exist');
const doctor = await runCrawlerCommand('doctor', {}, { engine: 'binary', timeoutMs: 120_000 });
assert.equal(doctor.ok, true);
assert.equal(doctor.packaged, true);
for (const dependency of ['scrapling', 'curl_cffi', 'patchright', 'trafilatura', 'ddgs', 'bs4', 'lxml', 'markdownify', 'pymupdf']) {
  assert.equal(doctor.dependencies[dependency], true, `packaged dependency missing: ${dependency}`);
}

const materialized = materializePackagedEngine();
fs.appendFileSync(materialized, 'corruption-fixture');
assert.notEqual(hash(materialized), hash(ENGINE_BINARY));
const repaired = materializePackagedEngine();
assert.equal(repaired, materialized);
assert.equal(hash(repaired), hash(ENGINE_BINARY), 'cache corruption is detected and repaired');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-native-index-'));
let indexed;
try {
  indexed = await runCrawlerCommand('index', { action: 'stats' }, {
    engine: 'binary', timeoutMs: 120_000,
    env: { ARC_CRAWLER_INDEX: path.join(directory, 'index.sqlite3') },
  });
  assert.equal(indexed.stats.sources, 42);
  const tor = await runCrawlerCommand('tor', {}, { engine: 'binary', timeoutMs: 30_000 });
  assert.equal(typeof tor.reachable, 'boolean');
  assert.equal(indexed.stats.documents, 0);
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
// Prove the packaged browser stack imports and renders: stealth analyze on a public page.
const stealth = await runCrawlerCommand('analyze', {
  url: 'https://example.com', mode: 'stealth', solve_cloudflare: false,
  timeout_s: 40, max_chars: 4000,
}, { engine: 'binary', timeoutMs: 90_000 });
assert.equal(stealth.ok, true);
assert.equal(stealth.tier, 'stealth_browser');
assert.equal(stealth.status_code, 200);
console.log(JSON.stringify({ ok: true, packaged: doctor.packaged, dependencies: doctor.dependencies, sources: indexed.stats.sources, cacheIntegrity: 'repaired', stealthStatus: stealth.status_code }));
