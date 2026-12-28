// Tests of the stage step of tools/package.mjs on a fake install in a scratch folder.
//   node --test test/package.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stage, EXE } from '../tools/package.mjs';

function fakeInstall(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-pack-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const from = path.join(d, 'DeepSeek Harness');
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(from, rel)), { recursive: true }); fs.writeFileSync(path.join(from, rel), text); };
  put('DeepSeek Harness.exe', 'program');
  put('Uninstall DeepSeek Harness.exe', 'old uninstaller');
  put('unins000.exe', 'inno uninstaller');
  put('unins000.dat', 'C:\\Users\\alice\\AppData\\Local\\Programs\\Arc Harness'); // privacy-scan: allow
  put('debug.log', 'Opening C:\\Users\\alice\\scratch'); // privacy-scan: allow
  put('elevate.exe', 'x');
  put('resources/app.asar', 'archive');
  put('resources/app-update.yml', 'feed');
  put('resources/runtime/cli/bin/arc.cmd', '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals x %*\r\n');
  return { from, to: path.join(d, 'stage', 'Arc Harness') };
}

test('stage gives the program the Arc name and drops the old uninstaller and update feed', (t) => {
  const { from, to } = fakeInstall(t);
  const done = stage(from, to);
  assert.ok(fs.existsSync(path.join(to, EXE)));
  assert.ok(!fs.existsSync(path.join(to, 'DeepSeek Harness.exe')));
  assert.ok(!fs.existsSync(path.join(to, 'Uninstall DeepSeek Harness.exe')));
  assert.ok(!fs.existsSync(path.join(to, 'unins000.exe')));
  assert.ok(!fs.existsSync(path.join(to, 'unins000.dat')));
  assert.ok(!fs.existsSync(path.join(to, 'debug.log')));
  assert.ok(!fs.existsSync(path.join(to, 'resources', 'app-update.yml')));
  assert.equal(fs.readFileSync(path.join(to, 'resources', 'app.asar'), 'utf8'), 'archive');
  assert.equal(fs.readFileSync(path.join(to, 'resources/runtime/cli/bin/arc.cmd'), 'utf8'), '"%~dp0..\\..\\..\\..\\Arc Harness.exe" --expose-internals x %*\r\n');
  assert.equal(done.length, 2);
});

test('stage leaves the source install as it was', (t) => {
  const { from, to } = fakeInstall(t);
  stage(from, to);
  assert.ok(fs.existsSync(path.join(from, 'DeepSeek Harness.exe')));
  assert.ok(fs.existsSync(path.join(from, 'resources', 'app-update.yml')));
});

test('stage refuses a folder with no app archive, and a stage that keeps an old name', (t) => {
  const { from, to } = fakeInstall(t);
  fs.rmSync(path.join(from, 'resources', 'app.asar'));
  assert.throws(() => stage(from, to), /no resources\/app.asar/);
  fs.writeFileSync(path.join(from, 'resources', 'app.asar'), 'archive');
  fs.writeFileSync(path.join(from, 'resources', 'deepseek-notes.txt'), 'x');
  assert.throws(() => stage(from, to), /old names left in the stage: resources.deepseek-notes.txt/);
});

test('every first-party Cordis plugin declares engines.arc, arc.bundle.patch, and a top-level YAML array overlay', () => {
  const pluginsRoot = path.resolve(import.meta.dirname, '..', 'plugins');
  const dirs = fs.readdirSync(pluginsRoot).filter((d) => fs.existsSync(path.join(pluginsRoot, d, 'package.json')));
  assert.ok(dirs.length >= 10, `expected >= 10 plugins, found ${dirs.length}`);
  for (const dir of dirs) {
    const pkgPath = path.join(pluginsRoot, dir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    assert.ok(typeof pkg.engines?.arc === 'string' && pkg.engines.arc.length > 0, `${dir}/package.json missing engines.arc`);
    const patchRel = pkg.arc?.bundle?.patch;
    assert.ok(typeof patchRel === 'string' && patchRel.length > 0, `${dir}/package.json missing arc.bundle.patch`);
    const patchPath = path.resolve(path.join(pluginsRoot, dir), patchRel);
    assert.ok(fs.existsSync(patchPath), `${dir} bundle patch ${patchRel} does not exist`);
    const firstEntry = fs.readFileSync(patchPath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith('#'));
    assert.ok(firstEntry && firstEntry.startsWith('- '), `${dir}/${patchRel} must be a top-level YAML array, saw: ${firstEntry}`);
  }
});

test('every *.test.mjs file under plugins/*/test, wizard/tests, and test/ is wired into package.json test scripts', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const combinedScripts = `${pkg.scripts?.test || ''} ${pkg.scripts?.['test:archive'] || ''}`;
  const missing = [];
  for (const plug of fs.readdirSync(path.join(repoRoot, 'plugins'))) {
    const td = path.join(repoRoot, 'plugins', plug, 'test');
    if (!fs.existsSync(td)) continue;
    for (const f of fs.readdirSync(td)) {
      if (f.endsWith('.test.mjs') && !combinedScripts.includes(`plugins/${plug}/test/${f}`)) {
        missing.push(`plugins/${plug}/test/${f}`);
      }
    }
  }
  const wizDir = path.join(repoRoot, 'wizard', 'tests');
  if (fs.existsSync(wizDir)) {
    for (const f of fs.readdirSync(wizDir)) {
      if (f.endsWith('.test.mjs') && !combinedScripts.includes(`wizard/tests/${f}`)) {
        missing.push(`wizard/tests/${f}`);
      }
    }
  }
  for (const f of fs.readdirSync(path.join(repoRoot, 'test'))) {
    if (f.endsWith('.test.mjs') && !combinedScripts.includes(`test/${f}`)) {
      missing.push(`test/${f}`);
    }
  }
  assert.deepEqual(missing, [], `Unlisted *.test.mjs files omitted from package.json scripts: ${missing.join(', ')}`);
});
