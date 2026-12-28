#!/usr/bin/env node
/** Rewrite desktop subagent allowedModels from every configured provider model. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncAllowedModels } from '../lib/subagent-routes.mjs';

const profile = process.argv[2] || path.join(os.homedir(), '.arc', 'profiles', 'desktop', 'cordis.patch.yml');
const next = syncAllowedModels(fs.readFileSync(profile, 'utf8'));
fs.writeFileSync(profile, next.yaml);
const laser = next.routes.some((row) => row.provider === 'fortytwo' && row.model === 'fortytwo/laser-blue');
const ultra = next.routes.some((row) => row.provider === 'obscurify' && row.model === 'orca/orcacyber-ultra-1.0');
console.log(`updated ${next.routes.length} subagent routes in ${profile}`);
console.log(`fortytwo/laser-blue ${laser ? 'listed' : 'missing'}`);
console.log(`obscurify/orca/orcacyber-ultra-1.0 ${ultra ? 'listed' : 'missing'}`);
if (!laser || !ultra) process.exit(1);
