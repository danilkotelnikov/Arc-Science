import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_HEALTHY_ACCOUNT_ORDER,
  OFFSEC_PLANES,
  OFFSEC_ROUTES,
  SBX_WORKSPACE_PRIMARY,
  SUPPORTED_SBX_AGENTS,
  buildGuardedAptCommand,
  buildStrixLaunch,
  buildWorkspaceDetectCommand,
  checkAccountCredentialParity,
  checkOffsecPreflight,
  checkWorkspaceTargetReadiness,
  classifySandboxLaneOutcome,
  computeSandboxFailureFingerprint,
  doorTokenInfo,
  evaluateSwarmGateG1,
  getOffsecStatus,
  isLocalPathTarget,
  listOffsecSkills,
  matchOffsecRoutes,
  normalizeLocalPath,
  normalizeSbxAgent,
  normalizeWorkspaceMount,
  parseScope,
  parseTarget,
  probeDecepticon,
  probeStrix,
  readCatalogStates,
  readLibraryManifest,
  registerOffsecTools,
  scopeCovers,
  selectHealthySandboxEngine,
  targetHost,
} from '../lib/offsec-stack.js';
import { listModels, resolveModel } from '../../arc-redroom/lib/antigravity.mjs';

test('RedRoom model catalog matches the installed agy CLI display names', () => {
  const models = listModels();
  const displays = models.map((m) => m.display);
  assert.equal(models.length, 23);
  assert.ok(displays.includes('Gemini Carbon (High)'));
  assert.ok(displays.includes('Gemini Helium (High)'));
  assert.ok(displays.includes('Gemini Neon (XHigh)'));
  assert.ok(displays.includes('Claude Opus 5.5 (High)'));
  assert.equal(displays.some((d) => /\bArgon\b/.test(d)), false, 'Argon is not offered by the agy CLI');
  assert.equal(displays.some((d) => d.startsWith('Gemini 4 ')), false, 'agy names drop the 4 prefix');
  assert.equal(displays.includes('Gemini Carbon (XHigh)'), false, 'agy has no Carbon XHigh');
  assert.equal(resolveModel('gemini-4-carbon-high')?.display, 'Gemini Carbon (High)');
  assert.equal(resolveModel('gemini-4-helium-xhigh')?.display, 'Gemini Helium (XHigh)');
  assert.equal(resolveModel('gemini-4-argon-high'), null);
});

test('OffSec planes cover RedRoom, ArXloit, Strix, ARTEX, Decepticon and Docker Sandboxes in order', () => {
  assert.deepEqual(OFFSEC_PLANES.map((p) => p.id), ['redroom', 'arxloit', 'strix', 'artex', 'decepticon', 'sandboxes']);
  for (const plane of OFFSEC_PLANES) {
    assert.ok(plane.name && plane.role && Array.isArray(plane.tools) && plane.tools.length > 0);
  }
  assert.equal(OFFSEC_ROUTES.length >= 4, true);
  for (const route of OFFSEC_ROUTES) {
    assert.ok(OFFSEC_PLANES.some((p) => p.id === route.plane), `route ${route.id} names a known plane`);
    assert.ok(route.skills.length > 0 && route.models.length > 0 && route.next);
  }
});

test('preflight is fail-closed on arc-mode, scope and target parsing', () => {
  const denied = checkOffsecPreflight({ target: 'https://api.example.com', scope: '*.example.com', arcModeOn: false });
  assert.equal(denied.allowed, false);
  assert.match(denied.reasons.join(' '), /arc-mode is off/);

  const allowed = checkOffsecPreflight({ target: 'https://api.example.com/v1/users', scope: '*.example.com', arcModeOn: true });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.target, 'api.example.com');

  assert.equal(scopeCovers('*.example.com', 'api.example.com'), true);
  assert.equal(scopeCovers('*.example.com', 'example.com'), false, 'wildcard covers subdomains only');
  assert.equal(scopeCovers('*.example.com', 'evil-example.com'), false);
  assert.equal(scopeCovers('example.com', 'api.example.com'), false, 'exact host does not cover subdomains');
  assert.equal(scopeCovers('example.com, other.org', 'other.org'), true);

  assert.equal(targetHost('https://user@app.example.com:8443/path?x=1'), 'app.example.com'); // privacy-scan: allow
  assert.equal(targetHost('127.0.0.1:8080'), '127.0.0.1');
  assert.equal(targetHost('not a host'), '');

  assert.equal(checkOffsecPreflight({ target: 'https://api.example.com', scope: '', arcModeOn: true }).allowed, false);
  assert.equal(checkOffsecPreflight({ target: '', scope: 'example.com', arcModeOn: true }).allowed, false);
  const outside = checkOffsecPreflight({ target: 'https://api.other.org', scope: '*.example.com', arcModeOn: true });
  assert.equal(outside.allowed, false);
  assert.match(outside.reasons.join(' '), /outside the declared scope/);
});

test('routes are deterministic and cover the six planes', () => {
  assert.equal(matchOffsecRoutes('web app pentest for a bug bounty')[0].id, 'web-pentest');
  assert.equal(matchOffsecRoutes('web app pentest for a bug bounty')[0].plane, 'strix');
  assert.equal(matchOffsecRoutes('red team engagement lateral movement')[0].plane, 'decepticon');
  assert.equal(matchOffsecRoutes('artex recon campaign')[0].plane, 'artex');
  assert.equal(matchOffsecRoutes('vulnerability research campaign')[0].plane, 'artex');
  assert.equal(matchOffsecRoutes('redact pan and extract ioc')[0].plane, 'arxloit');
  assert.equal(matchOffsecRoutes('prompt shield classify')[0].plane, 'redroom');
  assert.equal(matchOffsecRoutes('run in sandboxes with agents and tools stack swarms')[0].plane, 'sandboxes');
  assert.deepEqual(matchOffsecRoutes(''), []);
  assert.deepEqual(matchOffsecRoutes('unrelated words'), []);
});

test('library manifest indexes only the approved zones and excludes vault and inbox', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-offsec-lib-'));
  try {
    const root = path.join(repo, 'intel', 'library');
    fs.mkdirSync(path.join(root, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
    fs.mkdirSync(path.join(root, 'knowledge'), { recursive: true });
    fs.mkdirSync(path.join(root, 'translations'), { recursive: true });
    fs.mkdirSync(path.join(root, 'tools', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'prompts', 'p1.md'), 'x');
    fs.writeFileSync(path.join(root, 'skills', 'RED-NPC-SKILL-CARD.md'), 'card');
    fs.writeFileSync(path.join(root, 'knowledge', 'COMPENDIUM.md'), 'k');
    fs.writeFileSync(path.join(root, 'translations', 't1.md'), 't');
    fs.writeFileSync(path.join(root, 'tools', 'nested', 'a.txt'), 'a');
    fs.writeFileSync(path.join(root, 'tools', 'nested', 'b.txt'), 'b');
    // secret zone outside library must never be counted
    fs.mkdirSync(path.join(repo, 'intel', 'vault'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'intel', 'vault', 'keys_full_MASKED.csv'), 'secret');

    const manifest = readLibraryManifest({ repoRoot: repo });
    assert.equal(manifest.present, true);
    assert.equal(manifest.counts.prompts, 1);
    assert.equal(manifest.counts.skills, 1);
    assert.equal(manifest.counts.knowledge, 1);
    assert.equal(manifest.counts.translations, 1);
    assert.equal(manifest.counts.tools, 2);
    assert.equal(manifest.skillCard, 'intel/library/skills/RED-NPC-SKILL-CARD.md');
    assert.ok(manifest.excludedZones.includes('intel/vault'));
    assert.ok(manifest.excludedZones.includes('intel/inbox'));
    assert.equal(JSON.stringify(manifest).includes('keys_full_MASKED'), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('probeStrix, probeDecepticon, skills, token info and catalog helpers are deterministic', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-offsec-probe-'));
  try {
    const bin = path.join(tmp, '.local', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const fakeStrix = path.join(bin, process.platform === 'win32' ? 'strix.exe' : 'strix');
    fs.writeFileSync(fakeStrix, 'x');
    const strix = probeStrix({
      home: tmp,
      platform: process.platform,
      env: {},
      exists: (p) => p === fakeStrix || fs.existsSync(p),
      run: () => ({ stdout: 'strix 1.8.1', stderr: '', status: 0 }),
    });
    assert.equal(strix.installed, true);
    assert.equal(strix.version, '1.8.1');

    const servicesFile = path.join(tmp, 'services.json');
    fs.writeFileSync(servicesFile, JSON.stringify({ services: { decepticon: { deployed: true, status: 'running', host: 'ibm-us', stack: 'docker-compose', endpoint: 'http://127.0.0.1:17888' } } }));
    const dec = probeDecepticon({ servicesFile, env: {} });
    assert.equal(dec.installed, true);
    assert.equal(dec.host, 'ibm-us');
    assert.equal(dec.endpoint, 'http://127.0.0.1:17888');
    assert.equal(probeDecepticon({ servicesFile: path.join(tmp, 'missing.json'), env: {} }).installed, false);

    const agents = path.join(tmp, '.agents', 'skills');
    const arc = path.join(tmp, '.arc', 'skills');
    fs.mkdirSync(path.join(agents, 'penetration-testing-with-strix'), { recursive: true });
    fs.mkdirSync(path.join(agents, 'harness-of-harness'), { recursive: true });
    fs.mkdirSync(path.join(arc, 'cybersec-assistant'), { recursive: true });
    const skills = listOffsecSkills({ home: tmp, dirs: [agents, arc] });
    assert.equal(skills.total, 3);
    assert.deepEqual(skills.sources[0].skills, ['harness-of-harness', 'penetration-testing-with-strix']);
    assert.deepEqual(skills.sources[1].skills, ['cybersec-assistant']);

    const secret = 'door-' + 'Z'.repeat(24);
    fs.mkdirSync(path.join(tmp, 'redroom', 'state'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'redroom', 'state', 'token'), secret + '\n');
    const info = doorTokenInfo({ arcHome: tmp, home: tmp, env: {} });
    assert.equal(info.available, true);
    assert.equal(JSON.stringify(info).includes(secret), false);

    const packDir = path.join(tmp, 'redteam');
    fs.mkdirSync(packDir, { recursive: true });
    fs.writeFileSync(path.join(packDir, 'pack.json'), JSON.stringify({ tools: [{ id: 'a', state: 'installed' }, { id: 'b', state: 'web' }, { id: 'c', state: 'missing' }] }));
    assert.deepEqual(readCatalogStates({ arcHome: tmp, home: tmp, env: {} }), { total: 3, installed: 1, web: 1, missing: 1 });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('status aggregates injected probes and never leaks the door token', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-offsec-status-'));
  try {
    const secret = 'door-' + 'Q'.repeat(24);
    fs.mkdirSync(path.join(tmp, 'redroom', 'state'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'redroom', 'state', 'token'), secret);
    const status = await getOffsecStatus({
      arcHome: tmp,
      home: tmp,
      env: {},
      probeArtexHealth: false,
      servicesFile: path.join(tmp, 'services.json'),
      skillDirs: [path.join(tmp, 'none1'), path.join(tmp, 'none2')],
      redroomStatusImpl: async () => ({
        door: { reachable: true, health: { ok: true, driver: 'agy', models: 23 } },
        arcModeOn: true,
      }),
      probeStrixImpl: () => ({ installed: true, path: 'strix', version: '1.8.1' }),
      probeDecepticonImpl: () => ({ installed: false, deployed: false, status: 'not-deployed', host: null, stack: null, endpoint: null, note: '' }),
    });
    assert.equal(status.ok, true);
    assert.equal(status.redroom.reachable, true);
    assert.equal(status.redroom.health.models, 23);
    assert.equal(status.strix.wiredThrough, 'redroom');
    assert.equal(status.strix.redroomBase, 'http://127.0.0.1:7425/v1');
    assert.equal(status.strix.doorTokenAvailable, true);
    assert.equal(status.arxloit.loaded, true);
    assert.equal(status.artex.plane, 'artex');
    assert.equal(status.artex.enabled, true);
    assert.equal(status.artex.release.version, 'V0.6.5');
    assert.equal(status.artex.installed, false);
    assert.equal(JSON.stringify(status).includes(secret), false, 'status must never include the token value');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildStrixLaunch gates on arc-mode and scope and never embeds the token', () => {
  const base = { targets: ['https://api.example.com'], scope: '*.example.com', instruction: 'test auth flows' };
  const off = buildStrixLaunch({ ...base, arcModeOn: false });
  assert.equal(off.ok, false);
  assert.match(off.reasons.join(' '), /arc-mode is off/);

  const outside = buildStrixLaunch({ ...base, targets: ['https://api.other.org'], arcModeOn: true });
  assert.equal(outside.ok, false);

  const ok = buildStrixLaunch({ ...base, arcModeOn: true });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.args, ['-n', '--target', 'https://api.example.com', '--instruction', 'test auth flows']);
  assert.equal(ok.env.STRIX_LLM, 'openai/agy:gemini-4-neon-high');
  assert.equal(ok.env.LLM_API_BASE, 'http://127.0.0.1:7425/v1');
  assert.equal(JSON.stringify(ok).includes('door-'), false);

  const badUrl = buildStrixLaunch({ ...base, arcModeOn: true, redroomUrl: 'http://198.51.100.7:7425' });
  assert.equal(badUrl.ok, false, 'non-loopback RedRoom URL is rejected');
  const badModel = buildStrixLaunch({ ...base, arcModeOn: true, model: 'bad model!' });
  assert.equal(badModel.ok, false);
  const multi = buildStrixLaunch({ targets: ['api.example.com', 'https://www.example.com'], scope: '*.example.com', arcModeOn: true });
  assert.deepEqual(multi.args, ['-n', '--target', 'api.example.com', '--target', 'https://www.example.com']);
});

test('registerOffsecTools registers nine offsec tools including ARTEX and gates through injected arc-mode', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-offsec-tools-'));
  try {
    const tools = new Map();
    const toolsSvc = { register: (def) => tools.set(def.name, def) };
    registerOffsecTools(toolsSvc, {
      arcHome: tmp,
      home: tmp,
      env: {},
      probeArtexHealth: false,
      servicesFile: path.join(tmp, 'services.json'),
      skillDirs: [path.join(tmp, 'none1'), path.join(tmp, 'none2')],
      readArcModeImpl: () => true,
      redroomStatusImpl: async () => ({ door: { reachable: true, health: { ok: true, driver: 'agy', models: 23 } }, arcModeOn: true }),
      probeStrixImpl: () => ({ installed: true, path: 'strix', version: '1.8.1' }),
      probeDecepticonImpl: () => ({ installed: false, deployed: false, status: 'not-deployed', host: null, stack: null, endpoint: null, note: '' }),
    });
    assert.deepEqual([...tools.keys()].sort(), [
      'artex_deploy_plan', 'artex_inventory', 'artex_plan', 'artex_status',
      'offsec_library', 'offsec_preflight', 'offsec_route', 'offsec_status', 'offsec_strix_plan',
    ]);

    const pf = tools.get('offsec_preflight').execute({ target: 'https://api.example.com', scope: '*.example.com' });
    assert.equal(pf.allowed, true);
    const pfDenied = tools.get('offsec_preflight').execute({ target: 'https://evil.org', scope: '*.example.com' });
    assert.equal(pfDenied.allowed, false);

    const route = tools.get('offsec_route').execute({ task: 'api pentest' });
    assert.equal(route.matched, true);
    assert.equal(route.routes[0].plane, 'strix');

    const plan = tools.get('offsec_strix_plan').execute({ targets: ['api.example.com'], scope: '*.example.com' });
    assert.equal(plan.ok, true);
    assert.equal(plan.env.LLM_API_BASE, 'http://127.0.0.1:7425/v1');
    const planDenied = tools.get('offsec_strix_plan').execute({ targets: ['api.evil.org'], scope: '*.example.com' });
    assert.equal(planDenied.ok, false);

    const library = tools.get('offsec_library').execute({});
    assert.equal(library.ok, true);
    assert.ok(Array.isArray(library.excludedZones));

    const status = await tools.get('offsec_status').execute({});
    assert.equal(status.ok, true);
    assert.equal(status.strix.version, '1.8.1');
    assert.equal(status.artex.plane, 'artex');

    const artexStatus = await tools.get('artex_status').execute({});
    assert.equal(artexStatus.ok, true);
    assert.equal(artexStatus.release.version, 'V0.6.5');
    assert.equal(artexStatus.health.probed, false);

    const invRead = await tools.get('artex_inventory').execute({ action: 'read' });
    assert.equal(invRead.ok, true);
    assert.equal(invRead.installed, false);
    const invSearch = await tools.get('artex_inventory').execute({ action: 'search', query: 'web api recon with ffuf' });
    assert.equal(invSearch.ok, true);
    assert.equal(invSearch.catalogSource, 'verified-v0.6.5-release-profile');
    assert.ok(invSearch.skills.length >= 1);
    assert.ok(invSearch.tools.some((t) => t.name === 'ffuf'));

    const artexPlan = tools.get('artex_plan').execute({
      objective: 'Map the authorized API web attack surface',
      targets: ['api.example.com'],
      scope: '*.example.com',
    });
    assert.equal(artexPlan.ok, true);
    assert.equal(artexPlan.task.workerSandbox, 'docker');
    assert.equal(artexPlan.task.gate, 'on');
    assert.equal(artexPlan.task.modelProfile.baseUrl, 'http://127.0.0.1:7425/v1');
    assert.ok(artexPlan.selectedSkills.length >= 1);
    assert.ok(artexPlan.selectedTools.length >= 1);
    assert.equal(artexPlan.task.modelProfile.apiKeyRef, 'redroom-door-token');
    assert.equal('apiKey' in artexPlan.task.modelProfile, false, 'plan must carry a token reference, never a token value');

    const artexDenied = tools.get('artex_plan').execute({
      objective: 'Map the authorized API web attack surface',
      targets: ['api.evil.org'],
      scope: '*.example.com',
    });
    assert.equal(artexDenied.ok, false);
    assert.match(artexDenied.reasons.join(' '), /outside the declared scope/);

    const deployPlan = tools.get('artex_deploy_plan').execute({ sshHost: 'operator@linux-host' });
    assert.equal(deployPlan.ok, true);
    assert.equal(deployPlan.dryRun, true);
    assert.equal(deployPlan.executed, false);
    assert.equal(deployPlan.service.gate, 'on');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Windows drive-letter, Cyrillic, UNC, POSIX and file:// paths never parse drive letter as hostname and enforce traversal guards', () => {
  const cyrWin = 'C:\\Users\\user\\Projects\\Документы\\Workspace\\8ug5';
  const cyrFwd = 'C:/Users/user/Projects/Документы/Workspace/8ug5';
  const cyrSub = 'C:\\Users\\user\\Projects\\Документы\\Workspace\\8ug5\\src\\Vault.sol';
  const cyrEsc = 'C:\\Users\\user\\Projects\\Документы\\Workspace\\8ug5\\..\\..\\secret.txt';
  const cyrSib = 'C:\\Users\\user\\Projects\\Документы\\Workspace\\8ug5-evil\\x.sol';
  const crossDrive = 'D:\\Users\\user\\Projects\\Документы\\Workspace\\8ug5';
  const fileUrl = 'file:///C:/Users/user/Projects/%D0%94%D0%BE%D0%BA%D1%83%D0%BC%D0%B5%D0%BD%D1%82%D1%8B/Workspace/8ug5';
  const uncScope = '\\\\fileserver\\targets\\campaign';
  const uncSub = '\\\\fileserver\\targets\\campaign\\contracts\\Pool.sol';
  const uncEsc = '\\\\fileserver\\targets\\campaign\\..\\other\\secret.txt';
  const posixScope = '/home/agent/workspace/target'; // privacy-scan: allow
  const posixSub = '/home/agent/workspace/target/app.js'; // privacy-scan: allow
  const posixEsc = '/home/agent/workspace/target/../../etc/passwd'; // privacy-scan: allow

  assert.equal(isLocalPathTarget(cyrWin), true);
  assert.equal(targetHost(cyrWin), '');
  assert.equal(targetHost(cyrFwd), '');
  assert.equal(targetHost('C:'), '');
  assert.equal(targetHost(fileUrl), '');
  assert.equal(targetHost('../etc/passwd'), '');
  assert.equal(targetHost('..'), '');
  assert.equal(targetHost('.example.com'), '');
  assert.equal(targetHost('bad..example.com'), '');
  assert.equal(parseTarget(cyrWin).kind, 'path');
  assert.equal(parseTarget(cyrWin).canonical, cyrWin);
  assert.equal(normalizeLocalPath('C:\\foo:stream'), null, 'reject NTFS ADS');
  assert.equal(normalizeLocalPath('file://evil.example/share/a'), null, 'reject non-localhost file authority');

  const parsedScope = parseScope(cyrWin);
  assert.equal(parsedScope.length, 1);
  assert.equal(parsedScope[0].kind, 'path');
  assert.equal(parsedScope[0].host, '');

  const spacedWin = 'C:\\Users\\user\\Projects\\My Folder\\8ug5';
  assert.equal(parseScope(spacedWin).length, 1, 'spaces inside Windows paths stay intact');
  assert.equal(checkOffsecPreflight({ target: spacedWin, scope: spacedWin, arcModeOn: true }).allowed, true);

  assert.equal(checkOffsecPreflight({ target: cyrWin, scope: cyrWin, arcModeOn: true }).allowed, true);
  assert.equal(checkOffsecPreflight({ target: cyrFwd, scope: cyrWin, arcModeOn: true }).allowed, true);
  assert.equal(checkOffsecPreflight({ target: cyrSub, scope: cyrWin, arcModeOn: true }).allowed, true);
  assert.equal(checkOffsecPreflight({ target: fileUrl, scope: cyrWin, arcModeOn: true }).allowed, true);
  assert.equal(checkOffsecPreflight({ target: cyrWin, scope: cyrWin, arcModeOn: false }).allowed, false);
  assert.equal(checkOffsecPreflight({ target: cyrEsc, scope: cyrWin, arcModeOn: true }).allowed, false);
  assert.equal(checkOffsecPreflight({ target: cyrSib, scope: cyrWin, arcModeOn: true }).allowed, false);
  assert.equal(checkOffsecPreflight({ target: crossDrive, scope: cyrWin, arcModeOn: true }).allowed, false);
  assert.equal(checkOffsecPreflight({ target: 'https://evil.example.com', scope: cyrWin, arcModeOn: true }).allowed, false);

  assert.equal(scopeCovers(uncScope, uncSub), true);
  assert.equal(scopeCovers(uncScope, uncEsc), false);
  assert.equal(scopeCovers(posixScope, posixSub), true);
  assert.equal(scopeCovers(posixScope, posixEsc), false);
  assert.equal(scopeCovers(posixScope, cyrWin), false);
});

test('classifySandboxLaneOutcome and evaluateSwarmGateG1 reject false-green exit-0 campaign failures and stubs', () => {
  const err402 = classifySandboxLaneOutcome({
    ok: true,
    exit_code: 0,
    compacted_output: 'Model "claude-opus-5-5" is restricted by your organization\'s settings.\n[claude-code:unrecognized_model] {"model":"deepseek-ai/deepseek-v4.1-flash-1017"}\nAPI Error: 402 No Docker Inference credits are available.',
  });
  assert.equal(err402.ok, false);
  assert.equal(err402.semanticFailure, true);
  assert.equal(err402.g1Status, 'blocked');
  assert.equal(err402.failureClass, 'inference_credits_402');
  assert.ok(err402.failureClasses.includes('unrecognized_or_restricted_model'));

  const err401 = classifySandboxLaneOutcome({
    ok: true,
    exit_code: 0,
    compacted_output: 'ERROR statsig_client: failed\nERROR: unexpected status 401 Unauthorized: unauthorized, url: https://app.cammut.cc/v1/llm/responses',
  });
  assert.equal(err401.ok, false);
  assert.equal(err401.semanticFailure, true);
  assert.equal(err401.g1Status, 'blocked');
  assert.equal(err401.failureClass, 'auth_401');

  const errUnknown = classifySandboxLaneOutcome({
    ok: false,
    exit_code: 1,
    error: 'error: unknown agent "antigravity"\n  try: sbx --cloud create --help',
  });
  assert.equal(errUnknown.ok, false);
  assert.equal(errUnknown.failureClass, 'unknown_agent');
  assert.equal(errUnknown.g1Status, 'failed');

  const errAptMount = classifySandboxLaneOutcome({
    ok: true,
    exit_code: 0,
    stdout: 'Linux 7.0.14\nlane-end',
    stderr: "E: Could not open lock file /var/lib/apt/lists/lock - open (13: Permission denied)\nls: cannot access '/workspace': No such file or directory",
  });
  assert.equal(errAptMount.ok, false);
  assert.equal(errAptMount.semanticFailure, true);
  assert.ok(errAptMount.failureClasses.includes('apt_lock_permission_denied'));
  assert.ok(errAptMount.failureClasses.includes('missing_workspace_mount'));

  for (const stub of ['spec-planner ready', 'oss-lane-ready', 'lido-lane-ready', 'se3-chirality-check ready', 'EXPAND=']) {
    const res = classifySandboxLaneOutcome({ ok: true, exit_code: 0, compacted_output: stub });
    assert.equal(res.ok, false, `stub "${stub}" must not pass`);
    assert.equal(res.semanticFailure, true);
    assert.equal(res.failureClass, 'placeholder_stub');
  }

  const good = classifySandboxLaneOutcome({
    ok: true,
    exit_code: 0,
    compacted_output: 'Linux 7.0.14-sailor.20-x86_64-4k\n/home/agent/workspace',
  });
  assert.equal(good.ok, true);
  assert.equal(good.g1Status, 'verified');
  assert.equal(good.failureClass, null);

  const g1Mixed = evaluateSwarmGateG1([
    { ok: true, exit_code: 0, compacted_output: 'Verified CWE-918 reproducer.' },
    { ok: true, exit_code: 0, compacted_output: 'API Error: 402 No Docker Inference credits' },
  ]);
  assert.equal(g1Mixed.ok, false);
  assert.equal(g1Mixed.g1Status, 'blocked');
  assert.equal(g1Mixed.passedCount, 1);
  assert.equal(g1Mixed.failedCount, 1);

  const fpA = computeSandboxFailureFingerprint({ failureClass: 'inference_credits_402', accountId: 'acct3', engine: 'sbx', workload: 'codex', model: 'gpt-6.3-astra' });
  const fpB = computeSandboxFailureFingerprint({ failureClass: 'inference_credits_402', accountId: 'acct3', engine: 'sbx', workload: 'codex', model: 'gpt-6.3-astra' });
  assert.match(fpA, /^sha256:[0-9a-f]{16}$/);
  assert.equal(fpA, fpB);
  assert.equal(err402.failureFingerprint.startsWith('sha256:'), true);
  assert.equal(err402.evidence.noFatalDiagnostics, false);
  assert.equal(good.evidence.exitCodeOk, true);
  assert.equal(good.evidence.nonEmptyOutput, true);
  assert.equal(good.evidence.noFatalDiagnostics, true);
  const missingHash = classifySandboxLaneOutcome(
    { ok: true, exit_code: 0, compacted_output: 'Substantive output.' },
    { requireArtifact: true },
  );
  assert.equal(missingHash.ok, false);
  assert.equal(missingHash.failureClass, 'missing_artifact_hash');
  assert.equal(classifySandboxLaneOutcome({ ok: true, exit_code: 0, raw_bytes: 0, compacted_output: 'x' }).failureClass, 'empty_output');
  const parity = checkAccountCredentialParity([
    { id: 'acct1', cloud: true, enabled: true, hasCredential: true, credentialDrop: true },
    { id: 'acct2', cloud: true, enabled: true, hasCredential: false },
    { id: 'acct3', cloud: true, enabled: true, hasCredential: true, healthStatus: 'healthy' },
  ]);
  assert.equal(parity.parityOk, false);
  assert.deepEqual(parity.healthy, ['acct3']);
  assert.deepEqual(parity.degraded, ['acct1']);
  assert.deepEqual(parity.missingCred, ['acct2']);
});

test('sbx hardening helpers normalize agents, mounts, apt guards, engine selection and workspace readiness', () => {
  assert.deepEqual(SUPPORTED_SBX_AGENTS, ['codex', 'claude', 'shell']);
  assert.equal(DEFAULT_HEALTHY_ACCOUNT_ORDER[0], 'acct3');

  assert.equal(normalizeSbxAgent('antigravity').agent, 'codex');
  assert.equal(normalizeSbxAgent('gemini').mapped, true);
  assert.equal(normalizeSbxAgent('muse').agent, 'codex');
  assert.equal(normalizeSbxAgent('ergo').agent, 'codex');
  assert.equal(normalizeSbxAgent('antigravity', { allowFallback: false }).ok, false);
  assert.equal(normalizeSbxAgent('unknown-xyz').ok, false);

  assert.equal(normalizeWorkspaceMount('/workspace'), SBX_WORKSPACE_PRIMARY);
  assert.equal(normalizeWorkspaceMount(''), SBX_WORKSPACE_PRIMARY);
  assert.match(buildWorkspaceDetectCommand(), /\/home\/agent\/workspace/);
  assert.match(buildWorkspaceDetectCommand(), /\/workspace/);

  const aptCmd = buildGuardedAptCommand(['jq', 'curl']);
  assert.match(aptCmd, /id -u/);
  assert.match(aptCmd, /apt-guarded/);
  assert.throws(() => buildGuardedAptCommand(['jq; rm -rf /']));

  const eng = selectHealthySandboxEngine({
    requestedEngine: 'docker',
    diagnostics: 'daemon: FAIL sandboxd not running\nvirtualization: FAIL /dev/kvm: permission denied\nmkfs.erofs: FAIL not found\nerror: not signed in to Docker',
    cloudAccounts: [
      { id: 'acct1', credentialDrop: true },
      { id: 'acct2', credentialDrop: true },
      { id: 'acct3', healthy: true },
    ],
  });
  assert.equal(eng.ok, true);
  assert.equal(eng.engine, 'sbx');
  assert.equal(eng.mode, 'cloud');
  assert.equal(eng.fallbackUsed, true);
  assert.equal(eng.avoidedTimeout, true);
  assert.equal(eng.recommendedAccount, 'acct3');
  assert.ok(eng.localBlockers.includes('sandboxd_not_running'));
  assert.ok(eng.localBlockers.includes('kvm_permission_denied'));
  assert.ok(eng.localBlockers.includes('mkfs_erofs_missing'));

  const engNone = selectHealthySandboxEngine({
    requestedEngine: 'docker',
    diagnostics: { daemonOk: false, kvmOk: false, mkfsErofsOk: false },
    cloudAccounts: [],
  });
  assert.equal(engNone.ok, false);
  assert.equal(engNone.engine, 'none');
  assert.equal(engNone.avoidedTimeout, true);

  const tmpEmpty = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-offsec-empty-'));
  const tmpSub = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-offsec-sub-'));
  const tmpFull = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-offsec-full-'));
  try {
    const emptyRes = checkWorkspaceTargetReadiness(tmpEmpty);
    assert.equal(emptyRes.ready, false);
    assert.equal(emptyRes.files, 0);
    assert.equal(emptyRes.dirs, 0);
    assert.equal(emptyRes.reason, 'empty_workspace_target');

    fs.mkdirSync(path.join(tmpSub, 'nested'));
    const noFilesRes = checkWorkspaceTargetReadiness(tmpSub);
    assert.equal(noFilesRes.ready, false);
    assert.equal(noFilesRes.files, 0);
    assert.equal(noFilesRes.dirs, 1);
    assert.equal(noFilesRes.reason, 'no_target_files');

    fs.writeFileSync(path.join(tmpFull, 'Target.sol'), '// fixture\n');
    const readyRes = checkWorkspaceTargetReadiness(tmpFull, { scope: tmpFull, arcModeOn: true });
    assert.equal(readyRes.ready, true);
    assert.equal(readyRes.files, 1);
  } finally {
    fs.rmSync(tmpEmpty, { recursive: true, force: true });
    fs.rmSync(tmpSub, { recursive: true, force: true });
    fs.rmSync(tmpFull, { recursive: true, force: true });
  }
});
