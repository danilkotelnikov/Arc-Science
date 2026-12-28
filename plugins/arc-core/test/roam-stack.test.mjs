import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIsolatedWidgetEnvelope,
  buildRoamToolDefinitions,
  createCodeModeBroker,
  createHarnessDocsCatalog,
  createPlacesAuthority,
  createPluginApplyEngine,
  createReviewBatcher,
  createSanitizedHandoff,
  createSessionSearchIndex,
  createSessionWorkerSupervisor,
  createTerminalKeeper,
  createWidgetErrorCollector,
  deriveKeptThingId,
} from '../lib/roam-stack.js';

const FAKE_SECRET = ['sk', '-ROAMTEST1234567890abcdefghij'].join('');

test('CodeMode lazy api() isolates namespaces, omits intermediates, redacts output, and blocks host globals', async () => {
  const broker = createCodeModeBroker({
    namespaces: {
      library: [
        {
          name: 'search',
          description: 'Search papers',
          taint: 'untrusted_web',
          execute: async () => [
            { id: 'p1', keep: true, note: 'valid' },
            { id: 'p2', keep: false, secret: FAKE_SECRET, pad: 'x'.repeat(250) },
          ],
        },
      ],
      admin: [
        {
          name: 'wipe',
          description: 'Admin op',
          taint: 'secret_risk',
          execute: async () => ({ wiped: true }),
        },
      ],
    },
    limits: { maxNestedCalls: 4, timeoutMs: 2000, maxReturnBytes: 4096 },
  });

  assert.equal(broker.api('admin', ['library']).code, 'denied');
  assert.equal(broker.api('unknown', ['library']).code, 'denied');
  assert.equal(broker.api('library', ['library']).ok, true);

  const res = await broker.executeScript({
    allowedNamespaces: ['library'],
    initialTaint: 'clean',
    code: `
      const meta = api('library');
      if (!meta.ok) throw new Error('missing library');
      const hasProcess = typeof process !== 'undefined';
      const rows = await tools.library.search({ q: 'conformal' });
      const kept = rows.filter(r => r.keep).map(r => r.id);
      return { kept, hasProcess };
    `,
  });

  assert.equal(res.ok, true);
  assert.deepEqual(JSON.parse(res.returned), { kept: ['p1'], hasProcess: false });
  assert.equal(res.callCount, 1);
  assert.equal(res.taint, 'untrusted_web');
  assert.ok(res.omittedIntermediateBytes > 200);
  assert.equal(res.receipts.length, 1);
  assert.ok(!res.returned.includes(FAKE_SECRET));

  const blocked = await broker.executeScript({
    allowedNamespaces: ['library'],
    code: `return await tools.admin.wipe({});`,
  });
  assert.equal(blocked.ok, false);

  const escapeAttempt = await broker.executeScript({
    allowedNamespaces: ['library'],
    code: `const F = api.constructor; return F('return process.env')();`,
  });
  assert.equal(escapeAttempt.ok, false);
  assert.match(escapeAttempt.error, /Code generation/i);
});

test('Places authority enforces no-existence-oracle denials, timed Elevations, and Kept locks', () => {
  const auth = createPlacesAuthority();
  auth.addPlace({ id: 'global', parentId: null, kind: 'global' });
  auth.addPlace({ id: 'proj', parentId: 'global', kind: 'project' });
  auth.addPlace({ id: 'sess', parentId: 'proj', kind: 'session' });

  const policyId = deriveKeptThingId('default', 'policy', 'r007');
  assert.equal(policyId, deriveKeptThingId('default', 'policy', 'r007'));
  auth.putThing({ id: policyId, placeId: 'global', kind: 'policy', keptLayer: 'device_policy' });
  assert.equal(auth.removeThing(policyId).code, 'kept_stays');

  auth.putThing({ id: 'doc-proj', placeId: 'proj', kind: 'doc' });
  auth.putThing({ id: 'doc-sess', placeId: 'sess', kind: 'doc' });

  const agent = { kind: 'session_agent', id: 'a1', sessionPlaceId: 'sess' };
  assert.equal(auth.authorizeThing(agent, 'doc-sess', 'write', 100).ok, true);
  assert.equal(auth.authorizeThing(agent, 'doc-proj', 'write', 100).code, 'denied');
  assert.equal(auth.authorizeThing(agent, 'missing-doc', 'write', 100).code, 'denied');

  auth.elevate({ id: 'ev1', principal: agent, placeId: 'proj', rung: 'admin', expiresAtMs: 500 });
  assert.equal(auth.authorizeThing(agent, 'doc-proj', 'manage', 200).ok, true);
  assert.equal(auth.authorizeThing(agent, 'doc-proj', 'manage', 500).code, 'denied');
  assert.equal(auth.takeBack('ev1'), true);
  assert.equal(auth.authorizeThing(agent, 'doc-proj', 'manage', 200).code, 'denied');

  auth.deny('proj', agent);
  assert.equal(auth.authorizeThing(agent, 'doc-sess', 'read', 200).code, 'denied');

  // S-M2: Private leaf place blocks ancestor grants at depth 0.
  assert.equal(auth.addPlace({ id: 'priv', parentId: 'proj', kind: 'session', isPrivate: true }).ok, true);
  auth.putThing({ id: 'doc-priv', placeId: 'priv', kind: 'doc' });
  const peer = { kind: 'user', id: 'u-peer' };
  auth.setRole('global', peer, 'editor');
  assert.equal(auth.authorizeThing(peer, 'doc-priv', 'read', 200).code, 'denied');

  // S-M3: Cycle rejection prevents hangs.
  assert.equal(auth.addPlace({ id: 'global', parentId: 'proj', kind: 'global' }).code, 'place_cycle');

  // S-M4: DevicePolicy overwrite rejected even with matching keptLayer.
  assert.equal(
    auth.putThing({ id: policyId, placeId: 'proj', kind: 'policy', keptLayer: 'device_policy' }).code,
    'kept_stays',
  );
  assert.equal(auth.setRoleAs(peer, 'priv', peer, 'admin', 200).code, 'denied');
});

test('SQLite FTS5 session search scrubs secrets, omits thought_signature, and rebuilds deterministically', () => {
  const idx = createSessionSearchIndex();
  try {
    const records = [
      { sessionId: 's1', recordId: 'r1', kind: 'thought_signature', text: 'conformal hidden sig' },
      { sessionId: 's1', recordId: 'r1b', kind: 'private-reasoning', text: 'conformal hidden variant' },
      { sessionId: 's1', recordId: 'r1c', kind: 'credentials', text: 'conformal creds' },
      { sessionId: 's1', recordId: 'r2', kind: 'message', text: `conformal quantile key=${FAKE_SECRET}` },
      { sessionId: 's2', recordId: 'r3', kind: 'claim', text: 'conformal conformal risk bound' },
    ];
    idx.rebuild(records);
    const hits1 = idx.search('conformal', { limit: 10 });
    assert.equal(hits1.length, 2);
    assert.ok(hits1.every((h) => h.recordId !== 'r1' && h.recordId !== 'r1b' && h.recordId !== 'r1c'));
    assert.ok(hits1.every((h) => !h.snippet.includes(FAKE_SECRET)));
    const scopedHits = idx.search('conformal', { limit: 10, sessionId: 's1' });
    assert.equal(scopedHits.length, 1);
    assert.equal(scopedHits[0].sessionId, 's1');

    idx.rebuild(records);
    const hits2 = idx.search('conformal', { limit: 10 });
    assert.deepEqual(hits1, hits2);
  } finally {
    idx.close();
  }

  const handoff = createSanitizedHandoff({
    sourceSession: 's-104',
    revision: 7,
    goal: `Verify token=${FAKE_SECRET}`,
    openClaims: ['c-1'],
  });
  assert.equal(handoff.transfersPermissions, false);
  assert.equal(handoff.transfersCredentials, false);
  assert.equal(handoff.transfersElevations, false);
  assert.ok(!handoff.goal.includes(FAKE_SECRET));
});

test('ReviewBatcher, WidgetHost, ErrorCollector, and DocsCatalog satisfy invariants', () => {
  const batcher = createReviewBatcher();
  batcher.addDraft({ id: 'd1', artifactId: 'a1', baseRevision: 'v1', surface: 'markdown', body: 'Fix table' });
  batcher.addDraft({ id: 'd2', artifactId: 'a1', baseRevision: 'v1', surface: 'vcs', body: 'Check diff' });
  assert.equal(batcher.submitBatch('a1', 'v2').code, 'stale_anchor_conflict');
  assert.equal(batcher.count(), 2);
  const batch = batcher.submitBatch('a1', 'v1');
  assert.equal(batch.ok, true);
  assert.equal(batch.commentIds.length, 2);

  const env = buildIsolatedWidgetEnvelope({ widgetId: 'chart_1', revision: 2, html: '<p>ok</p>' });
  const envColliding = buildIsolatedWidgetEnvelope({ widgetId: 'chart1', revision: 2, html: '<p>ok</p>' });
  assert.match(env.origin, /^arc-widget:\/\/chart1-[0-9a-f]{8}-r2\.sandbox\.invalid$/);
  assert.notEqual(env.origin, envColliding.origin);
  assert.ok(env.csp.includes("default-src 'none'"));
  assert.equal(env.downloadRequiresConsent, true);

  const errs = createWidgetErrorCollector();
  errs.record({ widgetId: 'chart_1', revision: 2, reporter: `viewer ${FAKE_SECRET}`, error: `err ${FAKE_SECRET}` });
  const drained = errs.drain();
  assert.equal(drained.length, 1);
  assert.ok(!drained[0].message.includes(FAKE_SECRET));
  assert.ok(!drained[0].reporter.includes(FAKE_SECRET));

  const docs = createHarnessDocsCatalog([
    { id: 'arc:roam', title: 'Roam', markdown: '# Intro\nHello\n\n## CodeMode\napi() details\n' },
  ]);
  assert.deepEqual(docs.readDoc({ doc: 'arc:roam', outline: true }).outline, ['Intro', 'CodeMode']);
  assert.equal(docs.readDoc({ doc: 'arc:roam', section: 'codemode' }).body, 'api() details');
  assert.equal(buildRoamToolDefinitions().length, 5);
});

test('dual-surface SessionWorkerSupervisor, TerminalKeeper, and PluginApplyEngine match Rust invariants', () => {
  const sup = createSessionWorkerSupervisor({ maxRestarts: 1 });
  sup.spawnOrAttach('s1', 10);
  sup.spawnOrAttach('s2', 10);
  assert.equal(sup.retrySession('s2', 15).code, 'already_running');
  assert.equal(sup.recordCrash('s1').state, 'crashed');
  assert.equal(sup.stateOf('s2'), 'running');
  assert.equal(sup.retrySession('s1', 20).ok, true);
  assert.equal(sup.recordCrash('s1').state, 'crashed');
  assert.equal(sup.retrySession('s1', 30).code, 'restart_limit_exceeded');
  assert.deepEqual(sup.hibernateIdle(1000, 500), ['s2']);

  const keeper = createTerminalKeeper();
  keeper.openTerminal('t1', 'sess', 2);
  const pfx = ['sk', '-ABCD'].join('');
  const sfx = 'EF1234567890abcd';
  assert.equal(keeper.appendOutput('t1', `tok=${pfx}`).ok, true);
  assert.equal(keeper.appendOutput('t1', sfx).ok, true);
  const joined = keeper.reconnectSince('t1', 0).chunks.map((c) => c.text).join('');
  assert.equal(joined.includes(`${pfx}${sfx}`), false, 'cross-chunk secret must be redacted');

  const auth = createPlacesAuthority();
  auth.addPlace({ id: 'sess', parentId: null, kind: 'session', isPrivate: true });
  const peer = { kind: 'user', id: 'viewer-a' };
  assert.equal(keeper.reconnectAuthorized(auth, peer, 't1', 0, 100).code, 'denied');
  keeper.appendOutput('t1', 'line-3');
  const agent = { kind: 'session_agent', id: 'a1', sessionPlaceId: 'sess' };
  const rec = keeper.reconnectAuthorized(auth, agent, 't1', 0, 100);
  assert.equal(rec.ok, true);
  assert.equal(rec.gapDetected, true);
  assert.equal(rec.chunks.length, 2);

  const apply = createPluginApplyEngine(['arc-core']);
  const pinned = apply.pinSession('s1');
  const baseRes = apply.applyGeneration({ nextGenId: 2, plugins: ['arc-core'], baseChangedFiles: ['native/arc-runtime/src/lib.rs'], healthOk: true });
  assert.equal(baseRes.committed, false);
  assert.equal(baseRes.restartNeeded, true);
  const failRes = apply.applyGeneration({ nextGenId: 2, plugins: ['arc-core'], healthOk: false });
  assert.equal(failRes.committed, false);
  assert.equal(failRes.rolledBackFrom, 2);
  const okRes = apply.applyGeneration({ nextGenId: 3, plugins: ['arc-core', 'arc-offsec'], healthOk: true });
  assert.equal(okRes.committed, true);
  assert.equal(okRes.activeGeneration, 3);
  assert.equal(apply.applyGeneration({ nextGenId: 2, plugins: ['evil'], healthOk: true }).committed, false);
  assert.equal(okRes.pinnedSessions.s1, pinned);
  assert.deepEqual(apply.pluginsForSession('s1'), ['arc-core']);
});
