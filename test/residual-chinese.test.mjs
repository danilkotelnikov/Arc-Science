import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cleanResidualChineseText,
  escapeCjkJs,
  escapeCjkJson,
  escapeCjkCss,
  purgeUnpackedChinese,
} from '../lib/residual-chinese.mjs';

test('escapeCjkJson encodes BMP and astral CJK Extension B characters as valid RFC 8259 JSON without \\u{...}', () => {
  const astral = String.fromCodePoint(0x20000);
  const rawJson = JSON.stringify({ bmp: '测试', astral, rec: '推荐' });
  const cleaned = cleanResidualChineseText(rawJson, 'config/locale.json');
  assert.ok(!cleaned.includes('\\u{'), 'JSON must never contain ES6 \\u{...} brace escapes');
  const parsed = JSON.parse(cleaned);
  assert.equal(parsed.bmp, '测试');
  assert.equal(parsed.astral, astral);
  assert.equal(parsed.rec, 'Recommended');
  assert.equal(escapeCjkJson(astral), '\\ud840\\udc00');
});

test('escapeCjkJs uses \\u{...} only on JS files and escapeCjkCss uses CSS hex escapes', () => {
  const astral = String.fromCodePoint(0x20000);
  const jsOut = cleanResidualChineseText(`const s = "${astral}测试";`, 'lib/demo.mjs');
  assert.ok(jsOut.includes('\\u{20000}'));
  assert.equal(escapeCjkJs(astral), '\\u{20000}');

  const cssOut = cleanResidualChineseText('.label::after { content: "测试"; }', 'ui/theme.css');
  assert.ok(!cssOut.includes('\\u'), 'CSS must not contain JS \\uXXXX escapes');
  assert.ok(cssOut.includes('\\6d4b \\8bd5 '), 'CSS uses space-terminated hex escapes');
  assert.equal(cleanResidualChineseText('.zh::after { content: "中文"; }', 'ui/theme.css'), '.zh::after { content: "Chinese"; }');
  assert.equal(escapeCjkCss('中'), '\\4e2d ');
});

test('HTML, SVG, TXT, YAML, and Markdown replace CJK without injecting literal \\uXXXX garbage', () => {
  for (const ext of ['index.html', 'icon.svg', 'notes.txt', 'config.yml', 'README.md']) {
    const src = ext.endsWith('.md')
      ? '[中文](README.zh.md)\n客户端 推荐 未知词条'
      : '<div>客户端 推荐 未知词条</div>';
    const out = cleanResidualChineseText(src, ext);
    assert.ok(!out.includes('\\u'), `${ext} must not contain raw \\u escapes: ${out}`);
    assert.ok(out.includes('Client'));
    assert.ok(out.includes('Recommended'));
    assert.ok(out.includes('Chinese text'));
  }
});

test('purgeUnpackedChinese enforces byte-size cap and replaces hard-linked files atomically without mutating pristine link', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-residual-cjk-'));
  try {
    const pristineDir = path.join(tmp, 'pristine');
    const unpackedDir = path.join(tmp, 'unpacked');
    fs.mkdirSync(pristineDir, { recursive: true });
    fs.mkdirSync(unpackedDir, { recursive: true });

    const origJson = path.join(pristineDir, 'data.json');
    const linkedJson = path.join(unpackedDir, 'data.json');
    const astral = String.fromCodePoint(0x20001);
    const initialContent = `{"title":"账号","ext":"${astral}"}`;
    fs.writeFileSync(origJson, initialContent, 'utf8');
    fs.linkSync(origJson, linkedJson);

    const oversized = path.join(unpackedDir, 'huge.txt');
    const hugeContent = '中文'.repeat(600);
    fs.writeFileSync(oversized, hugeContent, 'utf8');

    const manifest = new Map();
    const changed = purgeUnpackedChinese(unpackedDir, manifest, 512);
    assert.equal(changed, 1);
    assert.equal(fs.readFileSync(origJson, 'utf8'), initialContent, 'pristine hardlink target must remain untouched');
    const rewritten = fs.readFileSync(linkedJson, 'utf8');
    assert.deepEqual(JSON.parse(rewritten), { title: 'Account', ext: astral });
    assert.equal(fs.readFileSync(oversized, 'utf8'), hugeContent, 'oversized file above maxBytes cap is skipped');
    assert.ok(manifest.has('data.json'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
