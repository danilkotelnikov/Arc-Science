/**
 * Scientific information delivery, zero-authority-bias forensic source appraisal,
 * and physical/statistical validity gates for Arc Harness (`0.8.0`).
 *
 * Implements:
 * 1. `deliverScientificRecords` (`science_deliver`): SSRF-safe primary delivery across
 *    arXiv, Europe PMC, PubMed, bioRxiv/medRxiv, RCSB PDB, AlphaFold DB, UniProtKB,
 *    PubChem, ChEMBL, and ClinicalTrials.gov, emitting SHA-256 `cammut.library_1m/2` cards
 *    with R006 identifiers while explicitly rejecting Crossref/OpenAlex verification queries.
 * 2. `appraiseScientificSource` (`science_appraise_source`): zero-authority-bias tree-decision
 *    log-odds scorer (`venuePrestigeWeight: 0`, 5 evidence groups `h_to_m`, `m_to_r`,
 *    `r_to_fig_si`, decisive `fraud_clean`, `reproducible`).
 * 3. `analyzeScientificGates` (`science_analyze_gates`): exact Clopper-Pearson binomial CI,
 *    leakage-free finite-sample conformal risk quantile (`arXiv:2612.27189`), seeded paired
 *    bootstrap CI & p-value, anti-masking generated-subset vs clamped-context audit,
 *    union-find connected-component split-leakage detector, and `.arc-gates.json` Stage-Gate DAG check.
 */
import crypto from 'node:crypto';
import { redactSecrets } from './memory-policy.js';

const ALLOWED_SCIENTIFIC_HOSTS = new Set([
  'export.arxiv.org',
  'www.ebi.ac.uk',
  'eutils.ncbi.nlm.nih.gov',
  'api.biorxiv.org',
  'data.rcsb.org',
  'alphafold.ebi.ac.uk',
  'rest.uniprot.org',
  'pubchem.ncbi.nlm.nih.gov',
  'clinicaltrials.gov',
]);

const MAX_SCIENCE_RESPONSE_BYTES = 8 * 1024 * 1024;

const SPLIT_LABEL_ALIASES = Object.freeze({
  train: 'train',
  training: 'train',
  val: 'val',
  valid: 'val',
  validation: 'val',
  dev: 'val',
  test: 'test',
  testing: 'test',
  eval: 'test',
  holdout: 'holdout',
  bridge: 'bridge',
  unassigned: 'bridge',
  pool: 'bridge',
});

export const CANONICAL_STAGE_GATE_ORDER = Object.freeze([
  'G-CODE',
  'G-DATA',
  'G-TRAIN',
  'G-EVAL',
  'G-SIM',
  'G-FIG',
  'G-DOC',
  'G-RELEASE',
]);

function romanToday(date = new Date()) {
  const romans = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];
  const d = date.getUTCDate();
  const m = romans[date.getUTCMonth()] || 'XII';
  const y = date.getUTCFullYear();
  return `${d}.${m}.${y}`;
}

export function isValidR006Identifier(identifier, identifierKind) {
  const id = String(identifier || '').trim();
  if (!id) return false;
  switch (identifierKind) {
    case 'doi':
      return /^10\.\d{4,9}\/[-._;()/:A-Z0-9]+$/i.test(id);
    case 'pmid':
      return /^PMID:\d{1,10}$/i.test(id);
    case 'arxiv':
      return /^arXiv:(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?$/i.test(id);
    case 'url': {
      try {
        const u = new URL(id);
        return u.protocol === 'https:' && Boolean(u.hostname) && u.pathname.length > 1;
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
}

function buildLibraryCard({ source, identifier, identifierKind, title, summary, url, authors = [], year = null, extra = {} }) {
  const cleanTitle = redactSecrets(String(title || '').replace(/\s+/g, ' ').trim()).clean;
  const cleanSummary = redactSecrets(String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 1200)).clean;
  const digest = crypto
    .createHash('sha256')
    .update(`${source}|${identifier}|${cleanTitle}`)
    .digest('hex');
  return {
    schema: 'cammut.library_1m/2',
    cardId: `lib1m-${digest.slice(0, 16)}`,
    sha256: digest,
    source,
    identifier,
    identifierKind,
    r006Valid: isValidR006Identifier(identifier, identifierKind),
    title: cleanTitle,
    authors: Array.isArray(authors) ? authors.slice(0, 12).map((a) => String(a).trim()).filter(Boolean) : [],
    year,
    summary: cleanSummary,
    url: String(url || ''),
    retrievedRoman: romanToday(),
    ...extra,
  };
}

function assertAllowedScientificUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid scientific endpoint URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Scientific delivery requires credential-free HTTPS URL: ${rawUrl}`);
  }
  if (!ALLOWED_SCIENTIFIC_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Host '${parsed.hostname}' is outside the primary scientific endpoint allowlist`);
  }
  return parsed.toString();
}

async function fetchTextSafe(rawUrl, { fetchImpl = globalThis.fetch, timeoutMs = 15000, accept = 'application/json' } = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation is not available');
  }
  const url = assertAllowedScientificUrl(rawUrl);
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: {
      accept,
      'user-agent': 'ArcHarness-ScienceStack/0.8.0',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(Math.max(1000, Math.min(timeoutMs, 30000))),
  });
  if (!res || !res.ok) {
    throw new Error(`Scientific endpoint ${url} returned HTTP ${res ? res.status : 'error'}`);
  }
  const declaredLen = Number.parseInt(String(res.headers?.get?.('content-length') || ''), 10);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_SCIENCE_RESPONSE_BYTES) {
    throw new Error(`Scientific endpoint ${url} exceeds ${MAX_SCIENCE_RESPONSE_BYTES} byte response cap`);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_SCIENCE_RESPONSE_BYTES) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel errors
          }
          throw new Error(`Scientific endpoint ${url} exceeded ${MAX_SCIENCE_RESPONSE_BYTES} byte stream cap`);
        }
        chunks.push(Buffer.from(value));
      }
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const txt = await res.text();
  if (Buffer.byteLength(txt, 'utf8') > MAX_SCIENCE_RESPONSE_BYTES) {
    throw new Error(`Scientific endpoint ${url} exceeded ${MAX_SCIENCE_RESPONSE_BYTES} byte response cap`);
  }
  return txt;
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function parseArxivAtomXml(xmlText, limit = 5) {
  const entries = String(xmlText || '').split('<entry>').slice(1, limit + 1);
  const cards = [];
  for (const chunk of entries) {
    const body = chunk.split('</entry>')[0] || '';
    const tag = (name) => {
      const m = body.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i'));
      return m ? decodeXmlEntities(m[1]).replace(/\s+/g, ' ').trim() : '';
    };
    const rawId = tag('id');
    const idMatch = rawId.match(/arxiv\.org\/abs\/([^\s?#<]+)/i);
    const arxivId = idMatch ? `arXiv:${idMatch[1].replace(/v\d+$/i, '')}` : rawId;
    const title = tag('title');
    const summary = tag('summary');
    const published = tag('published');
    const doi = tag('arxiv:doi');
    const year = published ? Number.parseInt(published.slice(0, 4), 10) || null : null;
    const authors = [...body.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/gi)].map((m) =>
      decodeXmlEntities(m[1]).trim(),
    );
    if (!title && !arxivId) continue;
    cards.push(
      buildLibraryCard({
        source: 'arxiv',
        identifier: doi ? `10.${doi.replace(/^10\./, '')}` : arxivId,
        identifierKind: doi ? 'doi' : 'arxiv',
        title,
        summary,
        url: rawId || `https://arxiv.org/abs/${arxivId.replace(/^arXiv:/i, '')}`,
        authors,
        year,
        extra: { arxivId, ...(doi ? { doi } : {}) },
      }),
    );
  }
  return cards;
}

/**
 * Primary scientific literature and biomolecular record delivery (`science_deliver`).
 */
export async function deliverScientificRecords(
  {
    source = 'europe_pmc',
    query = '',
    accession = '',
    limit = 5,
    interval = '',
  } = {},
  opts = {},
) {
  const normSource = String(source || '').trim().toLowerCase().replace(/-/g, '_');
  const cap = Math.max(1, Math.min(25, Number.parseInt(String(limit || 5), 10) || 5));

  if (normSource === 'crossref' || normSource === 'openalex') {
    return {
      ok: false,
      rule: 'SOURCE_APPRAISAL_OMIT_CROSSREF_OPENALEX',
      error:
        'Crossref and OpenAlex metadata queries are omitted from scientific source verification under source-appraisal policy. Query primary sources: arxiv, europe_pmc, pubmed, biorxiv, medrxiv, pdb, alphafold, uniprot, pubchem, chembl, or clinical_trials.',
    };
  }

  const q = String(query || accession || '').trim();
  if (!q) {
    return { ok: false, error: 'query or accession is required' };
  }

  try {
    let cards = [];
    switch (normSource) {
      case 'arxiv': {
        const cleanQ = q.replace(/^arXiv:/i, '').trim();
        const url = /^\d{4}\.\d{4,5}(v\d+)?$/.test(cleanQ)
          ? `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(cleanQ)}`
          : `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(cleanQ)}&max_results=${cap}`;
        const xml = await fetchTextSafe(url, { ...opts, accept: 'application/atom+xml,text/xml' });
        cards = parseArxivAtomXml(xml, cap);
        break;
      }
      case 'europe_pmc':
      case 'europepmc': {
        const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(q)}&format=json&resultType=core&pageSize=${cap}`;
        const data = JSON.parse(await fetchTextSafe(url, opts));
        const list = Array.isArray(data?.resultList?.result) ? data.resultList.result : [];
        cards = list.slice(0, cap).map((r) => {
          const doi = r.doi ? String(r.doi).trim() : '';
          const pmid = r.pmid ? `PMID:${String(r.pmid).trim()}` : '';
          const identifier = doi || pmid || String(r.id || '');
          const identifierKind = doi ? 'doi' : pmid ? 'pmid' : 'url';
          return buildLibraryCard({
            source: 'europe_pmc',
            identifier,
            identifierKind,
            title: r.title || '',
            summary: r.abstractText || `${r.journalTitle || ''} (${r.pubYear || ''})`,
            url: r.pmcid
              ? `https://europepmc.org/article/PMC/${r.pmcid}`
              : r.pmid
                ? `https://pubmed.ncbi.nlm.nih.gov/${r.pmid}/`
                : 'https://europepmc.org/',
            authors: typeof r.authorString === 'string' ? r.authorString.split(',').map((s) => s.trim()) : [],
            year: Number.parseInt(String(r.pubYear || ''), 10) || null,
            extra: {
              pmid: r.pmid || null,
              pmcid: r.pmcid || null,
              doi: doi || null,
              isOpenAccess: r.isOpenAccess === 'Y',
            },
          });
        });
        break;
      }
      case 'pubmed': {
        const cleanPmid = q.replace(/^PMID:/i, '').trim();
        let ids = [];
        if (/^\d{4,10}$/.test(cleanPmid)) {
          ids = [cleanPmid];
        } else {
          const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=${cap}&term=${encodeURIComponent(q)}`;
          const searchJson = JSON.parse(await fetchTextSafe(searchUrl, opts));
          ids = Array.isArray(searchJson?.esearchresult?.idlist)
            ? searchJson.esearchresult.idlist.slice(0, cap)
            : [];
        }
        if (ids.length > 0) {
          const sumUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=${encodeURIComponent(ids.join(','))}`;
          const sumJson = JSON.parse(await fetchTextSafe(sumUrl, opts));
          const resObj = sumJson?.result || {};
          for (const id of ids) {
            const item = resObj[id];
            if (!item || typeof item !== 'object') continue;
            const artIds = Array.isArray(item.articleids) ? item.articleids : [];
            const doiEntry = artIds.find((a) => a.idtype === 'doi');
            const pmid = `PMID:${id}`;
            cards.push(
              buildLibraryCard({
                source: 'pubmed',
                identifier: pmid,
                identifierKind: 'pmid',
                title: item.title || '',
                summary: `${item.fulljournalname || item.source || ''} (${item.pubdate || ''})`,
                url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
                authors: Array.isArray(item.authors) ? item.authors.map((a) => a.name) : [],
                year: Number.parseInt(String(item.pubdate || '').slice(0, 4), 10) || null,
                extra: { pmid, doi: doiEntry?.value || null },
              }),
            );
          }
        }
        break;
      }
      case 'biorxiv':
      case 'medrxiv': {
        const cleanDoi = q.replace(/^doi:/i, '').trim();
        const isInterval = (s) => /^\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}$/.test(s);
        const isDoi = (s) => !s.includes('..') && /^10\.\d{4,9}\/[A-Za-z0-9._;()/:+-]+$/.test(s);
        const span = interval && isInterval(interval)
          ? interval
          : isInterval(cleanDoi) || isDoi(cleanDoi)
            ? cleanDoi
            : '';
        if (!span) {
          return {
            ok: false,
            error: `${normSource} delivery requires a YYYY-MM-DD/YYYY-MM-DD interval or a valid DOI (10.xxxx/...)`,
          };
        }
        const url = `https://api.biorxiv.org/details/${normSource}/${span}/0/json`;
        const data = JSON.parse(await fetchTextSafe(url, opts));
        const coll = Array.isArray(data?.collection) ? data.collection : [];
        cards = coll.slice(0, cap).map((r) =>
          buildLibraryCard({
            source: normSource,
            identifier: r.doi || '',
            identifierKind: 'doi',
            title: r.title || '',
            summary: r.abstract || '',
            url: r.doi ? `https://doi.org/${r.doi}` : `https://www.${normSource}.org/`,
            authors: typeof r.authors === 'string' ? r.authors.split(';').map((s) => s.trim()) : [],
            year: Number.parseInt(String(r.date || '').slice(0, 4), 10) || null,
            extra: { category: r.category || null, version: r.version || null },
          }),
        );
        break;
      }
      case 'pdb':
      case 'rcsb_pdb': {
        const pdbId = q.trim().toUpperCase();
        if (!/^(?:[A-Z0-9]{4}|PDB_[A-Z0-9]{8})$/.test(pdbId)) {
          return { ok: false, error: 'pdb delivery requires a 4-character or extended PDB_xxxxxxxx accession ID (e.g. 7DF4)' };
        }
        const url = `https://data.rcsb.org/rest/v1/core/entry/${encodeURIComponent(pdbId)}`;
        const entry = JSON.parse(await fetchTextSafe(url, opts));
        const primaryCit = Array.isArray(entry?.rcsb_primary_citation)
          ? entry.rcsb_primary_citation[0]
          : entry?.rcsb_primary_citation || {};
        const doi = primaryCit?.pdbx_database_id_DOI || '';
        const resArr = entry?.rcsb_entry_info?.resolution_combined;
        const resolutionAngstrom = Array.isArray(resArr) && typeof resArr[0] === 'number' ? resArr[0] : null;
        const method = Array.isArray(entry?.exptl) && entry.exptl[0]?.method ? entry.exptl[0].method : 'EXPERIMENTAL';
        const entryUrl = `https://www.rcsb.org/structure/${pdbId}`;
        cards = [
          buildLibraryCard({
            source: 'rcsb_pdb',
            identifier: doi || entryUrl,
            identifierKind: doi ? 'doi' : 'url',
            title: entry?.struct?.title || `PDB ${pdbId}`,
            summary: `PDB ${pdbId}; method=${method}; resolution=${resolutionAngstrom ?? 'n/a'} A`,
            url: entryUrl,
            year: primaryCit?.year || null,
            extra: { pdbId, method, resolutionAngstrom, doi: doi || null },
          }),
        ];
        break;
      }
      case 'alphafold':
      case 'alphafold_db': {
        const uniprotId = q.trim().toUpperCase();
        if (!/^[A-Z0-9]{6,10}(?:-\d+)?$/.test(uniprotId)) {
          return { ok: false, error: 'alphafold delivery requires a valid UniProt accession ID (e.g. P04637 or P04637-1)' };
        }
        const url = `https://alphafold.ebi.ac.uk/api/prediction/${encodeURIComponent(uniprotId)}`;
        const list = JSON.parse(await fetchTextSafe(url, opts));
        const item = Array.isArray(list) ? list[0] : list;
        if (item && typeof item === 'object') {
          const entryUrl = `https://alphafold.ebi.ac.uk/entry/${uniprotId}`;
          cards = [
            buildLibraryCard({
              source: 'alphafold_db',
              identifier: entryUrl,
              identifierKind: 'url',
              title: `${item.uniprotDescription || item.gene || uniprotId} (${item.organismScientificName || 'AlphaFold'})`,
              summary: `AlphaFold prediction ${item.entryId || uniprotId}; mean pLDDT=${item.globalMetricValue ?? 'n/a'}`,
              url: entryUrl,
              extra: {
                uniprotAccession: uniprotId,
                entryId: item.entryId || null,
                meanPlddt: item.globalMetricValue ?? null,
                cifUrl: item.cifUrl || null,
                paeDocUrl: item.paeDocUrl || null,
              },
            }),
          ];
        }
        break;
      }
      case 'uniprot': {
        const url = `https://rest.uniprot.org/uniprotkb/search?query=${encodeURIComponent(q)}&format=json&size=${cap}`;
        const data = JSON.parse(await fetchTextSafe(url, opts));
        const results = Array.isArray(data?.results) ? data.results : [];
        cards = results.slice(0, cap).map((r) => {
          const acc = r.primaryAccession || '';
          const entryUrl = `https://www.uniprot.org/uniprotkb/${acc}/entry`;
          const recName = r?.proteinDescription?.recommendedName?.fullName?.value || r.uniProtkbId || acc;
          const org = r?.organism?.scientificName || '';
          const seqLen = r?.sequence?.length ?? null;
          return buildLibraryCard({
            source: 'uniprot',
            identifier: entryUrl,
            identifierKind: 'url',
            title: `${recName} [${org}]`,
            summary: `UniProtKB ${acc} (${r.uniProtkbId || ''}), length=${seqLen ?? 'n/a'} aa`,
            url: entryUrl,
            extra: { accession: acc, id: r.uniProtkbId || null, organism: org, sequenceLength: seqLen },
          });
        });
        break;
      }
      case 'pubchem': {
        const url = `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/${encodeURIComponent(q)}/property/MolecularFormula,MolecularWeight,CanonicalSMILES,InChIKey/JSON`;
        const data = JSON.parse(await fetchTextSafe(url, opts));
        const props = Array.isArray(data?.PropertyTable?.Properties) ? data.PropertyTable.Properties : [];
        cards = props.slice(0, cap).map((p) => {
          const cid = p.CID;
          const entryUrl = `https://pubchem.ncbi.nlm.nih.gov/compound/${cid}`;
          return buildLibraryCard({
            source: 'pubchem',
            identifier: entryUrl,
            identifierKind: 'url',
            title: `${q} (PubChem CID ${cid})`,
            summary: `Formula=${p.MolecularFormula || ''}; MW=${p.MolecularWeight || ''}; InChIKey=${p.InChIKey || ''}`,
            url: entryUrl,
            extra: {
              cid,
              molecularFormula: p.MolecularFormula || null,
              molecularWeight: p.MolecularWeight || null,
              canonicalSmiles: p.CanonicalSMILES || p.ConnectivitySMILES || null,
              inchiKey: p.InChIKey || null,
            },
          });
        });
        break;
      }
      case 'chembl': {
        const url = `https://www.ebi.ac.uk/chembl/api/data/molecule/search.json?q=${encodeURIComponent(q)}&limit=${cap}`;
        const data = JSON.parse(await fetchTextSafe(url, opts));
        const mols = Array.isArray(data?.molecules) ? data.molecules : [];
        cards = mols.slice(0, cap).map((m) => {
          const id = m.molecule_chembl_id;
          const entryUrl = `https://www.ebi.ac.uk/chembl/compound_report_card/${id}/`;
          return buildLibraryCard({
            source: 'chembl',
            identifier: entryUrl,
            identifierKind: 'url',
            title: `${m.pref_name || id} (${id})`,
            summary: `ChEMBL ${id}; type=${m.molecule_type || 'Small molecule'}; max_phase=${m.max_phase ?? 'n/a'}`,
            url: entryUrl,
            extra: {
              chemblId: id,
              maxPhase: m.max_phase ?? null,
              canonicalSmiles: m?.molecule_structures?.canonical_smiles || null,
            },
          });
        });
        break;
      }
      case 'clinical_trials':
      case 'clinicaltrials': {
        const url = `https://clinicaltrials.gov/api/v2/studies?query.term=${encodeURIComponent(q)}&pageSize=${cap}`;
        const data = JSON.parse(await fetchTextSafe(url, opts));
        const studies = Array.isArray(data?.studies) ? data.studies : [];
        cards = studies.slice(0, cap).map((st) => {
          const proto = st?.protocolSection || {};
          const nctId = proto?.identificationModule?.nctId || '';
          const entryUrl = `https://clinicaltrials.gov/study/${nctId}`;
          const status = proto?.statusModule?.overallStatus || '';
          const phases = proto?.designModule?.phases || [];
          return buildLibraryCard({
            source: 'clinicaltrials_gov',
            identifier: entryUrl,
            identifierKind: 'url',
            title: proto?.identificationModule?.briefTitle || nctId,
            summary: `${nctId}; status=${status}; phases=${Array.isArray(phases) ? phases.join(',') : ''}`,
            url: entryUrl,
            extra: { nctId, overallStatus: status, phases },
          });
        });
        break;
      }
      default:
        return {
          ok: false,
          error: `Unsupported scientific delivery source '${normSource}'. Choose arxiv, europe_pmc, pubmed, biorxiv, medrxiv, pdb, alphafold, uniprot, pubchem, chembl, or clinical_trials.`,
        };
    }

    return {
      ok: true,
      source: normSource,
      query: q,
      count: cards.length,
      cards,
    };
  } catch (err) {
    return {
      ok: false,
      source: normSource,
      query: q,
      error: String(err?.message || err),
    };
  }
}

/**
 * Deterministic zero-authority-bias forensic tree-decision source appraisal (`source-appraisal`).
 */
export function appraiseScientificSource({
  identifier = '',
  title = '',
  fullTextRead = false,
  h_to_m = 'unknown',
  m_to_r = 'unknown',
  r_to_fig_si = 'unknown',
  fraud_clean = 'unknown',
  reproducible = 'unknown',
  venue = '',
  impactFactor = null,
  citationCount = null,
  authorHIndex = null,
} = {}) {
  // Zero authority bias: venue, impact factor, citation count, and author h-index carry exact 0.0 weight.
  void venue;
  void impactFactor;
  void citationCount;
  void authorHIndex;

  const normTri = (val) => {
    if (val === true || val === 'pass' || val === 'clean' || val === 'yes') return 'pass';
    if (val === false || val === 'fail' || val === 'dirty' || val === 'no') return 'fail';
    return 'unknown';
  };

  const g1 = normTri(h_to_m);
  const g2 = normTri(m_to_r);
  const g3 = normTri(r_to_fig_si);
  const g4 = normTri(fraud_clean);
  const g5 = normTri(reproducible);
  const assessedCount = [g1, g2, g3, g4, g5].filter((g) => g !== 'unknown').length;

  if (g4 === 'fail') {
    return {
      ok: true,
      identifier: String(identifier || ''),
      title: redactSecrets(String(title || '')).clean,
      authorityBiasWeight: 0,
      fullTextRead: Boolean(fullTextRead),
      assessedCount,
      decisiveFail: 'fraud_or_leakage',
      logOdds: -4.59512,
      posteriorQ: 0.01,
      verdict: 'reject',
      conditions: ['decisive fraud, fabrication, circularity, or train-test leakage detected'],
      groups: { h_to_m: g1, m_to_r: g2, r_to_fig_si: g3, fraud_clean: g4, reproducible: g5 },
    };
  }

  const delta = {
    h_to_m: g1 === 'pass' ? 0.85 : g1 === 'fail' ? -1.1 : 0.0,
    m_to_r: g2 === 'pass' ? 0.95 : g2 === 'fail' ? -1.25 : 0.0,
    r_to_fig_si: g3 === 'pass' ? 0.9 : g3 === 'fail' ? -1.4 : 0.0,
    fraud_clean: g4 === 'pass' ? 0.6 : 0.0,
    reproducible: g5 === 'pass' ? 0.7 : g5 === 'fail' ? -0.55 : 0.0,
  };

  const logOdds = Number(
    (delta.h_to_m + delta.m_to_r + delta.r_to_fig_si + delta.fraud_clean + delta.reproducible).toFixed(6),
  );
  const posteriorQ = Number((1 / (1 + Math.exp(-logOdds))).toFixed(6));

  let verdict = posteriorQ >= 0.8
    ? 'rely'
    : posteriorQ >= 0.55
      ? 'use-with-conditions'
      : posteriorQ >= 0.3
        ? 'background'
        : 'reject';

  const conditions = [];
  if (assessedCount < 3) {
    verdict = 'insufficient-evidence';
    conditions.push('fewer than 3 of 5 forensic evidence groups have been assessed');
  } else {
    if (g4 === 'unknown' && (verdict === 'rely' || verdict === 'use-with-conditions')) {
      verdict = 'background';
      conditions.push('fraud_clean is unknown: screen for fabrication, circularity, and split leakage before relying');
    }
    if (!fullTextRead && (verdict === 'rely' || verdict === 'use-with-conditions')) {
      verdict = 'background';
      conditions.push('fullTextRead is false: read full text before citing as settled evidence');
    }
    if (g3 === 'fail' && verdict === 'rely') {
      verdict = 'use-with-conditions';
      conditions.push('text-figure-SI discrepancy flagged');
    }
  }

  return {
    ok: true,
    identifier: String(identifier || ''),
    title: redactSecrets(String(title || '')).clean,
    authorityBiasWeight: 0,
    fullTextRead: Boolean(fullTextRead),
    assessedCount,
    decisiveFail: null,
    logOdds,
    posteriorQ,
    verdict,
    conditions,
    groups: { h_to_m: g1, m_to_r: g2, r_to_fig_si: g3, fraud_clean: g4, reproducible: g5 },
  };
}

// ---------- Exact numerical & physical validity gates ----------

function logGamma(z) {
  const c = [
    676.5203681218851,
    -1259.1392167224028,
    771.3234287776531,
    -176.6150291621406,
    12.507343278686905,
    -0.13857109526572012,
    9.984369578019572e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm = z - 1;
  let x = 0.9999999999998099;
  for (let i = 0; i < c.length; i++) {
    x += c[i] / (zm + i + 1);
  }
  const t = zm + c.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

function betacf(a, b, x) {
  const maxIter = 200;
  const eps = 3e-14;
  const fpMin = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpMin) d = fpMin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) <= eps) break;
  }
  return h;
}

export function regularizedIncompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

function inverseBetaQuantile(p, a, b) {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 64; i++) {
    const mid = 0.5 * (lo + hi);
    if (regularizedIncompleteBeta(mid, a, b) < p) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/**
 * Exact Clopper-Pearson two-sided (1 - alpha) binomial confidence interval.
 */
export function clopperPearsonInterval(k, n, alpha = 0.05) {
  if (!Number.isInteger(n) || n <= 0 || !Number.isInteger(k) || k < 0 || k > n) {
    return { ok: false, error: 'clopperPearson requires integers 0 <= k <= n and n > 0' };
  }
  if (!(alpha > 0 && alpha < 1)) {
    return { ok: false, error: 'alpha must be in (0, 1)' };
  }
  const half = alpha / 2;
  const lower = k === 0 ? 0 : inverseBetaQuantile(half, k, n - k + 1);
  const upper = k === n ? 1 : inverseBetaQuantile(1 - half, k + 1, n - k);
  return {
    ok: true,
    k,
    n,
    alpha,
    proportion: Number((k / n).toFixed(6)),
    lower: Number(lower.toFixed(6)),
    upper: Number(upper.toFixed(6)),
  };
}

/**
 * Finite-sample exchangeable split-conformal quantile (`arXiv:2612.27189`).
 */
export function conformalRiskQuantile(scores, alpha = 0.1) {
  if (!Array.isArray(scores) || scores.length === 0 || !scores.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return { ok: false, error: 'scores must be a non-empty array of finite numbers' };
  }
  if (!(alpha > 0 && alpha < 1)) {
    return { ok: false, error: 'alpha must be in (0, 1)' };
  }
  const sorted = [...scores].sort((a, b) => a - b);
  const n = sorted.length;
  const rank = Math.ceil((n + 1) * (1 - alpha));
  if (rank > n) {
    return {
      ok: true,
      n,
      alpha,
      rank,
      finiteThreshold: false,
      quantile: null,
      warning: `calibration size n=${n} is too small for finite (1-alpha)=${(1 - alpha).toFixed(3)} bound; need n >= ${Math.ceil(1 / alpha) - 1}`,
    };
  }
  return {
    ok: true,
    n,
    alpha,
    rank,
    finiteThreshold: true,
    quantile: Number(sorted[rank - 1].toFixed(6)),
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic seeded paired bootstrap CI & two-sided sign-flip p-value on per-unit measurements.
 */
export function pairedBootstrapComparison(systemA, systemB, { resamples = 2000, alpha = 0.05, seed = 20261221 } = {}) {
  if (
    !Array.isArray(systemA) ||
    !Array.isArray(systemB) ||
    systemA.length < 2 ||
    systemA.length !== systemB.length ||
    !systemA.every((v) => typeof v === 'number' && Number.isFinite(v)) ||
    !systemB.every((v) => typeof v === 'number' && Number.isFinite(v))
  ) {
    return { ok: false, error: 'pairedBootstrap requires equal-length numeric arrays of length >= 2' };
  }
  const n = systemA.length;
  const diffs = systemA.map((a, i) => a - systemB[i]);
  const meanDiff = diffs.reduce((acc, d) => acc + d, 0) / n;

  const B = Math.max(200, Math.min(20000, Number.parseInt(String(resamples || 2000), 10) || 2000));
  const rng = mulberry32(seed);
  const bootMeans = new Float64Array(B);
  let extremeFlips = 0;

  for (let b = 0; b < B; b++) {
    let sum = 0;
    let flipSum = 0;
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rng() * n);
      sum += diffs[idx];
      flipSum += (rng() < 0.5 ? -1 : 1) * diffs[i];
    }
    bootMeans[b] = sum / n;
    if (Math.abs(flipSum / n) >= Math.abs(meanDiff)) {
      extremeFlips += 1;
    }
  }
  bootMeans.sort();
  const loIdx = Math.max(0, Math.min(B - 1, Math.floor((alpha / 2) * B)));
  const hiIdx = Math.max(0, Math.min(B - 1, Math.ceil((1 - alpha / 2) * B) - 1));
  const pValue = (extremeFlips + 1) / (B + 1);

  return {
    ok: true,
    n,
    resamples: B,
    alpha,
    meanDiff: Number(meanDiff.toFixed(6)),
    ciLower: Number(bootMeans[loIdx].toFixed(6)),
    ciUpper: Number(bootMeans[hiIdx].toFixed(6)),
    pValue: Number(pValue.toFixed(6)),
  };
}

/**
 * Anti-masking generated-subset vs clamped-context composite audit (`scientific-ml-sim-gates` Gate 1/3).
 */
export function auditClampedSubsetMetrics({
  compositeScore,
  generatedSubsetScore,
  clampedFraction = 0,
  minSubsetScore = null,
} = {}) {
  if (typeof compositeScore !== 'number' || !Number.isFinite(compositeScore)) {
    return { ok: false, error: 'compositeScore must be a finite number' };
  }
  const clamped = Number(clampedFraction || 0);
  const issues = [];
  if (clamped > 0 && (typeof generatedSubsetScore !== 'number' || !Number.isFinite(generatedSubsetScore))) {
    issues.push('clampedFraction > 0 requires an explicit unclamped generatedSubsetScore alongside compositeScore');
  }
  if (
    typeof minSubsetScore === 'number' &&
    typeof generatedSubsetScore === 'number' &&
    generatedSubsetScore < minSubsetScore
  ) {
    issues.push(
      `generatedSubsetScore (${generatedSubsetScore}) failed minSubsetScore (${minSubsetScore}) despite compositeScore (${compositeScore})`,
    );
  }
  const inflationGap =
    typeof generatedSubsetScore === 'number'
      ? Number((compositeScore - generatedSubsetScore).toFixed(6))
      : null;

  return {
    ok: issues.length === 0,
    clampedFraction: clamped,
    compositeScore,
    generatedSubsetScore: typeof generatedSubsetScore === 'number' ? generatedSubsetScore : null,
    inflationGap,
    issues,
  };
}

/**
 * Union-Find connected-component split-leakage audit across similarity/homology/scaffold edges.
 */
export function auditSplitLeakage({ splits = {}, edges = [] } = {}) {
  const ids = Object.keys(splits || {});
  if (ids.length === 0) {
    return { ok: false, error: 'splits map { entityId: "train"|"val"|"test"|"holdout"|"bridge" } is required' };
  }
  const normalizedSplits = new Map();
  for (const [id, rawLabel] of Object.entries(splits)) {
    const key = String(rawLabel ?? '').trim().toLowerCase();
    const canonical = SPLIT_LABEL_ALIASES[key];
    if (!canonical) {
      return {
        ok: false,
        error: `unknown split label '${String(rawLabel)}' for entity '${id}' (expected train|val|test|holdout|bridge)`,
      };
    }
    normalizedSplits.set(id, canonical);
  }

  const parent = new Map(ids.map((id) => [id, id]));
  const find = (x) => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root);
    let cur = x;
    while (cur !== root) {
      const nxt = parent.get(cur);
      parent.set(cur, root);
      cur = nxt;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  for (const edge of Array.isArray(edges) ? edges : []) {
    const [u, v] = Array.isArray(edge) ? edge : [edge?.from, edge?.to];
    if (u && v) {
      const su = String(u);
      const sv = String(v);
      if (!normalizedSplits.has(su)) {
        return { ok: false, error: `edge references entity '${su}' missing from splits map` };
      }
      if (!normalizedSplits.has(sv)) {
        return { ok: false, error: `edge references entity '${sv}' missing from splits map` };
      }
      union(su, sv);
    }
  }

  const compSplits = new Map();
  for (const [id, canonicalSplit] of normalizedSplits.entries()) {
    const r = find(id);
    if (!compSplits.has(r)) compSplits.set(r, { members: [], partitions: new Set() });
    const entry = compSplits.get(r);
    entry.members.push(id);
    entry.partitions.add(canonicalSplit);
  }

  const leakingComponents = [];
  for (const [root, info] of compSplits.entries()) {
    const hasTrain = info.partitions.has('train');
    const hasEval = info.partitions.has('test') || info.partitions.has('val') || info.partitions.has('holdout');
    if (hasTrain && hasEval) {
      leakingComponents.push({
        componentRoot: root,
        partitions: [...info.partitions].sort(),
        members: info.members,
      });
    }
  }

  return {
    ok: leakingComponents.length === 0,
    entityCount: ids.length,
    componentCount: compSplits.size,
    leakingComponentCount: leakingComponents.length,
    leakingComponents,
  };
}

/**
 * `.arc-gates.json` Stage-Gate DAG prerequisite audit (`G-CODE -> ... -> G-RELEASE`).
 */
export function auditStageGateDag({ targetStage = 'G-FIG', stages = {}, requireReceipts = false } = {}) {
  const target = String(targetStage || '').trim().toUpperCase();
  const idx = CANONICAL_STAGE_GATE_ORDER.indexOf(target);
  if (idx === -1) {
    return {
      ok: false,
      error: `unknown stage '${target}'; expected one of ${CANONICAL_STAGE_GATE_ORDER.join(', ')}`,
    };
  }
  const unmetUpstream = [];
  for (let i = 0; i < idx; i++) {
    const st = CANONICAL_STAGE_GATE_ORDER[i];
    const val = stages?.[st];
    const isObj = Boolean(val && typeof val === 'object');
    const status = typeof val === 'string'
      ? val.trim().toLowerCase()
      : isObj
        ? String(val.status || (val.ok === true ? 'pass' : 'pending')).trim().toLowerCase()
        : 'missing';

    if (status === 'exempt' || status === 'not_applicable') {
      const reason = isObj && typeof val.reason === 'string' ? val.reason.trim() : '';
      if (!reason) {
        unmetUpstream.push({ stage: st, status: 'exempt_missing_reason' });
      }
      continue;
    }

    if (!['pass', 'passed', 'done'].includes(status)) {
      unmetUpstream.push({ stage: st, status });
      continue;
    }

    const hasReceiptKey = isObj && Object.prototype.hasOwnProperty.call(val, 'receiptHash');
    if (requireReceipts || hasReceiptKey) {
      const receipt = isObj && typeof val.receiptHash === 'string' ? val.receiptHash.trim() : '';
      if (receipt.length < 8) {
        unmetUpstream.push({ stage: st, status: 'missing_receipt_hash' });
      }
    }
  }
  return {
    ok: unmetUpstream.length === 0,
    rule: unmetUpstream.length === 0 ? null : 'SCI-STAGE-ORDER-DENY',
    targetStage: target,
    unmetUpstream,
  };
}

export function analyzeScientificGates({ kind, ...params } = {}) {
  switch (kind) {
    case 'clopper_pearson':
      return clopperPearsonInterval(params.k, params.n, params.alpha ?? 0.05);
    case 'conformal_quantile':
      return conformalRiskQuantile(params.scores, params.alpha ?? 0.1);
    case 'paired_bootstrap':
      return pairedBootstrapComparison(params.systemA, params.systemB, params);
    case 'anti_masking_subset':
      return auditClampedSubsetMetrics(params);
    case 'split_leakage':
      return auditSplitLeakage(params);
    case 'stage_gate_dag':
      return auditStageGateDag(params);
    default:
      return {
        ok: false,
        error: `unsupported science_analyze_gates kind '${String(kind || '')}' (expected clopper_pearson | conformal_quantile | paired_bootstrap | anti_masking_subset | split_leakage | stage_gate_dag)`,
      };
  }
}

export function buildScienceToolDefinitions(opts = {}) {
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value ?? null, null, 2) }];
  return [
    {
      name: 'science_deliver',
      description: 'Deliver primary scientific literature and biomolecular records (arxiv, europe_pmc, pubmed, biorxiv, medrxiv, pdb, alphafold, uniprot, pubchem, chembl, clinical_trials) as R006-verified cammut.library_1m/2 cards. Rejects Crossref and OpenAlex verification queries.',
      parameters: {
        type: 'object',
        properties: {
          source: {
            type: 'string',
            enum: ['arxiv', 'europe_pmc', 'pubmed', 'biorxiv', 'medrxiv', 'pdb', 'alphafold', 'uniprot', 'pubchem', 'chembl', 'clinical_trials', 'crossref', 'openalex'],
          },
          query: { type: 'string' },
          accession: { type: 'string' },
          interval: { type: 'string' },
          limit: { type: 'integer' },
        },
        required: ['source'],
        additionalProperties: false,
      },
      output: { schema: { type: 'object', additionalProperties: true }, render },
      execute: (args) => deliverScientificRecords(args, { fetchImpl: opts.scienceFetch || opts.fetch }),
    },
    {
      name: 'science_appraise_source',
      description: 'Appraise a scientific paper or dataset using the zero-authority-bias forensic tree-decision log-odds model (h_to_m, m_to_r, r_to_fig_si, decisive fraud_clean, reproducible).',
      parameters: {
        type: 'object',
        properties: {
          identifier: { type: 'string' },
          title: { type: 'string' },
          fullTextRead: { type: 'boolean' },
          h_to_m: { type: 'string', enum: ['pass', 'fail', 'unknown'] },
          m_to_r: { type: 'string', enum: ['pass', 'fail', 'unknown'] },
          r_to_fig_si: { type: 'string', enum: ['pass', 'fail', 'unknown'] },
          fraud_clean: { type: 'string', enum: ['pass', 'fail', 'unknown'] },
          reproducible: { type: 'string', enum: ['pass', 'fail', 'unknown'] },
          venue: { type: 'string' },
          impactFactor: { type: 'number' },
        },
        additionalProperties: false,
      },
      output: { schema: { type: 'object', additionalProperties: true }, render },
      execute: (args) => appraiseScientificSource(args),
    },
    {
      name: 'science_analyze_gates',
      description: 'Run deterministic scientific ML and simulation validity gates: exact Clopper-Pearson binomial CI, split-conformal risk quantile (arXiv:2612.27189), paired bootstrap CI/p-value, anti-masking generated-subset vs clamped-context audit, union-find transitive split-leakage check, or Stage-Gate DAG prerequisite check.',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['clopper_pearson', 'conformal_quantile', 'paired_bootstrap', 'anti_masking_subset', 'split_leakage', 'stage_gate_dag'],
          },
          k: { type: 'integer' },
          n: { type: 'integer' },
          alpha: { type: 'number' },
          scores: { type: 'array', items: { type: 'number' } },
          systemA: { type: 'array', items: { type: 'number' } },
          systemB: { type: 'array', items: { type: 'number' } },
          resamples: { type: 'integer' },
          seed: { type: 'integer' },
          compositeScore: { type: 'number' },
          generatedSubsetScore: { type: 'number' },
          clampedFraction: { type: 'number' },
          minSubsetScore: { type: 'number' },
          splits: { type: 'object', additionalProperties: { type: 'string' } },
          edges: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
          targetStage: { type: 'string' },
          stages: { type: 'object', additionalProperties: true },
        },
        required: ['kind'],
        additionalProperties: false,
      },
      output: { schema: { type: 'object', additionalProperties: true }, render },
      execute: (args) => analyzeScientificGates(args),
    },
  ];
}
