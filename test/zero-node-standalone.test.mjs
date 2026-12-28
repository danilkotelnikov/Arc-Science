import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = process.platform === 'win32' ? '.exe' : '';
const releaseDir = path.join(repoRoot, 'build', 'cargo-target', 'release');
const arcBin = path.join(releaseDir, `arc${ext}`);
const archerBin = path.join(releaseDir, `archer${ext}`);

function stripNodeFromPath(rawPath = process.env.PATH || '') {
  const sep = process.platform === 'win32' ? ';' : ':';
  return rawPath
    .split(sep)
    .filter((entry) => entry && !/(?:^|[\\/])(?:nodejs|nvm|fnm|volta|npm|node)(?:[\\/]|$)/i.test(entry))
    .join(sep);
}

function runNoNode(bin, args, opts = {}) {
  const cleanEnv = { ...process.env, PATH: stripNodeFromPath(process.env.PATH || '') };
  return spawnSync(bin, args, {
    cwd: repoRoot,
    env: cleanEnv,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    ...opts,
  });
}

const requireRelease = process.env.ARC_REQUIRE_RELEASE_BIN === '1';

test('standalone release arc.exe and archer.exe operate with Node and npm stripped from PATH', (t) => {
  if (!fs.existsSync(arcBin) || !fs.existsSync(archerBin)) {
    if (requireRelease) {
      assert.fail(`missing release binary: arc=${fs.existsSync(arcBin)}, archer=${fs.existsSync(archerBin)}`);
    }
    t.skip('release binaries not built yet; set ARC_REQUIRE_RELEASE_BIN=1 after rust-dist --release');
    return;
  }

  const ver = runNoNode(arcBin, ['version']);
  assert.equal(ver.status, 0, ver.stderr);
  const verJson = JSON.parse(ver.stdout.trim());
  assert.equal(verJson.name, 'arc');
  assert.equal(verJson.dsh_dependency, false);

  const tgts = runNoNode(arcBin, ['targets']);
  assert.equal(tgts.status, 0, tgts.stderr);
  assert.equal(JSON.parse(tgts.stdout.trim()).length, 5);

  const st = runNoNode(arcBin, ['selftest']);
  assert.equal(st.status, 0, st.stderr);
  assert.equal(JSON.parse(st.stdout.trim()).ok, true);

  const doc = runNoNode(arcBin, ['doctor', repoRoot]);
  assert.equal(doc.status, 0, doc.stdout + doc.stderr);
  const docJson = JSON.parse(doc.stdout.trim());
  assert.equal(docJson.ok, true);
  assert.ok(docJson.checks.some((c) => c.id === 'D-CAMPAIGN-07' && c.ok === true));
  assert.ok(docJson.checks.some((c) => c.id === 'D-RELEASE-1_0' && c.ok === true));

  const pol = runNoNode(arcBin, ['policy', '--json']);
  assert.equal(pol.status, 0, pol.stderr);
  assert.match(JSON.parse(pol.stdout.trim()).cachePrefixDigest, /^sha256:[0-9a-f]{64}$/);

  const pace = runNoNode(arcBin, ['pace-bench', '--json']);
  assert.equal(pace.status, 0, pace.stderr);
  const paceJson = JSON.parse(pace.stdout.trim());
  assert.equal(paceJson.ok, true);
  assert.equal(paceJson.parity_bloat_rejected, true);
  assert.equal(paceJson.paired_gain_accepted, true);

  const bm = runNoNode(arcBin, ['bench-models', '--iters', '1000', '--json']);
  assert.equal(bm.status, 0, bm.stdout + bm.stderr);
  const bmJson = JSON.parse(bm.stdout.trim());
  assert.equal(bmJson.ok, true);
  assert.equal(bmJson.safety_refusal_mode, false);
  assert.equal(bmJson.gate_outcome_sample, 'route_sandbox_lane');
  assert.ok(bmJson.resmlp_ops_per_sec > 1000);
  assert.ok(bmJson.memory_ops_per_sec > 1000);

  const relay = runNoNode(arcBin, ['relay-selftest']);
  assert.equal(relay.status, 0, relay.stderr);
  const relayJson = JSON.parse(relay.stdout.trim());
  assert.equal(relayJson.ok, true);
  assert.equal(relayJson.zero_cookies, true);

  const cyrScope = 'C:\\Users\\user\\Projects\\\u0414\u043e\u043a\u0443\u043c\u0435\u043d\u0442\u044b\\Workspace';
  const cyrTarget = `${cyrScope}\\8ug5`;
  const pfOk = runNoNode(arcBin, ['offsec-preflight', cyrTarget, cyrScope]);
  assert.equal(pfOk.status, 0, pfOk.stdout + pfOk.stderr);
  assert.equal(JSON.parse(pfOk.stdout.trim()).allowed, true);

  const pfTrav = runNoNode(arcBin, ['offsec-preflight', `${cyrScope}\\..\\secret`, cyrScope]);
  assert.equal(pfTrav.status, 1);
  assert.equal(JSON.parse(pfTrav.stdout.trim()).allowed, false);

  const pfExt = runNoNode(arcBin, ['offsec-preflight', 'https://evil.example', cyrScope]);
  assert.equal(pfExt.status, 1);
  assert.equal(JSON.parse(pfExt.stdout.trim()).allowed, false);

  const mcp = runNoNode(archerBin, ['mcp'], {
    input: [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ].join('\n') + '\n',
  });
  assert.equal(mcp.status, 0, mcp.stderr);
  const lines = mcp.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length >= 2);
  const tools = JSON.parse(lines[1])?.result?.tools || [];
  assert.ok(tools.length >= 12, `expected >= 12 MCP tools, got ${tools.length}`);
});
