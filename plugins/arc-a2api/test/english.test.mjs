import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cjk = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

function walk(directory) {
  const out = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

test('plugin, docs, CLI and Settings patch contain no Chinese characters', () => {
  const files = [...walk(root), path.join(root, '..', '..', 'lib', 'a2api-patches.mjs'), path.join(root, '..', '..', 'tools', 'apply-a2api.mjs')];
  const hits = [];
  for (const file of files) {
    if (!/\.(mjs|js|json|md|yml|svg)$/.test(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (cjk.test(line)) hits.push(`${file}:${index + 1}: ${line.trim().slice(0, 120)}`);
    }
  }
  assert.deepEqual(hits, []);
});
