import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatModelLabel,
  groupModelsByFamily,
  resolveCatalogFamily,
  selectFeaturedCatalog,
  stripSettingsParens,
} from '../lib/model-catalog.mjs';

test('model labels drop parenthetical settings and keep only the average', () => {
  assert.equal(stripSettingsParens('GLM 5.3 Flash Uncensored (8/8, $0.042/$0.14)'), 'GLM 5.3 Flash Uncensored');
  assert.equal(stripSettingsParens('OrcaCyber GLM 5.4 (OrcaRouter)'), 'OrcaCyber GLM 5.4');
  assert.equal(stripSettingsParens('DeepSeek V4.1 Flash 1214 Uncensored (Thinking)'), 'DeepSeek V4.1 Flash 1214 Uncensored (Thinking)');
  assert.equal(formatModelLabel('GLM 5.3 Flash Uncensored (Gondola)', 0.187), 'GLM 5.3 Flash Uncensored, $0.187');
  assert.equal(formatModelLabel('Abliterated Large Flash (8/8, ZDR, 228 tok/s)', 1.462), 'Abliterated Large Flash, $1.46');
});

test('catalog families keep OrcaCyber apart from the base Ergo and GLM rows', () => {
  assert.equal(resolveCatalogFamily('orca/orcacyber-glm-5.4'), 'orcacyber');
  assert.equal(resolveCatalogFamily('orca/orcacyber-ergo-1.0'), 'orcacyber');
  assert.equal(resolveCatalogFamily('z-ai/glm-5.3-flash-uncensored'), 'glm');
  assert.equal(resolveCatalogFamily('deepseek/deepseek-v4.1-flash-1214-uncensored:thinking'), 'deepseek');
  assert.equal(resolveCatalogFamily('nodecode/cyber-v1'), 'cyber');
  assert.equal(resolveCatalogFamily('abliteration-ai/abliterated-model-large-flash-v2'), 'abliteration');
});

test('featured catalog keeps uncensored and cyber tool models and groups them by family', () => {
  const featured = selectFeaturedCatalog({
    data: [
      { id: 'z-ai/glm-5.3-flash-uncensored', name: 'GLM 5.3 Flash Uncensored (Gondola)', tools: true, available: true, context_length: 1000000, pricing: { prompt: 8.6e-8, completion: 2.88e-7 } },
      { id: 'orca/orcacyber-glm-5.4', name: 'OrcaCyber GLM 5.4 (OrcaRouter)', tools: true, available: true, context_length: 1048576, categories: ['Security'], pricing: { prompt: 2.73e-6, completion: 8.58e-6 } },
      { id: 'deepseek/deepseek-v4.1-flash-1214-uncensored', name: 'DeepSeek V4.1 Flash 1214 Uncensored', tools: true, available: true, context_length: 1048576, pricing: { prompt: 1.95e-7, completion: 7.8e-7 } },
      { id: 'aion-labs/aion-3.5', name: 'Aion 3.5 (AionLabs)', tools: true, available: true, categories: ['Roleplay'], pricing: { prompt: 1e-6, completion: 2e-6 } },
    ],
  });
  assert.deepEqual(featured.map((row) => row.id), [
    'z-ai/glm-5.3-flash-uncensored',
    'orca/orcacyber-glm-5.4',
    'deepseek/deepseek-v4.1-flash-1214-uncensored',
  ]);
  assert.equal(featured[0].name, 'GLM 5.3 Flash Uncensored, $0.187');
  assert.ok(!featured[0].name.includes('('));
  const groups = groupModelsByFamily(featured);
  assert.deepEqual(groups.map((g) => g.id), ['orcacyber', 'glm', 'deepseek']);
});
