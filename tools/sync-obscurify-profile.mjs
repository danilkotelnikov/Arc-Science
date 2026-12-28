#!/usr/bin/env node
/**
 * Refresh the live desktop Obscurify model list from the public catalog.
 * Writes names without parenthetical settings and with the average price.
 * Also expands subagent allowedModels to every configured provider model.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderProfileModelYaml, selectFeaturedCatalog } from '../lib/model-catalog.mjs';
import { syncAllowedModels } from '../lib/subagent-routes.mjs';

const profile = process.argv[2] || path.join(os.homedir(), '.arc', 'profiles', 'desktop', 'cordis.patch.yml');
const body = await fetch('https://obscurify.ai/v1/models').then((r) => {
  if (!r.ok) throw new Error(`Obscurify catalog HTTP ${r.status}`);
  return r.json();
});
const featured = selectFeaturedCatalog(body);
if (featured.length < 8) throw new Error(`featured catalog too small: ${featured.length}`);

let yaml = fs.readFileSync(profile, 'utf8');
const modelsYaml = featured.map(renderProfileModelYaml).join('\n');
const obscurifyBlock = /(      obscurify:\n(?:        .*\n)*?        models:\n)([\s\S]*?)(\n      google-vertex:)/;
if (!obscurifyBlock.test(yaml)) throw new Error('obscurify models block not found');
yaml = yaml.replace(obscurifyBlock, (_, head, _old, tail) => `${head}${modelsYaml}${tail}`);

const synced = syncAllowedModels(yaml);
yaml = synced.yaml;
if (synced.routes.length < featured.length) throw new Error('could not collect provider models for subagent routes');

fs.writeFileSync(profile, yaml);
console.log(`updated ${featured.length} Obscurify models and ${synced.routes.length} subagent routes in ${profile}`);
for (const row of featured) console.log(`${row.familyLabel}\t${row.id}\t${row.name}`);
