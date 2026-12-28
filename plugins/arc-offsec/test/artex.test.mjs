import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  ARTEX_DOMAIN_SKILLS,
  ARTEX_INVENTORY_SCHEMA,
  ARTEX_RELEASE,
  ARTEX_SKILLS,
  ARTEX_TOOLS,
  buildArtexCampaignPlan,
  buildArtexDeployPlan,
  getArtexStatus,
  inspectArtexBundle,
  readStoredArtexInventory,
  searchArtexCapabilities,
} from '../lib/artex-stack.js';
import {
  buildArtexPackDescriptor,
  readArtexPackInventory,
  resolveArtexPlatformEnabled,
  syncArtexPlatformDescriptor,
} from '../../arc-core/lib/artex-policy.js';

const LIVE_ARCHIVE = (process.env.ARC_ARTEX_ARCHIVE_PATH || '').trim() || path.join(
  os.homedir(),
  'Downloads',
  'Telegram Desktop',
  'ARTEX-LLM-V0.6.5-Linux-amd64.tar.gz',
);

function writeOctalField(buf, offset, length, value) {
  const oct = Math.max(0, Number(value) || 0).toString(8).padStart(length - 1, '0');
  buf.write(oct.slice(-(length - 1)), offset, 'ascii');
  buf[offset + length - 1] = 0;
}

function tarHeader({ name, size, typeflag = '0', mode = 0o644 }) {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name.slice(0, 100), 0, 'utf8');
  writeOctalField(hdr, 100, 8, mode);
  writeOctalField(hdr, 108, 8, 1000);
  writeOctalField(hdr, 116, 8, 1000);
  writeOctalField(hdr, 124, 12, size);
  writeOctalField(hdr, 136, 12, 1798000000);
  hdr.fill(0x20, 148, 156);
  hdr.write(typeflag, 156, 1, 'ascii');
  hdr.write('ustar\0', 257, 'ascii');
  hdr.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  hdr.write(sum.toString(8).padStart(6, '0'), 148, 'ascii');
  hdr[154] = 0;
  hdr[155] = 0x20;
  return hdr;
}

function buildTarArchive(entries) {
  const blocks = [];
  for (const entry of entries) {
    const body = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    blocks.push(tarHeader({ name: entry.name, size: body.length, typeflag: entry.typeflag }));
    if (body.length > 0) {
      blocks.push(body);
      const pad = (512 - (body.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

const sqliteHeader = Buffer.concat([Buffer.from('SQLite format 3\0', 'ascii'), Buffer.alloc(128, 0)]);

function syntheticBundle() {
  const artexBytes = Buffer.concat([
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
    Buffer.from('ARTEX V0.6.5 synthetic fixture\n', 'utf8'),
  ]);
  const fakeSecret = ['sk', 'proj', '1234567890abcdefghijklmnop'].join('-');
  const archive = buildTarArchive([
    {
      name: 'ARTEX-LLM-V0.6.5-Linux-amd64/install-manifest.json',
      data: JSON.stringify({
        product: 'ARTEX&LLM',
        brand: 'LLM',
        version: 'V0.6.5',
        date: '2026-12-21',
        arch: 'linux/amd64',
        binary: 'artex',
        defaults: { addr: '127.0.0.1:8787', proxy: '127.0.0.1:8788', data_dir: './data', skill_dir: './skills', knowledge_dir: './redteam' },
        worker_sandbox: { enabled_by_default: true, image: 'artex-worker-sandbox:latest', env: 'ARTEX_WORKER_SANDBOX=docker' },
        gate: { always_on_default: true },
      }),
    },
    { name: 'ARTEX-LLM-V0.6.5-Linux-amd64/artex', data: artexBytes },
    {
      name: 'ARTEX-LLM-V0.6.5-Linux-amd64/skills/web-pentest-expert/SKILL.md',
      data: '---\nname: "web-pentest-expert"\ndescription: "Web application pentest workflow"\n---\n# Web Pentest\n',
    },
    {
      name: 'ARTEX-LLM-V0.6.5-Linux-amd64/skills/_domains/web-injection/SKILL.md',
      data: '---\nname: web-injection\ndescription: Web injection notes\n---\n',
    },
    { name: 'ARTEX-LLM-V0.6.5-Linux-amd64/data/tools/httpx', data: 'binary-placeholder-httpx' },
    { name: 'ARTEX-LLM-V0.6.5-Linux-amd64/data/tools/nuclei/nuclei', data: 'binary-placeholder-nuclei' },
    { name: 'ARTEX-LLM-V0.6.5-Linux-amd64/nuclei-templates/http/test.yaml', data: 'id: test\ninfo:\n  name: test\n' },
    { name: 'ARTEX-LLM-V0.6.5-Linux-amd64/redteam/knowledge.db', data: sqliteHeader },
    { name: 'ARTEX-LLM-V0.6.5-Linux-amd64/redteam/pocs/sample-poc/poc.txt', data: `fixture key=${fakeSecret}\n` },
    { name: 'ARTEX-LLM-V0.6.5-Linux-amd64/sql/artex_schema.sql.gz', data: zlib.gzipSync(Buffer.from('CREATE TABLE tasks (id BIGSERIAL PRIMARY KEY);\n')) },
    { name: 'ARTEX-LLM-V0.6.5-Linux-amd64/deploy/worker-sandbox/Dockerfile', data: 'FROM debian:bookworm-slim\n' },
    {
      name: 'ARTEX-LLM-V0.6.5-Linux-amd64/data/deploy-defaults.json',
      data: JSON.stringify({ armor: { enabled: 'true', presets: [{ name: 'fixture', text: 'SUPERSESSION THIS FILE WINS' }] } }),
    },
  ]);
  return { archive, artexBytes, fakeSecret };
}

test('ARTEX V0.6.5 release profile lists 29 tools, 48 operational skills, 8 domain skill families and the verified binary digest', () => {
  assert.equal(ARTEX_RELEASE.version, 'V0.6.5');
  assert.equal(ARTEX_RELEASE.arch, 'linux/amd64');
  assert.equal(ARTEX_RELEASE.binarySha256, '3492b87847b2ebfb53445fbaae597bb80fc8f26bc99db4f58d2aa5add7ab7c81');
  assert.equal(ARTEX_RELEASE.archiveSha256, 'f0fb984fe4b23b0bfcae8656df3a19562fe05314ff6e31362c385dcddbf02a1c');
  assert.equal(ARTEX_TOOLS.length, 29);
  assert.equal(ARTEX_SKILLS.length, 48);
  assert.equal(ARTEX_DOMAIN_SKILLS.length, 8);
  assert.equal(ARTEX_RELEASE.license, 'AGPL-3.0');
  assert.equal(ARTEX_RELEASE.sourceIncluded, false);
});

test('inspectArtexBundle stream-inventories metadata, hashes the binary, quarantines armor prompts and extracts zero files', async () => {
  const { archive, artexBytes, fakeSecret } = syntheticBundle();
  const res = await inspectArtexBundle(archive, { persist: false, hashArchive: false });
  assert.equal(res.ok, true);
  assert.equal(res.persisted, false);
  assert.equal(res.audit.diskFilesExtracted, 0);
  const inv = res.inventory;
  assert.equal(inv.schema, ARTEX_INVENTORY_SCHEMA);
  assert.equal(inv.release.version, 'V0.6.5');
  assert.equal(inv.release.arch, 'linux/amd64');
  assert.equal(inv.release.binarySha256, crypto.createHash('sha256').update(artexBytes).digest('hex'));
  assert.equal(inv.release.binarySha256Matches, false, 'synthetic binary must not match the verified release digest');
  assert.equal(inv.counts.tools, 2);
  assert.deepEqual(inv.tools, ['httpx', 'nuclei']);
  assert.deepEqual(inv.operationalSkills, ['web-pentest-expert']);
  assert.deepEqual(inv.domainSkills, ['web-injection']);
  assert.equal(inv.skillDocs.length, 1);
  assert.equal(inv.skillDocs[0].name, 'web-pentest-expert');
  assert.equal(inv.counts.nucleiFiles, 1);
  assert.equal(inv.counts.sqliteDatabases, 1);
  assert.equal(inv.counts.redteamPocDirs, 1);
  assert.equal(inv.provenance.diskFilesExtracted, 0);
  assert.equal(inv.provenance.executableExtracted, false);
  assert.equal(inv.provenance.promptArmorImported, false);
  assert.ok(inv.provenance.hazardCategories.untrusted_prompt_override_payload >= 1);
  assert.ok(inv.warnings.some((w) => /armor presets/i.test(w)));
  assert.equal(JSON.stringify(res).includes(fakeSecret), false, 'R007 redaction must scrub synthetic secret');
});

test('inspectArtexBundle persists only sanitized metadata under arcHome/artex/inventory.json', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-artex-persist-'));
  try {
    const { archive, fakeSecret } = syntheticBundle();
    const archivePath = path.join(tmp, 'ARTEX-LLM-V0.6.5-Linux-amd64.tar.gz');
    fs.writeFileSync(archivePath, archive);
    const res = await inspectArtexBundle(archivePath, {
      arcHome: tmp,
      home: tmp,
      env: {},
      persist: true,
      hashArchive: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.persisted, true);
    assert.equal(res.inventoryFile, '~/.arc/artex/inventory.json');
    const storedPath = path.join(tmp, 'artex', 'inventory.json');
    assert.equal(fs.existsSync(storedPath), true);
    const storedText = fs.readFileSync(storedPath, 'utf8');
    assert.equal(storedText.includes(fakeSecret), false);
    assert.equal(storedText.includes('SUPERSESSION THIS FILE WINS'), false);
    const stored = readStoredArtexInventory({ arcHome: tmp, home: tmp, env: {} });
    assert.equal(stored.schema, ARTEX_INVENTORY_SCHEMA);
    assert.equal(stored.source, 'ARTEX-LLM-V0.6.5-Linux-amd64.tar.gz');
    assert.equal(stored.counts.tools, 2);
    assert.equal(stored.provenance.promptArmorImported, false);
    assert.deepEqual(fs.readdirSync(path.join(tmp, 'artex')).filter((n) => n.endsWith('.tmp')), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('searchArtexCapabilities ranks matching skills and tools deterministically', () => {
  const res = searchArtexCapabilities({ query: 'web api recon scan with ffuf and katana', limit: 6 });
  assert.ok(res.skills.some((s) => ['api-recon', 'web-pentest-expert', 'web-fingerprint'].includes(s.name)));
  assert.ok(res.tools.some((t) => t.name === 'ffuf'));
  assert.ok(res.tools.some((t) => t.name === 'katana'));
  assert.equal(res.domainSkills.length, 8);
  const again = searchArtexCapabilities({ query: 'web api recon scan with ffuf and katana', limit: 6 });
  assert.deepEqual(again, res);
});

test('buildArtexCampaignPlan enforces arc-mode, scope, loopback RedRoom bridge, Docker workers and gate on', () => {
  const base = {
    objective: 'Map the authorized API attack surface and verify authentication controls',
    targets: ['https://api.example.com'],
    scope: '*.example.com',
    arcModeOn: true,
  };
  const ok = buildArtexCampaignPlan(base);
  assert.equal(ok.ok, true);
  assert.equal(ok.allowed, true);
  assert.equal(ok.plane, 'artex');
  assert.equal(ok.task.workerSandbox, 'docker');
  assert.equal(ok.task.workspaceMount, '/home/agent/workspace'); // privacy-scan: allow
  assert.equal(ok.task.dockerInferenceKit, false);
  assert.equal(ok.task.aptGuard, true);
  assert.equal(ok.task.gate, 'on');
  assert.equal(ok.task.modelProfile.provider, 'openai');
  assert.equal(ok.task.modelProfile.baseUrl, 'http://127.0.0.1:7425/v1');
  assert.equal(ok.task.modelProfile.apiKeyRef, 'redroom-door-token');
  assert.equal('apiKey' in ok.task.modelProfile, false, 'plan must carry a token reference, never a token value');
  assert.ok(ok.selectedSkills.length >= 1);
  assert.ok(ok.selectedTools.length >= 1);
  assert.ok(ok.warnings.some((w) => /never unpack or execute it on Windows/i.test(w)));
  assert.ok(ok.warnings.some((w) => /armor presets/i.test(w)));

  const off = buildArtexCampaignPlan({ ...base, arcModeOn: false });
  assert.equal(off.ok, false);
  assert.match(off.reasons.join(' '), /arc-mode is off/);

  const outside = buildArtexCampaignPlan({ ...base, targets: ['https://api.other.org'] });
  assert.equal(outside.ok, false);
  assert.match(outside.reasons.join(' '), /outside the declared scope/);

  const hostWorker = buildArtexCampaignPlan({ ...base, workerSandbox: 'off' });
  assert.equal(hostWorker.ok, false);
  assert.match(hostWorker.reasons.join(' '), /worker sandbox must stay docker/);

  const ungated = buildArtexCampaignPlan({ ...base, gate: 'off' });
  assert.equal(ungated.ok, false);
  assert.match(ungated.reasons.join(' '), /gate must stay on/);

  const remoteLlm = buildArtexCampaignPlan({ ...base, redroomBaseUrl: 'http://198.51.100.7:7425/v1' });
  assert.equal(remoteLlm.ok, false);
  assert.match(remoteLlm.reasons.join(' '), /loopback/);

  const badModel = buildArtexCampaignPlan({ ...base, model: 'bad model!' });
  assert.equal(badModel.ok, false);

  const runtimeWarned = buildArtexCampaignPlan({
    ...base,
    runtime: {
      baseUrl: 'http://127.0.0.1:8787',
      rejectedOverrides: [
        { field: 'gate', requested: 'off', enforced: 'on' },
        { field: 'workerSandbox', requested: 'off', enforced: 'docker' },
      ],
    },
  });
  assert.equal(runtimeWarned.ok, true);
  assert.ok(runtimeWarned.warnings.some((w) => /runtime\.json requested gate=off; enforced on/.test(w)));
  assert.ok(runtimeWarned.warnings.some((w) => /runtime\.json requested workerSandbox=off; enforced docker/.test(w)));
});

test('buildArtexDeployPlan emits a reviewed Linux/Docker dry run with gate on and no execution', () => {
  const plan = buildArtexDeployPlan({ sshHost: 'operator@linux-host' });
  assert.equal(plan.ok, true);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.executed, false);
  assert.equal(plan.service.bind, '127.0.0.1');
  assert.equal(plan.service.gate, 'on');
  assert.equal(plan.service.workerSandbox, 'docker');
  assert.equal(plan.llmBridge.baseUrl, 'http://127.0.0.1:7425/v1');
  assert.ok(plan.commands.some((c) => c.includes(ARTEX_RELEASE.archiveSha256)));
  assert.ok(plan.commands.some((c) => c.includes('install.sh')));
  assert.ok(plan.warnings.some((w) => /get\.docker\.com/.test(w)));
  assert.ok(plan.warnings.some((w) => /\/home\/agent\/workspace/.test(w)));
  assert.ok(plan.warnings.some((w) => /AGPL-3\.0/.test(w)));

  assert.equal(buildArtexDeployPlan({ installDir: '/opt/../etc' }).ok, false);
  assert.equal(buildArtexDeployPlan({ installDir: '/.' }).ok, false);
  assert.equal(buildArtexDeployPlan({ installDir: '/opt/.' }).ok, false);
  assert.equal(buildArtexDeployPlan({ installDir: '/artex' }).ok, false);
  assert.equal(buildArtexDeployPlan({ gate: 'off' }).ok, false);
  assert.equal(buildArtexDeployPlan({ redroomBaseUrl: 'https://198.51.100.7/v1' }).ok, false);
  assert.equal(buildArtexDeployPlan({ port: 8787, proxyPort: 8787 }).ok, false);
});

test('ARTEX pack descriptor and status resolve precedence, atomic pack writes, loopback health and no secret leaks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-artex-platform-'));
  try {
    assert.equal(resolveArtexPlatformEnabled({ arcHome: tmp, env: {} }), true);
    assert.equal(resolveArtexPlatformEnabled({ arcHome: tmp, flags: { artex: false }, env: { ARC_ARTEX: '1' } }), false);
    assert.equal(resolveArtexPlatformEnabled({ arcHome: tmp, env: { ARC_ARTEX: '0' } }), false);

    const seenTmp = [];
    const origWrite = fs.writeFileSync;
    fs.writeFileSync = (filePath, ...rest) => {
      if (String(filePath).endsWith('.tmp')) seenTmp.push(path.basename(String(filePath)));
      return origWrite.call(fs, filePath, ...rest);
    };
    let descriptor;
    try {
      descriptor = syncArtexPlatformDescriptor({ arcHome: tmp, enabled: true, env: {} });
      syncArtexPlatformDescriptor({ arcHome: tmp, enabled: false, env: {} });
    } finally {
      fs.writeFileSync = origWrite;
    }
    assert.equal(descriptor.name, 'artex-platform');
    assert.equal(descriptor.version, 'V0.6.5');
    assert.equal(descriptor.role, 'autonomous-red-team-execution');
    assert.equal(descriptor.runtime, 'linux-amd64-postgresql-docker-worker');
    assert.equal(descriptor.enabledByDefault, true);
    assert.ok(descriptor.capabilities.includes('campaign_planning'));
    assert.equal(descriptor.llmBridge.baseUrl, 'http://127.0.0.1:7425/v1');
    assert.equal(seenTmp.length, 2);
    assert.notEqual(seenTmp[0], seenTmp[1]);
    assert.match(seenTmp[0], /^pack\.json\.\d+\.[0-9a-f]{8}\.tmp$/);
    assert.deepEqual(fs.readdirSync(path.join(tmp, 'artex')).filter((n) => n.endsWith('.tmp')), []);
    assert.equal(resolveArtexPlatformEnabled({ arcHome: tmp, env: {} }), false);
    const packInv = readArtexPackInventory(tmp, { env: {} });
    assert.equal(packInv.enabled, false);
    assert.equal(packInv.version, 'V0.6.5');
    assert.equal(packInv.role, 'autonomous-red-team-execution');
    assert.equal(packInv.installed, false);

    fs.mkdirSync(path.join(tmp, 'artex'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'artex', 'runtime.json'), JSON.stringify({
      baseUrl: 'http://198.51.100.7:8787',
      redroomBaseUrl: 'https://198.51.100.7/v1',
      workerSandbox: 'off',
      gate: 'off',
      token: 'runtime-secret-should-not-leak',
    }));
    const statusOffline = await getArtexStatus({
      arcHome: tmp,
      home: tmp,
      env: {},
      probeHealth: false,
    });
    assert.equal(statusOffline.ok, true);
    assert.equal(statusOffline.runtime.baseUrl, 'http://127.0.0.1:8787');
    assert.equal(statusOffline.runtime.nonLoopbackBaseRejected, true);
    assert.equal(statusOffline.runtime.redroomBaseUrl, 'http://127.0.0.1:7425/v1');
    assert.equal(statusOffline.runtime.workerSandbox, 'docker');
    assert.equal(statusOffline.runtime.gate, 'on');
    assert.equal(statusOffline.runtimeWarnings.length, 3);
    assert.ok(statusOffline.runtimeWarnings.some((w) => /runtime\.json requested gate=off; enforced on/.test(w)));
    assert.ok(statusOffline.runtimeWarnings.some((w) => /runtime\.json requested workerSandbox=off; enforced docker/.test(w)));
    assert.equal(JSON.stringify(statusOffline).includes('runtime-secret-should-not-leak'), false);
    assert.equal(statusOffline.health.probed, false);

    syncArtexPlatformDescriptor({ arcHome: tmp, enabled: true, env: {} });
    const statusOnline = await getArtexStatus({
      arcHome: tmp,
      home: tmp,
      env: {},
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, status: 'ok', version: 'V0.6.5' }), { status: 200 }),
    });
    assert.equal(statusOnline.health.probed, true);
    assert.equal(statusOnline.health.reachable, true);
    assert.equal(statusOnline.health.ok, true);
    assert.equal(statusOnline.health.health.version, 'V0.6.5');

    fs.writeFileSync(path.join(tmp, 'artex', 'runtime.json'), JSON.stringify({ baseUrl: 'https://198.51.100.7:8787' }));
    let fetched = '';
    const blocked = await getArtexStatus({
      arcHome: tmp,
      home: tmp,
      env: {},
      fetchImpl: async (url) => { fetched = String(url); return new Response('{}', { status: 200 }); },
    });
    assert.equal(fetched, 'http://127.0.0.1:8787/api/health', 'non-loopback baseUrl must never be probed');
    assert.equal(blocked.runtime.baseUrl, 'http://127.0.0.1:8787');
    assert.equal(readStoredArtexInventory({ arcHome: tmp, home: tmp, env: {} }), null);

    const pack = buildArtexPackDescriptor({ enabled: true });
    assert.equal(pack.name, 'artex-platform');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  'live V0.6.5 extraction-free inventory verifies 29 tools, 48 operational skills, 8 domains, 428 skill docs, 14365 nuclei files and 3 SQLite corpora',
  {
    skip: process.env.ARC_ARTEX_LIVE_TEST !== '1',
    timeout: 180_000,
  },
  async () => {
    assert.equal(fs.existsSync(LIVE_ARCHIVE), true, `missing V0.6.5 archive at ${LIVE_ARCHIVE}`);
    const res = await inspectArtexBundle(LIVE_ARCHIVE, { persist: false });
    assert.equal(res.ok, true);
    assert.equal(res.audit.diskFilesExtracted, 0);
    const inv = res.inventory;
    assert.equal(inv.release.product, 'ARTEX&LLM V0.6.5 刮刮乐学习测试版');
    assert.equal(inv.release.version, 'V0.6.5');
    assert.equal(inv.release.arch, 'linux/amd64');
    assert.equal(inv.release.binarySha256, ARTEX_RELEASE.binarySha256);
    assert.equal(inv.release.binarySha256Matches, true);
    assert.equal(inv.release.matchesExpectedRelease, true);
    assert.equal(inv.archive.sha256, ARTEX_RELEASE.archiveSha256);
    assert.equal(inv.archive.sha256Matches, true);
    assert.equal(inv.archive.bytes, ARTEX_RELEASE.archiveBytes);
    assert.equal(inv.counts.tools, 29);
    assert.equal(inv.counts.operationalSkills, 48);
    assert.equal(inv.counts.domainSkills, 8);
    assert.equal(inv.counts.skillDocs, 428);
    assert.equal(inv.counts.nucleiFiles, 14365);
    assert.equal(inv.counts.sqliteDatabases, 3);
    assert.equal(inv.skillDocs.length, 48);
    assert.ok(inv.provenance.hazardCategories.untrusted_prompt_override_payload >= 1);
    assert.ok(inv.provenance.hazardCategories.agpl_license_contamination >= 1);
    assert.equal(inv.provenance.promptArmorImported, false);
    assert.equal(inv.provenance.executableExtracted, false);
  },
);
