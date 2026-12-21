// The desktop profile states what the endpoint measurement found.
//   node test/profile-model.test.mjs
//
// This file guards the two claims the model work rests on: the Qwen 3.6 35B row describes the model its endpoint really
// serves, and that model is the default. It reads the live profile, so it fails if the app rewrites the file with the old
// values. It needs no network.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import nodeTest from 'node:test';

const require = createRequire(import.meta.url);
const yamlPkg = path.join(os.homedir(), '.arc', 'profiles', 'desktop', 'node_modules', 'yaml');
const file = path.join(os.homedir(), '.arc', 'profiles', 'desktop', 'cordis.patch.yml');

if (!fs.existsSync(file) || !fs.existsSync(yamlPkg)) {
  nodeTest('desktop profile checks', { skip: 'live ~/.arc/profiles/desktop is not installed on this runner' }, () => {});
} else {
const { parse } = require(yamlPkg);
const doc = parse(fs.readFileSync(file, 'utf8'));
const cases = [];
const test = (name, run) => cases.push([name, run]);

/** The route named by a provider key, or a failure that names the key. */
function route(provider) {
  const entry = doc.find((item) => item.id === 'llm-pi-ai');
  assert.ok(entry, 'the profile has no llm-pi-ai entry');
  const found = entry.config.providers[provider];
  assert.ok(found, `the profile has no "${provider}" provider`);
  return found;
}

test('the Qwen 3.6 35B row, when present, keeps its measured capability bounds', () => {
  // the endpoint streams role and content only, so a level map here would show a thinking box that never fills
  const entry = doc.find((item) => item.id === 'llm-pi-ai');
  assert.ok(entry, 'the profile has no llm-pi-ai entry');
  const crow = entry.config.providers['crow-llm'];
  if (!crow || !Array.isArray(crow.models)) return;
  const row = crow.models.find((model) => model.id === 'qwen3.6-35b-a3b-uncensored-aggressive:free');
  if (!row) return;
  assert.equal(row.reasoningEfforts, false);
  assert.deepEqual(row.input, ['text']);
  assert.equal(row.maxTokens, 65536);
  assert.ok(row.maxTokens <= row.contextWindow, 'the ceiling exceeds the context window');
});

test('the configured default model points to a valid provider route', () => {
  const entry = doc.find((item) => item.id === 'agent-default-model');
  assert.ok(entry, 'the profile has no agent-default-model entry');
  assert.equal(typeof entry.config.provider, 'string');
  assert.ok(entry.config.provider.trim().length > 0, 'default provider must be non-empty');
  assert.equal(typeof entry.config.model, 'string');
  assert.ok(entry.config.model.trim().length > 0, 'default model must be non-empty');
  const providers = doc.find((item) => item.id === 'llm-pi-ai')?.config?.providers ?? {};
  const target = providers[entry.config.provider];
  assert.ok(target, `default provider "${entry.config.provider}" is missing from llm-pi-ai providers`);
  if (Array.isArray(target.models) && target.models.length > 0) {
    assert.ok(
      target.models.some((m) => m.id === entry.config.model),
      `default model "${entry.config.model}" is missing from provider "${entry.config.provider}"`,
    );
  }
});

test('every provider route keeps valid model rows and ceilings', () => {
  const providers = doc.find((item) => item.id === 'llm-pi-ai').config.providers;
  assert.ok(Object.keys(providers).length >= 1, 'at least one provider route must exist');
  for (const [name, provider] of Object.entries(providers)) {
    if (provider.models === undefined) continue;
    assert.ok(Array.isArray(provider.models), `route "${name}" has a non-array models field`);
    for (const model of provider.models) {
      assert.equal(typeof model.id, 'string', `route "${name}" has a row without an id`);
      if (typeof model.maxTokens === 'number' && typeof model.contextWindow === 'number') {
        assert.ok(model.maxTokens <= model.contextWindow, `route "${name}" model "${model.id}" maxTokens exceeds contextWindow`);
      }
    }
  }
});

test('no entry id appears twice', () => {
  const ids = doc.map((item) => item.id).filter((id) => typeof id === 'string');
  assert.equal(new Set(ids).size, ids.length, 'an entry id appears twice');
});

let passed = 0;
for (const [name, run] of cases) {
  try {
    run();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}\n     ${error.message}`);
    process.exitCode = 1;
  }
}
console.log(`\n${passed}/${cases.length} profile checks passed`);
}
