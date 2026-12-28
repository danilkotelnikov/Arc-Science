import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAsar } from '../lib/asar.mjs';
import { applyModelUiPatches } from '../lib/model-ui-patches.mjs';
import { collectProfileModels, syncAllowedModels } from '../lib/subagent-routes.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pristinePath = path.join(root, 'pristine', 'app.asar');
const NEED_PRISTINE = { skip: !fs.existsSync(pristinePath) && 'pristine/app.asar is local-only' };

const SAMPLE = `      obscurify:
        models:
          - id: orca/orcacyber-ultra-1.0
            name: OrcaCyber Ultra
      fortytwo:
        displayName: "42"
        models:
          - id: fortytwo/laser-blue
            name: Laser Blue
- id: subagent-model-selection-settings
  name: '@arc-harness/arc-tool-subagent/model-selection-settings'
  config:
    enabled: true
    allowedModels:
      - provider: obscurify
        model: orca/orcacyber-ultra-1.0
- id: arc-context
`;

test('profile model collection includes Laser Blue and OrcaCyber Ultra', () => {
  const routes = collectProfileModels(SAMPLE);
  assert.deepEqual(routes, [
    { provider: 'obscurify', model: 'orca/orcacyber-ultra-1.0' },
    { provider: 'fortytwo', model: 'fortytwo/laser-blue' },
  ]);
  const synced = syncAllowedModels(SAMPLE);
  assert.match(synced.yaml, /provider: fortytwo\n        model: fortytwo\/laser-blue/);
  assert.match(synced.yaml, /provider: obscurify\n        model: orca\/orcacyber-ultra-1.0/);
});

test('subagent UI patch shows caller and child model and keeps the output schema open for those fields', NEED_PRISTINE, () => {
  const src = openAsar(pristinePath);
  const overrides = new Map();
  const text = (p) => (overrides.get(p) ?? src.read(src.byPath.get(p))).toString('utf8');
  applyModelUiPatches({
    text,
    put: (p, s) => overrides.set(p, s),
    must: (cond, msg) => { assert.ok(cond, msg); },
    mustParse: () => {},
    report: [],
  });
  const tool = overrides.get('dsh/node_modules/@deepseek-ai/dsh-tool-subagent/lib/index.js');
  const ui = overrides.get('dsh/node_modules/@deepseek-ai/dsh-client-ui-tool/lib/client.js');
  const settings = overrides.get('dsh/node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml');
  assert.match(tool, /caller \$\{value\.callerProvider/);
  assert.match(tool, /callerProvider: parentOptions\.provider/);
  assert.match(tool, /callerProvider: \{ type: "string" \}/);
  assert.match(ui, /label: "Caller"/);
  assert.match(ui, /label: "Model"/);
  assert.match(settings, /id: ui-settings-subagent\n {6}name: '@deepseek-ai\/dsh-client-ui-settings-subagent'\n/);
  assert.doesNotMatch(settings, /id: ui-settings-subagent[\s\S]{0,120}disabled: true/);
});
