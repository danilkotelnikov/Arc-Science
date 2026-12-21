// The model autofetch fills every parameter a model row can carry.
//   node --test test/model-autofetch.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileCatalogue, withCatalogueParameter, effortLevels, prettyName, modalities } from '../lib/model-autofetch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'models.json'), 'utf8'));
const catalogue = readFileCatalogue(fixture);
const entry = (id) => catalogue.get(id);

test('a text-only model keeps text input and gets no reasoning levels', () => {
  const row = withCatalogueParameter({ id: 'text-only-model', name: 'Text Only' }, entry('text-only-model'));
  assert.deepEqual(row.input, ['text']);
  assert.equal(row.reasoningEfforts, undefined);
  assert.equal(row.contextWindow, 131072);
  assert.equal(row.maxTokens, 16384);
});

test('a model that reads images gets image input', () => {
  const row = withCatalogueParameter({ id: 'vision-model' }, entry('vision-model'));
  assert.deepEqual(row.input, ['text', 'image']);
});

test('a model that reads video only keeps the modalities the profile schema accepts', () => {
  const row = withCatalogueParameter({ id: 'video-model' }, entry('video-model'));
  assert.deepEqual(row.input, ['text', 'image']);
});

test('a reasoning model offers six levels including xhigh and max mapped to wire values', () => {
  const row = withCatalogueParameter({ id: 'vision-model' }, entry('vision-model'));
  assert.deepEqual(Object.keys(row.reasoningEfforts), ['off', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(row.reasoningEfforts.off, null);
  assert.equal(row.reasoningEfforts.low, 'low');
  assert.equal(row.reasoningEfforts.medium, 'medium');
  assert.equal(row.reasoningEfforts.high, 'high');
  assert.equal(row.reasoningEfforts.xhigh, 'xhigh');
  assert.equal(row.reasoningEfforts.max, 'max');
  assert.ok(effortLevels().every((level) => level in row.reasoningEfforts));
});

test('non-array inputModalities and non-positive or non-integer capacities are rejected cleanly', () => {
  assert.equal(modalities('text'), undefined);
  assert.equal(modalities({ input: ['text'] }), undefined);
  const row = withCatalogueParameter(
    { id: 'vision-model', inputModalities: 'not-an-array', contextWindow: -10, maxTokens: Number.NaN },
    entry('vision-model'),
  );
  assert.deepEqual(row.input, ['text', 'image']);
  assert.equal(row.contextWindow, entry('vision-model').context);
  assert.equal(row.maxTokens, entry('vision-model').maxOutput);
});

test('the endpoint number wins over the catalogue', () => {
  const row = withCatalogueParameter({ id: 'vision-model', contextWindow: 500000 }, entry('vision-model'));
  assert.equal(row.contextWindow, 500000);
});

test('api aliases stay out of a row whose schema has no alias field', () => {
  const row = withCatalogueParameter({ id: 'alias-model' }, entry('alias-model'));
  assert.deepEqual(Object.keys(row).sort(), ['contextWindow', 'id', 'input', 'name']);
  assert.equal(row.name, 'Aliased');
});

test('the resolver names no gateway and no vendor', () => {
  const text = fs.readFileSync(path.join(here, '..', 'lib', 'model-autofetch.mjs'), 'utf8');
  assert.equal(/oneaiapikey|one ai/i.test(text), false);
});

test('a name equal to the id is replaced by the catalogue name', () => {
  const row = withCatalogueParameter({ id: 'vision-model', name: 'vision-model' }, entry('vision-model'));
  assert.equal(row.name, 'Vision');
});

test('an id with no catalogue row reads as words', () => {
  assert.equal(prettyName('code-files'), 'Code Files');
  assert.equal(prettyName('video-tts-hd'), 'Video TTS HD');
  assert.equal(prettyName('web-fetch'), 'Web Fetch');
  assert.equal(prettyName('auto:best'), 'Auto Best');
  assert.equal(prettyName('flint-v1.0-2:free'), 'Flint v1.0 2');
  assert.equal(prettyName('nemotron-3-nano-omni-30b-a3b-reasoning'), 'Nemotron 3 Nano Omni 30B A3B Reasoning');
});

test('a readable name the endpoint supplied stays', () => {
  const row = withCatalogueParameter({ id: 'vision-model', name: 'Vision Pro' }, entry('vision-model'));
  assert.equal(row.name, 'Vision Pro');
});

test('a free tier marker is not part of the label', () => {
  assert.equal(prettyName('beam-1-0:free'), 'Beam 1.0');
  assert.equal(prettyName('z-ai-glm-5.3:free'), 'Z AI GLM 5.3');
});
