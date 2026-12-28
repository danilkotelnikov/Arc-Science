import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeScientificGates,
  apply,
  appraiseScientificSource,
  clopperPearsonInterval,
  conformalRiskQuantile,
  deliverScientificRecords,
  pairedBootstrapComparison,
} from '../lib/index.js';

const ARXIV_ATOM_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2605.21470v1</id>
    <published>2026-05-24T12:00:00Z</published>
    <title>Agent JIT Compilation for Latency-Optimizing Web Agent Planning</title>
    <summary>Compiles multi-step UI plans into single-roundtrip native execution.</summary>
    <author><name>Winston Chen</name></author>
  </entry>
</feed>`;

test('science_deliver returns R006-verified cammut.library_1m/2 cards for primary databases and refuses Crossref/OpenAlex', async () => {
  const deniedCrossref = await deliverScientificRecords({ source: 'crossref', query: 'protein' });
  assert.equal(deniedCrossref.ok, false);
  assert.equal(deniedCrossref.rule, 'SOURCE_APPRAISAL_OMIT_CROSSREF_OPENALEX');

  const deniedOpenAlex = await deliverScientificRecords({ source: 'openalex', query: 'protein' });
  assert.equal(deniedOpenAlex.ok, false);
  assert.equal(deniedOpenAlex.rule, 'SOURCE_APPRAISAL_OMIT_CROSSREF_OPENALEX');

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('export.arxiv.org')) {
      return new Response(ARXIV_ATOM_FIXTURE, { status: 200 });
    }
    if (u.includes('data.rcsb.org/rest/v1/core/entry/7DF4')) {
      return new Response(
        JSON.stringify({
          struct: { title: 'SARS-CoV-2 Spike complex' },
          exptl: [{ method: 'ELECTRON MICROSCOPY' }],
          rcsb_entry_info: { resolution_combined: [2.9] },
          rcsb_primary_citation: { pdbx_database_id_DOI: '10.1038/s41586-021-03365-x', year: 2021 },
        }),
        { status: 200 },
      );
    }
    if (u.includes('alphafold.ebi.ac.uk/api/prediction/P04637')) {
      return new Response(
        JSON.stringify([
          {
            entryId: 'AF-P04637-F1',
            uniprotDescription: 'Cellular tumor antigen p53',
            organismScientificName: 'Homo sapiens',
            globalMetricValue: 78.4,
            cifUrl: 'https://alphafold.ebi.ac.uk/files/AF-P04637-F1-model_v4.cif',
          },
        ]),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 404 });
  };

  const arxiv = await deliverScientificRecords({ source: 'arxiv', query: '2605.21470' }, { fetchImpl: mockFetch });
  assert.equal(arxiv.ok, true);
  assert.equal(arxiv.count, 1);
  assert.equal(arxiv.cards[0].schema, 'cammut.library_1m/2');
  assert.equal(arxiv.cards[0].identifier, 'arXiv:2605.21470');
  assert.equal(arxiv.cards[0].r006Valid, true);

  const pdb = await deliverScientificRecords({ source: 'pdb', accession: '7df4' }, { fetchImpl: mockFetch });
  assert.equal(pdb.ok, true);
  assert.equal(pdb.cards[0].identifier, '10.1038/s41586-021-03365-x');
  assert.equal(pdb.cards[0].resolutionAngstrom, 2.9);

  const af = await deliverScientificRecords({ source: 'alphafold', accession: 'P04637' }, { fetchImpl: mockFetch });
  assert.equal(af.ok, true);
  assert.equal(af.cards[0].meanPlddt, 78.4);

  // Malformed bioRxiv path-traversal span is rejected before network fetch
  const badBiorxiv = await deliverScientificRecords(
    { source: 'biorxiv', query: '../../etc/passwd' },
    { fetchImpl: mockFetch },
  );
  assert.equal(badBiorxiv.ok, false);
});

test('science_appraise_source enforces zero authority bias, full-text requirement, and decisive fraud rejection', () => {
  const strong = appraiseScientificSource({
    identifier: 'arXiv:2610.14224',
    title: 'Harness Squared',
    fullTextRead: true,
    h_to_m: 'pass',
    m_to_r: 'pass',
    r_to_fig_si: 'pass',
    fraud_clean: 'pass',
    reproducible: 'pass',
    venue: 'Unindexed Preprint',
    impactFactor: 0,
  });
  assert.equal(strong.authorityBiasWeight, 0);
  assert.equal(strong.verdict, 'rely');
  assert.ok(strong.posteriorQ > 0.95);

  // Unread full text is capped at background regardless of famous venue
  const unreadFamous = appraiseScientificSource({
    identifier: '10.1038/famous',
    fullTextRead: false,
    h_to_m: 'pass',
    m_to_r: 'pass',
    r_to_fig_si: 'pass',
    fraud_clean: 'pass',
    reproducible: 'pass',
    venue: 'Nature',
    impactFactor: 64.8,
  });
  assert.equal(unreadFamous.verdict, 'background');

  // Fraud or train-test leakage triggers decisive rejection even when other groups pass
  const fraud = appraiseScientificSource({
    identifier: '10.1234/leaked',
    fullTextRead: true,
    h_to_m: 'pass',
    m_to_r: 'pass',
    r_to_fig_si: 'pass',
    fraud_clean: 'fail',
    reproducible: 'pass',
  });
  assert.equal(fraud.verdict, 'reject');
  assert.equal(fraud.decisiveFail, 'fraud_or_leakage');
  assert.equal(fraud.posteriorQ, 0.01);

  // Unassessed calls (< 3 groups) return insufficient-evidence rather than background
  const sparse = appraiseScientificSource({
    identifier: 'arXiv:2601.00001',
    fullTextRead: true,
    h_to_m: 'pass',
  });
  assert.equal(sparse.verdict, 'insufficient-evidence');

  // Unchecked fraud_clean caps verdict at background even when other 4 groups pass
  const uncheckedFraud = appraiseScientificSource({
    identifier: 'arXiv:2601.00002',
    fullTextRead: true,
    h_to_m: 'pass',
    m_to_r: 'pass',
    r_to_fig_si: 'pass',
    fraud_clean: 'unknown',
    reproducible: 'pass',
  });
  assert.equal(uncheckedFraud.verdict, 'background');
});

test('science_analyze_gates computes exact Clopper-Pearson, conformal quantile, paired bootstrap, anti-masking, transitive split leakage, and Stage-Gate DAG', async () => {
  // Known exact Clopper-Pearson 95% CI for k=8, n=10: [0.443905, 0.974789]
  const cp = clopperPearsonInterval(8, 10, 0.05);
  assert.equal(cp.ok, true);
  assert.ok(Math.abs(cp.lower - 0.443905) < 1e-5, `got lower=${cp.lower}`);
  assert.ok(Math.abs(cp.upper - 0.974789) < 1e-5, `got upper=${cp.upper}`);

  const cpZero = clopperPearsonInterval(0, 20, 0.05);
  assert.equal(cpZero.lower, 0);
  assert.ok(Math.abs(cpZero.upper - 0.168433) < 1e-5);

  // Split conformal quantile for n=19, alpha=0.10 -> ceil(20 * 0.9) = 18th order statistic
  const scores = Array.from({ length: 19 }, (_, i) => (i + 1) * 0.05);
  const conf = conformalRiskQuantile(scores, 0.1);
  assert.equal(conf.ok, true);
  assert.equal(conf.rank, 18);
  assert.equal(conf.quantile, 0.9);

  // Paired bootstrap detects clear positive separation
  const boot = pairedBootstrapComparison(
    [0.91, 0.89, 0.93, 0.9, 0.92, 0.94, 0.88, 0.91],
    [0.71, 0.7, 0.73, 0.69, 0.72, 0.74, 0.68, 0.71],
    { resamples: 1000, seed: 42 },
  );
  assert.equal(boot.ok, true);
  assert.ok(boot.ciLower > 0.15);
  assert.ok(boot.pValue < 0.02);

  // Anti-masking subset audit rejects high composite score when generated subset fails or is omitted
  const masked = analyzeScientificGates({
    kind: 'anti_masking_subset',
    compositeScore: 0.96,
    generatedSubsetScore: 0.41,
    clampedFraction: 0.88,
    minSubsetScore: 0.7,
  });
  assert.equal(masked.ok, false);
  assert.ok(masked.inflationGap > 0.5);

  // Transitive split-leakage audit catches training <-> unassigned <-> testing synonyms and rejects unknown split labels
  const leak = analyzeScientificGates({
    kind: 'split_leakage',
    splits: { p_train: 'training', p_bridge: 'unassigned', p_test: 'testing', p_clean: 'eval' },
    edges: [
      ['p_train', 'p_bridge'],
      ['p_bridge', 'p_test'],
    ],
  });
  assert.equal(leak.ok, false);
  assert.equal(leak.leakingComponentCount, 1);

  const typoSplit = analyzeScientificGates({
    kind: 'split_leakage',
    splits: { p1: 'trn_typo', p2: 'test' },
    edges: [['p1', 'p2']],
  });
  assert.equal(typoSplit.ok, false);
  assert.ok(String(typoSplit.error).includes('unknown split label'));

  // Stage-Gate DAG blocks G-FIG when upstream G-EVAL or G-SIM has not passed or bare 'exempt' lacks reason
  const dagBlocked = analyzeScientificGates({
    kind: 'stage_gate_dag',
    targetStage: 'G-FIG',
    stages: { 'G-CODE': 'pass', 'G-DATA': 'pass', 'G-TRAIN': 'pass', 'G-EVAL': 'failed', 'G-SIM': 'pending' },
  });
  assert.equal(dagBlocked.ok, false);
  assert.equal(dagBlocked.rule, 'SCI-STAGE-ORDER-DENY');
  assert.equal(dagBlocked.unmetUpstream.length, 2);

  const bareExempt = analyzeScientificGates({
    kind: 'stage_gate_dag',
    targetStage: 'G-FIG',
    stages: { 'G-CODE': 'pass', 'G-DATA': 'pass', 'G-TRAIN': 'pass', 'G-EVAL': 'pass', 'G-SIM': 'exempt' },
  });
  assert.equal(bareExempt.ok, false);
  assert.equal(bareExempt.unmetUpstream[0].status, 'exempt_missing_reason');

  const structuredExempt = analyzeScientificGates({
    kind: 'stage_gate_dag',
    targetStage: 'G-FIG',
    stages: {
      'G-CODE': 'pass',
      'G-DATA': 'pass',
      'G-TRAIN': 'pass',
      'G-EVAL': 'pass',
      'G-SIM': { status: 'exempt', reason: 'Pure static corpus benchmark without MD stage' },
    },
  });
  assert.equal(structuredExempt.ok, true);

  // Host Cordis context (via arc-molecullage or arc-core includeScienceTools) receives all 3 science tools
  const defs = [];
  apply({ tools: { register: (d) => defs.push(d), schemas: () => defs } }, { updater: false, includeScienceTools: true });
  for (const name of ['science_deliver', 'science_appraise_source', 'science_analyze_gates']) {
    assert.equal(defs.some((d) => d.name === name), true, `missing ${name}`);
  }
  const molDefs = [];
  const { apply: applyMolecullage } = await import('../../arc-molecullage/lib/index.js');
  applyMolecullage({ tools: { register: (d) => molDefs.push(d) } });
  assert.deepEqual(molDefs.map((d) => d.name), [
    'science_deliver',
    'science_appraise_source',
    'science_analyze_gates',
  ]);
});
