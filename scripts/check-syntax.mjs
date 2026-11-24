// Runs "node --check" on every .mjs, .cjs and .js file of the repository. Exit 1 when one does not parse.
// The .js files hold most of the product code (the libraries and the interface of each add-on).
//   node scripts/check-syntax.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['.git', 'node_modules', '_work', 'pristine', 'build', 'target']);
let n = 0, bad = 0;
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(p); continue; }
    if (!/\.(mjs|cjs|js)$/.test(e.name)) continue;
    n++;
    const r = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) { bad++; console.log(`FAIL ${path.relative(root, p)}\n${r.stderr}`); }
  }
};
walk(root);
console.log(`${n} files checked, ${bad} failed`);
process.exit(bad ? 1 : 0);
