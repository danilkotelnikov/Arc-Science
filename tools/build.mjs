// Build the Arc Harness app archive from the pristine DeepSeek Harness archive.
//   node tools/build.mjs [out.asar]      default out: build/app.asar
// Every patch asserts how many places it changed, so a different upstream build fails loudly instead of half-applying.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openAsar, writeAsar } from '../lib/asar.mjs';
import { allow, rewriteFile, rewriteHosts } from '../lib/brandrules.mjs';
import { recolorSvg, recolorBlueAttrsInScript, recolorBlueTokens, replaceVendorBlue, recolorBlueHues, HUE_ARCHIVE } from '../lib/iconcolor.mjs';
import { swapPicture } from '../lib/whaleimg.mjs';
import { arcText, LEFT } from '../lib/arcnames.mjs';
import { makeArcCopy } from '../lib/arcunpacked.mjs';
import { applyOAuthPatches } from '../lib/oauth-patches.mjs';
import { applyA2APIPatches } from '../lib/a2api-patches.mjs';
import { applyResidualChinesePatches, purgeUnpackedChinese } from '../lib/residual-chinese.mjs';
import { applyKatexDollarPatch } from '../lib/katex-dollar-patch.mjs';
import { readArcVersion } from '../scripts/version-sync.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARC_VERSION = readArcVersion(root);
const out = path.resolve(process.argv[2] || path.join(root, 'build', 'app.asar'));
const brand = JSON.parse(fs.readFileSync(path.join(root, 'brand', 'dist', 'brand.json'), 'utf8'));
const dist = (f) => fs.readFileSync(path.join(root, 'brand', 'dist', f));
const src = openAsar(path.join(root, 'pristine', 'app.asar'));

const DS = 'dsh/node_modules/@deepseek-ai/';
const overrides = new Map();
const report = [];
const text = (p) => { const f = src.byPath.get(p); if (!f) throw new Error('missing in archive: ' + p); return (overrides.get(p) ?? src.read(f)).toString('utf8'); };
const put = (p, s) => overrides.set(p, Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8'));
const must = (cond, msg) => { if (!cond) throw new Error('patch failed: ' + msg); };
const lit = (s) => JSON.stringify(s); // JS string literal

// a changed module must still parse: node --check on the text, written to a throwaway folder beside the output
function mustParse(code, what) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const dir = fs.mkdtempSync(path.join(path.dirname(out), 'parse-'));
  try {
    const f = path.join(dir, 'm.mjs');
    fs.writeFileSync(f, code);
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8', windowsHide: true });
    must(r.status === 0, `${what} no longer parses :: ${(r.stderr || '').split('\n').slice(0, 3).join(' | ')}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// replace one `function name(...) {...}` by brace matching
function replaceFunction(code, name, replacement) {
  const start = code.indexOf(`function ${name}(`);
  must(start >= 0 && code.indexOf(`function ${name}(`, start + 1) < 0, `function ${name} must exist exactly once`);
  let i = code.indexOf('{', code.indexOf(')', start));
  let depth = 0, inStr = null;
  for (; i < code.length; i++) {
    const c = code[i];
    if (inStr) { if (c === '\\') i++; else if (c === inStr) inStr = null; continue; }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '{') depth++; else if (c === '}' && --depth === 0) { i++; break; }
  }
  return code.slice(0, start) + replacement + code.slice(i);
}
const replaceOnce = (code, find, repl, what) => {
  const n = code.split(find).length - 1;
  must(n === 1, `${what}: expected 1 match, found ${n}`);
  return code.replace(find, () => repl);
};

// ---- colour: the AS cube is one colour, #0A0A0A on light pages and white on dark pages
const FILL = 'light-dark(#0A0A0A,#FFFFFF)';
const cubeCode = (J, JS, size, cls, face, style) => {
  const [left, right] = face === 'right' ? [brand.rightFaceLeft, brand.rightFaceRight] : face === 'plain' ? [brand.leftPlain, brand.right] : [brand.leftAS, brand.right];
  const pathEl = (d) => `${J}("path",{d:${lit(d)},fillRule:"evenodd",style:{fill:${lit(FILL)}}})`;
  return `${JS}("svg",{width:${size},height:${size},className:${cls},viewBox:${lit(brand.view)},fill:"none","aria-hidden":"true"${style ? ',style:' + style : ''},children:[${pathEl(brand.top)},${pathEl(left)},${pathEl(right)}]})`;
};
const NAME_STYLE = '{fontFamily:"Geist, ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif",fontWeight:600,fontSize:e*.72+"px",lineHeight:1,letterSpacing:"-.01em",whiteSpace:"nowrap"}';

// ---- patch 1: the shared logo components in the web frontend bundle
{
  const p = DS + 'dsh-web-frontend/dist/assets/index-BXV-oxvX.js';
  let s = text(p);
  const mark = `function gA({size:e=24,className:t}){return ${cubeCode('d.jsx', 'd.jsxs', 'e', 't', 'as')}}`;
  const name = `function vA({size:e=24,className:t,includeMark:r=!0}){const n=d.jsx("span",{className:r?void 0:t,style:${NAME_STYLE},children:"Arc Harness"});return r?d.jsxs("span",{className:t,style:{display:"inline-flex",alignItems:"center",gap:e*.3+"px"},children:[gA({size:e}),n]}):n}`;
  s = replaceFunction(s, 'gA', mark);
  s = replaceFunction(s, 'vA', name);
  const whale = s.match(/\bIs=\{width:[\d.]+,height:[\d.]+\},I_="[^"]*"/g);
  must(whale && whale.length === 1, 'whale outline constant');
  const uses = (s.match(/\bI_\b/g) || []).length;
  must(uses === 2, `old whale constant I_ must only be defined and exported after the swap (uses ${uses})`);
  s = s.replace(whale[0], () => `Is={width:256,height:256},I_=${lit(brand.top)}`);
  put(p, s);
  report.push('logo components: AS cube mark and live-text name replace the whale and its wordmark');
}

// ---- patch 1b: the hero of an empty session: a large AS cube that turns to its other face on hover
{
  const p = DS + 'dsh-client-ui-conversation/lib/client.js';
  let s = text(p);
  const J = '(0, react_jsx_runtime.jsx)', JS = '(0, react_jsx_runtime.jsxs)';
  const asLeft = cubeCode(J, JS, '88', 'HeroShell_module_css_default.fish', 'as');
  const asRight = cubeCode(J, JS, '88', 'HeroShell_module_css_default.fish', 'right');
  const hero2 = `function HeroFish({ hovering }) { const [face, setFace] = (0, react.useState)(0); (0, react.useEffect)(() => { if (hovering) setFace((f) => 1 - f); }, [hovering]); return (0, react_jsx_runtime.jsx)("span", { key: face, style: { display: "inline-flex", animation: face === 1 ? "arcTurn .62s ease-in-out" : "none" }, children: face === 1 ? ${asRight} : ${asLeft} }); }`;
  s = replaceFunction(s, 'HeroFish', hero2);
  const swim = /const HERO_SWIM_(UP|DOWN)_PATH = "[^"]*";/g;
  must((s.match(swim) || []).length === 2, 'whale swim paths');
  s = s.replace(swim, (m, d) => `const HERO_SWIM_${d}_PATH = "";`);
  put(p, s);
  report.push('hero of an empty session: large AS cube that turns on hover; whale swim paths removed');
}

// ---- patch 1c: the account onboarding screenshots become a 1x1 transparent GIF
{
  const p = DS + 'dsh-client-ui-settings-account/lib/client.js';
  const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const re = /data:image\/webp;base64,[A-Za-z0-9+/=]+/g;
  let s = text(p);
  const n = (s.match(re) || []).length;
  must(n === 8, `account onboarding images: expected 8 webp data URIs, found ${n}`);
  s = s.replace(re, () => PIXEL);
  must(!/data:image\/webp/.test(s), 'account onboarding images: a webp data URI is left');
  mustParse(s, p);
  put(p, s);
  report.push(`account onboarding: ${n} embedded screenshots replaced by a 1x1 transparent GIF`);
}

// ---- patch 2: the running indicator in the chat client (animated mask and still icon): the plain cube
{
  const p = DS + 'dsh-client-ui-chat/lib/client.js';
  let s = text(p);
  const maskRe = /mask:url\(data:image\/png;base64,[A-Za-z0-9+/=]+\) 50%\/100% 100% no-repeat alpha\}/g;
  must((s.match(maskRe) || []).length === 1, 'running whale mask');
  const one = brand.top + brand.leftPlain + brand.right;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='${brand.view}'><path fill-rule='evenodd' d='${one}'/></svg>`;
  const uri = 'data:image/svg+xml,' + encodeURIComponent(svg).replace(/'/g, '%27').replace(/\(/g, '%28').replace(/\)/g, '%29');
  s = s.replace(maskRe, () => `mask:url(${uri}) 50%/100% 100% no-repeat alpha;animation:arcRunning 1.6s ease-in-out infinite}@keyframes arcRunning{0%,100%{opacity:.35;transform:scale(.9)}50%{opacity:1;transform:scale(1)}}`);
  const defRe = /const REST_PATH = "[^"]*";/;
  must(defRe.test(s), 'REST_PATH definition');
  s = s.replace(defRe, () => `const REST_PATH = ${lit(one)};`);
  const stillRe = /viewBox: "0 0 16 16",\s*fill: "none",\s*children: \(0, react_jsx_runtime\.jsx\)\("path", \{\s*d: REST_PATH,\s*stroke: "currentColor",\s*strokeWidth: 1\s*\}\)/g;
  must((s.match(stillRe) || []).length === 1, 'still icon');
  s = s.replace(stillRe, () => `viewBox: ${lit(brand.view)}, fill: "none", children: (0, react_jsx_runtime.jsx)("path", { d: REST_PATH, fill: "currentColor", fillRule: "evenodd" })`);
  put(p, s);
  report.push('running indicator: the plain cube, animated mask and still icon');
}

// ---- patch 2b: OAuth providers, RPC bridge, and Settings UI (lib/oauth-patches.mjs)
applyOAuthPatches({ text, put, must, report });

// ---- patch 2c: A2API (Gemini App) Settings -> Models accounts section
applyA2APIPatches({ text, put, must, mustParse, report });

// ---- patch 3: product name in every visible string
{
  const NAME = /DeepSeek[ \u00a0]Harness/g;
  const skip = /(^|\/)(package\.json|desktop-runtime\.json|LICENSE[^/]*|NOTICE[^/]*)$|\.md$|\.d\.ts$|\.map$|\/licenses\//;
  const wanted = (p) => (/\.(js|mjs|cjs|json|html|css|webmanifest|yaml|yml)$/.test(p)
    && (p.startsWith(DS) || p.startsWith('lib/') || p.startsWith('renderer/'))
    && !/node_modules\/(?!@deepseek-ai\/)/.test(p.replace(DS, '')));
  let files = 0, hits = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || f.entry.size > 12e6 || skip.test(f.path) || !wanted(f.path)) continue;
    const s = text(f.path);
    const n = (s.match(NAME) || []).length;
    if (!n) continue;
    put(f.path, s.replace(NAME, 'Arc Harness'));
    files++; hits += n;
  }
  report.push(`product name: ${hits} places in ${files} files now say Arc Harness`);
  const PHRASES = [
    ['Stopped because you signed out of DeepSeek.', 'Stopped because you signed out.'],
    ['Sign in to DeepSeek and ensure the request destination supports account authentication.', 'Sign in and ensure the request destination supports account authentication.'],
    ['"DeepSeek Account"', '"Account"'],
    ['Configure the official DeepSeek provider to start building.', 'Configure a model provider to start building.'],
    ['Help improve DeepSeek models and products.', 'Help improve models and products.'],
    ['Set up the DeepSeek search provider.', 'Set up the web search provider.'],
    ["Off by default: search runs through DeepSeek Messages. For the new Web Search API's features and pricing, see the", "Off by default: search runs through the model provider. For the Web Search API's features and pricing, see the"],
    ['only conversations using a DeepSeek Account model can search', 'only conversations using an account model can search'],
    ['Configure your DeepSeek account or Official API provider', 'Configure your account or API provider'],
    ['Configure official DeepSeek models to start using Harness', 'Configure a model provider to start using Arc Harness'],
    ['"Into the Unknown"', '"What would you like to investigate?"'],
  ];
  const phraseHits = new Map(PHRASES.map(([a]) => [a, 0]));
  for (const f of src.files) {
    if (f.entry.unpacked || f.entry.size > 12e6 || skip.test(f.path) || !wanted(f.path)) continue;
    let s = text(f.path), changed = false;
    for (const [from, to] of PHRASES) {
      if (!s.includes(from)) continue;
      phraseHits.set(from, phraseHits.get(from) + s.split(from).length - 1);
      s = s.split(from).join(to); changed = true;
    }
    if (changed) put(f.path, s);
  }
  for (const [k, n] of phraseHits) must(n > 0, `phrase not found: ${k.slice(0, 60)}`);
  report.push(`vendor sentences: ${PHRASES.length} phrases rewritten`);
  let mirror = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || f.entry.size > 12e6 || skip.test(f.path) || !wanted(f.path)) continue;
    const s = text(f.path);
    if (!s.includes('registry.npmmirror.com')) continue;
    mirror += s.split('registry.npmmirror.com').length - 1;
    put(f.path, s.split('registry.npmmirror.com').join('registry.npmjs.org'));
  }
  must(mirror > 0, 'npm mirror address');
  report.push(`npm mirror: ${mirror} addresses point to the public registry`);
  const pj = JSON.parse(text('package.json'));
  delete pj.dshMandatoryUpdatePolicy;
  pj.description = 'Arc Harness desktop shell';
  put('package.json', JSON.stringify(pj, null, 2) + '\n');
  report.push('app manifest: remote mandatory-update policy removed');
}

// ---- patch 3c: package metadata of the app's own packages
{
  let n = 0, desc = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || !/^dsh\/node_modules\/@deepseek-ai\/[^/]+\/package\.json$/.test(f.path)) continue;
    const raw = text(f.path);
    const j = JSON.parse(raw);
    let changed = false;
    for (const k of ['repository', 'homepage', 'bugs', 'funding']) if (k in j) { delete j[k]; changed = true; }
    if (typeof j.description === 'string' && /DeepSeek[ \u00a0]Harness/.test(j.description)) { j.description = j.description.replace(/DeepSeek[ \u00a0]Harness/g, 'Arc Harness'); changed = true; desc++; }
    if (!changed) continue;
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const indent = /^(\t| +)"/m.exec(raw)?.[1] ?? '  ';
    put(f.path, JSON.stringify(j, null, indent).replace(/\n/g, eol) + (/\n$/.test(raw) ? eol : ''));
    n++;
  }
  must(n > 100, 'package metadata of the app packages');
  report.push(`package metadata: source links removed in ${n} app packages, ${desc} descriptions renamed`);
}

// ---- patch 4: web manifest and favicons
{
  const base = DS + 'dsh-web-frontend/dist/';
  const wm = JSON.parse(text(base + 'manifest.webmanifest'));
  wm.name = 'Arc Harness'; wm.short_name = 'Arc Harness';
  put(base + 'manifest.webmanifest', JSON.stringify(wm, null, 2) + '\n');
  put(base + 'favicon.svg', dist('favicon.svg'));
  put(base + 'favicon-dark.svg', dist('favicon-dark.svg'));
  report.push('web manifest and both favicons replaced');
}

// ---- patch 5: drop the Chinese material of the app itself
{
  const CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;
  const LINE = /^(\s*)((?:"[^"\\\n]+"|'[^'\\\n]+'|[A-Za-z_$][\w$]*)\s*:\s*)("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')(\s*,?\s*)$/;
  const keyOf = (k) => k.replace(/\s*:\s*$/, '').replace(/^["']|["']$/g, '');
  let folded = 0, filesFolded = 0, residualFiles = 0, residualRuns = 0, localeFiles = 0, docFiles = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || f.entry.size > 12e6) continue;
    const p = f.path;
    if (/\/locale\/zh[^/]*\.json$/.test(p)) {
      const enPath = p.replace(/zh[^/]*\.json$/, 'en.json');
      if (src.byPath.has(enPath)) { put(p, text(enPath)); localeFiles++; }
      continue;
    }
    if (/(^|\/)(README(\.[a-z-]+)?\.zh[^/]*\.md|README\.zh\.md|README\.i18n\.yaml|[^/]*\.zh\.md)$/.test(p)) { overrides.set(p, null); docFiles++; continue; }
    const inScope = (p.startsWith(DS) && /\/lib\/.*\.(js|mjs|cjs)$/.test(p) && !/\/lib\/devtools\//.test(p)) || /^lib\/[^/]*\.(js|cjs)$/.test(p) || /^lib\/welcome\/[^/]*\.js$/.test(p);
    if (!inScope) continue;
    const code = text(p);
    if (!CJK.test(code)) continue;
    const lines = code.split('\n');
    const english = new Map();
    lines.forEach((l, i) => { const m = LINE.exec(l); if (m && !CJK.test(m[3])) { const k = keyOf(m[2]); (english.get(k) || english.set(k, []).get(k)).push(i); } });
    let n = 0;
    lines.forEach((l, i) => {
      const m = LINE.exec(l);
      if (!m || !CJK.test(m[3])) return;
      const list = english.get(keyOf(m[2]));
      if (!list) return;
      const j = list.reduce((best, x) => (Math.abs(x - i) < Math.abs(best - i) ? x : best), list[0]);
      lines[i] = m[1] + m[2] + LINE.exec(lines[j])[3] + m[4];
      n++;
    });
    const ARR_OPEN = /^\s*((?:"[^"\\\n]+"|'[^'\\\n]+'|[A-Za-z_$][\w$]*))\s*:\s*\[\s*$/;
    const ITEM = /^(\s*)("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')(\s*,?\s*)$/;
    const arrays = [];
    for (let i = 0; i < lines.length; i++) {
      const o = ARR_OPEN.exec(lines[i]);
      if (!o) continue;
      const items = [];
      let j = i + 1;
      for (; j < lines.length && ITEM.test(lines[j]); j++) items.push(j);
      if (j < lines.length && /^\s*\](?:\.join\([^)]*\))?,?\s*$/.test(lines[j]) && items.length) arrays.push({ key: keyOf(o[1] + ':'), at: i, items });
    }
    for (const z of arrays) {
      if (!z.items.some((x) => CJK.test(lines[x]))) continue;
      const twins = arrays.filter((e) => e.key === z.key && !e.items.some((x) => CJK.test(lines[x])));
      if (!twins.length) continue;
      const t = twins.reduce((best, e) => (Math.abs(e.at - z.at) < Math.abs(best.at - z.at) ? e : best), twins[0]);
      z.items.forEach((x, k) => { if (k < t.items.length && CJK.test(lines[x])) { const m = ITEM.exec(lines[x]); lines[x] = m[1] + ITEM.exec(lines[t.items[k]])[2] + m[3]; n++; } });
    }
    const next = lines.join('\n');
    const left = (next.match(/[\u3400-\u9fff]+/g) || []).length;
    if (n) { put(p, next); folded += n; filesFolded++; }
    if (left) { residualFiles++; residualRuns += left; }
  }
  report.push(`Chinese: ${folded} dictionary values folded into English in ${filesFolded} files; ${localeFiles} zh locale files replaced; ${docFiles} zh documents removed; leftover Chinese runs: ${residualRuns} in ${residualFiles} files (code comments or one-sided keys)`);
}

// ---- patch 5b: purge residual Chinese from first-party source, comments and Markdown language links
applyResidualChinesePatches({ src, text, put, report, removed: (p) => overrides.get(p) === null, remove: (p) => overrides.set(p, null) });

// ---- patch 6: brand text in every user-facing string
{
  const skip = new RegExp(allow.archiveSkip.join('|'));
  let files = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || f.entry.size > 6e6 || /\.map$/.test(f.path) || skip.test(f.path)) continue;
    if (overrides.has(f.path) && overrides.get(f.path) === null) continue;
    if (!/\.(c|m)?js$|\.json$|\.md$|\.html?$|\.txt$|\.ya?ml$|\.(c|m)?tsx?$|\.ps1$|\.svg$/i.test(f.path)) continue;
    const before = text(f.path);
    const after = rewriteFile(f.path, before);
    if (after !== before) { put(f.path, after); files++; }
  }
  must(files > 100, 'brand text rewrite touched too few files: ' + files);
  report.push(`brand text: ${files} files rewritten (DeepSeek, DSH and Whale wording in prose and strings)`);
}

// ---- patch 7: the first-run appearance is Light (Dark and System stay selectable)
{
  let n = 0;
  for (const f of ['lib/client.js', 'lib/index.js']) {
    const p = DS + 'dsh-client-ui-theme/' + f;
    const s = text(p);
    const from = 'const DEFAULT_PREFERENCE = "system";';
    if (!s.includes(from)) continue;
    must(s.split(from).length === 2, 'theme default appears once in ' + f);
    put(p, s.replace(from, 'const DEFAULT_PREFERENCE = "light";'));
    n++;
  }
  must(n === 2, 'theme default found in client and index: ' + n);
  report.push('appearance: first-run default is Light (Dark and System stay selectable)');
}

// ---- patch 8: icons in ink and warm grey, no blue or purple
{
  const skip = new RegExp(allow.archiveSkip.join('|'));
  let svgs = 0, scripts = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || f.entry.size > 6e6 || skip.test(f.path)) continue;
    if (overrides.has(f.path) && overrides.get(f.path) === null) continue;
    const isSvg = /\.svg$/i.test(f.path);
    const isJs = /\.(c|m)?js$/i.test(f.path) && (f.path.startsWith(DS) || f.path.startsWith('lib/'));
    if (!isSvg && !isJs) continue;
    const before = text(f.path);
    const after = isSvg ? recolorSvg(before) : recolorBlueAttrsInScript(before);
    if (after === before) continue;
    put(f.path, after);
    if (isSvg) svgs++; else scripts++;
  }
  must(svgs > 5 && scripts >= 2, `icon recolor touched svg ${svgs} and script ${scripts} files`);
  report.push(`icons: ${svgs} SVG files and ${scripts} scripts lose their blue and purple fills`);
}

// ---- patch 8a: the vendor's brand blue written as a literal becomes the Arc Harness primary
{
  const skip = new RegExp(allow.archiveSkip.join('|'));
  let n = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || f.entry.size > 6e6 || skip.test(f.path)) continue;
    if (overrides.has(f.path) && overrides.get(f.path) === null) continue;
    if (!/\.(c|m)?js$|\.css$|\.html?$|\.json$/i.test(f.path)) continue;
    const before = text(f.path);
    if (!/#4d6bfe/i.test(before)) continue;
    put(f.path, replaceVendorBlue(before));
    n++;
  }
  report.push(`brand blue: ${n} files had the vendor's blue as a literal; it is now the Arc Harness primary`);
}

// ---- patch 8b: PNG files that hold the whale replaced by cube pictures
{
  let png = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || !/\.png$/i.test(f.path)) continue;
    if (overrides.has(f.path) && overrides.get(f.path) === null) continue;
    const rep = swapPicture(overrides.get(f.path) ?? src.read(f));
    if (rep) { put(f.path, rep); png++; }
  }
  must(png >= 1, 'no whale PNG file found in the archive: the picture list and the archive disagree');
  report.push(`pictures: ${png} PNG file(s) with the whale replaced by cube pictures`);
}

// ---- patch 8c: every blue and violet colour in the code of the app's own screens, by hue
{
  let n = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || f.entry.size > 6e6 || !HUE_ARCHIVE.test(f.path)) continue;
    if (overrides.has(f.path) && overrides.get(f.path) === null) continue;
    if (!/\.(c|m)?js$|\.css$|\.html?$/i.test(f.path)) continue;
    const before = text(f.path);
    const after = recolorBlueHues(before);
    if (after !== before) { put(f.path, after); n++; }
  }
  must(n >= 4, `blue hue recolor touched too few files: ${n}`);
  report.push(`blue hues: ${n} files of the app's own screens lose their blue and violet colours by hue`);
}

// ---- patch 8d: the spreadsheet viewer interface colours
{
  const p = DS + 'dsh-client-ui-sidebar-documentpreview/lib/client.excel.js';
  const before = text(p);
  const after = before
    .replace(/#0188fb|#018ffb|#12a5ff|#5292f7|#4d90fe|#0050d0|#897bff|#8c89fe|#726ef[0-9a-f]|#5391ff|#2674fb/gi, '#54453c')
    .replace(/#00f(?![0-9a-fA-F])/gi, '#54453c')
    .replace(/#394259/gi, '#26231f');
  must(after !== before && !/#0188fb|#018ffb|#12a5ff|#5292f7|#4d90fe|#0050d0|#897bff|#8c89fe|#726ef[0-9a-f]|#5391ff|#2674fb|#394259|#00f(?![0-9a-fA-F])/i.test(after), 'spreadsheet viewer interface colours were not found');
  put(p, after);
  report.push('spreadsheet viewer: its blue and violet interface colours (selection box, handles, filter buttons) are the Arc Harness primary');
}

// ---- patch 9: no connection to DeepSeek services + Sentence-case titles for all built-in plugins
{
  const ALL = 'dsh/node_modules/@earendil-works/pi-ai/dist/providers/all.js';
  const allJs = text(ALL);
  const imp = 'import { deepseekProvider } from "./deepseek.js";\n';
  const call = '        deepseekProvider(),\n';
  must(allJs.split(imp).length === 2 && allJs.split(call).length === 2, 'pi-ai registers the DeepSeek provider once');
  put(ALL, allJs.replace(imp, '').replace(call, ''));
  let catalog = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || f.entry.size > 6e6 || !f.path.includes('/@earendil-works/pi-ai/') || !/\.(c|m)?js$|\.json$/.test(f.path)) continue;
    const before = text(f.path);
    const after = rewriteHosts(before);
    if (after !== before) { put(f.path, after); catalog++; }
  }
  const disableRow = (yml, id) => {
    const start = yml.indexOf(`- id: ${id}\n`);
    must(start >= 0, 'row not found: ' + id);
    const next = yml.indexOf('\n    - id:', start + 1);
    const end = next < 0 ? yml.length : next;
    let block = yml.slice(start, end);
    if (/^\s+disabled:.*$/m.test(block)) block = block.replace(/^(\s+)disabled:.*$/m, '$1disabled: true');
    else block = block.replace(/(\n\s+name:.*)/, '$1\n      disabled: true');
    return yml.slice(0, start) + block + yml.slice(end);
  };
  const BASE = DS + 'dsh-base/cordis.patch.yml', WEB = DS + 'dsh-web-app/cordis.patch.yml';
  put(BASE, disableRow(text(BASE), 'session-telemetry-otel'));
  let web = text(WEB);
  web = disableRow(web, 'desktop-product-telemetry');
  web = disableRow(web, 'product-analytics');
  put(WEB, web);
  const TITLES = {
    'dsh-llm-deepseek-api-key': 'Direct API-key route', 'dsh-llm-deepseek-account': 'Account route', 'dsh-deepseek-account-platform': 'Account platform',
    'dsh-deepseek-llm-api-extensions': 'Model API extensions', 'dsh-session-log-deepseek': 'Session log add-on', 'dsh-plugin-package-inventory-deepseek': 'Package inventory add-on',
    'dsh-web-search-deepseek': 'Provider web search', 'dsh-web-deepseek-api': 'Search and fetch API', 'dsh-client-ui-settings-account': 'Account settings',
    'dsh-client-ui-settings-session-log': 'Session log settings', 'dsh-client-ui-settings-web-search': 'Web search settings',
  };
  for (const [pkg, title] of Object.entries(TITLES)) {
    for (const loc of ['en', 'zh']) {
      const p = `${DS}${pkg}/locale/${loc}.json`;
      if (!src.byPath.has(p) || overrides.get(p) === null) { must(loc !== 'en', 'locale file missing: ' + p); continue; }
      const j = JSON.parse(text(p));
      j.meta = { ...(j.meta || {}), title };
      put(p, JSON.stringify(j, null, 2) + '\n');
    }
  }
  const ACRONYMS = {
    api: 'API',
    cli: 'CLI',
    ui: 'UI',
    mcp: 'MCP',
    html: 'HTML',
    json: 'JSON',
    powershell: 'PowerShell',
    pwsh: 'PowerShell',
    bash: 'Bash',
  };
  const slugToSentence = (s) =>
    s
      .split('-')
      .map((w, i) => ACRONYMS[w] ?? (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
      .join(' ');
  let slugTitles = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || overrides.get(f.path) === null) continue;
    if (!/^dsh\/node_modules\/(?:@[^/]+\/)?[^/]+\/locale\/(?:en|zh)\.json$/.test(f.path)) continue;
    const j = JSON.parse(text(f.path));
    let dirty = false;
    if (typeof j.meta?.title === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(j.meta.title)) {
      j.meta.title = slugToSentence(j.meta.title);
      slugTitles++;
      dirty = true;
    }
    if (!j.presetStandardName) {
      j.presetStandardName = 'Standard';
      dirty = true;
    }
    if (dirty) put(f.path, JSON.stringify(j, null, 2) + '\n');
  }
  put(`${DS}dsh-client-ui-deepseek-model-label-1017/locale/en.json`, JSON.stringify({ meta: { title: 'Model label badge' }, presetStandardName: 'Standard' }, null, 2) + '\n');
  report.push(`DeepSeek services: provider unregistered, ${catalog} catalog files with dead addresses, 3 telemetry rows off, ${Object.keys(TITLES).length + 1} plugin names plain, ${slugTitles} built-in plugin slug titles formatted`);
}

// ---- patch 10: the welcome window
{
  const MAIN = 'lib/main.js';
  const gate = 'return !authentication.loggedIn && !authentication.hasApiKey;';
  const mainJs = text(MAIN);
  must(mainJs.split(gate).length === 2, 'the welcome gate appears once in lib/main.js');
  put(MAIN, mainJs.replace(gate, 'return false; // Arc Harness has no vendor sign-in; models come from the profile providers'));
  const cube = `<g transform="translate(0 2) scale(0.1406)" class="ink" fill-rule="evenodd"><path d="${brand.top}"/><path d="${brand.leftAS}"/><path d="${brand.right}"/></g>`;
  const svg = `<svg width="472" height="40" viewBox="0 0 472 40" fill="none" xmlns="http://www.w3.org/2000/svg">
<style>
  :root { --dsw-alias-label-primary: #26231f; }
  @media (prefers-color-scheme: dark) { :root { --dsw-alias-label-primary: #faf9f6; } }
  .ink { fill: var(--dsw-alias-label-primary); }
</style>
${cube}
<text x="44" y="29" font-family="Geist, 'Segoe UI', system-ui, sans-serif" font-size="26" font-weight="600" letter-spacing="-0.3" class="ink">Arc Harness</text>
</svg>
`;
  put('renderer/assets/welcome-brand.svg', svg);
  const PALETTE = [['#0f1115', '#26231f'], ['#61666b', '#645e55'], ['#81858c', '#75736c'], ['#43454a', '#6a574b'], ['#f1f3f5', '#f5f3ee'], ['#adb2b8', '#8a8478'],
    ['#f9fafb', '#faf9f6'], ['#cfd3d6', '#d5d1c8'], ['#353638', '#2f2c28'], ['#ebeef2', '#ece9e2']];
  const warm = new Map(PALETTE), seen = new Map(PALETTE.map(([a]) => [a, 0]));
  const recolorHex = (css) => css.replace(/#[0-9a-fA-F]{6}(?![0-9a-zA-Z])/g, (m) => {
    const k = m.toLowerCase();
    if (!warm.has(k)) return recolorSvg(m);
    seen.set(k, seen.get(k) + 1);
    return warm.get(k);
  });
  const LIGHT = '#54453c', DARK = '#ede6d8';
  let win = recolorHex(text('renderer/welcome.css'));
  for (const [k, n] of seen) must(n > 0, 'welcome palette colour not found in renderer/welcome.css: ' + k);
  win = replaceOnce(win, '--dsw-alias-brand-primary: var(--dsw-alias-label-primary);', `--dsw-alias-brand-primary: ${LIGHT};`, 'renderer/welcome.css brand primary');
  const darkBlock = /@media \(prefers-color-scheme: dark\)\s*\{\s*body\s*\{/g;
  must((win.match(darkBlock) || []).length === 1, 'renderer/welcome.css dark block');
  win = win.replace(darkBlock, () => `@media (prefers-color-scheme: dark) {\n  body,\n  body[data-ds-dark-theme] {\n    --dsw-alias-brand-primary: ${DARK};`);
  put('renderer/welcome.css', win);
  let tok = text('lib/welcome/welcome.css');
  tok = replaceOnce(tok, '--dsw-alias-brand-primary: var(--dsw-static-neutral-bluish-1000)', `--dsw-alias-brand-primary: ${LIGHT}`, 'welcome tokens brand primary (light)');
  tok = replaceOnce(tok, '--dsw-alias-brand-primary: var(--dsw-static-neutral-bluish-50)', `--dsw-alias-brand-primary: ${DARK}`, 'welcome tokens brand primary (dark)');
  tok = replaceOnce(tok, '-new-colorprimary-new-color: rgb(65, 118, 230)', `-new-colorprimary-new-color: ${LIGHT}`, 'welcome tokens new brand colour (light)');
  tok = replaceOnce(tok, '-new-colorprimary-new-color: var(--dsw-static-deepseek-450)', `-new-colorprimary-new-color: ${DARK}`, 'welcome tokens new brand colour (dark)');
  tok = recolorBlueTokens(tok);
  must(tok.includes('rgba(38, 49, 72,'), 'welcome tokens: navy hover tints expected');
  tok = tok.split('rgba(38, 49, 72,').join('rgba(38, 35, 31,');
  must(tok.includes('rgba(248, 249, 250,'), 'welcome tokens: cool white menu fills expected');
  tok = tok.split('rgba(248, 249, 250,').join('rgba(250, 249, 246,');
  must(!/rgb\(65, 118, 230\)/.test(tok), 'welcome tokens still hold the vendor blue');
  must(tok.includes('--dsw-static-deepseek-450:'), 'welcome tokens: vendor blue token expected before the rename');
  tok = tok.split('--dsw-static-deepseek-').join('--dsw-static-accent-');
  must(!/deepseek/i.test(tok), 'welcome tokens still name the old vendor');
  put('lib/welcome/welcome.css', tok);
  report.push('welcome window: startup skips it, window styles and token sheet in the C2 palette with brand primary #54453c / #ede6d8');
}

// ---- patch 11: the update coordinator never runs
{
  const MAIN = 'lib/main.js';
  const on = 'enabled = () => app.isPackaged && existsSync(join(process.resourcesPath, "app-update.yml"))';
  put(MAIN, replaceOnce(text(MAIN), on, 'enabled = () => false', 'update coordinator default switch'));
  report.push('updates: the update coordinator is off by default, whatever files sit next to the app');
}

// ---- patch 12: the badge skill
{
  const B = DS + 'dsh-skill-badge/', BB = DS + 'dsh-experimental-badge-skill-bundle/';
  const TITLE = 'Arc Harness badge', DESC = 'Provide the official \u201cpowered by Arc Harness\u201d badge skill.';
  const SKILL = 'Add the official \u201cpowered by Arc Harness\u201d badge to documents, pull requests, merge requests, and other content produced with Arc Harness. Use whenever creating a pull request or merge request. Also use when the user asks for an Arc Harness badge, powered-by-Arc-Harness attribution, or a reusable badge asset or snippet.';
  const BADGE = 'https://img.shields.io/badge/powered_by-Arc_Harness-26231F?style=flat-square';
  const MD = `# Arc Harness Badge

Add the \u201cpowered by Arc Harness\u201d badge without recreating or restyling it.

## Assets

- Local PNG: [\`dsh-badge.png\`](dsh-badge.png), the Arc Harness cube tile, 1024\u00d71024 source image; render at 20\u00d720
- Shields.io image URL: \`${BADGE}\`

## Markdown

Use this image in Markdown:

\`\`\`markdown
![powered by Arc Harness](${BADGE})
\`\`\`

## Usage rules

- For GitHub or GitLab Markdown, use the Shields.io URL.
- For systems that import remote images unreliably, upload \`dsh-badge.png\` from this skill directory instead of generating another badge.
- Keep the image square: render it at 20\u00d720 or larger, never stretched.
- Place the badge at the end of the attributed document or section unless the user specifies another position.
- Do not substitute another color, logo, or label.
`;
  const setJson = (p, fn) => {
    must(src.byPath.has(p), 'badge package file missing: ' + p);
    const raw = text(p), j = JSON.parse(raw);
    fn(j);
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const indent = /^(\t| +)"/m.exec(raw)?.[1] ?? '  ';
    put(p, JSON.stringify(j, null, indent).replace(/\n/g, eol) + (/\n$/.test(raw) ? eol : ''));
  };
  must(src.byPath.has(B + 'assets/dsh-badge.png') && src.byPath.has(B + 'assets/dsh-badge.md'), 'badge assets exist');
  put(B + 'assets/dsh-badge.png', dist('icon.png'));
  put(B + 'assets/dsh-badge.md', MD);
  const idx = text(B + 'lib/index.js');
  const descRe = /description: "Add the official [^"\n]*",/g;
  must((idx.match(descRe) || []).length === 1, 'badge skill description line in lib/index.js');
  const idxNew = idx.replace(descRe, () => `description: ${lit(SKILL)},`);
  mustParse(idxNew, B + 'lib/index.js');
  put(B + 'lib/index.js', idxNew);
  for (const loc of ['en', 'zh']) {
    setJson(`${B}locale/${loc}.json`, (j) => { j.meta = { ...(j.meta || {}), title: TITLE, description: DESC }; });
    setJson(`${BB}locale/${loc}.json`, (j) => { j.meta = { ...(j.meta || {}), title: 'Arc Harness badge skill', description: 'Let agents add a \u201cpowered by Arc Harness\u201d badge to documents, pull requests, and other outputs.' }; });
  }
  setJson(B + 'package.json', (j) => { j.description = 'Bundled Arc Harness badge skill provider'; });
  setJson(BB + 'package.json', (j) => { j.description = 'Let agents add a \u201cpowered by Arc Harness\u201d badge to documents, pull requests, and other outputs.'; });
  report.push('badge skill: cube tile image, Markdown, description and package texts say Arc Harness (no vendor logo, ink colour 26231F)');
}

// ---- patch 13: the running label ("Thinking" and "Thinking for {duration}", no middle dots)
{
  const p = DS + 'dsh-client-ui-chat/lib/client.js';
  let s = text(p);
  const a = '"chat.deepDiving": "Deep diving"', b = '"chat.deepDivingFor": "Deep diving for {duration} \u00b7\u00b7\u00b7"';
  must(s.split(a).length === 3, 'running label: expected 2 plain entries, found ' + (s.split(a).length - 1));
  must(s.split(b).length === 3, 'running label: expected 2 timed entries, found ' + (s.split(b).length - 1));
  s = s.split(a).join('"chat.deepDiving": "Thinking"').split(b).join('"chat.deepDivingFor": "Thinking for {duration}"');
  mustParse(s, p);
  put(p, s);
  const rp = DS + 'dsh-client-ui-chat/README.md';
  const r = text(rp);
  must(r.split('\u201cDeep diving\u201d').length === 2, 'running label: README mention');
  put(rp, r.replace('\u201cDeep diving\u201d', '\u201cThinking\u201d'));
  report.push('running label: "Thinking" and "Thinking for 2s" (no middle dots)');
}

// ---- patch 14: the lean core
{
  const p = DS + 'dsh-web-app/cordis.patch.yml';
  let s = text(p);
  const OFF = ['ui-plugin-manager', 'ui-settings-plugin-inventory', 'ui-settings-plugins', 'ui-settings-account', 'ui-settings-session-log', 'ui-settings-web-search', 'ui-schedule', 'ui-trajectory', 'ui-skill', 'ui-settings-subagent', 'ui-agent-preset', 'entry-customization'];
  for (const id of OFF) {
    const re = new RegExp(`(\\n {4}- id: ${id}\\r?\\n {6}name: [^\\r\\n]+(\\r?\\n))(?! {6}disabled:)`);
    must(re.test(s), `lean core: row ${id} not found, or it is disabled already`);
    s = s.replace(re, (m, a, eol) => a + '      disabled: true' + eol);
  }
  put(p, s);
  report.push(`lean core: ${OFF.length} browser rows switched off (${OFF.join(', ')})`);
}

// ---- patch 15: remove the "Show coding view" row from General settings
{
  const p = DS + 'dsh-client-ui-settings-general/lib/client.js';
  const s = text(p);
  const re = /ctx\.slots\.inject\("settings\.general\.item", \(\) => ctx\.slots\.register\(\{\s*name: "settings\.general\.item",\s*id: "developer-tools",[\s\S]*?\}, DeveloperToolsRow\)\);\s*/g;
  const n = (s.match(re) || []).length;
  must(n === 1, 'coding view row: expected 1 registration, found ' + n);
  const out = s.replace(re, '');
  mustParse(out, p);
  put(p, out);
  report.push('coding view row: removed from General settings');
}

// ---- patch 15b: preserve Google thought_signature across multi-turn and parallel tool calls in pi-ai openai-completions
{
  const p = 'dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js';
  let s = text(p);
  const streamFind = `                            const name = toolCall.function?.name ?? toolCall.custom?.name;\n                            if (!block.name && name) {\n                                block.name = name;\n                            }`;
  const streamRepl = `${streamFind}\n                            const googleSig = toolCall.extra_content?.google?.thought_signature;\n                            if (typeof googleSig === "string" && googleSig.length > 0) {\n                                block.thoughtSignature = googleSig;\n                            }`;
  s = replaceOnce(s, streamFind, streamRepl, 'pi-ai openai-completions stream thought_signature capture');

  const convFind = `            if (toolCalls.length > 0) {\n                assistantMsg.tool_calls = toolCalls.map((tc) => {\n                    const customInputProperty = options?.grammarToolInputProperties?.get(tc.name);\n                    if (customInputProperty !== undefined) {\n                        return {\n                            id: tc.id,\n                            type: "custom",\n                            custom: {\n                                name: tc.name,\n                                input: sanitizeSurrogates(getGrammarToolInput(tc.name, tc.arguments, customInputProperty)),\n                            },\n                        };\n                    }\n                    return {\n                        id: tc.id,\n                        type: "function",\n                        function: {\n                            name: tc.name,\n                            arguments: JSON.stringify(tc.arguments),\n                        },\n                    };\n                });\n            }`;
  const convRepl = `            if (toolCalls.length > 0) {\n                const isGoogleTarget = model.provider === "vertex" || model.provider === "google" || model.provider === "google-vertex" || /^(google\\/|gemini)/i.test(model.id || "");\n                assistantMsg.tool_calls = toolCalls.map((tc, tcIndex) => {\n                    const hasRawGoogleSig = typeof tc.thoughtSignature === "string" && tc.thoughtSignature.length > 0 && !parseLegacyEncryptedReasoningDetail(tc.thoughtSignature);\n                    const googleSig = hasRawGoogleSig ? tc.thoughtSignature : (tcIndex === 0 && isGoogleTarget ? "skip_thought_signature_validator" : undefined);\n                    const extra = googleSig ? { extra_content: { google: { thought_signature: googleSig } } } : {};\n                    const customInputProperty = options?.grammarToolInputProperties?.get(tc.name);\n                    if (customInputProperty !== undefined) {\n                        return {\n                            id: tc.id,\n                            type: "custom",\n                            custom: {\n                                name: tc.name,\n                                input: sanitizeSurrogates(getGrammarToolInput(tc.name, tc.arguments, customInputProperty)),\n                            },\n                            ...extra,\n                        };\n                    }\n                    return {\n                        id: tc.id,\n                        type: "function",\n                        function: {\n                            name: tc.name,\n                            arguments: JSON.stringify(tc.arguments),\n                        },\n                        ...extra,\n                    };\n                });\n            }`;
  s = replaceOnce(s, convFind, convRepl, 'pi-ai openai-completions convertMessages thought_signature replay');
  mustParse(s, p);
  put(p, s);
  report.push('pi-ai openai-completions: Google thought_signature captured on stream and replayed on tool_calls');
}

// ---- patch 15c: show the desktop window immediately on launch and play a choreographed skippable intro animation (zero eyebrow kickers, zero global leaks)
{
  const MAIN = 'lib/main.js';
  const navFind = '\t\tstartup ??= (async () => {\n\t\t\tawait navigateMain(applicationUrl);\n\t\t\tawait backend.start(async () => {';
  const navRepl = '\t\tstartup ??= (async () => {\n\t\t\tawait navigateMain(applicationUrl);\n\t\t\tif (mainWindow && !mainWindow.isDestroyed() && !quitting) mainWindow.show();\n\t\t\tawait backend.start(async () => {';
  put(MAIN, replaceOnce(text(MAIN), navFind, navRepl, 'main window immediate show on startup'));

  const p = DS + 'dsh-web-frontend/dist/assets/index-BXV-oxvX.js';
  let s = text(p);
  const introCss = [
    '._boot_u7vgf_3[data-dsh-boot]{--as-bg:#faf9f6;--as-bg-glow:#f4f2ed;--as-surface:#f4f2ed;--as-chip:#ece9e2;--as-border:#e6e2da;--as-border-strong:#d2cdc2;--as-ink:#26231f;--as-cube:#0a0a0a;--as-accent:#54453c;--as-sand:#a89272;--as-muted:#645e55;position:fixed;inset:0;z-index:99999;display:grid;place-items:center;overflow:hidden;user-select:none;background:radial-gradient(circle at 50% 42%,var(--as-bg-glow) 0%,var(--as-bg) 70%);color:var(--as-ink);font-family:"Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;transition:opacity 220ms cubic-bezier(0.22,1,0.36,1),transform 220ms cubic-bezier(0.22,1,0.36,1)}',
    'body[data-ds-dark-theme] ._boot_u7vgf_3[data-dsh-boot]{--as-bg:#171614;--as-bg-glow:#1f1e1b;--as-surface:#1f1e1b;--as-chip:#272521;--as-border:#2e2b26;--as-border-strong:#3c3935;--as-ink:#f0eee9;--as-cube:#ffffff;--as-accent:#ede6d8;--as-sand:#a89272;--as-muted:#a39d93}',
    '._boot_u7vgf_3[data-dsh-boot][data-exiting="true"]{opacity:0;transform:scale(1.018);pointer-events:none}',
    '.as-intro-grid{position:absolute;inset:0;background-image:radial-gradient(var(--as-border-strong) 1px,transparent 1px);background-size:24px 24px;background-position:center center;opacity:0;transform:scale(1.06);animation:asGridIn 1400ms cubic-bezier(0.16,1,0.3,1) 40ms forwards;pointer-events:none}',
    '.as-intro-axis-h,.as-intro-axis-v{position:absolute;background:var(--as-border);pointer-events:none}',
    '.as-intro-axis-h{left:0;right:0;top:50%;height:1px;transform:scaleX(0);animation:asAxisX 1250ms cubic-bezier(0.16,1,0.3,1) 80ms forwards}',
    '.as-intro-axis-v{top:0;bottom:0;left:50%;width:1px;transform:scaleY(0);animation:asAxisY 1250ms cubic-bezier(0.16,1,0.3,1) 80ms forwards}',
    '._boot_u7vgf_3[data-dsh-boot] ._card_u7vgf_24{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;gap:0;max-width:560px;width:calc(100% - 48px);padding:36px 32px 28px;text-align:center}',
    '.as-intro-emblem{position:relative;width:148px;height:148px;display:grid;place-items:center;margin-bottom:22px}',
    '.as-intro-orbit{position:absolute;inset:0;width:100%;height:100%;overflow:visible;pointer-events:none}',
    '.as-orbit-dash{stroke:var(--as-border-strong);stroke-width:1.2;stroke-dasharray:4 6;fill:none;transform-origin:128px 128px;opacity:0;animation:asOrbitSpin 18s linear infinite,asFadeIn 900ms cubic-bezier(0.16,1,0.3,1) 120ms forwards}',
    '.as-orbit-arc{stroke:var(--as-sand);stroke-width:1.6;stroke-linecap:round;fill:none;stroke-dasharray:1000;stroke-dashoffset:1000;transform-origin:128px 128px;transform:rotate(-90deg);animation:asStrokeDraw 1450ms cubic-bezier(0.16,1,0.3,1) 160ms forwards}',
    '.as-orbit-pulse{stroke:var(--as-sand);stroke-width:1.8;fill:none;opacity:0;transform-origin:128px 128px}',
    '.as-orbit-pulse[data-pulse="1"]{animation:asPulseWave 920ms cubic-bezier(0.16,1,0.3,1) forwards}',
    '.as-cube-stage{position:relative;width:92px;height:92px;display:grid;place-items:center;transform:translateY(16px) scale(0.86);opacity:0;animation:asCubeRise 1100ms cubic-bezier(0.16,1,0.3,1) 60ms forwards}',
    '.as-cube-wire,.as-cube-solid{position:absolute;inset:0;width:100%;height:100%;overflow:visible}',
    '.as-cube-wire path{fill:none;stroke:var(--as-accent);stroke-width:3.6;stroke-linejoin:round;stroke-linecap:round;stroke-dasharray:1000;stroke-dashoffset:1000;animation:asStrokeDraw 1150ms cubic-bezier(0.22,1,0.36,1) var(--as-d,0ms) forwards}',
    '.as-cube-solid{opacity:0;transform-origin:50% 50%;animation:asSolidFade 620ms cubic-bezier(0.22,1,0.36,1) 920ms forwards}',
    '.as-cube-solid path{fill:var(--as-cube);fill-rule:evenodd}',
    '.as-cube-solid[data-turn="1"]{opacity:1;animation:asCubeTurn 680ms cubic-bezier(0.34,1.56,0.64,1) forwards}',
    '._boot_u7vgf_3[data-dsh-boot] ._wordmark_u7vgf_31{display:inline-flex;flex-wrap:wrap;justify-content:center;font-size:38px;line-height:1.12;font-weight:600;letter-spacing:-0.025em;color:var(--as-ink);margin:0 0 10px}',
    '.as-char{display:inline-block;overflow:hidden;vertical-align:bottom;padding-bottom:2px}',
    '.as-char-in{display:inline-block;transform:translateY(115%) rotateZ(5deg);opacity:0;transform-origin:left bottom;animation:asCharIn 720ms cubic-bezier(0.16,1,0.3,1) var(--as-cd,1450ms) forwards}',
    '.as-tagline{font-size:14px;line-height:1.5;color:var(--as-muted);max-width:430px;margin:0 0 18px;opacity:0;transform:translateY(10px);animation:asSlideUp 700ms cubic-bezier(0.16,1,0.3,1) 2050ms forwards}',
    '.as-pills{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin-bottom:26px}',
    '.as-pill{padding:4px 10px;border-radius:6px;background:var(--as-chip);border:1px solid var(--as-border);font-family:"Geist Mono",ui-monospace,Consolas,monospace;font-size:11px;color:var(--as-ink);opacity:0;transform:translateY(10px) scale(0.94);animation:asPillIn 580ms cubic-bezier(0.34,1.56,0.64,1) var(--as-pd,2350ms) forwards}',
    '.as-footer{display:flex;flex-direction:column;align-items:center;gap:12px;width:100%;max-width:340px;opacity:0;transform:translateY(8px);animation:asSlideUp 620ms cubic-bezier(0.16,1,0.3,1) 950ms forwards}',
    '.as-prog-track{position:relative;width:100%;height:3px;border-radius:999px;background:var(--as-border);overflow:hidden}',
    '.as-prog-bar{position:absolute;inset:0;background:var(--as-accent);transform-origin:left center;transform:scaleX(0.04);transition:transform 100ms linear}',
    '.as-meta-row{display:flex;align-items:center;justify-content:space-between;width:100%;gap:12px}',
    '.as-status-left{display:inline-flex;align-items:center;gap:8px;min-width:0}',
    '._boot_u7vgf_3[data-dsh-boot] ._hint_u7vgf_39{font-family:"Geist Mono",ui-monospace,Consolas,monospace;font-size:11.5px;line-height:16px;color:var(--as-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.as-skip-btn{display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border-radius:8px;background:var(--as-surface);border:1px solid var(--as-border-strong);color:var(--as-ink);font-size:12px;font-weight:500;line-height:16px;cursor:pointer;transition:transform 140ms ease,background-color 140ms ease}',
    '.as-skip-btn:hover{background:var(--as-chip);transform:translateY(-1px)}',
    '.as-skip-btn:active{transform:translateY(0) scale(0.98)}',
    '.as-skip-kbd{padding:1px 5px;border-radius:4px;background:var(--as-chip);border:1px solid var(--as-border-strong);font-family:"Geist Mono",ui-monospace,Consolas,monospace;font-size:10px;color:var(--as-muted)}',
    '@keyframes asGridIn{to{opacity:0.55;transform:scale(1)}}',
    '@keyframes asAxisX{to{transform:scaleX(1)}}',
    '@keyframes asAxisY{to{transform:scaleY(1)}}',
    '@keyframes asOrbitSpin{to{transform:rotate(360deg)}}',
    '@keyframes asFadeIn{to{opacity:1}}',
    '@keyframes asStrokeDraw{to{stroke-dashoffset:0}}',
    '@keyframes asCubeRise{to{opacity:1;transform:translateY(0) scale(1)}}',
    '@keyframes asSolidFade{to{opacity:1}}',
    '@keyframes asCubeTurn{0%{transform:scaleX(1) scaleY(1) translateY(0)}44%{transform:scaleX(0.03) scaleY(1.06) translateY(-4px)}76%{transform:scaleX(1.07) scaleY(0.97) translateY(1px)}100%{transform:scaleX(1) scaleY(1) translateY(0)}}',
    '@keyframes asPulseWave{0%{opacity:0.75;transform:scale(0.74)}100%{opacity:0;transform:scale(1.42)}}',
    '@keyframes asSlideUp{to{opacity:1;transform:translateY(0)}}',
    '@keyframes asCharIn{to{opacity:1;transform:translateY(0) rotateZ(0deg)}}',
    '@keyframes asPillIn{to{opacity:1;transform:translateY(0) scale(1)}}',
    '@media (prefers-reduced-motion:reduce){.as-intro-grid,.as-intro-axis-h,.as-intro-axis-v,.as-orbit-dash,.as-orbit-arc,.as-cube-stage,.as-cube-wire path,.as-cube-solid,.as-char-in,.as-tagline,.as-pill,.as-footer{animation-duration:1ms !important;animation-delay:0ms !important}}',
  ].join('\n');

  const oldZz = `var zZ=class{root;card;wordmark;spinner;hint;states=new Map;active=new Set;total=0;failure;constructor(e){this.root=Yn(Kn.boot),this.root.dataset.dshBoot="",this.card=Yn(Kn.card),this.wordmark=Yn(Kn.wordmark,"HARNESS"),this.spinner=Yn(Kn.spinner),this.spinner.dataset.dshBootSpinner="",this.hint=Yn(Kn.hint,"Loading plugins\u2026"),this.card.append(this.wordmark,this.spinner,this.hint),this.root.append(this.card),e.append(this.root),this.updateProgress()}setTotal(e){this.total=e,this.updateProgress()}setState(e,t){this.states.set(e,t),t==="active"&&this.active.add(e),this.updateProgress(),this.render()}fail(e){this.failure=e,this.render()}dispose(){this.root.remove()}render(){const e=[...this.states].filter(([,r])=>r==="failed").map(([r])=>r);if(this.failure===void 0&&e.length===0){this.spinner.parentElement!==this.card&&this.card.replaceChildren(this.wordmark,this.spinner,this.hint);return}const t=Yn(Kn.failed);t.append(Yn(Kn.failedTitle,"Failed to load plugins"));for(const r of e)t.append(Yn(Kn.failedItem,r));this.failure!==void 0&&t.append(Yn(Kn.failedItem,this.failure)),this.card.replaceChildren(this.wordmark,t)}updateProgress(){const e=this.total===0?0:Math.min(this.active.size/this.total,1);this.spinner.style.setProperty("--dsh-boot-arc",\`\${String(Math.round(72+e*216))}deg\`)}};`;

  const newZz = `var zZ=class{root;card;wordmark;spinner;hint;progBar;solidSvg;pulseCircle;states=new Map;active=new Set;total=0;failure;startTime=performance.now();minDurationMs=7400;skipped=!1;disposed=!1;timers=[];rafId=0;skipWaiters=[];keyHandler;constructor(e){const doc=e.ownerDocument||document;if(!doc.getElementById("as-intro-style")){const st=doc.createElement("style");st.id="as-intro-style";st.textContent=${lit(introCss)};doc.head.append(st)}this.root=Yn(Kn.boot);this.root.dataset.dshBoot="";const grid=Yn("as-intro-grid"),axH=Yn("as-intro-axis-h"),axV=Yn("as-intro-axis-v");this.card=Yn(Kn.card);const ns="http://www.w3.org/2000/svg";const emblem=Yn("as-intro-emblem");const orbit=doc.createElementNS(ns,"svg");orbit.setAttribute("viewBox","0 0 256 256");orbit.setAttribute("class","as-intro-orbit");const cDash=doc.createElementNS(ns,"circle");cDash.setAttribute("cx","128");cDash.setAttribute("cy","128");cDash.setAttribute("r","118");cDash.setAttribute("class","as-orbit-dash");const cArc=doc.createElementNS(ns,"circle");cArc.setAttribute("cx","128");cArc.setAttribute("cy","128");cArc.setAttribute("r","102");cArc.setAttribute("pathLength","1000");cArc.setAttribute("class","as-orbit-arc");this.pulseCircle=doc.createElementNS(ns,"circle");this.pulseCircle.setAttribute("cx","128");this.pulseCircle.setAttribute("cy","128");this.pulseCircle.setAttribute("r","90");this.pulseCircle.setAttribute("class","as-orbit-pulse");orbit.append(cDash,cArc,this.pulseCircle);const cubeStage=Yn("as-cube-stage");const wire=doc.createElementNS(ns,"svg");wire.setAttribute("viewBox",${lit(brand.view)});wire.setAttribute("class","as-cube-wire");[${lit(brand.top)},${lit(brand.leftPlain)},${lit(brand.rightFaceRight)}].forEach((d,idx)=>{const pt=doc.createElementNS(ns,"path");pt.setAttribute("d",d);pt.setAttribute("pathLength","1000");pt.style.setProperty("--as-d",idx*130+"ms");wire.append(pt)});this.solidSvg=doc.createElementNS(ns,"svg");this.solidSvg.setAttribute("viewBox",${lit(brand.view)});this.solidSvg.setAttribute("class","as-cube-solid");this.setCubeFace("right");cubeStage.append(wire,this.solidSvg);emblem.append(orbit,cubeStage);this.wordmark=Yn(Kn.wordmark);const titleStr="Arc Harness";for(let i=0;i<titleStr.length;i++){const ch=titleStr[i],outer=doc.createElement("span"),inner=doc.createElement("span");outer.className="as-char";inner.className="as-char-in";inner.textContent=ch===" "?"\\u00a0":ch;inner.style.setProperty("--as-cd",1450+i*38+"ms");outer.append(inner);this.wordmark.append(outer)}const tagline=Yn("as-tagline","Plan, freeze, and verify work with shared memory and model routing.");const pills=Yn("as-pills");["Muse Code","Google AI Ultra","Cammut Memory","Accept Gate"].forEach((lbl,idx)=>{const pl=Yn("as-pill",lbl);pl.style.setProperty("--as-pd",2350+idx*95+"ms");pills.append(pl)});const footer=Yn("as-footer"),track=Yn("as-prog-track");this.progBar=Yn("as-prog-bar");track.append(this.progBar);const metaRow=Yn("as-meta-row"),leftRow=Yn("as-status-left");this.spinner=Yn(Kn.spinner);this.spinner.dataset.dshBootSpinner="";this.hint=Yn(Kn.hint,"Loading plugins\u2026");leftRow.append(this.spinner,this.hint);const skipBtn=Yn("as-skip-btn");skipBtn.setAttribute("role","button");skipBtn.setAttribute("tabindex","0");skipBtn.setAttribute("aria-label","Skip intro");const skipLbl=doc.createElement("span");skipLbl.textContent="Skip intro";const skipKbd=Yn("as-skip-kbd","Esc");skipBtn.append(skipLbl,skipKbd);skipBtn.addEventListener("click",()=>this.skip());skipBtn.addEventListener("keydown",(ev)=>{if(ev.key==="Enter"||ev.key===" "||ev.key==="Escape"){ev.preventDefault();this.skip()}});metaRow.append(leftRow,skipBtn);footer.append(track,metaRow);this.card.append(emblem,this.wordmark,tagline,pills,footer);this.root.append(grid,axH,axV,this.card);(doc.body||e).append(this.root);this.keyHandler=(ev)=>{if(ev.key==="Escape"||ev.key===" "||ev.key==="Enter"){this.skip()}};window.addEventListener("keydown",this.keyHandler,{capture:!0});this.timers.push(setTimeout(()=>this.turnCube("as"),1650),setTimeout(()=>this.turnCube("right"),4450),setTimeout(()=>this.turnCube("as"),5750));const tick=()=>{if(this.disposed)return;const elapsed=performance.now()-this.startTime;const tRatio=Math.min(elapsed/this.minDurationMs,1);const pRatio=this.total===0?0.2:Math.min(this.active.size/this.total,1);const combined=Math.max(0.04,Math.min(1,tRatio*0.78+pRatio*0.22));if(this.progBar)this.progBar.style.transform=\`scaleX(\${combined.toFixed(3)})\`;if(tRatio<1||pRatio<1)this.rafId=requestAnimationFrame(tick)};this.rafId=requestAnimationFrame(tick);this.updateProgress()}setCubeFace(mode){if(!this.solidSvg)return;const ns="http://www.w3.org/2000/svg";const faces=mode==="right"?[${lit(brand.top)},${lit(brand.rightFaceLeft)},${lit(brand.rightFaceRight)}]:[${lit(brand.top)},${lit(brand.leftAS)},${lit(brand.right)}];this.solidSvg.replaceChildren(...faces.map((d)=>{const p=document.createElementNS(ns,"path");p.setAttribute("d",d);return p}))}turnCube(targetFace){if(this.disposed||!this.solidSvg)return;this.solidSvg.removeAttribute("data-turn");void this.solidSvg.offsetWidth;this.solidSvg.setAttribute("data-turn","1");if(this.pulseCircle){this.pulseCircle.removeAttribute("data-pulse");void this.pulseCircle.offsetWidth;this.pulseCircle.setAttribute("data-pulse","1")}this.timers.push(setTimeout(()=>{if(!this.disposed)this.setCubeFace(targetFace)},300))}skip(){if(this.skipped)return;this.skipped=!0;while(this.skipWaiters.length){const r=this.skipWaiters.pop();r()}}async waitUntilReady(){if(this.hint&&!this.failure)this.hint.textContent="Starting workbench\u2026";if(this.skipped||this.failure!==void 0)return;const rem=Math.max(0,this.minDurationMs-(performance.now()-this.startTime));if(rem<=0)return;await new Promise((res)=>{const t=setTimeout(res,rem);this.timers.push(t);this.skipWaiters.push(()=>{clearTimeout(t);res()})})}async finish(){if(this.disposed||this.failure!==void 0)return;if(this.progBar)this.progBar.style.transform="scaleX(1)";this.root.setAttribute("data-exiting","true");const ms=this.skipped?110:220;await new Promise((r)=>setTimeout(r,ms));this.dispose()}setTotal(e){this.total=e,this.updateProgress()}setState(e,t){this.states.set(e,t),t==="active"&&this.active.add(e),this.updateProgress(),this.render()}fail(e){this.failure=e,this.skip(),this.render()}dispose(){if(this.disposed)return;this.disposed=!0;if(this.keyHandler)window.removeEventListener("keydown",this.keyHandler,{capture:!0});if(this.rafId)cancelAnimationFrame(this.rafId);for(const t of this.timers)clearTimeout(t);this.timers.length=0;this.root.remove()}render(){const e=[...this.states].filter(([,r])=>r==="failed").map(([r])=>r);if(this.failure===void 0&&e.length===0)return;const t=Yn(Kn.failed);t.append(Yn(Kn.failedTitle,"Failed to load plugins"));for(const r of e)t.append(Yn(Kn.failedItem,r));this.failure!==void 0&&t.append(Yn(Kn.failedItem,this.failure)),this.card.replaceChildren(this.wordmark,t)}updateProgress(){const e=this.total===0?0:Math.min(this.active.size/this.total,1);this.spinner.style.setProperty("--dsh-boot-arc",\`\${String(Math.round(72+e*216))}deg\`);if(this.hint&&!this.failure&&this.total>0)this.hint.textContent=this.active.size>=this.total?"Workbench ready":\`Loading plugins (\${this.active.size}/\${this.total})\u2026\`}};`;

  s = replaceOnce(s, oldZz, newZz, 'choreographed intro zZ class in dsh-web-frontend');
  const rzFind = 'this.stopDragRecall=TZ({document:this.container.ownerDocument}),await EZ(s,this.container)';
  const rzRepl = 'this.stopDragRecall=TZ({document:this.container.ownerDocument}),await this.page.waitUntilReady(),await EZ(s,this.container),await this.page.finish()';
  s = replaceOnce(s, rzFind, rzRepl, 'RZ.run waitUntilReady and finish hook');
  mustParse(s, p);
  put(p, s);
  report.push('intro animation: choreographed AS cube and kinetic type intro (7.4s default, skippable, zero eyebrow kickers or global leaks)');
}

// ---- patch 15d: prevent currency dollar signs from being parsed as KaTeX inlineMath
applyKatexDollarPatch({ text, put, must, mustParse, report });

// ---- patch 15e: hardened model autofetch (SSRF-checked, timeout-bounded, streaming-capped backend readCatalogue; no client-side duplicate)
{
  const p = DS + 'dsh-llm-pi-ai/lib/index.js';
  let s = text(p);
  const rule = fs.readFileSync(path.join(root, 'lib', 'model-autofetch.mjs'), 'utf8');

  s = replaceOnce(
    s,
    'import { resolve } from "node:path";',
    'import { lookup as _arcCatalogLookup } from "node:dns/promises";\nimport { request as _arcCatalogHttpsRequest } from "node:https";\nimport { isIP as _arcCatalogIsIp } from "node:net";\nimport { resolve } from "node:path";',
    'autofetch: dns, https, and net imports',
  );

  const urlFind = '/** Largest model-list page accepted by Anthropic\'s public endpoint; discovery reads one page and does not follow `has_more`. */';
  const urlNew = `const CATALOGUE_PATH = "/models.json";
const CATALOGUE_TIMEOUT_MS = 8000;
const CATALOGUE_MAX_BYTES = 2 * 1024 * 1024;
function _arcIsPrivateCatalogIpv4(a, b, c) {
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 100 && (b & 192) === 64) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
	if (a === 192 && b === 88 && c === 99) return true;
	if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
	if (a === 203 && b === 0 && c === 113) return true;
	if (a >= 224) return true;
	return false;
}
function _arcParseCatalogIpv6(raw) {
	let str = String(raw || "").trim().toLowerCase().replace(/^\\[|\\]$/g, "").split("%")[0];
	if (_arcCatalogIsIp(str) !== 6) return null;
	const tail = /^(.*:)(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$/.exec(str);
	if (tail) {
		const o0 = Number(tail[2]), o1 = Number(tail[3]), o2 = Number(tail[4]), o3 = Number(tail[5]);
		str = \`\${tail[1]}\${((o0 << 8) | o1).toString(16)}:\${((o2 << 8) | o3).toString(16)}\`;
	}
	const halves = str.split("::");
	if (halves.length > 2) return null;
	const left = halves[0] ? halves[0].split(":") : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
	if ((halves.length === 1 && left.length !== 8) || fill < 0) return null;
	const words = [...left, ...Array(fill).fill("0"), ...right];
	if (words.length !== 8) return null;
	const out = new Uint16Array(8);
	for (let i = 0; i < 8; i++) {
		const v = parseInt(words[i], 16);
		if (!Number.isInteger(v) || v < 0 || v > 65535) return null;
		out[i] = v;
	}
	return out;
}
function _arcIsPrivateCatalogIp(ip) {
	const clean = String(ip || "").trim().toLowerCase().replace(/^\\[|\\]$/g, "").split("%")[0];
	if (!clean) return true;
	const fam = _arcCatalogIsIp(clean);
	if (fam === 4) {
		const [a, b, c] = clean.split(".").map(Number);
		return _arcIsPrivateCatalogIpv4(a, b, c);
	}
	if (fam === 6) {
		const g = _arcParseCatalogIpv6(clean);
		if (!g) return true;
		const z04 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
		if (z04 && g[4] === 0 && g[5] === 0) return true;
		if (z04 && g[4] === 0 && g[5] === 65535) return _arcIsPrivateCatalogIpv4((g[6] >> 8) & 255, g[6] & 255, (g[7] >> 8) & 255);
		if (z04 && g[4] === 65535 && g[5] === 0) return _arcIsPrivateCatalogIpv4((g[6] >> 8) & 255, g[6] & 255, (g[7] >> 8) & 255);
		if (g[0] === 100 && g[1] === 65435) {
			if (g[2] === 1) return true;
			if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return _arcIsPrivateCatalogIpv4((g[6] >> 8) & 255, g[6] & 255, (g[7] >> 8) & 255);
		}
		if (g[0] === 8194) return _arcIsPrivateCatalogIpv4((g[1] >> 8) & 255, g[1] & 255, (g[2] >> 8) & 255);
		if (g[0] === 256 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
		if (g[0] === 8193) {
			if (g[1] === 3512) return true;
			if (g[1] === 2 && g[2] === 0) return true;
			if (g[1] === 0) {
				const inv6 = (~g[6]) & 65535, inv7 = (~g[7]) & 65535;
				return _arcIsPrivateCatalogIpv4((inv6 >> 8) & 255, inv6 & 255, (inv7 >> 8) & 255);
			}
		}
		if ((g[0] & 65024) === 64512) return true;
		if ((g[0] & 65472) === 65152) return true;
		if ((g[0] & 65472) === 65216) return true;
		if ((g[0] & 65280) === 65280) return true;
		return false;
	}
	return true;
}
async function _arcResolvePublicCatalogHost(hostname) {
	const clean = String(hostname || "").replace(/^\\[|\\]$/g, "").trim().toLowerCase();
	if (!clean || clean === "localhost" || clean.endsWith(".localhost") || clean.endsWith(".local") || clean.endsWith(".internal")) {
		throw new Error("non-public catalogue host");
	}
	const literalFam = _arcCatalogIsIp(clean);
	if (literalFam !== 0) {
		if (_arcIsPrivateCatalogIp(clean)) throw new Error("private catalogue ip");
		return { address: clean, family: literalFam };
	}
	const addrs = await _arcCatalogLookup(clean, { all: true, verbatim: true });
	if (!Array.isArray(addrs) || addrs.length === 0 || addrs.some((entry) => _arcIsPrivateCatalogIp(entry.address))) {
		throw new Error("catalogue host resolved to private address");
	}
	return { address: addrs[0].address, family: addrs[0].family || _arcCatalogIsIp(addrs[0].address) || 4 };
}
function _arcPinnedCatalogGet(parsed, pinned, signal) {
	const bareHost = parsed.hostname.replace(/^\\[|\\]$/g, "");
	const lookup = (_h, opts, cb) => (opts && opts.all ? cb(null, [{ address: pinned.address, family: pinned.family }]) : cb(null, pinned.address, pinned.family));
	return new Promise((resolveReq, rejectReq) => {
		if (signal?.aborted) return rejectReq(signal.reason || new Error("catalogue aborted"));
		let done = false;
		const finish = (fn, val) => {
			if (done) return;
			done = true;
			if (signal) signal.removeEventListener("abort", onAbort);
			fn(val);
		};
		const req = _arcCatalogHttpsRequest(parsed, {
			method: "GET",
			agent: false,
			headers: { accept: "application/json" },
			lookup,
			...(_arcCatalogIsIp(bareHost) ? {} : { servername: bareHost })
		}, (res) => {
			const status = res.statusCode || 0;
			const loc = typeof res.headers.location === "string" ? res.headers.location : "";
			if (status >= 300 && status < 400) {
				res.resume();
				return finish(resolveReq, { status, location: loc, body: "" });
			}
			if (status < 200 || status >= 300) {
				res.resume();
				return finish(resolveReq, { status, location: "", body: "" });
			}
			const declared = Number(res.headers["content-length"]);
			if (Number.isFinite(declared) && declared > CATALOGUE_MAX_BYTES) {
				res.destroy();
				return finish(rejectReq, new Error("catalogue too large"));
			}
			const chunks = [];
			let total = 0;
			res.on("data", (chunk) => {
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				total += buf.length;
				if (total > CATALOGUE_MAX_BYTES) {
					res.destroy();
					finish(rejectReq, new Error("catalogue too large"));
					return;
				}
				chunks.push(buf);
			});
			res.on("end", () => finish(resolveReq, { status, location: "", body: Buffer.concat(chunks).toString("utf8") }));
			res.on("error", (err) => finish(rejectReq, err));
		});
		const onAbort = () => req.destroy(signal?.reason || new Error("catalogue aborted"));
		if (signal) signal.addEventListener("abort", onAbort, { once: true });
		req.setTimeout(CATALOGUE_TIMEOUT_MS, () => req.destroy(new Error("catalogue timeout")));
		req.on("error", (err) => finish(rejectReq, err));
		req.end();
	});
}
function catalogueUrl(baseURL) {
	try {
		const url = new URL(baseURL);
		if (url.protocol !== "https:") return void 0;
		const site = new URL(url.origin);
		if (site.hostname.startsWith("api.")) site.hostname = site.hostname.slice(4);
		return site.origin + CATALOGUE_PATH;
	} catch {
		return void 0;
	}
}
async function readCatalogue(baseURL, signal) {
	let currentUrl = catalogueUrl(baseURL);
	if (currentUrl === void 0) return /* @__PURE__ */ new Map();
	const combinedSignal = signal === void 0 ? AbortSignal.timeout(CATALOGUE_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(CATALOGUE_TIMEOUT_MS)]);
	try {
		for (let hop = 0; hop <= 2; hop++) {
			const parsed = new URL(currentUrl);
			if (parsed.protocol !== "https:" || parsed.username || parsed.password) return /* @__PURE__ */ new Map();
			const pinned = await _arcResolvePublicCatalogHost(parsed.hostname);
			const response = await _arcPinnedCatalogGet(parsed, pinned, combinedSignal);
			if (response.status >= 300 && response.status < 400) {
				if (!response.location || hop === 2) return /* @__PURE__ */ new Map();
				currentUrl = new URL(response.location, currentUrl).toString();
				continue;
			}
			if (response.status < 200 || response.status >= 300 || !response.body) {
				return /* @__PURE__ */ new Map();
			}
			return readFileCatalogue(JSON.parse(response.body));
		}
		return /* @__PURE__ */ new Map();
	} catch {
		return /* @__PURE__ */ new Map();
	}
}
${urlFind}`;
  s = replaceOnce(s, urlFind, urlNew, 'autofetch: hardened catalogue site url');

  const pushFind = `\t\tmodels.push({\n\t\t\tid,\n\t\t\tname,\n\t\t\t...contextWindow === void 0 ? {} : { contextWindow },\n\t\t\t...maxTokens === void 0 ? {} : { maxTokens }\n\t\t});`;
  const pushNew = `\t\tconst inputModalities = modalities(entry?.modalities?.input ?? entry?.input_modalities ?? entry?.inputModalities ?? (entry?.supports_vision === true ? ["text", "image"] : void 0));
\t\tmodels.push({
\t\t\tid,
\t\t\tname,
\t\t\t...contextWindow === void 0 ? {} : { contextWindow },
\t\t\t...maxTokens === void 0 ? {} : { maxTokens },
\t\t\t...inputModalities === void 0 ? {} : { inputModalities }
\t\t});`;
  s = replaceOnce(s, pushFind, pushNew, 'autofetch: input modalities of one listed row');

  const returnFind = '\treturn models;\n}\n/**\n* Accept one probe key, or refuse it before the header is built.';
  const returnNew = `\treturn models;
}
function withCatalogue(models, catalogue) {
\treturn models.filter((model) => catalogue.get(model.id)?.status !== "unavailable").map((model) => withCatalogueParameter(model, catalogue.get(model.id)));
}
/**
 * Accept one probe key, or refuse it before the header is built.`;
  s = replaceOnce(s, returnFind, returnNew, 'autofetch: catalogue offer');

  const discoverFind = '\treturn readListing(body);\n}\n';
  const discoverNew = `\tconst listed = readListing(body);
\treturn withCatalogue(listed, await readCatalogue(request.baseURL, request.signal));
}
`;
  s = replaceOnce(s, discoverFind, discoverNew, 'autofetch: catalogue read on the discovery path');

  const rulesAnchor = '/** A positive integer field of a listing entry, or `undefined` when absent or unusable. */';
  s = replaceOnce(s, rulesAnchor, `${rule}\n${rulesAnchor}`, 'autofetch: rules');

  mustParse(s, p);
  put(p, s);
  must(/function withCatalogueParameter\(/.test(s) && /function readFileCatalogue\(/.test(s), 'autofetch: rules spliced into discovery');

  // Client half: adopt validated inputModalities and reasoningEfforts without duplicating readCatalogue or mutating found from Array to Object
  const cp = DS + 'dsh-client-ui-settings-models/lib/client.js';
  let cs = text(cp);
  const adoptionFind = `\t\t/** Adopt a candidate, preserving disclosed capacities and input types. */\n\t\tfunction adopt(candidate) {\n\t\t\treturn {\n\t\t\t\tid: candidate.id,\n\t\t\t\t...candidate.name === void 0 ? {} : { name: candidate.name },\n\t\t\t\t...candidate.contextWindow === void 0 ? {} : { contextWindow: candidate.contextWindow },\n\t\t\t\t...candidate.maxTokens === void 0 ? {} : { maxTokens: candidate.maxTokens },\n\t\t\t\t...candidate.inputModalities === void 0 ? {} : { input: [...candidate.inputModalities] }\n\t\t\t};\n\t\t}`;
  const adoptionNew = `\t\t/** Adopt a candidate, preserving validated capacities, input types and reasoning levels. */\n\t\tfunction adopt(candidate) {\n\t\t\tconst validInputs = Array.isArray(candidate.inputModalities) ? candidate.inputModalities.filter((m) => m === "text" || m === "image") : (Array.isArray(candidate.input) ? candidate.input.filter((m) => m === "text" || m === "image") : []);\n\t\t\treturn {\n\t\t\t\tid: candidate.id,\n\t\t\t\t...candidate.name === void 0 ? {} : { name: candidate.name },\n\t\t\t\t...typeof candidate.contextWindow === "number" && Number.isSafeInteger(candidate.contextWindow) && candidate.contextWindow > 0 ? { contextWindow: candidate.contextWindow } : {},\n\t\t\t\t...typeof candidate.maxTokens === "number" && Number.isSafeInteger(candidate.maxTokens) && candidate.maxTokens > 0 ? { maxTokens: candidate.maxTokens } : {},\n\t\t\t\t...validInputs.length === 0 ? {} : { input: [...new Set(validInputs)] },\n\t\t\t\t...candidate.reasoningEfforts === void 0 || candidate.reasoningEfforts === null || typeof candidate.reasoningEfforts !== "object" ? {} : { reasoningEfforts: { ...candidate.reasoningEfforts } }\n\t\t\t};\n\t\t}`;
  cs = replaceOnce(cs, adoptionFind, adoptionNew, 'autofetch: form adopts validated modalities and reasoning levels');
  mustParse(cs, cp);
  put(cp, cs);
  report.push('model autofetch: SSRF/timeout/bounded backend catalogue discovery with xhigh/max reasoning levels and array-safe client adoption');
}

// ---- patch 15f: EXAONE compatibility defaults and HTTP error status / retry-after capture in pi-ai openai-completions
{
  const p = 'dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js';
  let s = text(p);

  const errFind = `            output.stopReason = options?.signal?.aborted ? "aborted" : "error";\n            output.errorMessage = formatProviderError(normalizeProviderError(error));`;
  const errRepl = `            output.stopReason = options?.signal?.aborted ? "aborted" : "error";\n            const normalizedErr = normalizeProviderError(error);\n            output.errorMessage = formatProviderError(normalizedErr);\n            if (typeof normalizedErr.status === "number") {\n                output.errorStatus = normalizedErr.status;\n            }\n            const errHeaders = error?.headers;\n            if (errHeaders) {\n                const msHeader = typeof errHeaders.get === "function" ? errHeaders.get("retry-after-ms") : (errHeaders["retry-after-ms"] ?? errHeaders["Retry-After-Ms"]);\n                const secHeader = typeof errHeaders.get === "function" ? errHeaders.get("retry-after") : (errHeaders["retry-after"] ?? errHeaders["Retry-After"]);\n                const msParsed = msHeader ? Number.parseFloat(msHeader) : Number.NaN;\n                if (Number.isFinite(msParsed) && msParsed > 0) {\n                    output.retryAfterMs = Math.ceil(msParsed);\n                } else if (secHeader) {\n                    const trimmed = String(secHeader).trim();\n                    const computed = /^\\d+(?:\\.\\d+)?$/.test(trimmed) ? Number.parseFloat(trimmed) * 1000 : Date.parse(trimmed) - Date.now();\n                    if (Number.isFinite(computed) && computed > 0) {\n                        output.retryAfterMs = Math.ceil(computed);\n                    }\n                }\n            }`;
  s = replaceOnce(s, errFind, errRepl, 'pi-ai openai-completions error status and retry-after capture');

  const antFind = '    const isAntLing = provider === "ant-ling" || baseUrl.includes("api.ant-ling.com");';
  const antRepl = `${antFind}\n    const isExaone = provider === "exaone" || provider === "exaone-ai" || baseUrl.toLowerCase().includes("exaone.ai");`;
  s = replaceOnce(s, antFind, antRepl, 'pi-ai openai-completions detectCompat isExaone');

  const nonStdFind = '        isCloudflareAiGateway ||\n        isAntLing;';
  const nonStdRepl = '        isCloudflareAiGateway ||\n        isAntLing ||\n        isExaone;';
  s = replaceOnce(s, nonStdFind, nonStdRepl, 'pi-ai openai-completions detectCompat isNonStandard includes isExaone');

  const maxTokFind = '        isAntLing ||\n        isZai;';
  const maxTokRepl = '        isAntLing ||\n        isZai ||\n        isExaone;';
  s = replaceOnce(s, maxTokFind, maxTokRepl, 'pi-ai openai-completions detectCompat useMaxTokens includes isExaone');

  const longCacheFind = '            isNvidia ||\n            isAntLing),';
  const longCacheRepl = '            isNvidia ||\n            isAntLing ||\n            isExaone),';
  s = replaceOnce(s, longCacheFind, longCacheRepl, 'pi-ai openai-completions detectCompat supportsLongCacheRetention excludes isExaone');

  mustParse(s, p);
  put(p, s);
  report.push('pi-ai openai-completions: EXAONE compat defaults (max_tokens, system role, no store) and 429 retry-after capture');
}

// ---- patch 15g: ignore empty tool-call streaming placeholders
{
  const p = 'dsh/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js';
  let s = text(p);
  const deltaFind = `                    if (choice?.delta?.tool_calls) {
                        for (const toolCall of choice.delta.tool_calls) {
                            const block = ensureToolCallBlock(toolCall);`;
  const deltaRepl = `                    if (choice?.delta?.tool_calls) {
                        for (const toolCall of choice.delta.tool_calls) {
                            // An empty placeholder carries no call; only a real delta may open a tool call block.
                            if (!toolCall.id && !toolCall.function?.name && !toolCall.custom?.name && !toolCall.function?.arguments && !toolCall.custom?.input) continue;
                            const block = ensureToolCallBlock(toolCall);`;
  s = replaceOnce(s, deltaFind, deltaRepl, 'pi-ai openai-completions empty tool-call placeholder');

  const endFind = `                else if (block.type === "toolCall") {
                    if (block.customInput) {`;
  const endRepl = `                else if (block.type === "toolCall") {
                    // A call without a name never reaches a tool; only the placeholder case lands here.
                    if (!block.name) return;
                    if (block.customInput) {`;
  s = replaceOnce(s, endFind, endRepl, 'pi-ai openai-completions unnamed tool-call finish');
  mustParse(s, p);
  put(p, s);
  report.push('pi-ai openai-completions: an empty tool-call placeholder no longer opens a tool call');
}

// ---- patch 15h: assembler drops unnamed tool calls and assigns stable fallback IDs
{
  const p = 'dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js';
  let s = text(p);
  const keptFind = `\t\tconst kept = this.finish.kind === "max-tokens" ? all.map((block) => block.type !== "tool-call") : void 0;
\t\tconst blocks = kept === void 0 ? all : all.filter((_, position) => kept[position]);
\t\tconst envelope = this._replayState;
\t\tif (envelope?.blocks === void 0) return {
\t\t\tblocks,
\t\t\treplay: envelope
\t\t};
\t\tif (envelope.blocks.length !== all.length) return {
\t\t\tblocks,
\t\t\treplay: void 0
\t\t};
\t\treturn {
\t\t\tblocks,
\t\t\treplay: kept === void 0 || blocks.length === all.length ? envelope : {
\t\t\t\tresponse: envelope.response,
\t\t\t\tblocks: envelope.blocks.filter((_, position) => kept[position])
\t\t\t}
\t\t};`;
  const keptNew = `\t\tconst kept = all.map((block) => {
\t\t\tif (block.type !== "tool-call") return true;
\t\t\tif (this.finish.kind === "max-tokens") return false;
\t\t\treturn typeof block.name === "string" && block.name.trim() !== "";
\t\t});
\t\tconst blocks = kept.every((ok) => ok) ? all : all.filter((_, position) => kept[position]);
\t\tconst envelope = this._replayState;
\t\tif (envelope?.blocks === void 0) return {
\t\t\tblocks,
\t\t\treplay: envelope
\t\t};
\t\tif (envelope.blocks.length !== all.length) return {
\t\t\tblocks,
\t\t\treplay: void 0
\t\t};
\t\tif (kept.every((ok) => ok)) return {
\t\t\tblocks,
\t\t\treplay: envelope
\t\t};
\t\treturn {
\t\t\tblocks,
\t\t\treplay: {
\t\t\t\tresponse: envelope.response,
\t\t\t\tblocks: envelope.blocks.filter((_, position) => kept[position])
\t\t\t}
\t\t};`;
  const assembledFind = `\tassemble(partial, index) {
\t\tif (partial.block) return partial.block;`;
  const assembledNew = `\tassemble(partial, index) {
\t\tif (partial.block) {
\t\t\tif (partial.block.type !== "tool-call" || partial.block.id) return partial.block;
\t\t\treturn {
\t\t\t\t...partial.block,
\t\t\t\tid: brandString(\`call-\${index}\`)
\t\t\t};
\t\t}`;
  const idFind = `\t\t\t\tid: partial.toolCallId ?? brandString(\`call-\${index}\`),`;
  const idNew = `\t\t\t\tid: partial.toolCallId ? partial.toolCallId : brandString(\`call-\${index}\`),`;
  s = replaceOnce(s, assembledFind, assembledNew, 'assembler stable tool-call id');
  s = replaceOnce(s, keptFind, keptNew, 'assembler unusable tool-call filter');
  s = replaceOnce(s, idFind, idNew, 'assembler stable fallback id');
  mustParse(s, p);
  put(p, s);
  report.push('assembler: a tool call without a name is dropped, and a call without an id gets a stable one');
}

// ---- patch 15i: crash-safe atomic write with exponential-backoff rename and .arc-journal recovery (never O_TRUNC direct overwrite)
{
  const files = [DS + 'dsh-atomic-write/lib/index.js', 'lib/main.js'];
  for (const p of files) {
    let s = text(p);
    s = replaceOnce(s, 'const WINDOWS_RENAME_RETRY_MAX_MS = 200;', 'const WINDOWS_RENAME_RETRY_MAX_MS = 250;', `atomic-write max delay (${p})`);
    s = replaceOnce(s, 'const WINDOWS_RENAME_RETRY_LIMIT = 8;', 'const WINDOWS_RENAME_RETRY_LIMIT = 40;', `atomic-write retry window (${p})`);
    const writeAnchor = `async function writeFileAtomic(filename, content, options) {`;
    const journalHelper = `async function recoverAtomicJournal(filename) {
\tconst journal = \`\${filename}.arc-journal\`;
\tlet jStat;
\ttry {
\t\tjStat = await lstat(journal);
\t} catch {
\t\treturn;
\t}
\ttry {
\t\tconst fStat = await lstat(filename);
\t\tif (fStat.size > 0 && fStat.mtimeMs > jStat.mtimeMs) {
\t\t\tawait rm(journal, { force: true }).catch(() => {});
\t\t\treturn;
\t\t}
\t} catch {}
\ttry {
\t\tawait renameAtomicTemp(journal, filename);
\t} catch {}
}
${writeAnchor}
\tawait recoverAtomicJournal(filename);`;
    s = replaceOnce(s, writeAnchor, journalHelper, `atomic-write journal recovery (${p})`);
    const renameCall = '\t\tawait renameAtomicTemp(temp, filename);\n\t} catch (error) {\n\t\tawait rm(temp, { force: true });\n\t\tthrow error;\n\t}';
    const journalCommit = `\t\ttry {\n\t\t\tawait renameAtomicTemp(temp, filename);\n\t\t} catch (error) {\n\t\t\tif (!isTransientWindowsRenameError(error)) throw error;\n\t\t\tconst journal = \`\${filename}.arc-journal\`;\n\t\t\tconst journalStage = \`\${journal}.\${process.pid}.\${Math.random().toString(36).slice(2, 8)}.tmp\`;\n\t\t\tawait rename(temp, journalStage);\n\t\t\ttry {\n\t\t\t\tawait renameAtomicTemp(journalStage, journal);\n\t\t\t} catch (stageErr) {\n\t\t\t\tawait rm(journalStage, { force: true }).catch(() => {});\n\t\t\t\tthrow stageErr;\n\t\t\t}\n\t\t\tawait renameAtomicTemp(journal, filename);\n\t\t\treturn;\n\t\t}\n\t} catch (error) {\n\t\tawait rm(temp, { force: true }).catch(() => {});\n\t\tthrow error;\n\t}`;
    s = replaceOnce(s, renameCall, journalCommit, `atomic-write journal commit (${p})`);
    mustParse(s, p);
    put(p, s);
  }
  report.push('atomic write: exponential-backoff rename window with crash-safe .arc-journal recovery (zero O_TRUNC fallback)');
}

// ---- patch 15j: queue delivery (steer on idle becomes follow-up; pending next-step items are claimed when next-turn is empty)
{
  const p = DS + 'dsh-agent-loop/lib/index.js';
  let s = text(p);
  s = replaceOnce(s, '\tsteer(input) {\n\t\tthis.send(input, "next-step", true);\n\t}',
    '\tsteer(input) {\n\t\tif (this.status !== "running") { this.followup(input); return; }\n\t\tthis.send(input, "next-step", true);\n\t}',
    'agent loop steer idle fallback');
  s = replaceOnce(s, '\t\tlet target = "next-turn";\n',
    '\t\tlet target = this.inbox.nextTurn.length === 0 && this.inbox.nextStep.length > 0 ? "next-step" : "next-turn";\n',
    'agent loop initial pending target');
  mustParse(s, p);
  put(p, s);
  const sp = DS + 'dsh-api-session-controller/lib/index.js';
  let ss = text(sp);
  ss = replaceOnce(ss, '\t\t\t\t\tif (request.mode === "steer") agent.steer(message);\n\t\t\t\t\telse agent.followup(message);',
    '\t\t\t\t\tif (request.mode === "steer" && agent.status === "running") agent.steer(message);\n\t\t\t\t\telse agent.followup(message);',
    'session prompt steer idle fallback');
  mustParse(ss, sp);
  put(sp, ss);
  report.push('queue delivery: steer on idle becomes follow-up; pending next-step items are claimed when next-turn is empty');
}

// ---- patch 15k: client hints (Codex, OpenCode, Roo Code) and per-origin rate-limit pacer
{
  const p = DS + 'dsh-llm-pi-ai/lib/index.js';
  let s = text(p);
  const rule = fs.readFileSync(path.join(root, 'lib', 'client-hints.mjs'), 'utf8');
  const pacerRule = fs.readFileSync(path.join(root, 'lib', 'rate-limit-pacer.mjs'), 'utf8');

  const requestFind = `/** Merge deployment headers while removing case-insensitive attribution collisions. */\nfunction requestHeaders(headers) {\n\tconst attribution = attributionHeaders();\n\tconst reserved = new Set(Object.keys(attribution).map((name) => name.toLowerCase()));\n\treturn {\n\t\t...Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => !reserved.has(name.toLowerCase()))),\n\t\t...attribution\n\t};\n}`;
  const requestNew = `/** Merge deployment headers; a header the deployment states wins over the product's attribution. */\nfunction requestHeaders(headers) {\n\treturn {
\t\t...attributionHeaders(),
\t\t...headers ?? {}
\t};\n}`;
  s = replaceOnce(s, requestFind, requestNew, 'client hints: a stated header wins');

  const rules = `${rule}
${pacerRule}
const rateLimitPacer = createRateLimitPacer();
const CLIENT_HINT_CACHE = /* @__PURE__ */ new Map();
function clientHintKey(baseURL, api) {
\treturn String(api ?? "") + "\\u0000" + String(baseURL ?? "");
}
async function negotiateClientHint(baseURL, api, apiKey, signal) {
\tif (baseURL === void 0 || baseURL.length === 0) return void 0;
\tconst key = clientHintKey(baseURL, api);
\tif (CLIENT_HINT_CACHE.has(key)) return CLIENT_HINT_CACHE.get(key);
\tconst url = listingUrl(baseURL, api ?? "openai-completions");
\tconst probe = async (userAgent) => {
\t\tconst headers = new Headers({ accept: "application/json" });
\t\tif (api === "anthropic-messages") {
\t\t\theaders.set("anthropic-version", ANTHROPIC_VERSION);
\t\t\tif (apiKey !== void 0) headers.set("x-api-key", apiKey);
\t\t} else if (apiKey !== void 0) headers.set("authorization", \`Bearer \${apiKey}\`);
\t\theaders.set("user-agent", userAgent);
\t\ttry {
\t\t\tconst response = await rateLimitPacer.fetch(url, {
\t\t\t\tmethod: "GET",
\t\t\t\theaders,
\t\t\t\t...signal === void 0 ? {} : { signal }
\t\t\t});
\t\t\tconst body = await readBounded(response, url);
\t\t\treturn { refused: isClientRefusal(response.status, body) };
\t\t} catch {
\t\t\treturn { refused: false, failed: true };
\t\t}
\t};
\tconst own = attributionHeaders()["user-agent"] ?? "";
\tconst first = await probe(own);
\tif (signal?.aborted) return void 0;
\tif (!first.refused) {
\t\tCLIENT_HINT_CACHE.set(key, void 0);
\t\treturn void 0;
\t}
\tfor (const hint of hintOrder()) {
\t\tconst attempt = await probe(hint.userAgent);
\t\tif (signal?.aborted) return void 0;
\t\tif (!attempt.refused && attempt.failed !== true) {
\t\t\tCLIENT_HINT_CACHE.set(key, hint.userAgent);
\t\t\treturn hint.userAgent;
\t\t}
\t}
\tCLIENT_HINT_CACHE.set(key, void 0);
\treturn void 0;
}
async function clientHintOverride(baseURL, api, apiKey, signal) {
\tconst accepted = await negotiateClientHint(baseURL, api, apiKey, signal);
\treturn accepted === void 0 ? {} : { "user-agent": accepted };
}
/** A positive integer field of a listing entry, or \`undefined\` when absent or unusable. */`;
  const anchor = '/** A positive integer field of a listing entry, or `undefined` when absent or unusable. */';
  s = replaceOnce(s, anchor, rules, 'client hints: rules');

  const listFind = '\t\tfor (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value);\n\t\tresponse = await fetch(url, {';
  const listNew = '\t\tfor (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value);\n\t\tconst hint = await negotiateClientHint(request.baseURL, api, apiKey, request.signal);\n\t\tif (hint !== void 0) headers.set("user-agent", hint);\n\t\tresponse = await rateLimitPacer.fetch(url, {';
  s = replaceOnce(s, listFind, listNew, 'client hints: the fetch stage');

  const useFind = 'headers: requestHeaders(profile.headers)';
  const useNew = 'fetch: rateLimitPacer.fetch,\n\t\t\t\t\theaders: requestHeaders({\n\t\t\t\t\t...profile.headers,\n\t\t\t\t\t...await clientHintOverride(profile.baseURL, profile.api ?? model.api, apiKey, watchdog.signal)\n\t\t\t\t})';
  s = replaceOnce(s, useFind, useNew, 'client hints: the use stage');

  const classifyFind = `function classifyPiAiError(message) {\n\tif (/\\b(?:401|403)\\b/.test(message)) return "AUTH";\n\tif (isQuotaExceededError(message)) return QUOTA_EXCEEDED_CODE;\n\tif (/\\b429\\b|rate.?limit/i.test(message)) return "RATE_LIMIT";\n\tif (/\\b413\\b|failed to buffer the request body:\\s*length limit exceeded|payload too large|request body too large/i.test(message)) return "INVALID_REQUEST";\n\tif (/\\b400\\b|invalid.?request/i.test(message)) return "INVALID_REQUEST";\n\tif (/\\b5\\d\\d\\b/.test(message)) return "SERVER";`;
  const classifyNew = `function classifyPiAiError(message, status) {\n\tif (status === 401 || status === 403 || /\\b(?:401|403)\\b/.test(message)) return "AUTH";\n\tif (isQuotaExceededError(message)) return QUOTA_EXCEEDED_CODE;\n\tif (status === 429 || /\\b429\\b|rate.?limit/i.test(message)) return "RATE_LIMIT";\n\tif (/\\b413\\b|failed to buffer the request body:\\s*length limit exceeded|payload too large|request body too large/i.test(message)) return "INVALID_REQUEST";\n\tif (status === 400 || status === 422 || /\\b400\\b|invalid.?request/i.test(message)) return "INVALID_REQUEST";\n\tif ((status !== void 0 && status >= 500 && status <= 599) || /\\b5\\d\\d\\b/.test(message)) return "SERVER";`;
  s = replaceOnce(s, classifyFind, classifyNew, 'rate limit: classifyPiAiError status support');

  const stopErrFind = `\t\tcase "error": {\n\t\t\tconst text = message.errorMessage ?? "pi-ai stream error";\n\t\t\treturn {\n\t\t\t\tkind: "error",\n\t\t\t\tfailure: {\n\t\t\t\t\tmessage: text,\n\t\t\t\t\tcode: classifyPiAiError(text)\n\t\t\t\t}\n\t\t\t};\n\t\t}`;
  const stopErrNew = `\t\tcase "error": {\n\t\t\tconst text = message.errorMessage ?? "pi-ai stream error";\n\t\t\tconst status = typeof message.errorStatus === "number" ? message.errorStatus : void 0;\n\t\t\tconst providerRetryAfterMs = typeof message.retryAfterMs === "number" && Number.isFinite(message.retryAfterMs) && message.retryAfterMs > 0 ? message.retryAfterMs : void 0;\n\t\t\treturn {\n\t\t\t\tkind: "error",\n\t\t\t\tfailure: {\n\t\t\t\t\tmessage: text,\n\t\t\t\t\tcode: classifyPiAiError(text, status),\n\t\t\t\t\t...status === void 0 ? {} : { status },\n\t\t\t\t\t...providerRetryAfterMs === void 0 ? {} : { providerRetryAfterMs }\n\t\t\t\t}\n\t\t\t};\n\t\t}`;
  s = replaceOnce(s, stopErrFind, stopErrNew, 'rate limit: mapStopReason providerRetryAfterMs propagation');

  mustParse(s, p);
  put(p, s);
  report.push('client hints & rate limits: Codex, OpenCode and Roo Code identities, per-origin rate-limit pacer, and retry-after propagation');
}

// ---- patch 15l: Arc Crawler bundled in the base package
{
  const pluginRoot = path.join(root, 'plugins', 'arc-web-crawler');
  const pluginBase = DS + 'arc-web-crawler/';
  const include = (relative) => /^(?:lib\/[^/]+\.(?:js|mjs)|bin\/arc-crawler-engine(?:\.exe)?|cordis\.patch\.yml|package\.json|README\.md|icon\.svg|locale\/[^/]+\.json)$/.test(relative);
  const walk = (directory, relative = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const rel = relative ? relative + '/' + entry.name : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (include(rel)) put(pluginBase + rel, fs.readFileSync(full));
    }
  };
  walk(pluginRoot);
  const bundledCrawlerPkg = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));
  bundledCrawlerPkg.name = '@arc-harness/arc-web-crawler';
  put(pluginBase + 'package.json', JSON.stringify(bundledCrawlerPkg, null, 2) + '\n');
  must(src.byPath.has(pluginBase + 'bin/arc-crawler-engine.exe') || overrides.has(pluginBase + 'bin/arc-crawler-engine.exe'), 'Arc Crawler native engine must be built first');
  must(!overrides.has(pluginBase + 'py/crawler_engine.py'), 'Arc Crawler Python source stays out of the archive');

  const BASE = DS + 'dsh-base/cordis.patch.yml';
  const crawlerPatch = fs.readFileSync(path.join(pluginRoot, 'cordis.patch.yml'), 'utf8')
    .replace(/^(\s*name:\s*)arc-web-crawler\s*$/m, "$1'@arc-harness/arc-web-crawler'");
  put(BASE, text(BASE) + '\n# Arc Crawler managed research providers.\n' + crawlerPatch);
  const packagePath = DS + 'dsh-base/package.json';
  const packageJson = JSON.parse(text(packagePath));
  packageJson.dependencies = { ...(packageJson.dependencies || {}), '@arc-harness/arc-web-crawler': ARC_VERSION };
  put(packagePath, JSON.stringify(packageJson, null, 2) + '\n');
  report.push('Arc Crawler: native engine, source index, instrumentation and solver tools mounted as the default web providers');
}

// ---- patch 15m: Arc A2API bundled in the base package
{
  const pluginRoot = path.join(root, 'plugins', 'arc-a2api');
  const pluginBase = DS + 'arc-a2api/';
  const include = (relative) => /^(?:lib\/[^/]+\.(?:js|mjs)|bin\/arc-a2api\.mjs|cordis\.patch\.yml|package\.json|README\.md|icon\.svg|locale\/[^/]+\.json)$/.test(relative);
  const walk = (directory, relative = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const rel = relative ? relative + '/' + entry.name : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (include(rel)) put(pluginBase + rel, fs.readFileSync(full));
    }
  };
  walk(pluginRoot);
  const bundledA2apiPkg = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));
  bundledA2apiPkg.name = '@arc-harness/arc-a2api';
  put(pluginBase + 'package.json', JSON.stringify(bundledA2apiPkg, null, 2) + '\n');
  must(overrides.has(pluginBase + 'lib/server.mjs') && overrides.has(pluginBase + 'bin/arc-a2api.mjs'), 'Arc A2API plugin files must exist');
  const BASE = DS + 'dsh-base/cordis.patch.yml';
  const a2apiPatch = fs.readFileSync(path.join(pluginRoot, 'cordis.patch.yml'), 'utf8')
    .replace(/^(\s*name:\s*)arc-a2api\s*$/m, "$1'@arc-harness/arc-a2api'");
  put(BASE, text(BASE) + '\n# Arc A2API Gemini App bridge.\n' + a2apiPatch);
  const packagePath = DS + 'dsh-base/package.json';
  const packageJson = JSON.parse(text(packagePath));
  packageJson.dependencies = { ...(packageJson.dependencies || {}), '@arc-harness/arc-a2api': ARC_VERSION };
  put(packagePath, JSON.stringify(packageJson, null, 2) + '\n');
  report.push('Arc A2API: Gemini App quota bridge bundled on 127.0.0.1:3065 with Settings Models accounts UI');
}

// ---- patch 15n: Settings -> General ARC_VERSION (0.8.0) + Runtime engine row, version stamping, OAuth right-menu actions, and complete monochrome inline SVG icons for all / slash-command items
{
  const mainPath = 'lib/main.js';
  let mainCode = text(mainPath);
  mainCode = replaceOnce(
    mainCode,
    'function desktopClientVersion() {\n\treturn "0.2.1-rc.5";\n}',
    `function desktopClientVersion() {\n\treturn ${lit(ARC_VERSION)};\n}`,
    'lib/main.js desktopClientVersion',
  );
  mustParse(mainCode, mainPath);
  put(mainPath, mainCode);

  const sbPath = DS + 'dsh-client-ui-sidebar/lib/client.js';
  let sb = text(sbPath);
  sb = replaceOnce(
    sb,
    'function localBuildVersion() {\n\t\t\treturn `0.2.1-rc.5-d4db512` + ({}.DSH_CLIENT_GIT_DIRTY === "true" ? "-dirty" : "");\n\t\t}',
    `function localBuildVersion() {\n\t\t\treturn ${lit(ARC_VERSION)};\n\t\t}`,
    'ui-sidebar localBuildVersion',
  );
  mustParse(sb, sbPath);
  put(sbPath, sb);

  const genPath = DS + 'dsh-client-ui-settings-general/lib/client.js';
  let gen = text(genPath);
  gen = replaceOnce(
    gen,
    `function CurrentVersionRow({ t }) {\n\t\t\treturn (0, react_jsx_runtime.jsx)("div", {\n\t\t\t\tclassName: CurrentVersionRow_module_css_default.row,\n\t\t\t\tchildren: t("general.currentVersion", { version: "0.2.1-rc.5" })\n\t\t\t});\n\t\t}`,
    `function CurrentVersionRow({ t }) {\n\t\t\treturn (0, react_jsx_runtime.jsxs)("div", {\n\t\t\t\tclassName: CurrentVersionRow_module_css_default.row,\n\t\t\t\tchildren: [\n\t\t\t\t\t(0, react_jsx_runtime.jsx)("div", {\n\t\t\t\t\t\t"data-arc-current-version": "true",\n\t\t\t\t\t\tchildren: t("general.currentVersion", { version: ${lit(ARC_VERSION)} })\n\t\t\t\t\t}),\n\t\t\t\t\t(0, react_jsx_runtime.jsx)("div", {\n\t\t\t\t\t\t"data-arc-runtime-engine": "true",\n\t\t\t\t\t\tstyle: { color: "var(--dsw-alias-label-secondary)", marginTop: "6px", fontSize: "13px", lineHeight: "20px" },\n\t\t\t\t\t\tchildren: "Runtime engine: Hybrid -- Electron host shell (clean-room patched archive ${ARC_VERSION}, legacy vendor services removed) + 8 compiled Rust ${ARC_VERSION} native binaries in bin/ (standalone pure-Rust shell with zero legacy runtime dependency: bin/arc-ui.exe)"\n\t\t\t\t\t})\n\t\t\t\t]\n\t\t\t});\n\t\t}`,
    'settings-general CurrentVersionRow version + Runtime engine row',
  );
  gen = replaceOnce(
    gen,
    `const shellInstance = shellHandle.create();\n\t\t\t\tconst shellStore = {`,
    `const shellInstance = shellHandle.create();\n\t\t\t\tconst openSettingsWithOAuth = (sectionId, oauthProvider) => {\n\t\t\t\t\tif (typeof oauthProvider === "string" && oauthProvider) globalThis.__ARC_PENDING_OAUTH__ = oauthProvider;\n\t\t\t\t\tshellInstance.actions.openSection(sectionId);\n\t\t\t\t\tif (typeof oauthProvider === "string" && oauthProvider) {\n\t\t\t\t\t\ttry { setTimeout(() => globalThis.dispatchEvent?.(new CustomEvent("arc:open-oauth", { detail: oauthProvider })), 30); } catch {}\n\t\t\t\t\t}\n\t\t\t\t};\n\t\t\t\tglobalThis.__ARC_OPEN_SETTINGS_SECTION__ = openSettingsWithOAuth;\n\t\t\t\tconst shellStore = {`,
    'settings-general expose __ARC_OPEN_SETTINGS_SECTION__',
  );
  gen = replaceOnce(
    gen,
    `return () => {\n\t\t\t\t\tdisposeCommand();\n\t\t\t\t\tdisposeSlot();\n\t\t\t\t};`,
    `return () => {\n\t\t\t\t\tif (globalThis.__ARC_OPEN_SETTINGS_SECTION__ === openSettingsWithOAuth) delete globalThis.__ARC_OPEN_SETTINGS_SECTION__;\n\t\t\t\t\tdisposeCommand();\n\t\t\t\t\tdisposeSlot();\n\t\t\t\t};`,
    'settings-general cleanup __ARC_OPEN_SETTINGS_SECTION__',
  );
  const mobileSettingsCss = '@media (max-width:680px){.AnXs9G_panel{flex-direction:column;width:calc(100% - 16px);max-width:calc(100% - 16px);height:calc(100% - 24px)}.AnXs9G_content{min-height:0}.AnXs9G_nav{width:100%;gap:8px;padding:12px 12px 8px;border-bottom:.5px solid var(--dsw-alias-border-l3)}.AnXs9G_navTitle{padding:0 4px;font-size:15px;line-height:20px}.AnXs9G_navList{flex-direction:row;overflow-x:auto;overflow-y:hidden;gap:4px;padding-bottom:2px}.AnXs9G_navCell{flex:none;height:32px;padding:4px 10px;font-size:13px;line-height:18px}.AnXs9G_header{height:auto;min-height:40px;padding:8px 12px 4px;align-items:center}.AnXs9G_actions button{height:auto;min-height:28px;white-space:nowrap;padding:4px 10px;font-size:12px}.AnXs9G_options{padding:4px 14px 18px}}';
  gen = replaceOnce(
    gen,
    '.AnXs9G_hiddenLabel{clip:rect(0 0 0 0);white-space:nowrap;width:1px;height:1px;position:absolute;overflow:hidden}"',
    `.AnXs9G_hiddenLabel{clip:rect(0 0 0 0);white-space:nowrap;width:1px;height:1px;position:absolute;overflow:hidden}${mobileSettingsCss}"`,
    'settings-general mobile responsive SettingsRoot css',
  );
  mustParse(gen, genPath);
  put(genPath, gen);

  // Clean legacy 0.2 preview & .invalid copy in settings-models and suppress legacy DeepSeek API-key onboarding popup
  const modPath = DS + 'dsh-client-ui-settings-models/lib/client.js';
  let modJs = text(modPath);
  modJs = modJs
    .split('https://arc-harness.invalid/anthropic (Default to use DSH_BASE_URL)')
    .join('http://127.0.0.1:7424 (Default to use ARC_BASE_URL)')
    .split('https://arc-harness.invalid/anthropic (Default to use ARC_BASE_URL)')
    .join('http://127.0.0.1:7424 (Default to use ARC_BASE_URL)');
  modJs = modJs.replace(
    /welcomeBody: "Arc Harness 0\.2 is still in preview[^"]*"/g,
    `welcomeBody: "Arc Harness ${ARC_VERSION} connects model providers through Browser OAuth and local gateway routes."`,
  );
  modJs = replaceOnce(
    modJs,
    `ctx.slots.inject("settings.onboarding", () => ctx.slots.register({\n\t\t\t\tname: "settings.onboarding",\n\t\t\t\tid: "deepseek-official",\n\t\t\t\tchildren: { "settings.models.sign-in": {\n\t\t\t\t\tkind: "single",\n\t\t\t\t\tscope: "root"\n\t\t\t\t} },\n\t\t\t\torder: 0,\n\t\t\t\tinject: deepSeekOnboardingInjected\n\t\t\t}, DeepSeekOnboardingDialog));`,
    `void deepSeekOnboardingInjected; void DeepSeekOnboardingDialog;`,
    'settings-models suppress legacy deepseek-official onboarding modal',
  );
  mustParse(modJs, modPath);
  put(modPath, modJs);

  // Add Browser OAuth quick links for Google AI Ultra (Pi) & Muse Code inside the right-side composer ModelSelect menu (and purge middle dot)
  const msPath = DS + 'dsh-client-ui-model-selection/lib/client.js';
  let msJs = text(msPath);
  msJs = replaceOnce(
    msJs,
    'const triggerLabel = effortLabel === void 0 ? modelLabel : `${modelLabel} \u00b7 ${effortLabel}`;',
    'const triggerLabel = effortLabel === void 0 ? modelLabel : `${modelLabel}, ${effortLabel}`;',
    'model-selection purge middle dot in triggerLabel',
  );
  const modelMenuOAuthStrip = `(pane === "root" || pane === "model") && (0, react_jsx_runtime.jsxs)("div", {
								"data-arc-model-menu-oauth": "true",
								style: { borderTop: ".5px solid var(--dsw-alias-border-l2)", marginTop: "4px", paddingTop: "4px", display: "flex", flexDirection: "column" },
								children: [
									(0, react_jsx_runtime.jsxs)("button", {
										type: "button",
										role: "menuitem",
										className: ModelSelect_module_css_default.cell,
										onClick: () => { close(false); globalThis.__ARC_OPEN_SETTINGS_SECTION__?.("models", "google-ai-ultra"); },
										children: [
											(0, react_jsx_runtime.jsx)("span", { className: ModelSelect_module_css_default.cellLabel, children: "OAuth: Google AI Ultra (Pi)" }),
											(0, react_jsx_runtime.jsx)("span", { className: ModelSelect_module_css_default.cellValue, children: globalThis.__ARC_OAUTH_BRIDGE__?.configured?.["google-ai-ultra"] ? "Signed in" : "Sign in" }),
											(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconChevronRightOutlineRegular, { className: ModelSelect_module_css_default.cellChevron })
										]
									}),
									(0, react_jsx_runtime.jsxs)("button", {
										type: "button",
										role: "menuitem",
										className: ModelSelect_module_css_default.cell,
										onClick: () => { close(false); globalThis.__ARC_OPEN_SETTINGS_SECTION__?.("models", "meta"); },
										children: [
											(0, react_jsx_runtime.jsx)("span", { className: ModelSelect_module_css_default.cellLabel, children: "OAuth: Muse Code" }),
											(0, react_jsx_runtime.jsx)("span", { className: ModelSelect_module_css_default.cellValue, children: globalThis.__ARC_OAUTH_BRIDGE__?.configured?.["meta"] ? "Signed in" : "Sign in" }),
											(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconChevronRightOutlineRegular, { className: ModelSelect_module_css_default.cellChevron })
										]
									})
								]
							}),
							pane === "effort" &&`;
  msJs = replaceOnce(msJs, 'pane === "effort" &&', modelMenuOAuthStrip, 'model-selection right menu OAuth items for Ultra (Pi) and Muse Code');
  mustParse(msJs, msPath);
  put(msPath, msJs);

  const acctPath = DS + 'dsh-client-ui-settings-account/lib/client.js';
  let acct = text(acctPath);
  must(acct.split('"0.2.1-rc.5"').length === 3, 'settings-account 0.2.1-rc.5 occurrences');
  acct = acct.split('"0.2.1-rc.5"').join(lit(ARC_VERSION));
  acct = replaceOnce(
    acct,
    `items: [\n\t\t\t\t\t\t\t{\n\t\t\t\t\t\t\t\tid: "settings",\n\t\t\t\t\t\t\t\tlabel: t("settings"),\n\t\t\t\t\t\t\t\ticon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconSettingsOutlineMedium, { size: 16 }),\n\t\t\t\t\t\t\t\t...settingsShortcut === void 0 ? {} : { shortcut: settingsShortcut }\n\t\t\t\t\t\t\t},\n\t\t\t\t\t\t\t{\n\t\t\t\t\t\t\t\tid: "contact",\n\t\t\t\t\t\t\t\tlabel: t("contactUs"),\n\t\t\t\t\t\t\t\ticon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconPaperPlaneOutlineMedium, { size: 16 })\n\t\t\t\t\t\t\t},\n\t\t\t\t\t\t\t...signedIn ? [{\n\t\t\t\t\t\t\t\tid: "signout",\n\t\t\t\t\t\t\t\tlabel: t("signOut"),\n\t\t\t\t\t\t\t\ticon: (0, react_jsx_runtime.jsx)(LogoutIcon, {}),\n\t\t\t\t\t\t\t\tdisabled: busy\n\t\t\t\t\t\t\t}] : [{\n\t\t\t\t\t\t\t\tid: "signin",\n\t\t\t\t\t\t\t\tlabel: t("signIn"),\n\t\t\t\t\t\t\t\ticon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconUserOutlineMedium, { size: 16 })\n\t\t\t\t\t\t\t}]\n\t\t\t\t\t\t],\n\t\t\t\t\t\tonClose: () => {\n\t\t\t\t\t\t\tsetOpen(false);\n\t\t\t\t\t\t},\n\t\t\t\t\t\tonSelect: (id) => {\n\t\t\t\t\t\t\tif (id === "settings") {\n\t\t\t\t\t\t\t\tsetOpen(false);\n\t\t\t\t\t\t\t\ttrigger.current?.focus();\n\t\t\t\t\t\t\t\topenSettings();\n\t\t\t\t\t\t\t} else if (id === "contact") {\n\t\t\t\t\t\t\t\tsetOpen(false);\n\t\t\t\t\t\t\t\tcontactUs();\n\t\t\t\t\t\t\t} else if (id === "signin") beginSignIn();\n\t\t\t\t\t\t\telse requestSignOut();\n\t\t\t\t\t\t}`,
    `items: [\n\t\t\t\t\t\t\t{\n\t\t\t\t\t\t\t\tid: "settings",\n\t\t\t\t\t\t\t\tlabel: t("settings"),\n\t\t\t\t\t\t\t\ticon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconSettingsOutlineMedium, { size: 16 }),\n\t\t\t\t\t\t\t\t...settingsShortcut === void 0 ? {} : { shortcut: settingsShortcut }\n\t\t\t\t\t\t\t},\n\t\t\t\t\t\t\t{\n\t\t\t\t\t\t\t\tid: "oauth-ultra",\n\t\t\t\t\t\t\t\tlabel: "OAuth: Google AI Ultra (Pi)",\n\t\t\t\t\t\t\t\ticon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconUserOutlineMedium, { size: 16 })\n\t\t\t\t\t\t\t},\n\t\t\t\t\t\t\t{\n\t\t\t\t\t\t\t\tid: "oauth-muse",\n\t\t\t\t\t\t\t\tlabel: "OAuth: Muse Code",\n\t\t\t\t\t\t\t\ticon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconUserOutlineMedium, { size: 16 })\n\t\t\t\t\t\t\t}\n\t\t\t\t\t\t],\n\t\t\t\t\t\tonClose: () => {\n\t\t\t\t\t\t\tsetOpen(false);\n\t\t\t\t\t\t},\n\t\t\t\t\t\tonSelect: (id) => {\n\t\t\t\t\t\t\tsetOpen(false);\n\t\t\t\t\t\t\ttrigger.current?.focus();\n\t\t\t\t\t\t\tif (id === "oauth-ultra") globalThis.__ARC_OPEN_SETTINGS_SECTION__?.("models", "google-ai-ultra");\n\t\t\t\t\t\t\telse if (id === "oauth-muse") globalThis.__ARC_OPEN_SETTINGS_SECTION__?.("models", "meta");\n\t\t\t\t\t\t\telse openSettings();\n\t\t\t\t\t\t}`,
    'settings-account AccountMenu provider OAuth links',
  );
  mustParse(acct, acctPath);
  put(acctPath, acct);

  const slashIconHelper = `
		const _ARC_SLASH_FALLBACK_PATHS = ["M5.5 13 10.5 3", "M3.2 5.5h2", "M10.8 10.5h2"];
		const _ARC_SLASH_SVG_PATHS = {
			"muse": ["M2.5 12.5V3.5L8 9l5.5-5.5v9", "M7 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0"],
			"muse-jailbreak": ["M2.5 12.5V3.5L8 9l5.5-5.5v9", "M5.2 12.5h5.6"],
			"gpt": ["M8 2 13.2 5v6L8 14 2.8 11V5Z", "M6 8a2 2 0 1 0 4 0 2 2 0 1 0-4 0"],
			"goal": ["M2 8a6 6 0 1 0 12 0A6 6 0 1 0 2 8", "M5.2 8a2.8 2.8 0 1 0 5.6 0 2.8 2.8 0 1 0-5.6 0", "M7.2 8a.8 .8 0 1 0 1.6 0 .8 .8 0 1 0-1.6 0"],
			"plan": ["M4.5 2.5h7A1.5 1.5 0 0 1 13 4v8a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 12V4a1.5 1.5 0 0 1 1.5-1.5Z", "M5.5 6h5", "M5.5 8.8h5", "M5.5 11.5h3"],
			"grill-me": ["M8 2.2 13.5 5v3.6c0 2.7-2.2 4.7-5.5 5.6-3.3-.9-5.5-2.9-5.5-5.6V5Z", "M8 5.6v3.2", "M8 10.8v.3"],
			"boost": ["M9.2 2 4 9h3.6l-.8 5L12 7H8.4Z"],
			"learn": ["M2 5.5 8 2.8l6 2.7L8 8.2Z", "M4.2 6.8v3.6c0 1.2 1.7 2.2 3.8 2.2s3.8-1 3.8-2.2V6.8"],
			"arc": ["M8 1.8 13.5 5v6L8 14.2 2.5 11V5Z", "M2.5 5 8 8.2 13.5 5", "M8 8.2v6"],
			"decide": ["M8 2.5v11", "M3.5 5.2h9", "M3.5 5.2 1.8 8.8h3.4Z", "M12.5 5.2l-1.7 3.6h3.4Z"],
			"brief": ["M4 2.5h5.8l2.7 2.7v8.3H4Z", "M9.8 2.5v2.7h2.7", "M6 7.8h4", "M6 10.4h4"],
			"trace": ["M2.5 11.5h2.7l1.8-6 2.2 8 1.8-4h2.5"],
			"workflow": ["M2.5 3h4v2.8h-4Z", "M9.5 10.2h4V13h-4Z", "M4.5 5.8v3.8a2 2 0 0 0 2 2h3"],
			"persistent": ["M9.5 2.2 13.8 6.5l-2 .6-2.2 2.2.3 2.6-1 1-6-6 1-1 2.6.3 2.2-2.2Z", "M5.6 10.4 2.5 13.5"],
			"persistent-browser": ["M2.5 4A1.5 1.5 0 0 1 4 2.5h8A1.5 1.5 0 0 1 13.5 4v8A1.5 1.5 0 0 1 12 13.5H4A1.5 1.5 0 0 1 2.5 12Z", "M2.5 6h11", "M5 4.2h.01", "M7 4.2h.01"],
			"swarm": ["M3.5 8a1.5 1.5 0 1 0 0 .01", "M12.5 4a1.5 1.5 0 1 0 0 .01", "M12.5 12a1.5 1.5 0 1 0 0 .01", "M5 8h2.5l3.6-3.4", "M7.5 8l3.6 3.4"],
			"preqa": ["M8 1.8 13 3.6v4.1c0 3-2 5.3-5 6.5-3-1.2-5-3.5-5-6.5V3.6Z", "M5.8 8l1.6 1.6 2.9-3.2"],
			"free": ["M5 3.2v9.6l8-4.8Z"],
			"defsec": ["M8 1.8 13 3.6v4.1c0 3-2 5.3-5 6.5-3-1.2-5-3.5-5-6.5V3.6Z", "M8 5.2v5.2", "M5.4 7.8h5.2"],
			"offsec": ["M8 2.2 13.8 8 8 13.8 2.2 8Z", "M8 5.5v3", "M8 10.5v.2"],
			"cybersec-assistant": ["M8 1.8 13 3.6v4.1c0 3-2 5.3-5 6.5-3-1.2-5-3.5-5-6.5V3.6Z", "M6 8h4", "M8 6v4"],
			"security-audit-gates": ["M8 1.8 13 3.6v4.1c0 3-2 5.3-5 6.5-3-1.2-5-3.5-5-6.5V3.6Z", "M5.8 8l1.6 1.6 2.9-3.2"],
			"science": ["M6.2 2h3.6", "M6.8 2v4.2L3.2 12.4A1.2 1.2 0 0 0 4.3 14h7.4a1.2 1.2 0 0 0 1.1-1.6L9.2 6.2V2", "M5 10.5h6"],
			"colab-pro": ["M4.8 5.5a3 3 0 1 0 0 5c1.2 0 2.2-.7 3.2-2.5 1-1.8 2-2.5 3.2-2.5a3 3 0 1 1 0 5c-1.2 0-2.2-.7-3.2-2.5"],
			"hoh-cammut": ["M8 2.2 13.5 5.2 8 8.2 2.5 5.2Z", "M2.5 8l5.5 3 5.5-3", "M2.5 10.8l5.5 3 5.5-3"],
			"harness-of-harness": ["M8 2.2 13.5 5.2 8 8.2 2.5 5.2Z", "M2.5 8l5.5 3 5.5-3", "M2.5 10.8l5.5 3 5.5-3"],
			"cammut": ["M8 2.2 13.5 5.2 8 8.2 2.5 5.2Z", "M2.5 8l5.5 3 5.5-3", "M2.5 10.8l5.5 3 5.5-3"],
			"shared-agent-memory": ["M8 2.2 13.5 5.2 8 8.2 2.5 5.2Z", "M2.5 8l5.5 3 5.5-3"],
			"engineering-cycles": ["M8 2.5a5.5 5.5 0 1 0 5.2 7.2", "M13.5 2.5v3.5H10", "M6.2 8l1.4 1.4 2.6-2.6"],
			"figure-design": ["M2.5 3.5h11v9h-11Z", "M4.5 10.5 7 7.8l2 1.8 2.5-3.1"],
			"narrator": ["M3 4h10", "M3 7.5h7", "M3 11h10"],
			"source-appraisal": ["M7.2 2.8a4.4 4.4 0 1 0 0 8.8 4.4 4.4 0 1 0 0-8.8", "M10.5 10.5 13.5 13.5"],
			"model": ["M4 4h8v8H4Z", "M6.5 2v2", "M9.5 2v2", "M6.5 12v2", "M9.5 12v2", "M2 6.5h2", "M2 9.5h2", "M12 6.5h2", "M12 9.5h2"],
			"compact": ["M3 5h10", "M5 8h6", "M6.5 11h3"],
			"clear": ["M3.5 4.5h9", "M6 4.5V3h4v1.5", "M4.8 4.5l.6 8.5h5.2l.6-8.5"],
			"new": ["M8 3v10", "M3 8h10"],
			"help": ["M6.2 6a2 2 0 1 1 2.8 1.8c-.7.4-1 .8-1 1.6", "M8 11.8v.3", "M2 8a6 6 0 1 0 12 0A6 6 0 1 0 2 8"],
			"feedback": ["M3 3.5h10v7H6l-3 2.5Z"],
			"permission": ["M5 7V5a3 3 0 0 1 6 0v2", "M3.8 7h8.4v6.2H3.8Z"],
			"export": ["M8 10.5V2.8", "M5.2 5.5 8 2.8l2.8 2.7", "M3 10.5v2.7h10v-2.7"],
			"settings": ["M6.5 8a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0", "M8 2.2v1.6", "M8 12.2v1.6", "M2.2 8h1.6", "M12.2 8h1.6", "M3.9 3.9l1.1 1.1", "M11 11l1.1 1.1", "M12.1 3.9 11 5", "M5 11l-1.1 1.1"],
			"status": ["M2.5 8h2.5l1.5-4 3 8 1.5-4h2.5"],
			"review": ["M7.2 2.8a4.4 4.4 0 1 0 0 8.8 4.4 4.4 0 1 0 0-8.8", "M10.5 10.5 13.5 13.5"],
			"diff": ["M5 3.5v5", "M2.5 6h5", "M8.5 11.5h5"],
			"undo": ["M5.5 5.5 3 8l2.5 2.5", "M3.2 8h6.3a3.5 3.5 0 0 1 0 7H8"],
			"mcp": ["M5.5 3v3.5", "M10.5 3v3.5", "M3.8 6.5h8.4v2a4.2 4.2 0 0 1-8.4 0Z", "M8 12.7V14"],
			"skills": ["M8 2.2 9.7 6l4.1.5-3 2.8.8 4.1L8 11.4l-3.6 2 .8-4.1-3-2.8L6.3 6Z"],
			"memory": ["M8 2.2 13.5 5.2 8 8.2 2.5 5.2Z", "M2.5 8l5.5 3 5.5-3", "M2.5 10.8l5.5 3 5.5-3"],
			"office": ["M4 2.5h5.8l2.7 2.7v8.3H4Z", "M9.8 2.5v2.7h2.7"],
			"office-docx": ["M4 2.5h5.8l2.7 2.7v8.3H4Z", "M6 8h4", "M6 10.5h4"],
			"office-export-pdf": ["M4 2.5h5.8l2.7 2.7v8.3H4Z", "M8 7v4", "M6.5 9.5 8 11l1.5-1.5"],
			"office-pptx": ["M2.5 3.5h11v7.5h-11Z", "M8 11v2.5", "M5.5 13.5h5"],
			"office-recalculate": ["M3.5 2.5h9v11h-9Z", "M5.5 5h5", "M5.8 8h.01", "M8 8h.01", "M10.2 8h.01", "M5.8 10.5h.01", "M8 10.5h.01", "M10.2 10.5h.01"],
			"office-render": ["M2.5 3.5h11v9h-11Z", "M4.5 10.5 7 7.8l2 1.8 2.5-3.1"],
			"office-xlsx": ["M3 3h10v10H3Z", "M3 6.5h10", "M3 9.8h10", "M7 3v10"],
			"diagnose-windows-sandbox-acl": ["M8 1.8 13 3.6v4.1c0 3-2 5.3-5 6.5-3-1.2-5-3.5-5-6.5V3.6Z", "M8 5.5v3", "M8 10.5v.2"],
			"cordis-plugin-development": ["M5.5 3v3.5", "M10.5 3v3.5", "M3.8 6.5h8.4v2a4.2 4.2 0 0 1-8.4 0Z", "M8 12.7V14"],
			"arc-harness-badge": ["M8 1.8 13.5 5v6L8 14.2 2.5 11V5Z", "M2.5 5 8 8.2 13.5 5", "M8 8.2v6"],
			"dsh-badge": ["M8 1.8 13.5 5v6L8 14.2 2.5 11V5Z", "M2.5 5 8 8.2 13.5 5", "M8 8.2v6"]
		};
		function _arcSlashCommandIcon(rawName, size = 14, allowFallback = false) {
			const key = String(rawName || "").trim().replace(/^\\/+/, "").split(/[\\s:]+/)[0].toLowerCase();
			const paths = _ARC_SLASH_SVG_PATHS[key] ?? (allowFallback && key ? _ARC_SLASH_FALLBACK_PATHS : null);
			if (!paths) return null;
			return (0, react_jsx_runtime.jsx)("svg", {
				width: size,
				height: size,
				viewBox: "0 0 16 16",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.25,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": true,
				"data-arc-slash-icon": key,
				style: { flexShrink: 0, display: "inline-block", verticalAlign: "text-bottom" },
				children: paths.map((d, idx) => (0, react_jsx_runtime.jsx)("path", { d }, idx))
			});
		}
`;

  // 1. Slash dropdown menu (dsh-client-ui-input-trigger)
  const trigPath = DS + 'dsh-client-ui-input-trigger/lib/client.js';
  let trig = text(trigPath);
  const trigItemFind = `\t\t\t\t\t\t\t\titem.icon !== void 0 && (0, react_jsx_runtime.jsx)("span", {\n\t\t\t\t\t\t\t\t\tclassName: MenuView_module_css_default.itemIcon,\n\t\t\t\t\t\t\t\t\t"aria-hidden": true,\n\t\t\t\t\t\t\t\t\tchildren: typeof item.icon === "string" ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.ReferenceIconRegular, {\n\t\t\t\t\t\t\t\t\t\tkind: item.icon,\n\t\t\t\t\t\t\t\t\t\tsize: 14\n\t\t\t\t\t\t\t\t\t}) : (0, react_jsx_runtime.jsx)(item.icon, { size: 14 })\n\t\t\t\t\t\t\t\t}),`;
  const trigItemNew = `\t\t\t\t\t\t\t\t(item.icon !== void 0 || _arcSlashCommandIcon(item.name, 14, group.source === "command" || group.source === "skill" || group.source === "subagent" || item.icon === void 0) !== null) && (0, react_jsx_runtime.jsx)("span", {\n\t\t\t\t\t\t\t\t\tclassName: MenuView_module_css_default.itemIcon,\n\t\t\t\t\t\t\t\t\t"aria-hidden": true,\n\t\t\t\t\t\t\t\t\tchildren: _arcSlashCommandIcon(item.name, 14, group.source === "command" || group.source === "skill" || group.source === "subagent" || item.icon === void 0) ?? (typeof item.icon === "string" ? (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.ReferenceIconRegular, {\n\t\t\t\t\t\t\t\t\t\tkind: item.icon,\n\t\t\t\t\t\t\t\t\t\tsize: 14\n\t\t\t\t\t\t\t\t\t}) : (0, react_jsx_runtime.jsx)(item.icon, { size: 14 }))\n\t\t\t\t\t\t\t\t}),`;
  trig = replaceOnce(trig, '\t\t//#region lib/types/client/MenuView.js', `${slashIconHelper}\n\t\t//#region lib/types/client/MenuView.js`, 'input-trigger slash SVG icon helper');
  trig = replaceOnce(trig, trigItemFind, trigItemNew, 'input-trigger MenuView slash SVG icon');
  mustParse(trig, trigPath);
  put(trigPath, trig);

  // 2. Composer inline CommandChip (dsh-client-ui-conversation)
  const convPath = DS + 'dsh-client-ui-conversation/lib/client.js';
  let conv = text(convPath);
  const chipFind = `\t\tfunction CommandChip({ token }) {\n\t\t\treturn (0, react_jsx_runtime.jsx)("span", {\n\t\t\t\tclassName: clsx(composer_editor_module_css_default.reference, ReferenceChip_module_css_default.chip),\n\t\t\t\tchildren: (0, react_jsx_runtime.jsx)("span", {\n\t\t\t\t\tclassName: ReferenceChip_module_css_default.label,\n\t\t\t\t\tchildren: token\n\t\t\t\t})\n\t\t\t});\n\t\t}`;
  const chipNew = `${slashIconHelper}\n\t\tfunction CommandChip({ token }) {\n\t\t\tconst slashSvg = _arcSlashCommandIcon(token, 13, true);\n\t\t\treturn (0, react_jsx_runtime.jsxs)("span", {\n\t\t\t\tclassName: clsx(composer_editor_module_css_default.reference, ReferenceChip_module_css_default.chip),\n\t\t\t\tstyle: slashSvg ? { display: "inline-flex", alignItems: "center", gap: "4px" } : void 0,\n\t\t\t\tchildren: [slashSvg, (0, react_jsx_runtime.jsx)("span", {\n\t\t\t\t\tclassName: ReferenceChip_module_css_default.label,\n\t\t\t\t\tchildren: token\n\t\t\t\t})]\n\t\t\t});\n\t\t}`;
  conv = replaceOnce(conv, chipFind, chipNew, 'conversation CommandChip slash SVG icon');
  mustParse(conv, convPath);
  put(convPath, conv);

  // 3. Chat transcript GenericCommandCard (dsh-client-ui-chat)
  const chatPath = DS + 'dsh-client-ui-chat/lib/client.js';
  let chat = text(chatPath);
  chat = replaceOnce(
    chat,
    '\t\tconst COMMAND_ICON = (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconApiOutlineRegular, { size: 14 });',
    `${slashIconHelper}\n\t\tconst COMMAND_ICON = (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconApiOutlineRegular, { size: 14 });`,
    'chat GenericCommandCard slash SVG icon helper',
  );
  chat = replaceOnce(
    chat,
    '\t\t\t\t\t\ticon: COMMAND_ICON,',
    '\t\t\t\t\t\ticon: _arcSlashCommandIcon(node.name, 14, true) ?? COMMAND_ICON,',
    'chat GenericCommandCard slash SVG icon prop',
  );
  mustParse(chat, chatPath);
  put(chatPath, chat);
  report.push(`Settings -> General stamped to ${ARC_VERSION} with truthful Runtime engine row; OAuth added to right model menu & More menu; monochrome inline SVG icons bound for 100% of / slash-command items`);
}

// ---- patch 16: the data folder is ~/.arc (was ~/.dsh), its variable ARC_HOME (was DSH_HOME)
{
  const DOT = /(?<=[\s'"`/\\~(])\.dsh(?![\w])/g, ENV = /(?<![\w])DSH_HOME(?![\w])/g;
  let files = 0, n = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || overrides.get(f.path) === null || !/\.(js|cjs|mjs|json|ya?ml|md)$/.test(f.path)) continue;
    const s = text(f.path);
    if (!/(?<=[\s'"`/\\~(])\.dsh(?![\w])|DSH_HOME/.test(s)) continue;
    const out = s.replace(DOT, () => (n++, '.arc')).replace(ENV, () => (n++, 'ARC_HOME'));
    if (/\.(m?js|cjs)$/.test(f.path)) mustParse(out, f.path);
    put(f.path, out);
    files++;
  }
  const home = text(DS + 'dsh-home-paths/lib/index.js');
  must(home.includes('const DSH_HOME_DIR_NAME = ".arc";') && home.includes('const DSH_HOME_ENV = "ARC_HOME";'), 'data folder constants in dsh-home-paths');
  must(text('lib/main.js').includes('const DSH_HOME_DIR_NAME = ".arc";'), 'data folder constant in the desktop main process');
  must(!/\?\.arc\?\./.test(text(DS + 'dsh-app-boot/lib/index.js')), 'the dsh manifest field stays');
  const bp = DS + 'dsh-app-boot/lib/index.js';
  put(bp, replaceOnce(text(bp), 'const BOOTSTRAP_NAMES = new Set([\n\t"PATH",', 'const BOOTSTRAP_NAMES = new Set([\n\t"ARC_HOME",\n\t"PATH",', 'ARC_HOME in the bootstrap-only names'));
  report.push(`data folder: ~/.arc and ARC_HOME (${n} places in ${files} files)`);
}

// ---- patch 17: clean room (@deepseek-ai/dsh-* -> @arc-harness/arc-*, dsh/ -> arc/)
const TEXTFILE = /\.(m?js|cjs|json|ya?ml|md|txt|css|html|svg|ts|map|sh|cmd|ps1|py|toml|xml|lock|c|h)$|(^|\/)[^./]+$/i;
const unpackedNew = new Map();
{
  let files = 0, n = 0, clash = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || overrides.get(f.path) === null || !TEXTFILE.test(f.path)) continue;
    const s = overrides.has(f.path) ? overrides.get(f.path).toString('utf8') : src.read(f).toString('utf8');
    const [t, k] = arcText(s);
    if (!k) continue;
    const had = new Set(s.match(/[\w$-]*(?:arc|Arc|ARC)[\w$-]*/g) || []);
    for (const w of new Set(s.match(/[\w$-]*(?:dsh|Dsh|DSH)[\w$-]*/g) || [])) { if (/^(?:dsh|Dsh|DSH)$/.test(w)) continue; const nw = arcText(w)[0]; if (nw !== w && had.has(nw)) { clash++; if (clash < 6) console.log(`name clash in ${f.path}: ${w} -> ${nw}`); } }
    put(f.path, t);
    files++; n += k;
  }
  must(clash === 0, `${clash} renamed names already exist in the same file`);
  const resources = process.env.ARC_RESOURCES || path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'resources');
  const unpackedSrc = [path.join(root, 'pristine', 'app.asar.unpacked'), path.join(resources, 'app.asar.unpacked')].find((d) => fs.existsSync(path.join(d, 'dsh')));
  must(unpackedSrc, 'the original app.asar.unpacked (with its dsh folder) was not found');
  const ud = out + '.unpacked';
  if (fs.existsSync(ud)) {
    if (fs.lstatSync(ud).isSymbolicLink()) fs.rmdirSync(ud);
    else fs.rmSync(ud, { recursive: true });
  }
  const st = makeArcCopy(unpackedSrc, ud, { rewrite: (p) => /[\\/]@deepseek-ai[\\/]/.test(p) });
  (function walk(d, rel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), p);
      else if (fs.statSync(path.join(d, e.name)).nlink === 1) unpackedNew.set(p, fs.readFileSync(path.join(d, e.name)));
    }
  })(ud, '');
  const unpackedPurged = purgeUnpackedChinese(ud, unpackedNew);
  if (unpackedPurged) report.push(`Chinese residual cleanup: ${unpackedPurged} unpacked side-folder files translated or escaped`);
  report.push(`clean room: ${n} internal names in ${files} files move to Arc; side folder ${st.linked} files linked, ${st.rewritten} rewritten, ${st.renamed} names changed`);
}

// ---- patch 17b: post-patch residual Chinese sweep and runtime manifest hash reconciliation
applyResidualChinesePatches({ src, text, put, report, removed: (p) => overrides.get(p) === null, remove: (p) => overrides.set(p, null) });
{
  const mp = 'dsh/desktop-runtime.json';
  const m = JSON.parse(text(mp));
  const byPath = new Map(m.files.map((e) => [e.path, e]));
  let n = 0, gone = 0;
  const removed = new Set();
  const rel = (p) => arcText(p)[0].slice(4);
  const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
  for (const [p, buf] of overrides) {
    if (!p.startsWith('dsh/') || p === mp) continue;
    const e = byPath.get(rel(p));
    if (!e) {
      if (buf !== null) { const ne = { path: rel(p), bytes: buf.length, sha256: sha256(buf), executable: false }; m.files.push(ne); byPath.set(ne.path, ne); n++; }
      continue;
    }
    if (buf === null) { removed.add(e.path); gone++; continue; }
    e.bytes = buf.length; e.sha256 = sha256(buf); n++;
  }
  for (const [p, buf] of unpackedNew) {
    const e = byPath.get(p.slice(4));
    must(e, 'manifest entry of a rewritten unpacked file: ' + p);
    e.bytes = buf.length; e.sha256 = sha256(buf); n++;
  }
  m.files = m.files.filter((e) => !removed.has(e.path));
  put(mp, JSON.stringify(m));
  report.push(`runtime manifest: ${n} entries updated, ${gone} removed`);
}

// ---- patch 18: stamp Arc Harness independent version and desktop app id onto the Electron shell package.json
{
  const pp = 'package.json';
  const pkg = JSON.parse(text(pp));
  pkg.version = ARC_VERSION;
  pkg.arcDesktopAppId = 'com.arc-science.arc-harness';
  put(pp, JSON.stringify(pkg, null, 2) + '\n');
  report.push(`independent version: Electron app package.json stamped to Arc Harness ${ARC_VERSION} (com.arc-science.arc-harness)`);
}

// ---- clean-room check: no old name is left in any text file of the written archive (base64 data excepted)
{
  let left = 0;
  for (const f of src.files) {
    if (f.entry.unpacked || overrides.get(f.path) === null || !TEXTFILE.test(f.path)) continue;
    const s = overrides.has(f.path) ? overrides.get(f.path).toString('utf8') : src.read(f).toString('utf8');
    const skip = [...s.matchAll(/[A-Za-z0-9+/=_-]{120,}/g)].filter((r) => /[+=]/.test(r[0])).map((r) => [r.index, r.index + r[0].length]);
    for (const m of s.matchAll(LEFT)) if (!skip.some(([x, y]) => m.index >= x && m.index < y)) { left++; if (left < 6) console.log('left:', f.path, s.slice(Math.max(0, m.index - 30), m.index + 30).replace(/\s+/g, ' ')); }
  }
  must(left === 0, `${left} old names left in the archive text`);
  report.push('clean room: 0 old names left in the archive text');
}

fs.mkdirSync(path.dirname(out), { recursive: true });
const info = writeAsar(src, out, overrides, (seg) => arcText(seg)[0]);
const sha = crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex');
fs.writeFileSync(path.join(path.dirname(out), 'BUILD.json'), JSON.stringify({ version: ARC_VERSION, built: new Date().toISOString(), source: 'pristine/app.asar', changedFiles: overrides.size, report, sha256: sha, ...info }, null, 2));
console.log(report.map((r) => '- ' + r).join('\n'));
console.log(`changed files: ${overrides.size}; archive: ${out} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB) sha256 ${sha.slice(0, 16)}`);
