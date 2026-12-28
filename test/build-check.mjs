// Checks the built archive against the pristine one: every changed JS file still parses, no whale outline or old
// product name is left in the changed code, and every file that did not change is byte-identical.
// Run: node test/build-check.mjs [build/app.asar] <scratch dir>
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openAsar } from '../lib/asar.mjs';
import { arcPath } from '../lib/arcnames.mjs';
import { readArcVersion } from '../scripts/version-sync.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARC_VERSION = readArcVersion(root);
const builtRaw = openAsar(path.resolve(process.argv[2] || path.join(root, 'build', 'app.asar')));
const look = (p) => builtRaw.byPath.get(p) ?? builtRaw.byPath.get(arcPath(p));
const built = { ...builtRaw, byPath: { get: look, has: (p) => !!look(p) } };
const pristine = openAsar(path.join(root, 'pristine', 'app.asar'));
const tmp = fs.mkdtempSync(path.join(process.argv[3] || os.tmpdir(), 'arc-check-'));
let bad = 0;
const check = (ok, label) => { if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`); };

const changed = [];
let identical = 0;
for (const f of pristine.files) {
  if (f.entry.unpacked) continue;
  const g = built.byPath.get(f.path);
  if (!g) { changed.push({ path: f.path, removed: true }); continue; }
  if (f.entry.size === g.entry.size && pristine.read(f).equals(built.read(g))) identical++; else changed.push({ path: f.path, buf: built.read(g) });
}
const removedCount = changed.filter((c) => c.removed).length;
const pristinePaths = new Set(pristine.files.map((f) => arcPath(f.path)));
const addedPaths = built.files.filter((f) => !pristinePaths.has(f.path)).map((f) => f.path);
check(built.files.length === pristine.files.length - removedCount + addedPaths.length, `file count = pristine ${pristine.files.length} minus ${removedCount} removed documents plus ${addedPaths.length} added`);
check(addedPaths.every((p) => /\/locale\/en\.json$/.test(p) || /\/node_modules\/@arc-harness\/arc-web-crawler\//.test(p) || /\/node_modules\/@arc-harness\/arc-a2api\//.test(p) || /\/node_modules\/@earendil-works\/pi-ai\/dist\/(?:auth\/oauth\/google-ai-ultra|api\/google-interactions(?:-errors|\.lazy)?|providers\/(?:google-ai-ultra(?:\.models)?|google-express))\.js$/.test(p)), 'added files are plugin-name locales, Arc Crawler, Arc A2API, or Google AI Ultra pi-ai modules');
check(changed.filter((c) => c.removed).every((c) => /\.zh[^/]*\.md$|README\.i18n\.yaml$/.test(c.path)), 'only Chinese documents were removed');
check(changed.length > 0 && changed.length < 3000, `${changed.length} files changed or removed, ${identical} identical`);

let parsed = 0;
for (const c of changed) {
  if (!/\.(js|mjs|cjs)$/.test(c.path) || !c.buf) continue;
  const f = path.join(tmp, 'f' + parsed++ + '.mjs');
  fs.writeFileSync(f, c.buf);
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8', windowsHide: true });
  check(r.status === 0, `parses: ${c.path.replace(/.*@deepseek-ai\//, '')}${r.status ? ' :: ' + r.stderr.split('\n').slice(0, 3).join(' | ') : ''}`);
}
for (const c of changed) {
  if (!c.buf || /desktop-runtime\.json$/.test(c.path)) continue;
  const s = c.buf.toString('utf8');
  if (/DeepSeek[ \u00a0]Harness/.test(s)) check(false, `old product name left in ${c.path}`);
  if (/M22\.9168 1\.43018/.test(s)) check(false, `whale outline left in ${c.path}`);
}
check(true, 'no old product name or whale outline in changed files');

const rt = JSON.parse(built.read(built.byPath.get('dsh/desktop-runtime.json')).toString('utf8'));
const byPath = new Map(rt.files.map((e) => [e.path, e]));
let stale = 0;
for (const c of changed) {
  if (!c.buf || !c.path.startsWith('dsh/') || /desktop-runtime\.json$/.test(c.path)) continue;
  const e = byPath.get(arcPath(c.path).slice(4));
  if (e && e.bytes !== c.buf.length) stale++;
}
check(stale === 0, 'runtime manifest sizes match the changed files');
let hashBad = 0, listed = 0;
for (const f of built.files) {
  if (f.entry.unpacked || !/^(?:dsh|arc)\//.test(f.path) || /^(?:dsh|arc)\/desktop-runtime\.json$/.test(f.path)) continue;
  const e = byPath.get(f.path.slice(4));
  if (!e) continue;
  listed++;
  if (crypto.createHash('sha256').update(built.read(f)).digest('hex') !== e.sha256) hashBad++;
}
check(listed > 10000 && hashBad === 0, `runtime manifest hashes match the packed files (${listed} files compared, ${hashBad} differ)`);
const pj = JSON.parse(built.read(built.byPath.get('package.json')).toString('utf8'));
check(!('dshMandatoryUpdatePolicy' in pj), 'no remote update policy in the app manifest');
check(pj.version === ARC_VERSION, `app package.json stamped to ${ARC_VERSION}`);

const brand = JSON.parse(fs.readFileSync(path.join(root, 'brand', 'dist', 'brand.json'), 'utf8'));
const DS = 'dsh/node_modules/@deepseek-ai/';
const get = (a, p) => { const f = a.byPath.get(p); return f ? a.read(f).toString('utf8') : null; };
const blueColours = (css) => {
  const out = [];
  for (const m of css.matchAll(/#([0-9a-fA-F]{6})(?![0-9a-zA-Z])|rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/g)) {
    const [r, g, b] = (m[1] ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : [m[2], m[3], m[4]].map(Number)).map((v) => v / 255);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = (mx + mn) / 2;
    if (!d) continue;
    const s = d / (l > 0.5 ? 2 - mx - mn : mx + mn);
    let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
    if (s > 0.15 && h >= 190 && h <= 280) out.push(m[0]);
  }
  return out;
};

// (a) the welcome window
const wbOld = get(pristine, 'renderer/assets/welcome-brand.svg'), wbNew = get(built, 'renderer/assets/welcome-brand.svg');
const wbPaths = [...wbOld.matchAll(/\bd="([^"]{150,})"/g)].map((m) => m[1]);
check(wbNew !== null && wbNew !== wbOld, 'welcome wordmark differs from the pristine image');
check(wbNew.includes('class="ink"') && wbNew.includes(`d="${brand.leftAS}"`), 'welcome wordmark has the ink class and the AS left face');
check(wbPaths.length > 10 && wbPaths.every((d) => !wbNew.includes(d)), `welcome wordmark keeps none of the ${wbPaths.length} old whale and wordmark paths`);
const winCss = get(built, 'renderer/welcome.css'), tokCss = get(built, 'lib/welcome/welcome.css');
check(winCss.includes('--dsw-alias-brand-primary: #54453c;') && winCss.includes('--dsw-alias-brand-primary: #ede6d8;'), 'welcome window style: brand primary #54453c (light) and #ede6d8 (dark)');
check(blueColours(winCss).length === 0, 'welcome window style: no blue colour' + (blueColours(winCss).length ? ' :: ' + blueColours(winCss).join(' ') : ''));
check(/--dsw-alias-brand-primary: #54453c/.test(tokCss) && /--dsw-alias-brand-primary: #ede6d8/.test(tokCss), 'welcome token sheet: brand primary #54453c (light) and #ede6d8 (dark)');
check(!/rgb\(65, 118, 230\)/.test(tokCss) && !/deepseek/i.test(tokCss), 'welcome token sheet: no vendor blue, no vendor name in a variable');
check(!/--dsw-static-(?:blue|accent)-[\w-]+:\s*rgb\(/.test(tokCss), 'welcome token sheet: every blue and accent token is recolored');
check(blueColours(tokCss).length === 0, 'welcome token sheet: no blue colour' + (blueColours(tokCss).length ? ' :: ' + blueColours(tokCss).slice(0, 5).join(' ') : ''));
const mainJs = get(built, 'lib/main.js');
check(mainJs.includes('return false; // Arc Harness has no vendor sign-in') && !mainJs.includes('return !authentication.loggedIn && !authentication.hasApiKey;'), 'welcome gate patch in lib/main.js: startup skips the welcome window');
check(mainJs.includes('enabled = () => false') && !/existsSync\(join\(process\.resourcesPath, "app-update\.yml"\)\)/.test(mainJs), 'update coordinator is off by default and no longer asks for app-update.yml');

// (b) fingerprints of the old artwork
const prints = [...wbPaths, 'M22.9168 1.43018'];
const printHits = new Map();
let printFiles = 0;
for (const f of built.files) {
  if (f.entry.unpacked || !/\.(c|m)?js$|\.svg$|\.css$|\.html?$|\.json$/i.test(f.path)) continue;
  const s = built.read(f).toString('utf8');
  printFiles++;
  for (const p of prints) if (s.includes(p)) printHits.set(f.path, (printHits.get(f.path) || 0) + 1);
}
check(printHits.size === 0, `${prints.length} fingerprints of the old whale and wordmark occur in none of ${printFiles} text files` + (printHits.size ? ' :: ' + [...printHits.keys()].slice(0, 5).join(' | ') : ''));

// (c) OAuth, Google AI Ultra, Arc Crawler, Arc A2API, General version, and Slash SVG icons
const allJs = get(built, 'dsh/node_modules/@earendil-works/pi-ai/dist/providers/all.js');
check(allJs !== null && !/deepseekProvider|\.\/deepseek\.js/.test(allJs), 'provider registry no longer imports or calls the DeepSeek provider');
check(allJs !== null && allJs.includes('googleAiUltraProvider()'), 'provider registry exposes googleAiUltraProvider');
const ultraOauthJs = get(built, 'dsh/node_modules/@earendil-works/pi-ai/dist/auth/oauth/google-ai-ultra.js');
const ultraApiJs = get(built, 'dsh/node_modules/@earendil-works/pi-ai/dist/api/google-interactions.js');
const cbServerJs = get(built, 'dsh/node_modules/@earendil-works/pi-ai/dist/auth/oauth/callback-server.js');
check(ultraOauthJs !== null && ultraOauthJs.includes('generative-language.peruserquota') && ultraOauthJs.includes('dpop+jwt') && !ultraOauthJs.includes('1023131902207-qip7ip8p3hl0hi4cptjkv2dkigkt03om') && !/GOCSPX-[A-Za-z0-9_-]{10,}/.test(ultraOauthJs) && !ultraOauthJs.includes('spawn("cmd.exe"'), 'Google AI Ultra OAuth uses PKCE+DPoP without hardcoded third-party client credentials or cmd.exe shell spawn');
check(ultraApiJs !== null && ultraApiJs.includes('interactions:createPerUserQuota') && ultraApiJs.includes('x-arc-pi-cli-binary') && !ultraApiJs.includes('spawn("cmd.exe"'), 'Google Interactions API supports per-user quota and shell-free Official Pi CLI bridge');
const llmPiAiJs = get(built, DS + 'dsh-llm-pi-ai/lib/index.js');
check(llmPiAiJs !== null && llmPiAiJs.includes('"google-ai-ultra": {'), 'dsh-llm-pi-ai PROVIDER_DATA declares google-ai-ultra with empty env');
check(cbServerJs !== null && cbServerJs.includes('closeAllConnections'), 'OAuth callback server closes keep-alive browser connections');
const rowOff = (yml, id) => {
  const start = yml.indexOf(`- id: ${id}\n`);
  if (start < 0) return false;
  const next = yml.indexOf('\n    - id:', start + 1);
  return /^\s+disabled:\s*true\s*$/m.test(yml.slice(start, next < 0 ? yml.length : next));
};
const baseYml = get(built, DS + 'dsh-base/cordis.patch.yml'), webYml = get(built, DS + 'dsh-web-app/cordis.patch.yml');
check(rowOff(baseYml, 'session-telemetry-otel') && rowOff(webYml, 'desktop-product-telemetry') && rowOff(webYml, 'product-analytics'), 'the three telemetry rows are disabled: true');
check(baseYml.includes('searchProvider: arc-crawler') && baseYml.includes('fetchProvider: arc-crawler') && baseYml.includes('- id: arc-web-crawler') && baseYml.includes('autoIndex: true'), 'Arc Crawler is mounted as the native search and fetch provider with scheduled indexing');
check(built.byPath.has(DS + 'arc-web-crawler/bin/arc-crawler-engine.exe'), 'Arc Crawler native engine is present in the archive');
check(!built.byPath.has(DS + 'arc-web-crawler/py/crawler_engine.py'), 'Arc Crawler Python source is absent from the archive');
const baseDeps = JSON.parse(get(built, DS + 'dsh-base/package.json')).dependencies;
check(baseDeps['@arc-harness/arc-web-crawler'] === ARC_VERSION || baseDeps['arc-web-crawler'] === ARC_VERSION, 'the base bundle declares the Arc Crawler package');
for (const tool of ['web_investigate', 'research_index', 'captcha_solve']) check(get(built, DS + 'arc-web-crawler/lib/research-tools.js').includes(`name: '${tool}'`), `Arc Crawler registers ${tool}`);
check(baseYml.includes('- id: arc-a2api') && (baseDeps['@arc-harness/arc-a2api'] === ARC_VERSION || baseDeps['arc-a2api'] === ARC_VERSION), 'Arc A2API is mounted in the base bundle');
check(built.byPath.has(DS + 'arc-a2api/lib/server.mjs') && built.byPath.has(DS + 'arc-a2api/bin/arc-a2api.mjs'), 'Arc A2API gateway and headless CLI are present in the archive');
check(get(built, DS + 'arc-a2api/lib/gemini-web.mjs').includes('gemini.google.com') && !/[\u3400-\u9fff]/.test(get(built, DS + 'arc-a2api/lib/server.mjs') + get(built, DS + 'arc-a2api/README.md')), 'Arc A2API speaks Gemini App and carries no Chinese text');
const settingsModelsJs = get(built, DS + 'dsh-client-ui-settings-models/lib/client.js');
check(settingsModelsJs.includes('A2APIAccountsSection') && !settingsModelsJs.includes('Object.fromEntries(listed.map'), 'Settings -> Models carries A2APIAccountsSection and array-safe candidate adoption');
const settingsGenJs = get(built, DS + 'dsh-client-ui-settings-general/lib/client.js');
check(settingsGenJs.includes(`version: ${JSON.stringify(ARC_VERSION)}`) && !settingsGenJs.includes('0.2.1-rc.5'), `Settings -> General displays ${ARC_VERSION}`);
const inputTrigJs = get(built, DS + 'dsh-client-ui-input-trigger/lib/client.js');
check(inputTrigJs.includes('_arcSlashCommandIcon') && inputTrigJs.includes('"grill-me"'), 'Input trigger binds monochrome inline SVG icons for slash flags');
const CATALOG = ['dist/api/openai-completions.js', 'dist/providers/data/deepseek.json', 'dist/providers/deepseek.js'].map((p) => 'dsh/node_modules/@earendil-works/pi-ai/' + p);
const realHost = /deepseek\.(com|cn|ai)\b/i;
check(CATALOG.every((p) => realHost.test(get(pristine, p)) && !realHost.test(get(built, p)) && get(built, p).includes('arc-harness.invalid')), 'the three catalog files that carried DeepSeek addresses have none left');

// (d) the logo & boot intro Visual Floor checks
const bundle = get(built, DS + 'dsh-web-frontend/dist/assets/index-BXV-oxvX.js');
const gA = bundle.slice(bundle.indexOf('function gA('), bundle.indexOf('function vA('));
check(gA.length > 20 && gA.includes(JSON.stringify(brand.leftAS)) && !/e>32/.test(gA), 'logo mark gA returns the AS cube at every size (no size switch)');
check(!bundle.includes('as-eyebrow') && !bundle.includes('__ARC_INTRO_ACTIVE__') && !bundle.includes('__AS_INTRO_ACTIVE__'), 'boot intro carries zero eyebrow kickers or global leaks');
for (const f of ['favicon.svg', 'favicon-dark.svg']) check(get(built, DS + 'dsh-web-frontend/dist/' + f).includes(`d="${brand.leftAS}"`), `${f} carries the AS left face`);
{
  const sums = fs.readFileSync(path.join(root, 'brand', 'dist', 'SHA256SUMS.txt'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => l.split(/\s+/));
  const off = sums.filter(([h, f]) => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'brand', 'dist', f))).digest('hex') !== h).map(([, f]) => f);
  check(sums.length >= 7 && off.length === 0, `brand/dist files match brand/dist/SHA256SUMS.txt (${sums.length} files${off.length ? ', differ: ' + off.join(', ') : ''}); icon.png and tray.ico carry the AS cube`);
}

// (e) PowerShell help text of the sandbox ACL script says Arc Harness, not DSH
const ps1 = get(built, DS + 'dsh-sandbox-windows-acl/assets/diagnose-windows-sandbox-acl/scripts/diagnose-windows-sandbox-acl.ps1');
check(ps1 !== null && ps1 !== get(pristine, DS + 'dsh-sandbox-windows-acl/assets/diagnose-windows-sandbox-acl/scripts/diagnose-windows-sandbox-acl.ps1') && !/DSH/.test(ps1) && ps1.includes('Arc Harness'), 'sandbox ACL script: help text no longer says DSH');

// (f) the badge skill
const BD = DS + 'dsh-skill-badge/', BB = DS + 'dsh-experimental-badge-skill-bundle/';
const vendorWords = /deepseek|\bdsh\b|whale|4D6BFE/i;
const badgePng = built.byPath.get(BD + 'assets/dsh-badge.png');
check(badgePng && built.read(badgePng).equals(fs.readFileSync(path.join(root, 'brand', 'dist', 'icon.png'))), 'badge image is the cube tile (equals brand/dist/icon.png)');
const badgeMd = get(built, BD + 'assets/dsh-badge.md');
check(badgeMd !== null && !vendorWords.test(badgeMd.split('dsh-badge.png').join('')) && /powered by Arc Harness/.test(badgeMd) && badgeMd.includes('26231F') && !/logo=/.test(badgeMd), 'badge Markdown says powered by Arc Harness, colour 26231F, no logo parameter, no vendor word');
const skillDesc = /description: "([^"\n]*)"/.exec(get(built, BD + 'lib/index.js'))?.[1] ?? '';
check(skillDesc.includes('Arc Harness') && !vendorWords.test(skillDesc), 'badge skill description in lib/index.js says Arc Harness');
const badgeTexts = [];
for (const d of [BD, BB]) {
  for (const l of ['en', 'zh']) badgeTexts.push(JSON.stringify(JSON.parse(get(built, `${d}locale/${l}.json`)).meta));
  badgeTexts.push(JSON.parse(get(built, d + 'package.json')).description);
}
check(badgeTexts.every((t) => t.includes('Arc Harness') && !vendorWords.test(t)), `badge locale titles and package descriptions say Arc Harness (${badgeTexts.length} texts)`);

// (g) the account onboarding screenshots are gone
const acct = DS + 'dsh-client-ui-settings-account/lib/client.js';
check((get(pristine, acct).match(/data:image\/webp;base64,/g) || []).length === 8 && !/data:image\/webp/.test(get(built, acct)) && get(built, acct).includes('data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), 'account onboarding client: all 8 webp screenshots replaced by the 1x1 GIF');

// (h) no vendor or whale wording in the text of any SVG file
const svgWords = /deepseek|\bdsh\b|whale/i;
const svgBad = [];
let svgCount = 0;
for (const f of built.files) {
  if (f.entry.unpacked || !/\.svg$/i.test(f.path)) continue;
  svgCount++;
  for (const m of built.read(f).toString('utf8').matchAll(/>([^<>]+)</g)) if (svgWords.test(m[1])) svgBad.push(`${f.path.replace(/.*@deepseek-ai\//, '')} :: ${m[1].trim().slice(0, 50)}`);
}
check(svgCount > 100 && svgBad.length === 0, `no DeepSeek, DSH or Whale text in ${svgCount} SVG files` + (svgBad.length ? ' :: ' + svgBad.slice(0, 5).join(' | ') : ''));

// (i) the spreadsheet viewer paints no blue or violet interface
const excel = get(built, DS + 'dsh-client-ui-sidebar-documentpreview/lib/client.excel.js');
const EXCEL_BLUE = {
  '#005eaa': 1, '#0098d9': 1, '#073763': 1, '#0b5394': 1, '#0c343d': 1, '#0f00f0': 1, '#134f5c': 1, '#20124d': 1, '#351c75': 1, '#3d85c6': 1,
  '#3fb1e3': 1, '#45818e': 1, '#5ab1ef': 12, '#60c0dd': 1, '#674ea7': 1, '#6fa8dc': 1, '#76a5af': 1, '#8e7cc3': 1, '#9fc5e8': 1, '#a0a7e6': 1,
  '#b4a7d6': 1, '#cfe2f3': 1, '#d9d2e9': 1, '#fafafc': 4, 'rgb(0, 0, 255': 1,
};
const blueHue = (r, g, b) => {
  [r, g, b] = [r, g, b].map((v) => v / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = (mx + mn) / 2;
  if (!d) return false;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const h = 60 * (mx === r ? ((g - b) / d + (g < b ? 6 : 0)) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4);
  return s > 0.2 && h >= 190 && h <= 300;
};
const excelFound = {};
const tally = (k) => { excelFound[k] = (excelFound[k] ?? 0) + 1; };
for (const m of (excel ?? '').matchAll(/(?<!&)#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z])/g)) {
  const h = m[1].length <= 4 ? [...m[1].slice(0, 3)].map((c) => c + c).join('') : m[1];
  if (blueHue(...[0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)))) tally('#' + m[1].toLowerCase());
}
for (const m of (excel ?? '').matchAll(/\brgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})/gi)) if (blueHue(+m[1], +m[2], +m[3])) tally(m[0].toLowerCase());
for (const m of (excel ?? '').matchAll(/\bhsla?\(\s*(-?[\d.]+)(?:deg)?\s*[, ]\s*([\d.]+)%/gi)) {
  const hue = ((+m[1] % 360) + 360) % 360;
  if (+m[2] > 20 && hue >= 190 && hue <= 300) tally(m[0].toLowerCase());
}
const excelDiff = [...new Set([...Object.keys(EXCEL_BLUE), ...Object.keys(excelFound)])].filter((k) => EXCEL_BLUE[k] !== excelFound[k])
  .map((k) => `${k} x${excelFound[k] ?? 0} (reviewed x${EXCEL_BLUE[k] ?? 0})`);
check(excel !== null && excelDiff.length === 0 && !/#0188fb|#018ffb|#12a5ff|#5292f7|#4d90fe|#0050d0|#897bff|#8c89fe|#726ef[0-9a-f]|#5391ff|#2674fb|#394259|#00f(?![0-9a-fA-F])/i.test(excel) && /#54453c/i.test(excel),
  `spreadsheet viewer: all twelve blue and violet interface colours and the icon fill are gone, the interface uses the Arc Harness primary, and its blue colours written as hex, rgb() or hsl() are exactly the reviewed set (${Object.keys(excelFound).length} colours)${excelDiff.length ? ': ' + excelDiff.join(', ') : ''}`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(bad ? 'FAILED' : 'ALL PASS');
process.exit(bad ? 1 : 0);
