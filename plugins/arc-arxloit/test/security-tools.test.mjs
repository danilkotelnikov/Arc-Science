import test from 'node:test';
import assert from 'node:assert/strict';
import { listSecurityTools, loadSecurityToolsManifest } from '../lib/security-tools.js';

test('ArXloit owns thirteen RedRoom-scoped security tool records with non-empty archives', () => {
  const manifest = loadSecurityToolsManifest();
  assert.equal(manifest.scope, 'redroom');
  assert.equal(manifest.owner, 'arc-arxloit');
  const tools = listSecurityTools();
  assert.equal(tools.length, 13);
  for (const tool of tools) {
    assert.equal(tool.scope, 'redroom');
    assert.equal(tool.status, 'ready');
    assert.ok(tool.archivePresent, `${tool.id} archive exists`);
    assert.ok(tool.archiveBytes > 0, `${tool.id} archive is non-empty`);
  }
  assert.deepEqual(tools.map((t) => t.id), [
    'vulnx', 'radamsa', 'rustbuster', 'feroxbuster', 'gobuster', 'ffuf', 'dirsearch',
    'exploitarium', 'jaeles', 'Striker', 'tsunami-security-scanner', 'clusterd', 'droopescan',
  ]);
});
