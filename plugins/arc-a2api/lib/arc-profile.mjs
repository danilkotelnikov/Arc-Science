// Writes the A2API provider route into Arc Harness profiles and the local gateway key into credentials.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { arcHome, loadStore, ensureGatewayKey, saveStore, modelCatalog } from './accounts.mjs';
import { listModelSpecs } from './gemini-web.mjs';

const PLUGIN_SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function installProviderPackage(home = arcHome(), profiles = PROFILE_NAMES) {
  const results = [];
  for (const name of profiles) {
    const profileDir = path.join(home, 'profiles', name);
    if (!fs.existsSync(profileDir)) continue;
    const target = path.join(profileDir, 'node_modules', 'arc-a2api');
    try {
      fs.rmSync(target, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(PLUGIN_SOURCE, target, {
        recursive: true,
        filter: (source) => !/[\\/](?:test|_scratch|node_modules)(?:[\\/]|$)/.test(source.slice(PLUGIN_SOURCE.length)),
      });
      results.push({ profile: name, installed: true });
    } catch (error) {
      results.push({ profile: name, installed: false, reason: error.message });
    }
  }
  return results;
}

const PROFILE_NAMES = ['web', 'desktop', 'headless'];

function providerBlock(port, models) {
  const lines = [
    '      a2api:',
    '        displayName: A2API (Gemini App)',
    '        reasoning: low',
    '        apiKeyEnv: A2API_API_KEY',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${port}/v1`,
    '        compat:',
    '          supportsStore: false',
    '          supportsDeveloperRole: false',
    '          supportsReasoningEffort: true',
    '          maxTokensField: max_tokens',
    '        models:',
  ];
  for (const model of models) {
    const name = (model.display_name || model.id).replace(/: /g, ' ').replace(/"/g, '');
    lines.push(`        - id: ${model.id}`);
    lines.push(`          name: ${name} (Gemini App)`);
    lines.push('          reasoning: true');
    lines.push('          reasoningEfforts:');
    lines.push('            low: low');
    lines.push('            medium: medium');
    lines.push('            high: high');
    lines.push('          input:');
    lines.push('          - text');
    lines.push('          - image');
    lines.push('          contextWindow: 1048576');
    lines.push('          maxTokens: 65536');
  }
  return lines.join('\n');
}

export function upsertProviderBlock(yaml, block) {
  const lines = String(yaml || '').replace(/\r\n/g, '\n').split('\n');
  let start = lines.findIndex((line) => /^- id: llm-pi-ai\s*$/.test(line));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^- id: /.test(lines[i])) { end = i; break; }
  }
  let providersLine = -1;
  for (let i = start; i < end; i++) {
    if (/^\s+providers:\s*$/.test(lines[i])) { providersLine = i; break; }
  }
  if (providersLine < 0) {
    // Insert providers under config at the row's child indent.
    const configLine = lines.findIndex((line, i) => i > start && i < end && /^\s+config:\s*$/.test(line));
    if (configLine < 0) return null;
    lines.splice(configLine + 1, 0, '    providers:');
    providersLine = configLine + 1;
  }
  const providersIndent = lines[providersLine].match(/^\s*/)[0].length;
  // Remove an existing a2api entry inside this providers map.
  for (let i = providersLine + 1; i < end; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const indent = lines[i].match(/^\s*/)[0].length;
    if (indent <= providersIndent) break;
    if (indent === providersIndent + 2 && /^a2api:\s*$/.test(trimmed)) {
      let j = i + 1;
      while (j < end) {
        if (!lines[j].trim()) { j++; continue; }
        const nextIndent = lines[j].match(/^\s*/)[0].length;
        if (nextIndent <= providersIndent + 2) break;
        j++;
      }
      lines.splice(i, j - i);
      end -= (j - i);
      break;
    }
  }
  lines.splice(providersLine + 1, 0, block);
  return lines.join('\n');
}

export function upsertCredential(yaml, key) {
  const lines = String(yaml || 'version: 1\nrecords: {}\nrefs:\n').replace(/\r\n/g, '\n').split('\n');
  let refsLine = lines.findIndex((line) => /^refs:\s*$/.test(line));
  if (refsLine < 0) { lines.push('refs:'); refsLine = lines.length - 1; }
  let replaced = false;
  for (let i = refsLine + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i])) break;
    if (/^\s+A2API_API_KEY\s*:/.test(lines[i])) { lines[i] = `  A2API_API_KEY: ${JSON.stringify(key)}`; replaced = true; break; }
  }
  if (!replaced) {
    const insertAt = refsLine + 1;
    lines.splice(insertAt, 0, `  A2API_API_KEY: ${JSON.stringify(key)}`);
  }
  return `${lines.join('\n').replace(/\n*$/, '')}\n`;
}

export function installArcProfile({ home = arcHome(), profiles = PROFILE_NAMES, port, key } = {}) {
  const store = loadStore();
  const gatewayKey = key || ensureGatewayKey(store);
  saveStore(store);
  const actualPort = port || store.gateway.port || 3065;
  let models = modelCatalog(store);
  if (models.length === 0) {
    models = listModelSpecs().flatMap((spec) => [
      { id: spec.id, display_name: spec.name },
      { id: `${spec.id}-thinking`, display_name: `${spec.name} Thinking` },
    ]);
  }
  const catalog = models;
  const block = providerBlock(actualPort, catalog);
  const results = [];
  for (const name of profiles) {
    const file = path.join(home, 'profiles', name, 'cordis.patch.yml');
    if (!fs.existsSync(file)) { results.push({ profile: name, updated: false, missing: true }); continue; }
    const before = fs.readFileSync(file, 'utf8');
    const next = upsertProviderBlock(before, block);
    if (next == null) { results.push({ profile: name, updated: false, reason: 'llm-pi-ai row not found' }); continue; }
    if (next !== before) fs.writeFileSync(file, next, 'utf8');
    results.push({ profile: name, updated: next !== before, file });
  }
  const credFile = path.join(home, '.credentials.yaml');
  let credUpdated = false;
  if (fs.existsSync(credFile)) {
    const before = fs.readFileSync(credFile, 'utf8');
    const next = upsertCredential(before, gatewayKey);
    if (next !== before) { fs.writeFileSync(credFile, next, 'utf8'); credUpdated = true; }
  }
  const packages = installProviderPackage(home, profiles);
  return { port: actualPort, models: catalog.length, profiles: results, packages, credentialUpdated: credUpdated };
}

export function profileStatus({ home = arcHome(), profiles = PROFILE_NAMES } = {}) {
  return profiles.map((name) => {
    const file = path.join(home, 'profiles', name, 'cordis.patch.yml');
    if (!fs.existsSync(file)) return { profile: name, exists: false };
    const text = fs.readFileSync(file, 'utf8');
    return { profile: name, exists: true, hasA2api: /^\s+a2api:\s*$/m.test(text), file };
  });
}
