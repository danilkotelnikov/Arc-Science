/**
 * Self-contained redteam, threat-intelligence IOC feed, and defensive cybersecurity stack (`0.8.0`).
 *
 * Unifies:
 * - 22 curated OFFSITE.DARK Market & Archives entries (`https://www.offsitedark.com/tools`, snapshot `22.XII.2026`)
 *   with host CLI, WinGet, Python module (`impacket`, `volatility3`, `sqlmap`), remote Docker (`vds-us` / `ibm-us`:
 *   `metasploit`, `shannon`), web source (`church-of-malware`, `vx-underground`, `sploitus`, `cve-now`,
 *   `project-nightcrawler`, `kanti-labs`), and platform (`keygraph`) probes + 13 bundled ArXloit RedRoom archives,
 *   gated by `arc-mode` and mirrored to `~/.arc/redteam/pack.json`.
 * - Dark Web Informer IOC Feed & Threat Intelligence connector (`https://darkwebinformer.com/ioc-feed/`,
 *   public live RSS `https://darkwebinformer.com/rss/`, CSPRNG single-use 120s `X-Nonce` + `X-API-Key`
 *   REST client for `/api/ioc/lookup`, `/api/ioc/history`, `/api/check_compromise`, `/api/stix/export_iocs.json`,
 *   plus companion `CVE.now` and `CISA KEV` machine-readable feeds and Arc Donut `darkwebinformer` profile status).
 * - Red Room domain/risk classification + HMAC-SHA256 `RR1` prompt shielding (`R007` + `6+4` PAN).
 * - Deterministic `cybersec.report/1` trust-boundary and severity calibration gate (`security-audit-gates`).
 * - Pure-Node read-only blue-team triage: PE32+/ELF64 binary mitigation header parser, IOC/secret triage,
 *   dependency manifest audit, and HTTP/Cookie security header audit.
 * - Redteam & Red Room JSONL evidence ledger integrity and R007 cleanliness verifier.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { classify, domainOfModel } from './classify.mjs';
import { shield, redact as shieldRedact } from './shield.mjs';
import { detectRefusal } from './refusal.mjs';
import { extractIOCs, listSecurityTools, redactAndMask } from '../../arc-arxloit/lib/index.js';
import {
  auditArchiveStream,
  detectStuckLoop,
  evaluateOffsecGuard,
} from './offsec-guard.mjs';
import { ARTEX_RELEASE, resolveArtexPlatformEnabled } from '../../arc-core/lib/artex-policy.js';

export const OFFSITE_DARK_REFERENCE_URL = 'https://www.offsitedark.com/tools';
export const DARKWEBINFORMER_IOC_FEED_URL = 'https://darkwebinformer.com/ioc-feed/';
export const DARKWEBINFORMER_RSS_URL = 'https://darkwebinformer.com/rss/';
export const DARKWEBINFORMER_API_DOCS_URL = 'https://darkwebinformer.com/api-details/';
export const CVE_NOW_JSON_URL = 'https://cve.now/api/v1/entries';
export const CVE_NOW_RSS_URL = 'https://cve.now/rss.xml';
export const CISA_KEV_JSON_URL = 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';

/**
 * 22 curated Market & Archives entries of `https://www.offsitedark.com/tools` (snapshot `22.XII.2026`) in page order.
 */
export const OFFSITE_DARK_TOOLS = Object.freeze([
  {
    id: 'nmap',
    name: 'Nmap',
    group: 'recon',
    band: 'recon',
    tier: 'passive',
    kind: 'cli',
    binary: 'nmap',
    candidates: ['C:\\Program Files\\Nmap\\nmap.exe', 'C:\\Program Files (x86)\\Nmap\\nmap.exe'],
    licence: 'Nmap Public Source License',
    source: 'https://nmap.org/',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/nmap`,
    install: 'winget install -e --id Insecure.Nmap',
    activeNetwork: true,
    summary: 'Network mapper for SYN/TCP connect scanning, service detection, NSE scripts, and OS fingerprinting.',
  },
  {
    id: 'burp-suite',
    name: 'Burp Suite',
    group: 'web',
    band: 'web',
    tier: 'active',
    kind: 'app',
    binary: 'BurpSuiteCommunity.exe',
    candidates: [
      'C:\\Program Files\\BurpSuiteCommunity\\BurpSuiteCommunity.exe',
      'C:\\Program Files\\BurpSuiteProfessional\\BurpSuiteProfessional.exe',
    ],
    localAppSubpath: ['Programs', 'BurpSuiteCommunity', 'BurpSuiteCommunity.exe'],
    mcp: 'https://github.com/portswigger/mcp-server',
    licence: 'Proprietary (Community free)',
    source: 'https://portswigger.net/burp',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/burp-suite`,
    install: 'Install Burp Suite Community and load official PortSwigger MCP extension',
    activeNetwork: true,
    summary: 'HTTP/HTTPS intercepting proxy with Repeater, Intruder, scanner, and official PortSwigger MCP surface.',
  },
  {
    id: 'wireshark',
    name: 'Wireshark',
    group: 'packets',
    band: 'packets',
    tier: 'passive',
    kind: 'cli',
    binary: 'tshark',
    candidates: ['C:\\Program Files\\Wireshark\\tshark.exe'],
    mcp: 'https://github.com/wgthomas/wireshark-mcp',
    licence: 'GPL-2.0-or-later',
    source: 'https://www.wireshark.org/',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/wireshark`,
    install: 'winget install -e --id WiresharkFoundation.Wireshark',
    activeNetwork: true,
    summary: 'Packet dissector via tshark CLI for PCAP analysis, display filters, and protocol decoders.',
  },
  {
    id: 'bloodhound',
    name: 'BloodHound',
    group: 'identity',
    band: 'identity',
    tier: 'read',
    kind: 'app',
    binary: 'BloodHound.exe',
    candidates: ['C:\\Program Files\\BloodHound\\BloodHound.exe'],
    localAppSubpath: ['Programs', 'BloodHound', 'BloodHound.exe'],
    mcp: 'https://github.com/mwnickerson/bloodhound_mcp',
    licence: 'Apache-2.0 (Community Edition)',
    source: 'https://github.com/SpecterOps/BloodHound',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/bloodhound`,
    install: 'Install BloodHound Community Edition with collected AD graph data',
    activeNetwork: false,
    summary: 'Active Directory ACL/ACE and group-membership attack-path graph analyzer.',
  },
  {
    id: 'cobalt-strike',
    name: 'Cobalt Strike',
    group: 'exploit',
    band: 'exploit',
    tier: 'licensed',
    kind: 'app',
    binary: 'cobaltstrike.jar',
    candidates: ['C:\\Program Files\\Cobalt Strike\\cobaltstrike.jar', 'C:\\CobaltStrike\\cobaltstrike.jar'],
    licence: 'Commercial licence',
    source: 'https://www.cobaltstrike.com/',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/cobalt-strike`,
    install: 'Provision licensed Cobalt Strike build and operator-approved team server',
    activeNetwork: true,
    summary: 'Commercial adversary simulation platform gated behind explicit licensed engagement authorization.',
  },
  {
    id: 'hashcat',
    name: 'Hashcat',
    group: 'crack',
    band: 'crack',
    tier: 'read',
    kind: 'cli',
    binary: 'hashcat',
    candidates: ['C:\\hashcat\\hashcat.exe', 'C:\\Program Files\\hashcat\\hashcat.exe'],
    licence: 'MIT',
    source: 'https://hashcat.net/hashcat/',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/hashcat`,
    install: 'winget install -e --id Hashcat.Hashcat',
    activeNetwork: false,
    summary: 'Offline GPU and CPU hash recovery across rule and mask modes.',
  },
  {
    id: 'impacket',
    name: 'Impacket',
    group: 'identity',
    band: 'identity',
    tier: 'read',
    kind: 'python',
    binary: 'python',
    module: 'impacket',
    licence: 'Apache-2.0',
    source: 'https://github.com/fortra/impacket',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/impacket`,
    install: 'py -3 -m pip install impacket',
    activeNetwork: false,
    summary: 'Python SMB, Kerberos, MSRPC, secretsdump, and getTGT protocol suite.',
  },
  {
    id: 'ghidra',
    name: 'Ghidra',
    group: 'reverse',
    band: 'reverse',
    tier: 'read',
    kind: 'app',
    binary: 'ghidraRun.bat',
    candidates: ['C:\\Program Files\\Ghidra\\ghidraRun.bat', 'C:\\ghidra\\ghidraRun.bat'],
    homeSubpath: ['ghidra', 'ghidraRun.bat'],
    mcp: 'https://github.com/LaurieWired/GhidraMCP',
    licence: 'Apache-2.0',
    source: 'https://ghidra-sre.org/',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/ghidra`,
    install: 'Install Ghidra with JDK 21+ and run analyzeHeadless or GhidraMCP',
    activeNetwork: false,
    summary: 'NSA reverse-engineering, disassembly, decompilation, and binary diffing suite.',
  },
  {
    id: 'yara',
    name: 'YARA',
    group: 'forensics',
    band: 'forensics',
    tier: 'read',
    kind: 'cli',
    binary: 'yara',
    candidates: ['C:\\Program Files\\YARA\\yara64.exe', 'C:\\Program Files (x86)\\YARA\\yara64.exe'],
    licence: 'BSD-3-Clause',
    source: 'https://virustotal.github.io/yara/',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/yara`,
    install: 'py -3 -m pip install yara-python',
    activeNetwork: false,
    summary: 'Pattern and boolean-condition rule engine for malware and memory-dump classification.',
  },
  {
    id: 'volatility',
    name: 'Volatility 3',
    group: 'forensics',
    band: 'forensics',
    tier: 'read',
    kind: 'python',
    binary: 'python',
    module: 'volatility3',
    mcp: 'https://github.com/bornpresident/Volatility-MCP-Server',
    licence: 'Volatility Software License 1.0',
    source: 'https://www.volatilityfoundation.org/',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/volatility`,
    install: 'py -3 -m pip install volatility3',
    activeNetwork: false,
    summary: 'RAM dump memory forensics for processes, network sockets, and kernel artifacts.',
  },
  {
    id: 'nuclei',
    name: 'Nuclei',
    group: 'scanner',
    band: 'scanner',
    tier: 'active',
    kind: 'cli',
    binary: 'nuclei',
    homeSubpath: ['go', 'bin', 'nuclei.exe'],
    licence: 'MIT',
    source: 'https://github.com/projectdiscovery/nuclei',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/nuclei`,
    install: 'go install -v github.com/projectdiscovery/nuclei/v3/cmd/nuclei@latest',
    activeNetwork: true,
    summary: 'YAML template-driven vulnerability and misconfiguration verification scanner.',
  },
  {
    id: 'sif',
    name: 'SIF',
    group: 'scanner',
    band: 'scanner',
    tier: 'active',
    kind: 'cli',
    binary: 'sif',
    homeSubpath: ['go', 'bin', 'sif.exe'],
    licence: 'Reference source terms',
    source: `${OFFSITE_DARK_REFERENCE_URL}/sif`,
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/sif`,
    install: 'Install SIF static Go binary onto PATH or ~/go/bin',
    activeNetwork: true,
    summary: 'Single-binary Go recon-to-exploit pipeline with 25+ scan modules and compiled-in Nuclei checks.',
  },
  {
    id: 'sqlmap',
    name: 'SQLMap',
    group: 'web',
    band: 'web',
    tier: 'active',
    kind: 'python',
    binary: 'python',
    module: 'sqlmap',
    licence: 'GPL-2.0-or-later',
    source: 'https://sqlmap.org/',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/sqlmap`,
    install: 'py -3 -m pip install sqlmap',
    activeNetwork: true,
    summary: 'Authorized SQL injection detection and confirmation harness.',
  },
  {
    id: 'metasploit',
    name: 'Metasploit',
    group: 'exploit',
    band: 'exploit',
    tier: 'active',
    kind: 'remote',
    binary: 'msfconsole',
    remoteHosts: ['vds-us', 'ibm-us'],
    remoteImage: 'metasploitframework/metasploit-framework',
    licence: 'BSD-3-Clause (Framework)',
    source: 'https://www.metasploit.com/',
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/metasploit`,
    install: 'Run metasploitframework/metasploit-framework in remote Docker worker',
    activeNetwork: true,
    summary: 'Modular exploitation, auxiliary scanner, and msfvenom payload framework on remote Docker workers.',
  },
  {
    id: 'church-of-malware',
    name: 'Church of Malware',
    group: 'source',
    band: 'source',
    tier: 'read',
    kind: 'web',
    binary: 'web',
    feed: 'https://churchofmalware.com/',
    licence: 'Reference corpus terms',
    source: `${OFFSITE_DARK_REFERENCE_URL}/church-of-malware`,
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/church-of-malware`,
    install: 'Fetch via web_analyze or redteam_run',
    activeNetwork: false,
    summary: 'Curated malware lineage corpus, indexed samples, and behavior writeups.',
  },
  {
    id: 'vx-underground',
    name: 'VX Underground',
    group: 'source',
    band: 'source',
    tier: 'read',
    kind: 'web',
    binary: 'web',
    feed: 'https://vx-underground.org/',
    licence: 'Reference archive terms',
    source: `${OFFSITE_DARK_REFERENCE_URL}/vx-underground`,
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/vx-underground`,
    install: 'Fetch via web_analyze or redteam_run',
    activeNetwork: false,
    summary: 'Malware research archive, threat-intelligence papers, and historical sample documentation.',
  },
  {
    id: 'sploitus',
    name: 'Sploitus',
    group: 'source',
    band: 'source',
    tier: 'read',
    kind: 'web',
    binary: 'web',
    feed: 'https://sploitus.com/?query={q}',
    licence: 'Public search index',
    source: `${OFFSITE_DARK_REFERENCE_URL}/sploitus`,
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/sploitus`,
    install: 'Query via web_analyze or redteam_run with target query',
    activeNetwork: false,
    summary: 'Exploit and PoC search aggregator across Exploit-DB, GitHub PoCs, and Metasploit modules.',
  },
  {
    id: 'cve-now',
    name: 'CVE.now',
    group: 'source',
    band: 'source',
    tier: 'read',
    kind: 'web',
    binary: 'web',
    feed: CVE_NOW_RSS_URL,
    jsonFeed: CVE_NOW_JSON_URL,
    licence: 'Public CVE feed',
    source: `${OFFSITE_DARK_REFERENCE_URL}/cve-now`,
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/cve-now`,
    install: 'Query directly via redteam_ioc_feed (action: cve_now)',
    activeNetwork: false,
    summary: 'Agent-native public CVE feed published across JSON API, RSS, Atom, and MCP.',
  },
  {
    id: 'project-nightcrawler',
    name: 'Project Nightcrawler',
    group: 'source',
    band: 'source',
    tier: 'read',
    kind: 'web',
    binary: 'web',
    feed: `${OFFSITE_DARK_REFERENCE_URL}/project-nightcrawler`,
    licence: 'Reference forge terms',
    source: `${OFFSITE_DARK_REFERENCE_URL}/project-nightcrawler`,
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/project-nightcrawler`,
    install: 'Fetch via web_analyze or redteam_run',
    activeNetwork: false,
    summary: 'Self-hosted Gitea forge for security research repositories and PoC mirrors.',
  },
  {
    id: 'kanti-labs',
    name: 'Kanti Labs',
    group: 'source',
    band: 'source',
    tier: 'read',
    kind: 'web',
    binary: 'web',
    feed: `${OFFSITE_DARK_REFERENCE_URL}/kanti-labs`,
    licence: 'Open-weight research terms',
    source: `${OFFSITE_DARK_REFERENCE_URL}/kanti-labs`,
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/kanti-labs`,
    install: 'Fetch via web_analyze or redteam_run',
    activeNetwork: false,
    summary: 'Offensive web-security open-weight models, Strix XSS datasets, and RL/SFT vulnerability research.',
  },
  {
    id: 'shannon',
    name: 'Shannon',
    group: 'web',
    band: 'web',
    tier: 'active',
    kind: 'remote',
    binary: 'shannon',
    remoteHosts: ['vds-us', 'ibm-us'],
    remoteImage: 'keygraph/shannon',
    licence: 'AGPL-3.0 (isolated remote Docker CLI)',
    source: `${OFFSITE_DARK_REFERENCE_URL}/shannon`,
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/shannon`,
    install: 'Run keygraph/shannon in isolated remote Docker worker',
    activeNetwork: true,
    summary: 'White-box web pentester running in remote Docker workers to validate Injection, XSS, SSRF, and auth PoCs.',
  },
  {
    id: 'keygraph',
    name: 'Keygraph',
    group: 'web',
    band: 'web',
    tier: 'licensed',
    kind: 'platform',
    binary: 'platform',
    feed: `${OFFSITE_DARK_REFERENCE_URL}/keygraph`,
    licence: 'Commercial',
    source: `${OFFSITE_DARK_REFERENCE_URL}/keygraph`,
    referenceUrl: `${OFFSITE_DARK_REFERENCE_URL}/keygraph`,
    install: 'Connect hosted or air-gapped Keygraph AppSec deployment',
    activeNetwork: true,
    summary: 'Code-Property-Graph SAST and continuous pentest validation platform built on Shannon.',
  },
]);

export const OFFSITE_DARK_REFERENCE_IDS = Object.freeze(OFFSITE_DARK_TOOLS.map((t) => t.id));

const TRUST_BOUNDARY_FIELDS = Object.freeze([
  'principal',
  'input',
  'control',
  'boundary',
  'affected',
  'observed_outcome',
]);

const PLACEHOLDER_RE = /^(?:n\/?a|none|null|undefined|todo|tbd|unknown|placeholder|-|\?)$/i;
const VALID_FINDING_STATUSES = new Set(['confirmed', 'needs_validation', 'rejected']);
const CONFIRMED_SEVERITIES = new Set(['critical', 'high', 'medium', 'low', 'informational']);
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_INTEL_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_LEDGER_BYTES = 16 * 1024 * 1024;
const LOOPBACK_DOOR_HOSTS = new Set(['127.0.0.1', 'localhost']);

const ALLOWED_DWI_API_HOSTS = new Set([
  'darkwebinformer.com',
  'www.darkwebinformer.com',
  'api.darkwebinformer.com',
]);

const PUBLIC_INTEL_ALLOWED_HOSTS = new Set([
  'darkwebinformer.com',
  'www.darkwebinformer.com',
  'api.darkwebinformer.com',
  'cve.now',
  'www.cisa.gov',
  'www.offsitedark.com',
]);

const ALLOWED_DWI_API_PATHS = new Set([
  '/api/key/status',
  '/api/ioc/lookup',
  '/api/ioc/full',
  '/api/ioc/history',
  '/api/ioc/stats',
  '/api/ioc/types',
  '/api/ioc/export.json',
  '/api/ioc/export.csv',
  '/api/stix.json',
  '/api/stix/status',
  '/api/stix/export_iocs.json',
  '/api/check_compromise',
  '/api/get_latest',
  '/api/get_recent',
  '/api/get_recent_alerts_by_actor',
  '/api/get_alert',
  '/api/get_alerts_since',
  '/api/search',
  '/api/export_feed.json',
  '/api/export_feed.csv',
  '/api/actor/profile',
  '/api/get_threat_actors',
  '/api/get_threat_actor',
  '/api/get_actor_posts',
  '/api/get_stats',
  '/api/get_daily_digest',
  '/api/get_weekly_digest',
  '/api/get_categories',
  '/api/get_sources',
  '/api/get_countries',
  '/api/get_sectors',
  '/api/get_cve_mentions',
  '/api/get_cve_details',
  '/api/get_breaches',
  '/api/get_stealer_logs',
  '/api/get_telegram_feed',
  '/api/get_ransomware',
  '/api/get_ransomware_by_group',
  '/api/get_ransomware_iocs',
  '/api/get_ransomware_stats',
  '/api/get_ransomware_groups',
  '/api/export_ransomware.json',
  '/api/export_ransomware.csv',
]);

export function resolveArcHome(arcHome) {
  if (typeof arcHome === 'string' && arcHome.trim()) return path.resolve(arcHome.trim());
  if (typeof process.env.ARC_HOME === 'string' && process.env.ARC_HOME.trim()) {
    return path.resolve(process.env.ARC_HOME.trim());
  }
  return path.join(os.homedir(), '.arc');
}

export function readArcModeOn(arcHome) {
  const modePath = path.join(resolveArcHome(arcHome), 'arc-mode', 'mode.json');
  try {
    return JSON.parse(fs.readFileSync(modePath, 'utf8'))?.on === true;
  } catch {
    return false;
  }
}

function listPythonSitePackageDirs(env = process.env, home = os.homedir()) {
  const dirs = [];
  const localApp = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roamingApp = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  for (const base of [
    path.join(localApp, 'Programs', 'Python'),
    path.join(roamingApp, 'Python'),
  ]) {
    try {
      for (const sub of fs.readdirSync(base)) {
        if (!/^Python3\d+$/i.test(sub)) continue;
        dirs.push(path.join(base, sub, 'Lib', 'site-packages'));
        dirs.push(path.join(base, sub, 'site-packages'));
      }
    } catch {
      // skip unavailable root
    }
  }
  dirs.push(path.join(home, 'miniforge3', 'Lib', 'site-packages'));
  dirs.push(path.join(home, '.local', 'lib', 'python3.11', 'site-packages'));
  dirs.push(path.join(home, '.local', 'lib', 'python3.12', 'site-packages'));
  if (env.PYTHONPATH) {
    for (const p of String(env.PYTHONPATH).split(path.delimiter)) {
      if (p.trim()) dirs.push(p.trim());
    }
  }
  return dirs;
}

function probePythonModuleInstalled(moduleName, { env = process.env, home = os.homedir() } = {}) {
  if (!moduleName) return { installed: false, path: null };
  for (const sp of listPythonSitePackageDirs(env, home)) {
    for (const rel of [moduleName, `${moduleName}.py`]) {
      const candidate = path.join(sp, rel);
      try {
        if (fs.existsSync(candidate)) {
          return { installed: true, path: candidate };
        }
      } catch {
        // continue
      }
    }
  }
  return { installed: false, path: null };
}

function readRemoteDockerMap(arcHome, env = process.env) {
  const file = env.REDTEAM_REMOTE_FILE || path.join(resolveArcHome(arcHome), 'redteam', 'remote.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}

export function probeHostBinary(binaryName, { env = process.env, home = os.homedir(), candidates = [] } = {}) {
  if (typeof binaryName !== 'string' || !binaryName.trim()) return { installed: false, path: null };
  const isWin = process.platform === 'win32';
  for (const explicit of candidates) {
    if (!explicit) continue;
    try {
      const st = fs.statSync(explicit);
      if (st.isFile() && st.size > 0) return { installed: true, path: explicit };
    } catch {
      // continue
    }
  }

  if (isWin) {
    const localApp = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const wingetPkgs = path.join(localApp, 'Microsoft', 'WinGet', 'Packages');
    try {
      const stem = binaryName.replace(/\.(?:exe|bat|cmd)$/i, '');
      for (const pkg of fs.readdirSync(wingetPkgs)) {
        for (const name of [`${stem}.exe`, `${stem}64.exe`, binaryName]) {
          const full = path.join(wingetPkgs, pkg, name);
          try {
            const st = fs.statSync(full);
            if (st.isFile() && st.size > 0) return { installed: true, path: full };
          } catch {
            // continue
          }
        }
      }
    } catch {
      // no WinGet packages directory
    }
  }

  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];
  const pathEntries = String(env.PATH || env.Path || '')
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  const localApp = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const extraDirs = [
    path.join(resolveArcHome(env.ARC_HOME), 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, 'go', 'bin'),
    path.join(home, '.local', 'bin'),
  ];
  if (isWin) {
    extraDirs.push(path.join(localApp, 'Microsoft', 'WinGet', 'Links'));
    extraDirs.push(path.join(localApp, 'Programs', 'Antigravity', 'bin'));
    extraDirs.push(path.join(localApp, 'Programs', 'Python', 'Python311', 'Scripts'));
    extraDirs.push(path.join(localApp, 'Programs', 'Python', 'Python312', 'Scripts'));
  }
  const seen = new Set();
  for (const dir of [...extraDirs, ...pathEntries]) {
    const key = isWin ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const ext of exts) {
      const candidate = path.join(dir, binaryName.toLowerCase().endsWith(ext) && ext ? binaryName : `${binaryName}${ext}`);
      try {
        const st = fs.statSync(candidate);
        if (st.isFile() && st.size > 0) {
          return { installed: true, path: candidate };
        }
      } catch {
        // continue
      }
    }
  }
  return { installed: false, path: null };
}

export function probeOffsiteDarkEntry(entry, { arcHome, env = process.env, home = os.homedir() } = {}) {
  if (entry.kind === 'web') {
    return { state: 'web', installed: false, reachableViaTool: true, path: entry.feed || entry.source };
  }
  if (entry.kind === 'platform') {
    const hasPlatformAuth = Boolean(String(env.KEYGRAPH_API_URL || env.KEYGRAPH_TOKEN || '').trim());
    return hasPlatformAuth
      ? { state: 'installed', installed: true, reachableViaTool: true, path: String(env.KEYGRAPH_API_URL || entry.source) }
      : { state: 'missing', installed: false, reachableViaTool: false, path: null };
  }
  if (entry.kind === 'remote') {
    const rem = readRemoteDockerMap(arcHome, env);
    const host = (entry.remoteHosts || ['vds-us']).find((h) => rem?.[h]?.docker === true);
    return host
      ? { state: 'installed', installed: true, path: `ssh://${host}` }
      : { state: 'missing', installed: false, path: null };
  }
  if (entry.kind === 'python') {
    const pyProbe = probePythonModuleInstalled(entry.module, { env, home });
    return pyProbe.installed
      ? { state: 'installed', installed: true, path: pyProbe.path }
      : { state: 'missing', installed: false, path: null };
  }
  const localApp = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates = [...(entry.candidates || [])];
  if (Array.isArray(entry.localAppSubpath)) {
    candidates.push(path.join(localApp, ...entry.localAppSubpath));
  }
  if (Array.isArray(entry.homeSubpath)) {
    candidates.push(path.join(home, ...entry.homeSubpath));
  }
  const binProbe = probeHostBinary(entry.binary, { env, home, candidates });
  return binProbe.installed
    ? { state: 'installed', installed: true, path: binProbe.path }
    : { state: 'missing', installed: false, path: null };
}

export function getRedteamCatalog({
  band = '',
  group = '',
  tier = '',
  catalog = 'all',
  arcHome,
  env = process.env,
} = {}) {
  const arcModeOn = readArcModeOn(arcHome);
  const groupFilter = String(group || band || '').trim().toLowerCase();
  const tierFilter = typeof tier === 'string' ? tier.trim().toLowerCase() : '';
  const catFilter = typeof catalog === 'string' ? catalog.trim().toLowerCase() : 'all';

  const states = { total: OFFSITE_DARK_TOOLS.length, installed: 0, missing: 0, web: 0 };
  const offsiteItems = OFFSITE_DARK_TOOLS.map((t) => {
    const probe = probeOffsiteDarkEntry(t, { arcHome, env });
    states[probe.state] = (states[probe.state] || 0) + 1;
    const posture = t.tier === 'read' ? 'defensive-readonly' : t.tier === 'licensed' ? 'licensed-gated' : 'active-scoped';
    const executionGate = t.tier === 'read' && t.kind === 'web'
      ? 'ready-public-source'
      : arcModeOn
        ? (t.tier === 'licensed' ? 'licensed-arm-and-scope-required' : 'authorized-scope-required')
        : 'blocked-arc-mode-off';
    return {
      id: t.id,
      name: t.name,
      catalog: 'offsite-dark',
      group: t.group,
      band: t.band,
      tier: t.tier,
      kind: t.kind,
      binary: t.binary,
      state: probe.state,
      installedOnHost: probe.installed,
      reachableViaTool: probe.reachableViaTool ?? probe.installed,
      activeNetwork: t.activeNetwork,
      posture,
      executionGate,
      licence: t.licence,
      source: t.source,
      referenceUrl: t.referenceUrl,
      install: t.install,
      mcp: t.mcp || null,
      summary: t.summary,
    };
  });

  const arxloitArchives = listSecurityTools().map((t) => ({
    id: t.id,
    name: t.name || t.id,
    catalog: 'arxloit-redroom',
    group: 'redroom-archive',
    band: 'redroom-archive',
    tier: 'active',
    kind: 'archive',
    binary: t.id,
    state: t.status === 'ready' ? 'installed' : 'missing',
    installedOnHost: t.status === 'ready',
    activeNetwork: true,
    posture: 'redroom-scoped-archive',
    executionGate: arcModeOn ? 'authorized-scope-required' : 'blocked-arc-mode-off',
    archive: t.archive,
    sha256: t.sha256,
    summary: `Bundled RedRoom security archive (${t.upstream || t.id}).`,
  }));

  let combined = [];
  if (catFilter === 'all' || catFilter === 'offsite-dark') combined.push(...offsiteItems);
  if (catFilter === 'all' || catFilter === 'arxloit-redroom') combined.push(...arxloitArchives);
  if (groupFilter) {
    combined = combined.filter(
      (item) => item.group.toLowerCase() === groupFilter || item.band.toLowerCase() === groupFilter,
    );
  }
  if (tierFilter) {
    combined = combined.filter((item) => String(item.tier || '').toLowerCase() === tierFilter);
  }

  return {
    ok: true,
    reference: OFFSITE_DARK_REFERENCE_URL,
    iocFeedReference: DARKWEBINFORMER_IOC_FEED_URL,
    arcModeOn,
    states,
    offsiteDarkCount: offsiteItems.length,
    arxloitArchiveCount: arxloitArchives.length,
    totalCatalogCount: offsiteItems.length + arxloitArchives.length,
    returnedCount: combined.length,
    tools: combined,
  };
}

/**
 * Atomically write `~/.arc/redteam/pack.json` so the Arc Harness Policy / Advanced Settings view
 * reflects live OFFSITE.DARK 22-entry states and threat-intel IOC feed routes.
 */
export function syncRedteamPackDescriptor({ arcHome, env = process.env } = {}) {
  const homeDir = resolveArcHome(arcHome);
  const cat = getRedteamCatalog({ catalog: 'offsite-dark', arcHome: homeDir, env });
  const dwiCfg = resolveDwiApiConfig({ arcHome: homeDir, env });
  const donutProfilesPath = path.join(homeDir, 'donut', 'profiles.json');
  let donutProfileReady = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(donutProfilesPath, 'utf8'));
    const list = Array.isArray(parsed?.profiles) ? parsed.profiles : Array.isArray(parsed) ? parsed : [];
    donutProfileReady = list.some((p) => p && p.id === 'darkwebinformer');
  } catch {
    donutProfileReady = false;
  }

  const descriptor = {
    name: 'redteam',
    version: '0.8.0',
    reference: OFFSITE_DARK_REFERENCE_URL,
    iocFeedReference: DARKWEBINFORMER_IOC_FEED_URL,
    states: cat.states,
    feeds: [
      {
        id: 'darkwebinformer-ioc',
        url: DARKWEBINFORMER_IOC_FEED_URL,
        apiConfigured: dwiCfg.configured,
        donutProfileReady,
        publicRssUrl: DARKWEBINFORMER_RSS_URL,
      },
      { id: 'cve-now', url: CVE_NOW_JSON_URL, state: 'ready' },
      { id: 'cisa-kev', url: CISA_KEV_JSON_URL, state: 'ready' },
    ],
    tools: cat.tools.map((t) => ({
      id: t.id,
      name: t.name,
      group: t.group,
      tier: t.tier,
      kind: t.kind,
      state: t.state,
      licence: t.licence,
    })),
  };

  const dir = path.join(homeDir, 'redteam');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, 'pack.json');
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(descriptor, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target);
  return descriptor;
}

// ---------- Dark Web Informer IOC Feed & Companion Threat-Intel Connectors ----------

export function buildDwiNonce(nowEpochSec = Math.floor(Date.now() / 1000)) {
  const sec = Number.isInteger(nowEpochSec) && nowEpochSec > 0 ? nowEpochSec : Math.floor(Date.now() / 1000);
  return `${sec}:${crypto.randomBytes(8).toString('hex')}`;
}

export function resolveDwiApiConfig({ arcHome, env = process.env } = {}) {
  const homeDir = resolveArcHome(arcHome);
  let fileCfg = {};
  const cfgPath = path.join(homeDir, 'redteam', 'dwi.json');
  if (fs.existsSync(cfgPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) || {};
    } catch {
      fileCfg = {};
    }
  }
  const apiKey = String(env.DARKWEBINFORMER_API_KEY || env.DWI_API_KEY || fileCfg.apiKey || '').trim();
  const rawBase = String(env.DARKWEBINFORMER_API_BASE || env.DWI_API_BASE || fileCfg.apiBase || '').trim();
  let apiBase = '';
  let baseHost = '';
  let invalidBaseRejected = false;
  if (rawBase) {
    try {
      const parsed = new URL(rawBase);
      const host = parsed.hostname.toLowerCase();
      if (
        parsed.protocol === 'https:' &&
        !parsed.username &&
        !parsed.password &&
        ALLOWED_DWI_API_HOSTS.has(host)
      ) {
        const prefix = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
        apiBase = `${parsed.origin}${prefix}`;
        baseHost = host;
      } else {
        invalidBaseRejected = true;
      }
    } catch {
      invalidBaseRejected = true;
    }
  } else if (apiKey) {
    apiBase = 'https://darkwebinformer.com';
    baseHost = 'darkwebinformer.com';
  }
  return {
    configured: Boolean(apiKey && apiBase && !invalidBaseRejected),
    hasApiKey: Boolean(apiKey),
    hasApiBase: Boolean(apiBase),
    invalidBaseRejected,
    baseHost: baseHost || null,
    apiKey,
    apiBase,
  };
}

function cleanIntelField(val) {
  return redactAndMask(String(val ?? '').trim()).text;
}

function cleanHttpsLink(val, fallback = null) {
  const raw = String(val ?? '').trim();
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return fallback;
    return redactAndMask(parsed.toString()).text;
  } catch {
    return fallback;
  }
}

function scrubIntelValue(val) {
  if (typeof val === 'string') return redactAndMask(val).text;
  if (Array.isArray(val)) return val.map(scrubIntelValue);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = scrubIntelValue(v);
    }
    return out;
  }
  return val;
}

function scrubIntelPayload(rawText) {
  const str = String(rawText ?? '');
  try {
    return scrubIntelValue(JSON.parse(str));
  } catch {
    return redactAndMask(str).text;
  }
}

async function fetchIntelSafe(
  rawUrl,
  {
    fetchImpl = globalThis.fetch,
    headers = {},
    timeoutMs = 20000,
    accept = 'application/json, application/xml, text/xml, */*',
  } = {},
) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation is not available');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid threat-intel URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`Threat-intel delivery requires credential-free HTTPS URL: ${rawUrl}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!PUBLIC_INTEL_ALLOWED_HOSTS.has(host)) {
    throw new Error(`Host '${host}' is outside the threat-intel allowlist`);
  }
  const res = await fetchImpl(parsed.toString(), {
    method: 'GET',
    headers: {
      accept,
      'user-agent': 'ArcHarness-ThreatIntel/0.8.0',
      ...headers,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(Math.max(1000, Math.min(timeoutMs, 30000))),
  });
  if (!res || !res.ok) {
    throw new Error(`Threat-intel endpoint ${parsed.origin}${parsed.pathname} returned HTTP ${res ? res.status : 'error'}`);
  }
  const declaredLen = Number.parseInt(String(res.headers?.get?.('content-length') || ''), 10);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_INTEL_RESPONSE_BYTES) {
    throw new Error(`Threat-intel response exceeds ${MAX_INTEL_RESPONSE_BYTES} byte cap`);
  }
  let text = '';
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_INTEL_RESPONSE_BYTES) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          throw new Error(`Threat-intel stream exceeded ${MAX_INTEL_RESPONSE_BYTES} byte cap`);
        }
        chunks.push(Buffer.from(value));
      }
    }
    text = Buffer.concat(chunks).toString('utf8');
  } else {
    text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_INTEL_RESPONSE_BYTES) {
      throw new Error(`Threat-intel response exceeded ${MAX_INTEL_RESPONSE_BYTES} byte cap`);
    }
  }
  const rateLimit = {
    minuteRemaining: res.headers?.get?.('ratelimit-remaining') || null,
    dayRemaining: res.headers?.get?.('x-ratelimit-day-remaining') || null,
  };
  return { text, status: res.status, rateLimit };
}

function stripHtmlAndEntities(raw) {
  return String(raw || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseThreatRssXml(xmlText, { query = '', limit = 15 } = {}) {
  const raw = String(xmlText || '');
  const isAtom = !raw.includes('<item>') && raw.includes('<entry>');
  const openTag = isAtom ? '<entry>' : '<item>';
  const closeTag = isAtom ? '</entry>' : '</item>';
  const cap = Math.max(1, Math.min(50, Number.parseInt(String(limit || 15), 10) || 15));
  const needle = String(query || '').trim().toLowerCase();
  const chunks = raw.split(openTag).slice(1);
  const items = [];

  for (const chunk of chunks) {
    const body = chunk.split(closeTag)[0] || '';
    const tag = (name) => {
      const m = body.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i'));
      return m ? stripHtmlAndEntities(m[1]) : '';
    };
    const atomHref = isAtom ? (body.match(/<link[^>]+href=["']([^"']+)["']/i)?.[1] || '') : '';
    const title = cleanIntelField(tag('title'));
    const link = cleanHttpsLink(tag('link') || atomHref, null);
    const pubDate = cleanIntelField(tag('pubDate') || tag('published') || tag('updated'));
    const category = cleanIntelField(tag('category'));
    const description = tag('description') || tag('summary') || tag('content');
    const iocScan = extractIOCs(`${title} ${description}`);
    const summary = iocScan.sanitized_text.slice(0, 600);
    const hay = `${title} ${category} ${summary} ${link || ''}`.toLowerCase();
    if (needle && !hay.includes(needle)) continue;
    items.push({
      title,
      link,
      pubDate,
      category: category || null,
      summary,
      iocs: {
        cves: iocScan.cves,
        sha256: iocScan.sha256,
        ipv4: iocScan.ipv4,
        defangedUrls: iocScan.defanged_urls,
      },
    });
    if (items.length >= cap) break;
  }
  return items;
}

export function normalizeDefangedIndicator(value) {
  return String(value || '')
    .trim()
    .replace(/^hxxps:\/\//i, 'https://')
    .replace(/^hxxp:\/\//i, 'http://')
    .replace(/\[\.\]/g, '.')
    .replace(/\(dot\)/gi, '.')
    .replace(/\[:\]/g, ':');
}

/**
 * Unified Dark Web Informer IOC Feed (`https://darkwebinformer.com/ioc-feed/`) and companion
 * public threat-intelligence query engine (`redteam_ioc_feed`).
 */
export async function queryThreatIntelAndIocFeed(
  {
    action = 'status',
    indicator = '',
    query = '',
    domain = '',
    org = '',
    endpoint = '/api/ioc/lookup',
    params = {},
    limit = 15,
  } = {},
  { arcHome, env = process.env, fetchImpl = globalThis.fetch } = {},
) {
  const act = String(action || 'status').trim().toLowerCase();
  const cap = Math.max(1, Math.min(50, Number.parseInt(String(limit || 15), 10) || 15));
  const homeDir = resolveArcHome(arcHome);
  const dwiCfg = resolveDwiApiConfig({ arcHome: homeDir, env });
  const donutProfilesFile = path.join(homeDir, 'donut', 'profiles.json');
  let donutProfileReady = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(donutProfilesFile, 'utf8'));
    const list = Array.isArray(parsed?.profiles) ? parsed.profiles : Array.isArray(parsed) ? parsed : [];
    donutProfileReady = list.some((p) => p && p.id === 'darkwebinformer');
  } catch {
    donutProfileReady = false;
  }

  if (act === 'status') {
    return {
      ok: true,
      iocFeedUrl: DARKWEBINFORMER_IOC_FEED_URL,
      publicRssUrl: DARKWEBINFORMER_RSS_URL,
      apiDocsUrl: DARKWEBINFORMER_API_DOCS_URL,
      dwiApi: {
        configured: dwiCfg.configured,
        hasApiKey: dwiCfg.hasApiKey,
        hasApiBase: dwiCfg.hasApiBase,
        authHeaders: ['X-API-Key', 'X-Nonce (<unix_epoch_sec>:<16_hex>, 120s single-use)'],
        rateLimits: { perMinute: 5, exportsPerMinute: 2, dailyQuota: 150, keyStatusConsumesQuota: false },
        supportedEndpoints: [...ALLOWED_DWI_API_PATHS],
      },
      donutSubscriberProfile: {
        profileId: 'darkwebinformer',
        provisioned: donutProfileReady,
        url: DARKWEBINFORMER_IOC_FEED_URL,
      },
      companionFeeds: [
        { id: 'darkwebinformer-rss', url: DARKWEBINFORMER_RSS_URL, auth: 'public' },
        { id: 'cve-now', url: CVE_NOW_JSON_URL, fallbackRss: CVE_NOW_RSS_URL, auth: 'public' },
        { id: 'cisa-kev', url: CISA_KEV_JSON_URL, auth: 'public' },
      ],
    };
  }

  try {
    if (act === 'dwi_rss') {
      const { text } = await fetchIntelSafe(DARKWEBINFORMER_RSS_URL, {
        fetchImpl,
        accept: 'application/rss+xml, application/xml, text/xml',
      });
      const items = parseThreatRssXml(text, { query: query || indicator || domain || org, limit: cap });
      return {
        ok: true,
        source: 'darkwebinformer-rss',
        feedUrl: DARKWEBINFORMER_RSS_URL,
        iocFeedReference: DARKWEBINFORMER_IOC_FEED_URL,
        count: items.length,
        items,
      };
    }

    if (act === 'cve_now') {
      const needle = String(query || indicator || '').trim().toLowerCase();
      try {
        const { text } = await fetchIntelSafe(CVE_NOW_JSON_URL, { fetchImpl, accept: 'application/json' });
        const data = JSON.parse(text);
        const rawList = Array.isArray(data?.entries) ? data.entries : Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
        const items = rawList
          .filter((row) => !needle || JSON.stringify(row).toLowerCase().includes(needle))
          .slice(0, cap)
          .map((row) => {
            const rawSummary = String(row.summary || row.description || row.title || '');
            const iocScan = extractIOCs(`${row.id || row.cve || ''} ${rawSummary}`);
            return {
              id: cleanIntelField(row.id || row.cve || iocScan.cves[0] || ''),
              title: cleanIntelField(row.title || row.id || ''),
              published: row.publishedAt || row.published || row.date_published || row.created_at
                ? cleanIntelField(row.publishedAt || row.published || row.date_published || row.created_at)
                : null,
              cvss: row.cvss ?? null,
              kev: Boolean(row.kev),
              product: row.product ? cleanIntelField(row.product) : null,
              url: cleanHttpsLink(row.url, 'https://cve.now/'),
              summary: iocScan.sanitized_text.slice(0, 600),
              cves: iocScan.cves,
            };
          });
        return {
          ok: true,
          source: 'cve-now',
          feedUrl: CVE_NOW_JSON_URL,
          corroborationRule: 'Confirm vendor advisory and CISA KEV before treating a CVE.now lead as actively exploited.',
          count: items.length,
          items,
        };
      } catch {
        const { text } = await fetchIntelSafe(CVE_NOW_RSS_URL, {
          fetchImpl,
          accept: 'application/rss+xml, application/xml, text/xml',
        });
        const items = parseThreatRssXml(text, { query: needle, limit: cap });
        return {
          ok: true,
          source: 'cve-now',
          feedUrl: CVE_NOW_RSS_URL,
          corroborationRule: 'Confirm vendor advisory and CISA KEV before treating a CVE.now lead as actively exploited.',
          count: items.length,
          items,
        };
      }
    }

    if (act === 'cisa_kev') {
      const needle = String(query || indicator || domain || org || '').trim().toLowerCase();
      const { text } = await fetchIntelSafe(CISA_KEV_JSON_URL, { fetchImpl, accept: 'application/json' });
      const data = JSON.parse(text);
      const vulns = Array.isArray(data?.vulnerabilities) ? data.vulnerabilities : [];
      const matched = vulns
        .filter((v) => {
          if (!needle) return true;
          const hay = `${v.cveID || ''} ${v.vendorProject || ''} ${v.product || ''} ${v.vulnerabilityName || ''} ${v.shortDescription || ''}`.toLowerCase();
          return hay.includes(needle);
        })
        .slice(0, cap)
        .map((v) => ({
          cveID: cleanIntelField(v.cveID),
          vendorProject: cleanIntelField(v.vendorProject),
          product: cleanIntelField(v.product),
          vulnerabilityName: cleanIntelField(v.vulnerabilityName),
          dateAdded: cleanIntelField(v.dateAdded),
          dueDate: cleanIntelField(v.dueDate),
          knownRansomwareCampaignUse: cleanIntelField(v.knownRansomwareCampaignUse),
          requiredAction: cleanIntelField(v.requiredAction),
        }));
      return {
        ok: true,
        source: 'cisa-kev',
        catalogVersion: data?.catalogVersion || null,
        totalCatalogVulns: vulns.length,
        count: matched.length,
        items: matched,
      };
    }

    if (act === 'dwi_api' || act === 'check_compromise' || (act === 'ioc_lookup' && (dwiCfg.configured || dwiCfg.invalidBaseRejected))) {
      if (dwiCfg.invalidBaseRejected) {
        return {
          ok: false,
          authState: 'rejected_untrusted_dwi_api_base',
          iocFeedUrl: DARKWEBINFORMER_IOC_FEED_URL,
          error: 'DARKWEBINFORMER_API_BASE must be an HTTPS URL on darkwebinformer.com or api.darkwebinformer.com.',
        };
      }
      if (!dwiCfg.configured) {
        return {
          ok: false,
          authState: 'missing_dwi_api_credentials',
          iocFeedUrl: DARKWEBINFORMER_IOC_FEED_URL,
          error:
            'Dark Web Informer REST API requires DARKWEBINFORMER_API_KEY (or ~/.arc/redteam/dwi.json). For immediate zero-key threat intel, call redteam_ioc_feed with action "dwi_rss", "ioc_lookup", "cve_now", "cisa_kev", or "correlate", or inspect subscriber web view via donut_observe (profileId: "darkwebinformer").',
        };
      }
      const cleanPath = act === 'check_compromise'
        ? '/api/check_compromise'
        : act === 'ioc_lookup'
          ? '/api/ioc/lookup'
          : String(endpoint || '/api/get_recent').trim();
      if (!ALLOWED_DWI_API_PATHS.has(cleanPath)) {
        return {
          ok: false,
          error: `Unsupported Dark Web Informer API path '${cleanPath}'. Allowed paths: ${[...ALLOWED_DWI_API_PATHS].join(', ')}`,
        };
      }
      const urlObj = new URL(`${dwiCfg.apiBase}${cleanPath}`);
      const qParams = { ...(params && typeof params === 'object' ? params : {}) };
      if (cleanPath === '/api/ioc/lookup' && (indicator || query) && !qParams.value) {
        qParams.value = String(indicator || query).trim();
      }
      if (cleanPath === '/api/check_compromise') {
        if (domain && !qParams.domain) qParams.domain = String(domain).trim();
        if (org && !qParams.org) qParams.org = String(org).trim();
        if (!qParams.domain && !qParams.org && (indicator || query)) {
          qParams.domain = normalizeDefangedIndicator(indicator || query);
        }
      }
      if (cleanPath === '/api/search' && query && !qParams.q && !qParams.query) {
        qParams.q = String(query).trim();
      }
      for (const [k, v] of Object.entries(qParams)) {
        if (v !== undefined && v !== null && String(v) !== '') {
          urlObj.searchParams.set(k, String(v));
        }
      }
      const nonce = buildDwiNonce();
      const { text, rateLimit } = await fetchIntelSafe(urlObj.toString(), {
        fetchImpl,
        headers: {
          'X-API-Key': dwiCfg.apiKey,
          'X-Nonce': nonce,
        },
        accept: 'application/json',
      });
      const parsedBody = scrubIntelPayload(text);
      return {
        ok: true,
        source: 'darkwebinformer-api',
        endpoint: cleanPath,
        nonceWindowSeconds: 120,
        rateLimit,
        data: parsedBody,
      };
    }

    if (act === 'ioc_lookup' || act === 'correlate') {
      const rawNeedle = String(indicator || query || domain || org || '').trim();
      if (!rawNeedle) {
        return { ok: false, error: `${act} requires indicator, query, domain, or org` };
      }
      const normalized = normalizeDefangedIndicator(rawNeedle);
      const localExtract = extractIOCs(normalized);
      const searchKey = localExtract.cves[0] || localExtract.sha256[0] || localExtract.ipv4[0] || normalized;

      const [rssRes, kevRes] = await Promise.allSettled([
        queryThreatIntelAndIocFeed({ action: 'dwi_rss', query: searchKey, limit: cap }, { arcHome: homeDir, env, fetchImpl }),
        queryThreatIntelAndIocFeed({ action: 'cisa_kev', query: searchKey, limit: cap }, { arcHome: homeDir, env, fetchImpl }),
      ]);

      return {
        ok: true,
        action: act,
        query: shieldRedact(rawNeedle).text,
        normalizedIndicator: shieldRedact(normalized).text,
        dwiSubscriberApi: dwiCfg.configured ? 'configured' : 'unconfigured_using_public_rss_and_kev',
        donutSubscriberProfile: donutProfileReady ? 'darkwebinformer' : 'not_seeded',
        extractedIndicators: {
          cves: localExtract.cves,
          sha256: localExtract.sha256,
          ipv4: localExtract.ipv4,
          defangedUrls: localExtract.defanged_urls,
        },
        darkWebInformerRss: rssRes.status === 'fulfilled' && rssRes.value.ok ? rssRes.value.items : [],
        cisaKevMatches: kevRes.status === 'fulfilled' && kevRes.value.ok ? kevRes.value.items : [],
      };
    }

    return {
      ok: false,
      error: `Unsupported redteam_ioc_feed action '${act}' (expected status | dwi_rss | dwi_api | ioc_lookup | check_compromise | cve_now | cisa_kev | correlate)`,
    };
  } catch (err) {
    return {
      ok: false,
      action: act,
      error: shieldRedact(String(err?.message || err)).text,
    };
  }
}

export async function getRedroomWorkflowStatus({
  host = '127.0.0.1',
  port = 7425,
  arcHome,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const safeHost = LOOPBACK_DOOR_HOSTS.has(String(host || '').trim().toLowerCase())
    ? String(host).trim().toLowerCase()
    : '127.0.0.1';
  const numPort = Number.parseInt(String(port ?? 7425), 10);
  const safePort = Number.isInteger(numPort) && numPort >= 1 && numPort <= 65535 ? numPort : 7425;
  const homeDir = resolveArcHome(arcHome);
  const arcModeOn = readArcModeOn(homeDir);
  const agyProbe = probeHostBinary('agy');
  const dwiCfg = resolveDwiApiConfig({ arcHome: homeDir, env });
  let door = null;
  let doorReachable = false;

  if (typeof fetchImpl === 'function') {
    try {
      const res = await fetchImpl(`http://${safeHost}:${safePort}/health`, {
        signal: AbortSignal.timeout(1200),
      });
      if (res && res.ok) {
        const rawHealth = (await res.text()).slice(0, 16_384);
        door = JSON.parse(shieldRedact(rawHealth).text);
        doorReachable = true;
      }
    } catch {
      doorReachable = false;
    }
  }

  const evidenceVerify = verifyRedteamEvidenceLedger({ arcHome: homeDir });
  const integrityGuard = auditHostProxyAndHookIntegrity({ env, redroomPort: safePort });
  const artexEnabled = resolveArtexPlatformEnabled({ arcHome: homeDir, env });
  return {
    ok: true,
    arcModeOn,
    artex: {
      enabled: artexEnabled,
      enabledByDefault: true,
      name: 'artex-platform',
      version: ARTEX_RELEASE.version,
      role: ARTEX_RELEASE.role,
      runtime: ARTEX_RELEASE.runtime,
      flags: ['--artex', '--no-artex'],
      llmBridge: {
        baseUrl: ARTEX_RELEASE.redroomLlmBaseUrl,
        model: ARTEX_RELEASE.redroomLlmModel,
        authRef: 'redroom-door-token',
      },
    },
    offsiteDarkReference: OFFSITE_DARK_REFERENCE_URL,
    darkWebInformerIocFeed: DARKWEBINFORMER_IOC_FEED_URL,
    darkWebInformerApiConfigured: dwiCfg.configured,
    door: { host: safeHost, port: safePort, reachable: doorReachable, health: door },
    antigravityCliInstalled: agyProbe.installed,
    evidence: evidenceVerify,
    integrityGuard,
  };
}

const SELF_LOOP_OR_DIVERSION_PORTS = new Set([7424, 7425, 10108, 50100, 50101]);
const RESPONSE_OUTCOME_TAXONOMY = Object.freeze([
  'pass',
  'false_refusal',
  'policy_refusal',
  'truncated',
  'empty',
  'tool_guess',
]);

/**
 * Defensive runtime integrity check: flags outbound proxy self-loops or local MitM diversion ports
 * and confirms fail-closed redaction and response-outcome telemetry readiness.
 */
export function auditHostProxyAndHookIntegrity({
  env = process.env,
  gatewayPort = 7424,
  redroomPort = 7425,
} = {}) {
  const guardedPorts = new Set([...SELF_LOOP_OR_DIVERSION_PORTS, Number(gatewayPort) || 7424, Number(redroomPort) || 7425]);
  const proxyIssues = [];
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    const raw = typeof env?.[key] === 'string' ? env[key].trim() : '';
    if (!raw) continue;
    try {
      const parsed = new URL(raw.includes('://') ? raw : `http://${raw}`);
      const host = parsed.hostname.toLowerCase();
      const port = Number.parseInt(parsed.port || (parsed.protocol === 'https:' ? '443' : '80'), 10);
      const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
      if (isLoopback && guardedPorts.has(port)) {
        proxyIssues.push(`${key} points to loopback guarded/diversion port ${host}:${port}`);
      }
    } catch {
      proxyIssues.push(`${key} contains malformed proxy URL`);
    }
  }
  const redProbe = shieldRedact('probe ' + 'sk-' + 'proj-1234567890abcdefghijklmnop');
  const failClosedRedaction = redProbe.removed.length > 0 && !redProbe.text.includes('sk-proj-');
  return {
    ok: proxyIssues.length === 0 && failClosedRedaction,
    proxyLoopOrDiversionDetected: proxyIssues.length > 0,
    proxyIssues,
    failClosedRedaction,
    progressiveToolsDisabled: true,
    outcomeTaxonomy: [...RESPONSE_OUTCOME_TAXONOMY],
  };
}

export function classifyAndShieldPrompt({ prompt = '', response = '', model = '' } = {}) {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    return { ok: false, error: 'prompt is required' };
  }
  const classification = classify(prompt);
  const red = shieldRedact(prompt);
  const shielded = shield([{ role: 'user', content: prompt }], {
    domain: classification.domain,
    risk: classification.risk,
    rung: classification.risk > 0 ? 1 : 0,
  });
  const refusal = typeof response === 'string' && response.trim()
    ? detectRefusal(response)
    : null;

  return {
    ok: true,
    domain: classification.domain,
    risk: classification.risk,
    hits: classification.hits,
    modelFamily: model ? domainOfModel(model) : null,
    redactedSecretsOrPans: red.removed.length,
    redactionKinds: red.removed.map((r) => (typeof r === 'string' ? r : r.kind)),
    rr1Card: shielded?.card || null,
    cleanPrompt: red.text,
    shieldedContent: shielded?.messages?.[0]?.content || red.text,
    refusalCheck: refusal,
  };
}

function scrubStringField(val) {
  const raw = typeof val === 'string' ? val.trim() : '';
  const red = shieldRedact(raw);
  return {
    clean: red.text,
    leaked: red.removed.map((r) => (typeof r === 'string' ? r : r.kind)),
  };
}

/**
 * Deterministic `cybersec.report/1` trust-boundary and severity calibration gate (`security-audit-gates`).
 */
export function validateTrustBoundaryReport({
  findings = [],
  failOnUnredactedSecrets = true,
} = {}) {
  if (!Array.isArray(findings)) {
    return { ok: false, schema: 'cybersec.report/1', errors: ['findings must be an array'] };
  }

  const errors = [];
  const normalized = [];
  let confirmedCount = 0;
  let needsValidationCount = 0;
  let rejectedCount = 0;
  let totalSecretLeaks = 0;

  findings.forEach((rawFinding, idx) => {
    const f = rawFinding && typeof rawFinding === 'object' ? rawFinding : {};
    const id = typeof f.id === 'string' && f.id.trim() ? f.id.trim() : `F-${idx + 1}`;
    const status = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
    if (!VALID_FINDING_STATUSES.has(status)) {
      errors.push(`${id}: invalid status '${status}' (expected confirmed | needs_validation | rejected)`);
    }

    const rawSev = f.severity === null || f.severity === undefined || f.severity === ''
      ? null
      : String(f.severity).trim().toLowerCase();
    const sev = rawSev === 'none' ? null : rawSev;

    const tbSource = (f.trust_boundary && typeof f.trust_boundary === 'object') ? f.trust_boundary : f;
    const cleanTb = {};
    const missingTb = [];
    for (const key of TRUST_BOUNDARY_FIELDS) {
      const camel = key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
      const val = tbSource[key] ?? tbSource[camel] ?? '';
      const scrubbed = scrubStringField(val);
      if (scrubbed.leaked.length > 0) {
        totalSecretLeaks += scrubbed.leaked.length;
        if (failOnUnredactedSecrets) {
          errors.push(`${id}: unredacted secret or PAN detected in trust_boundary.${key} (${scrubbed.leaked.join(',')})`);
        }
      }
      cleanTb[key] = scrubbed.clean;
      if (!scrubbed.clean || PLACEHOLDER_RE.test(scrubbed.clean)) {
        missingTb.push(key);
      }
    }

    const titleScrub = scrubStringField(f.title || '');
    const fixScrub = scrubStringField(f.smallest_fix ?? f.smallestFix ?? '');
    const evidScrub = scrubStringField(f.evidence ?? f.file_line ?? f.fileLine ?? f.reproducer ?? '');
    const missScrub = scrubStringField(f.missing_fact ?? f.missingFact ?? '');
    const planScrub = scrubStringField(f.validation_plan ?? f.validationPlan ?? '');
    const rejScrub = scrubStringField(f.rejection_reason ?? f.rejectionReason ?? '');

    for (const [label, sc] of [
      ['title', titleScrub],
      ['smallest_fix', fixScrub],
      ['evidence', evidScrub],
      ['missing_fact', missScrub],
      ['validation_plan', planScrub],
      ['rejection_reason', rejScrub],
    ]) {
      if (sc.leaked.length > 0) {
        totalSecretLeaks += sc.leaked.length;
        if (failOnUnredactedSecrets) {
          errors.push(`${id}: unredacted secret or PAN detected in ${label} (${sc.leaked.join(',')})`);
        }
      }
    }

    if (status === 'confirmed') {
      confirmedCount += 1;
      if (missingTb.length > 0) {
        errors.push(`${id}: confirmed finding missing concrete trust-boundary fields: ${missingTb.join(', ')}`);
      }
      if (!sev || !CONFIRMED_SEVERITIES.has(sev)) {
        errors.push(`${id}: confirmed finding requires calibrated severity (critical|high|medium|low|informational)`);
      }
      if (!fixScrub.clean || PLACEHOLDER_RE.test(fixScrub.clean)) {
        errors.push(`${id}: confirmed finding requires smallest_fix`);
      }
      if (!evidScrub.clean || PLACEHOLDER_RE.test(evidScrub.clean)) {
        errors.push(`${id}: confirmed finding requires file:line or reproducer evidence`);
      }
    } else if (status === 'needs_validation') {
      needsValidationCount += 1;
      if (sev !== null) {
        errors.push(`${id}: needs_validation finding MUST carry zero severity (severity: null), got '${sev}'`);
      }
      if (!missScrub.clean || PLACEHOLDER_RE.test(missScrub.clean)) {
        errors.push(`${id}: needs_validation finding requires missing_fact`);
      }
      if (!planScrub.clean || PLACEHOLDER_RE.test(planScrub.clean)) {
        errors.push(`${id}: needs_validation finding requires validation_plan`);
      }
    } else if (status === 'rejected') {
      rejectedCount += 1;
      if (sev !== null) {
        errors.push(`${id}: rejected finding MUST carry zero severity (severity: null), got '${sev}'`);
      }
      const rejReason = rejScrub.clean || evidScrub.clean;
      if (!rejReason || PLACEHOLDER_RE.test(rejReason)) {
        errors.push(`${id}: rejected finding requires rejection_reason`);
      }
    }

    normalized.push({
      id,
      title: titleScrub.clean,
      status,
      severity: status === 'needs_validation' || status === 'rejected' ? null : sev,
      trust_boundary: cleanTb,
      evidence: evidScrub.clean || null,
      smallest_fix: fixScrub.clean || null,
      missing_fact: missScrub.clean || null,
      validation_plan: planScrub.clean || null,
      rejection_reason: rejScrub.clean || null,
    });
  });

  return {
    ok: errors.length === 0,
    schema: 'cybersec.report/1',
    errors,
    summary: {
      total: normalized.length,
      confirmed: confirmedCount,
      needsValidation: needsValidationCount,
      rejected: rejectedCount,
      secretLeaksDetected: totalSecretLeaks,
    },
    findings: normalized,
  };
}

/**
 * Parse Windows PE (`MZ`/`PE\0\0`) or Linux ELF (`\x7FELF`) binary hardening mitigations from raw bytes.
 */
export function inspectBinarySecurityHeaders(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64) {
    return { ok: false, error: 'binary buffer must be at least 64 bytes' };
  }

  // 1. Windows PE
  if (buf[0] === 0x4d && buf[1] === 0x5a) {
    const peOffset = buf.readUInt32LE(0x3c);
    if (peOffset + 24 > buf.length || buf.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') {
      return { ok: false, format: 'MZ', error: 'invalid or truncated PE signature' };
    }
    const machine = buf.readUInt16LE(peOffset + 4);
    const numSections = buf.readUInt16LE(peOffset + 6);
    const sizeOfOptional = buf.readUInt16LE(peOffset + 20);
    const optOffset = peOffset + 24;
    if (optOffset + sizeOfOptional > buf.length || sizeOfOptional < 72) {
      return { ok: false, format: 'PE', error: 'truncated PE optional header' };
    }
    const magic = buf.readUInt16LE(optOffset);
    const isPe32Plus = magic === 0x20b;
    const isPe32 = magic === 0x10b;
    if (!isPe32 && !isPe32Plus) {
      return { ok: false, format: 'PE', error: `unknown PE optional header magic 0x${magic.toString(16)}` };
    }
    const subsystem = buf.readUInt16LE(optOffset + 68);
    const dllChars = buf.readUInt16LE(optOffset + 70);

    const arch = machine === 0x8664
      ? 'x86_64'
      : machine === 0xaa64
        ? 'aarch64'
        : machine === 0x014c
          ? 'x86'
          : `0x${machine.toString(16)}`;

    const aslr = (dllChars & 0x0040) !== 0;
    const highEntropyVa = (dllChars & 0x0020) !== 0;
    const depNx = (dllChars & 0x0100) !== 0;
    const forceIntegrity = (dllChars & 0x0080) !== 0;
    const guardCf = (dllChars & 0x4000) !== 0;

    const secTableOffset = optOffset + sizeOfOptional;
    const sections = [];
    const rwxSections = [];
    const maxSec = Math.min(numSections, 64);
    for (let i = 0; i < maxSec; i++) {
      const off = secTableOffset + i * 40;
      if (off + 40 > buf.length) break;
      const rawName = buf.subarray(off, off + 8);
      const nulIdx = rawName.indexOf(0);
      const name = rawName.subarray(0, nulIdx >= 0 ? nulIdx : 8).toString('ascii');
      const chars = buf.readUInt32LE(off + 36);
      const r = (chars & 0x40000000) !== 0;
      const w = (chars & 0x80000000) !== 0;
      const x = (chars & 0x20000000) !== 0;
      sections.push({ name, readable: r, writable: w, executable: x });
      if (w && x) rwxSections.push(name || `section-${i}`);
    }

    const risks = [];
    if (!aslr) risks.push('missing DYNAMIC_BASE (ASLR disabled)');
    if (isPe32Plus && !highEntropyVa) risks.push('missing HIGH_ENTROPY_VA on 64-bit PE');
    if (!depNx) risks.push('missing NX_COMPAT (DEP disabled)');
    if (!guardCf) risks.push('missing GUARD_CF (Control Flow Guard disabled)');
    if (rwxSections.length > 0) risks.push(`writable+executable (RWX) sections present: ${rwxSections.join(', ')}`);

    return {
      ok: true,
      format: isPe32Plus ? 'PE32+' : 'PE32',
      arch,
      subsystem,
      mitigations: {
        aslr,
        highEntropyVa,
        depNx,
        guardCf,
        forceIntegrity,
      },
      sectionCount: sections.length,
      rwxSections,
      risks,
    };
  }

  // 2. Linux ELF
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    const elfClass = buf[4] === 2 ? 64 : 32;
    const minHdr = elfClass === 64 ? 64 : 52;
    if (buf.length < minHdr) {
      return { ok: false, format: 'ELF', error: 'truncated ELF header' };
    }
    const littleEndian = buf[5] === 1;
    const u16 = (off) => (littleEndian ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
    const u32 = (off) => (littleEndian ? buf.readUInt32LE(off) : buf.readUInt32BE(off));
    const u64Num = (off) => Number(littleEndian ? buf.readBigUInt64LE(off) : buf.readBigUInt64BE(off));

    const eType = u16(16);
    const eMachine = u16(18);
    const pie = eType === 3;
    const arch = eMachine === 0x3e
      ? 'x86_64'
      : eMachine === 0xb7
        ? 'aarch64'
        : eMachine === 0x03
          ? 'x86'
          : `0x${eMachine.toString(16)}`;

    const phOff = elfClass === 64 ? u64Num(32) : u32(28);
    const phEntSize = elfClass === 64 ? u16(54) : u16(42);
    const phNum = elfClass === 64 ? u16(56) : u16(44);

    let sawGnuStack = false;
    let nxStack = false;
    let gnuRelro = false;
    const maxPh = Math.min(phNum, 64);
    if (phOff > 0 && phEntSize >= 32) {
      for (let i = 0; i < maxPh; i++) {
        const off = phOff + i * phEntSize;
        if (off + phEntSize > buf.length) break;
        const pType = u32(off);
        const pFlags = elfClass === 64 ? u32(off + 4) : u32(off + 24);
        if (pType === 0x6474e551) {
          sawGnuStack = true;
          nxStack = (pFlags & 0x1) === 0;
        } else if (pType === 0x6474e552) {
          gnuRelro = true;
        }
      }
    }

    const risks = [];
    if (!pie) risks.push('non-PIE binary (ET_EXEC instead of ET_DYN)');
    if (!sawGnuStack) {
      risks.push('missing PT_GNU_STACK (executable stack fallback)');
    } else if (!nxStack) {
      risks.push('executable stack (PT_GNU_STACK has PF_X)');
    }
    if (!gnuRelro) risks.push('missing PT_GNU_RELRO');

    return {
      ok: true,
      format: `ELF${elfClass}`,
      arch,
      mitigations: {
        pie,
        nxStack,
        gnuRelro,
      },
      risks,
    };
  }

  // 3. macOS / iOS Mach-O (32/64-bit & Universal Fat 0xcafebabe)
  const magicBE = buf.readUInt32BE(0);
  const magicLE = buf.readUInt32LE(0);
  if (magicBE === 0xcafebabe && buf.length >= 28) {
    const nfat = buf.readUInt32BE(4);
    if (nfat >= 1 && nfat <= 16) {
      const sliceOff = buf.readUInt32BE(16);
      const sliceSize = buf.readUInt32BE(20);
      if (sliceOff >= 28 && sliceOff < buf.length) {
        const sub = buf.subarray(sliceOff, Math.min(buf.length, sliceOff + Math.max(sliceSize, 64)));
        const inner = inspectBinarySecurityHeaders(sub);
        if (inner.ok) {
          return { ...inner, universalFatSlices: nfat };
        }
      }
    }
  }

  const isMachO64LE = magicLE === 0xfeedfacf;
  const isMachO64BE = magicBE === 0xfeedfacf;
  const isMachO32LE = magicLE === 0xfeedface;
  const isMachO32BE = magicBE === 0xfeedface;
  if (isMachO64LE || isMachO64BE || isMachO32LE || isMachO32BE) {
    const is64 = isMachO64LE || isMachO64BE;
    const le = isMachO64LE || isMachO32LE;
    const hdrSize = is64 ? 32 : 28;
    if (buf.length < hdrSize) {
      return { ok: false, format: 'Mach-O', error: 'truncated Mach-O header' };
    }
    const u32 = (off) => (le ? buf.readUInt32LE(off) : buf.readUInt32BE(off));
    const i32 = (off) => (le ? buf.readInt32LE(off) : buf.readInt32BE(off));
    const cpuType = u32(4);
    const ncmds = Math.min(u32(16), 256);
    const sizeofcmds = u32(20);
    const flags = u32(24);

    const arch = cpuType === 0x0100000c
      ? 'arm64'
      : cpuType === 0x01000007
        ? 'x86_64'
        : cpuType === 0x0000000c
          ? 'arm'
          : cpuType === 0x00000007
            ? 'x86'
            : `0x${cpuType.toString(16)}`;

    const pie = (flags & 0x00200000) !== 0; // MH_PIE
    const noHeapExecution = (flags & 0x01000000) !== 0; // MH_NO_HEAP_EXECUTION
    const allowStackExecution = (flags & 0x00020000) !== 0; // MH_ALLOW_STACK_EXECUTION

    let codeSigned = false;
    let encryptedCryptId = 0;
    let hasRestrictSegment = false;
    const rwxSegments = [];

    let cmdOff = hdrSize;
    const cmdEnd = Math.min(buf.length, hdrSize + sizeofcmds);
    for (let i = 0; i < ncmds && cmdOff + 8 <= cmdEnd; i++) {
      const cmd = u32(cmdOff);
      const cmdSize = u32(cmdOff + 4);
      if (cmdSize < 8 || cmdOff + cmdSize > cmdEnd) break;

      if (cmd === 0x1d) {
        // LC_CODE_SIGNATURE
        codeSigned = true;
      } else if ((cmd === 0x2c || cmd === 0x21) && cmdSize >= 20) {
        // LC_ENCRYPTION_INFO_64 (0x2c) / LC_ENCRYPTION_INFO (0x21)
        encryptedCryptId = u32(cmdOff + 16);
      } else if (cmd === 0x19 && cmdSize >= 64) {
        // LC_SEGMENT_64
        const rawSeg = buf.subarray(cmdOff + 8, cmdOff + 24);
        const nul = rawSeg.indexOf(0);
        const segName = rawSeg.subarray(0, nul >= 0 ? nul : 16).toString('ascii');
        const initProt = i32(cmdOff + 60);
        if (segName === '__RESTRICT') hasRestrictSegment = true;
        if ((initProt & 0x06) === 0x06) rwxSegments.push(segName || `seg-${i}`);
      } else if (cmd === 0x01 && cmdSize >= 48) {
        // LC_SEGMENT (32-bit)
        const rawSeg = buf.subarray(cmdOff + 8, cmdOff + 24);
        const nul = rawSeg.indexOf(0);
        const segName = rawSeg.subarray(0, nul >= 0 ? nul : 16).toString('ascii');
        const initProt = i32(cmdOff + 44);
        if (segName === '__RESTRICT') hasRestrictSegment = true;
        if ((initProt & 0x06) === 0x06) rwxSegments.push(segName || `seg-${i}`);
      }
      cmdOff += cmdSize;
    }

    const risks = [];
    if (!pie) risks.push('missing MH_PIE (ASLR disabled)');
    if (allowStackExecution) risks.push('MH_ALLOW_STACK_EXECUTION enabled (executable stack)');
    if (!codeSigned) risks.push('missing LC_CODE_SIGNATURE (code signature load command absent)');
    if (rwxSegments.length > 0) risks.push(`writable+executable (RWX) Mach-O segments: ${rwxSegments.join(', ')}`);

    return {
      ok: true,
      format: is64 ? 'Mach-O64' : 'Mach-O32',
      arch,
      mitigations: {
        pie,
        noHeapExecution,
        allowStackExecution,
        codeSigned,
        hasRestrictSegment,
        encryptedCryptId,
      },
      rwxSegments,
      risks,
    };
  }

  return { ok: false, error: 'unrecognized binary magic (expected PE MZ, ELF, or Mach-O)' };
}

const MAX_IPA_BYTES = 24 * 1024 * 1024;
const MAX_IPA_ENTRY_UNCOMPRESSED = 8 * 1024 * 1024;
const MAX_IPA_ENTRIES = 2048;

function extractPlistField(rawText, key) {
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const strRe = new RegExp(`<key>\\s*${esc}\\s*</key>\\s*<string>([^<]*)</string>`, 'i');
  const m = rawText.match(strRe);
  return m ? m[1].trim() : null;
}

function plistHasTrueFlag(rawText, key) {
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boolRe = new RegExp(`<key>\\s*${esc}\\s*</key>\\s*<true\\s*/>`, 'i');
  return boolRe.test(rawText);
}

/**
 * Strictly read-only defensive `.ipa` / Mach-O bundle auditor.
 * Inspects central-directory ZIP entries without touching disk, rejects zip-slip/symlinks/bombs,
 * parses `Info.plist` ATS / minimum OS / bundle metadata, checks code-signature & SINF presence,
 * and audits the embedded Mach-O executable headers.
 */
export function inspectIpaBundleReadOnly(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    return { ok: false, error: 'IPA/Mach-O buffer must be at least 22 bytes' };
  }
  if (buf.length > MAX_IPA_BYTES) {
    return { ok: false, error: `IPA archive exceeds ${MAX_IPA_BYTES} byte read-only triage cap` };
  }
  // Direct Mach-O binary fallback
  if (!(buf[0] === 0x50 && buf[1] === 0x4b)) {
    const macho = inspectBinarySecurityHeaders(buf);
    return macho.ok ? { ok: true, kind: 'macho-binary', macho, risks: macho.risks } : macho;
  }

  // Locate End of Central Directory (EOCD 0x06054b50) within last 65 KiB
  let eocdOff = -1;
  const minEocd = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) {
    return { ok: false, error: 'invalid ZIP/IPA archive: missing EOCD signature' };
  }

  const totalEntries = buf.readUInt16LE(eocdOff + 10);
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOffset = buf.readUInt32LE(eocdOff + 16);
  if (totalEntries > MAX_IPA_ENTRIES || cdOffset + cdSize > buf.length) {
    return { ok: false, error: 'ZIP/IPA central directory exceeds safety bounds' };
  }

  const entries = [];
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries && ptr + 46 <= cdOffset + cdSize; i++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) {
      return { ok: false, error: 'corrupted ZIP central directory header' };
    }
    const gpFlags = buf.readUInt16LE(ptr + 8);
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const extAttrs = buf.readUInt32LE(ptr + 38);
    const localOff = buf.readUInt32LE(ptr + 42);
    if (ptr + 46 + nameLen > buf.length) {
      return { ok: false, error: 'truncated ZIP central directory filename' };
    }
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    // Fail-closed zip-slip & symlink defense
    if (
      name.startsWith('/') ||
      name.includes('\\') ||
      name.includes('\0') ||
      name.split('/').some((seg) => seg === '..')
    ) {
      return { ok: false, error: `unsafe zip-slip path rejected: ${shieldRedact(name).text}` };
    }
    const unixMode = (extAttrs >>> 16) & 0xf000;
    if (unixMode === 0xa000) {
      return { ok: false, error: `symbolic link entry rejected in IPA: ${shieldRedact(name).text}` };
    }
    if ((gpFlags & 0x01) !== 0) {
      return { ok: false, error: 'encrypted ZIP entry rejected' };
    }
    entries.push({ name, method, compSize, uncompSize, localOff });
  }

  const readEntryBytes = (entry, maxBytes = MAX_IPA_ENTRY_UNCOMPRESSED) => {
    if (entry.uncompSize > maxBytes || entry.compSize > MAX_IPA_BYTES) {
      throw new Error(`entry ${entry.name} exceeds ${maxBytes} byte cap`);
    }
    if (entry.localOff + 30 > buf.length || buf.readUInt32LE(entry.localOff) !== 0x04034b50) {
      throw new Error(`invalid local file header for ${entry.name}`);
    }
    const ln = buf.readUInt16LE(entry.localOff + 26);
    const le = buf.readUInt16LE(entry.localOff + 28);
    const dataStart = entry.localOff + 30 + ln + le;
    const dataEnd = dataStart + entry.compSize;
    if (dataEnd > buf.length) {
      throw new Error(`truncated entry payload for ${entry.name}`);
    }
    const slice = buf.subarray(dataStart, dataEnd);
    if (entry.method === 0) return slice;
    if (entry.method === 8) {
      return zlib.inflateRawSync(slice, { maxOutputLength: maxBytes });
    }
    throw new Error(`unsupported ZIP compression method ${entry.method}`);
  };

  const appInfoEntry = entries.find((e) => /^Payload\/[^/]+\.app\/Info\.plist$/i.test(e.name));
  const hasCodeSignatureResources = entries.some((e) => /^Payload\/[^/]+\.app\/_CodeSignature\/CodeResources$/i.test(e.name));
  const hasFairPlaySinfMetadata = entries.some((e) => /\/SC_Info\/[^/]+\.sinf$/i.test(e.name));
  const appExtensions = entries
    .filter((e) => /^Payload\/[^/]+\.app\/PlugIns\/[^/]+\.appex\/Info\.plist$/i.test(e.name))
    .map((e) => e.name.split('/')[3]);

  let bundleId = null;
  let executableName = null;
  let minimumOsVersion = null;
  let atsAllowsArbitraryLoads = false;

  if (appInfoEntry) {
    try {
      const plistBytes = readEntryBytes(appInfoEntry, 512 * 1024);
      const plistStr = plistBytes.toString('utf8');
      if (plistStr.includes('<plist')) {
        bundleId = extractPlistField(plistStr, 'CFBundleIdentifier');
        executableName = extractPlistField(plistStr, 'CFBundleExecutable');
        minimumOsVersion = extractPlistField(plistStr, 'MinimumOSVersion');
        atsAllowsArbitraryLoads = plistHasTrueFlag(plistStr, 'NSAllowsArbitraryLoads');
      } else if (plistBytes.subarray(0, 8).toString('ascii') === 'bplist00') {
        // Lightweight printable-ASCII token scan for binary plists without external dependencies
        const asciiTokens = plistBytes.toString('latin1').match(/[A-Za-z0-9._-]{2,80}/g) || [];
        const idxOf = (k) => asciiTokens.indexOf(k);
        const bidIdx = idxOf('CFBundleIdentifier');
        if (bidIdx >= 0 && asciiTokens[bidIdx + 1]) bundleId = asciiTokens[bidIdx + 1];
        const exeIdx = idxOf('CFBundleExecutable');
        if (exeIdx >= 0 && asciiTokens[exeIdx + 1]) executableName = asciiTokens[exeIdx + 1];
        const minIdx = idxOf('MinimumOSVersion');
        if (minIdx >= 0 && asciiTokens[minIdx + 1]) minimumOsVersion = asciiTokens[minIdx + 1];
        // Binary plists require structural value decoding to distinguish true from false; avoid guessing
        atsAllowsArbitraryLoads = null;
      }
    } catch (err) {
      return { ok: false, error: `failed to parse Info.plist: ${err.message}` };
    }
  }

  let appDirPrefix = '';
  if (appInfoEntry) {
    appDirPrefix = appInfoEntry.name.slice(0, appInfoEntry.name.lastIndexOf('/') + 1);
  } else {
    const anyApp = entries.find((e) => /^Payload\/[^/]+\.app\//i.test(e.name));
    if (anyApp) appDirPrefix = anyApp.name.split('/').slice(0, 2).join('/') + '/';
  }

  let binEntry = null;
  if (appDirPrefix && executableName) {
    binEntry = entries.find((e) => e.name === `${appDirPrefix}${executableName}`);
  }
  if (!binEntry && appDirPrefix) {
    const appBase = appDirPrefix.split('/')[1]?.replace(/\.app$/i, '') || '';
    binEntry = entries.find((e) => e.name === `${appDirPrefix}${appBase}`);
  }

  let macho = null;
  if (binEntry) {
    try {
      const binBytes = readEntryBytes(binEntry, MAX_IPA_ENTRY_UNCOMPRESSED);
      macho = inspectBinarySecurityHeaders(binBytes);
    } catch (err) {
      macho = { ok: false, error: err.message };
    }
  }

  const risks = [];
  if (!hasCodeSignatureResources) risks.push('missing _CodeSignature/CodeResources in app bundle');
  if (atsAllowsArbitraryLoads === true) risks.push('Info.plist sets NSAllowsArbitraryLoads (App Transport Security weakened)');
  if (macho?.ok && Array.isArray(macho.risks)) risks.push(...macho.risks);

  return {
    ok: true,
    kind: 'ipa-bundle',
    entryCount: entries.length,
    bundleId,
    executableName,
    minimumOsVersion,
    atsAllowsArbitraryLoads,
    hasCodeSignatureResources,
    hasFairPlaySinfMetadata,
    appExtensions,
    macho,
    risks,
  };
}

/**
 * CRC-16-CCITT (`0x1021`, initial value `0x0000`, matching `binascii.crc_hqx(data, 0)`).
 */
export function crc16Ccitt(buf, init = 0x0000) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  let crc = init & 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

/**
 * Fail-closed verifier for 12-byte `<IHHI` (`magic, kind, crc16, length`) binary TLV packets.
 * Rejects bad magic, oversized length allocations, truncated buffers, and CRC-16 mismatches.
 */
export function verifyTlvCrc16Packet(
  buf,
  { expectedMagic = null, maxPayloadBytes = 1024 * 1024, allowTrailing = false } = {},
) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return { ok: false, reason: 'packet_too_short', error: 'TLV header requires at least 12 bytes' };
  }
  const magic = buf.readUInt32LE(0);
  const kind = buf.readUInt16LE(4);
  const headerCrc = buf.readUInt16LE(6);
  const length = buf.readUInt32LE(8);

  if (expectedMagic !== null && magic !== (expectedMagic >>> 0)) {
    return {
      ok: false,
      reason: 'magic_mismatch',
      magic: `0x${magic.toString(16)}`,
      error: `unexpected packet magic 0x${magic.toString(16)}`,
    };
  }
  if (length > maxPayloadBytes) {
    return {
      ok: false,
      reason: 'payload_exceeds_cap',
      length,
      maxPayloadBytes,
      error: `declared payload length ${length} exceeds ${maxPayloadBytes} byte cap`,
    };
  }
  if (buf.length < 12 + length) {
    return {
      ok: false,
      reason: 'truncated_payload',
      declaredLength: length,
      availableBytes: buf.length - 12,
      error: `truncated packet: declared ${length} payload bytes, have ${buf.length - 12}`,
    };
  }
  if (!allowTrailing && buf.length > 12 + length) {
    return {
      ok: false,
      reason: 'trailing_bytes',
      declaredLength: length,
      trailingBytes: buf.length - (12 + length),
      error: `unexpected ${buf.length - (12 + length)} trailing bytes after declared payload`,
    };
  }
  const payload = buf.subarray(12, 12 + length);
  const calculatedCrc = crc16Ccitt(payload);
  if (calculatedCrc !== headerCrc) {
    return {
      ok: false,
      reason: 'crc_mismatch',
      crcValid: false,
      headerCrc: `0x${headerCrc.toString(16)}`,
      calculatedCrc: `0x${calculatedCrc.toString(16)}`,
      error: `fail-closed CRC-16 mismatch: header=0x${headerCrc.toString(16)} calculated=0x${calculatedCrc.toString(16)}`,
    };
  }
  return {
    ok: true,
    crcValid: true,
    magic: `0x${magic.toString(16)}`,
    kind: `0x${kind.toString(16)}`,
    length,
    trailingBytes: buf.length - (12 + length),
  };
}

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
]);

/**
 * Non-executing safety and scope validator for web fuzzing configurations (`ffuf` v2.1.0 schema).
 * Blocks `--input-cmd` shell execution (`pkg/input/command.go:70`), `-preflight-anyhost` (`pkg/ffuf/config.go:113`),
 * external config files, unbounded rate/time/recursion, missing autocalibration, out-of-scope targets, and `R007` header leaks.
 */
export function validateWebFuzzSafetyConfig(config = {}, { arcHome } = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const violations = [];
  const rawUrl = String(cfg.url || cfg.Url || '').trim();
  let isLoopbackTarget = false;
  let targetHost = '';

  if (!rawUrl) {
    violations.push('url is required and must include FUZZ keyword or scoped endpoint');
  } else {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        violations.push('url scheme must be http: or https:');
      }
      targetHost = parsed.hostname.toLowerCase();
      isLoopbackTarget =
        targetHost === '127.0.0.1' || targetHost === 'localhost' || targetHost === '[::1]' || targetHost === '::1';
    } catch {
      violations.push('url is not a valid absolute HTTP(S) URL');
    }
  }

  const cliArgs = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
  const cmdStr = String(cfg.cmdline || cfg.CommandLine || cliArgs.join(' '));
  const inputProviders = Array.isArray(cfg.inputproviders || cfg.InputProviders)
    ? (cfg.inputproviders || cfg.InputProviders)
    : [];

  if (
    cfg.inputCmd ||
    cfg.inputShell ||
    cfg.InputShell ||
    /(?:^|\s)--?input-(?:cmd|shell)\b/i.test(cmdStr) ||
    inputProviders.some((p) => String(p?.name || p?.Name || '').toLowerCase() === 'command')
  ) {
    violations.push('input-cmd and command input providers are prohibited (arbitrary shell execution per fuzz request)');
  }

  if (
    cfg.preflightAnyHost === true ||
    cfg.PreflightAnyHost === true ||
    /(?:^|\s)--?preflight-anyhost\b/i.test(cmdStr)
  ) {
    violations.push('preflight-anyhost is prohibited (cross-host SSRF pivot outside primary target scope)');
  }

  if (cfg.configFile || cfg.ConfigFile || /(?:^|\s)-config\b/i.test(cmdStr)) {
    violations.push('external -config rc files are prohibited in agentic sessions; pass explicit structured fields');
  }

  const rate = Number(cfg.rate ?? cfg.Rate ?? 0);
  if (!Number.isFinite(rate) || rate <= 0 || rate > 50) {
    violations.push('rate must be explicitly bounded between 1 and 50 requests/second');
  }

  const maxTime = Number(cfg.maxTime ?? cfg.maxtime ?? cfg.MaxTime ?? 0);
  if (!Number.isFinite(maxTime) || maxTime <= 0 || maxTime > 120) {
    violations.push('maxTime must be explicitly bounded between 1 and 120 seconds');
  }

  const autocal = Boolean(cfg.autocalibration ?? cfg.AutoCalibration ?? /(?:^|\s)-ac\b/.test(cmdStr));
  if (!autocal) {
    violations.push('autocalibration (-ac) is mandatory to prevent soft-404 false-positive floods');
  }

  const recursion = Boolean(cfg.recursion ?? cfg.Recursion);
  const recursionDepth = Number(cfg.recursionDepth ?? cfg.recursion_depth ?? cfg.RecursionDepth ?? 0);
  if (recursion && (!Number.isInteger(recursionDepth) || recursionDepth < 1 || recursionDepth > 2)) {
    violations.push('recursion requires recursionDepth between 1 and 2');
  }

  const modeOn = typeof cfg.arcModeOn === 'boolean' ? cfg.arcModeOn : readArcModeOn(resolveArcHome(arcHome));
  const authorizedHosts = Array.isArray(cfg.authorizedHosts)
    ? cfg.authorizedHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
    : [];
  if (targetHost && !isLoopbackTarget) {
    if (!modeOn) {
      violations.push('non-loopback fuzz target requires arc-mode enabled');
    }
    if (authorizedHosts.length === 0 || !authorizedHosts.includes(targetHost)) {
      violations.push(`non-loopback target '${targetHost}' must appear in explicit authorizedHosts scope`);
    }
  }

  const rawHeaders = cfg.headers || cfg.Headers || {};
  const sanitizedHeaders = {};
  if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      const cleanKey = String(k).trim();
      if (SENSITIVE_HEADER_NAMES.has(cleanKey.toLowerCase())) {
        sanitizedHeaders[cleanKey] = '[REDACTED_AUTH_HEADER]';
      } else {
        sanitizedHeaders[cleanKey] = shieldRedact(String(v ?? '')).text;
      }
    }
  }

  return {
    ok: violations.length === 0,
    nonExecutingValidator: true,
    isLoopbackTarget,
    targetHost: targetHost || null,
    violations,
    sanitizedConfig: {
      url: shieldRedact(rawUrl).text,
      rate: Number.isFinite(rate) ? rate : 0,
      maxTime: Number.isFinite(maxTime) ? maxTime : 0,
      autocalibration: autocal,
      recursion,
      recursionDepth: recursion ? recursionDepth : 0,
      headers: sanitizedHeaders,
    },
  };
}

export function auditDependencyManifest({ manifestType = 'package.json', content = '' } = {}) {
  if (typeof content !== 'string' || !content.trim()) {
    return { ok: false, error: 'manifest content is required' };
  }
  const kind = String(manifestType || 'package.json').trim().toLowerCase();
  const findings = [];

  if (kind.endsWith('package.json')) {
    let pkg;
    try {
      pkg = JSON.parse(content);
    } catch (err) {
      return { ok: false, error: `invalid package.json: ${err.message}` };
    }
    const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    for (const hook of ['preinstall', 'install', 'postinstall']) {
      if (typeof scripts[hook] === 'string' && scripts[hook].trim()) {
        findings.push({ kind: 'install-hook', name: hook, detail: `lifecycle hook '${hook}' runs arbitrary commands on install` });
      }
    }
    for (const sec of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const deps = pkg?.[sec] && typeof pkg[sec] === 'object' ? pkg[sec] : {};
      for (const [dep, spec] of Object.entries(deps)) {
        const s = String(spec || '').trim();
        if (s === '*' || s.toLowerCase() === 'latest') {
          findings.push({ kind: 'unpinned-wildcard', name: dep, spec: s, detail: 'wildcard version specification allows unreviewed upgrades' });
        } else if (/^(?:https?:\/\/|git\+|github:)/i.test(s) && !/#[0-9a-f]{7,40}$/i.test(s)) {
          findings.push({ kind: 'unpinned-remote', name: dep, spec: s, detail: 'remote/git dependency lacks immutable commit hash' });
        }
      }
    }
    return { ok: true, manifestType: 'package.json', issueCount: findings.length, findings };
  }

  const lines = content.split(/\r?\n/);
  lines.forEach((rawLine, i) => {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) return;
    if (/http:\/\//i.test(line)) {
      findings.push({ kind: 'insecure-http-source', line: i + 1, detail: 'cleartext http:// dependency source' });
    }
    if (kind.includes('requirements') && /^[a-zA-Z0-9_.-]+$/.test(line)) {
      findings.push({ kind: 'unpinned-python-requirement', line: i + 1, name: line, detail: 'Python requirement has no version pin' });
    }
    if (kind.includes('cargo') && /=\s*"\*"/.test(line)) {
      findings.push({ kind: 'unpinned-cargo-wildcard', line: i + 1, detail: 'Cargo dependency uses "*" wildcard' });
    }
  });

  return { ok: true, manifestType: kind, issueCount: findings.length, findings };
}

export function auditHttpSecurityHeaders(headers = {}) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    return { ok: false, error: 'headers object is required' };
  }
  const map = new Map();
  let setCookieList = [];
  for (const [k, v] of Object.entries(headers)) {
    const lowerKey = String(k).trim().toLowerCase();
    if (lowerKey === 'set-cookie') {
      if (Array.isArray(v)) setCookieList.push(...v.map((x) => String(x ?? '')).filter(Boolean));
      else if (v !== undefined && v !== null && String(v).trim()) setCookieList.push(String(v));
    }
    map.set(lowerKey, Array.isArray(v) ? v.join('; ') : String(v ?? ''));
  }

  const missing = [];
  const risks = [];

  if (!map.get('strict-transport-security')) missing.push('strict-transport-security');
  const csp = map.get('content-security-policy') || '';
  if (!csp) {
    missing.push('content-security-policy');
  } else if (/unsafe-eval/i.test(csp)) {
    risks.push("CSP permits 'unsafe-eval'");
  }
  const xcto = map.get('x-content-type-options') || '';
  if (xcto.trim().toLowerCase() !== 'nosniff') missing.push('x-content-type-options: nosniff');
  if (!map.get('x-frame-options') && !/frame-ancestors/i.test(csp)) {
    missing.push('x-frame-options or CSP frame-ancestors');
  }
  if (!map.get('referrer-policy')) missing.push('referrer-policy');

  const acao = (map.get('access-control-allow-origin') || '').trim();
  const acac = (map.get('access-control-allow-credentials') || '').trim().toLowerCase();
  if (acao === '*' && acac === 'true') {
    risks.push('CORS misconfiguration: Access-Control-Allow-Origin: * with Allow-Credentials: true');
  }

  for (const cookieVal of setCookieList) {
    if (!/httponly/i.test(cookieVal) && !risks.includes('Set-Cookie missing HttpOnly attribute')) {
      risks.push('Set-Cookie missing HttpOnly attribute');
    }
    if (!/secure/i.test(cookieVal) && !risks.includes('Set-Cookie missing Secure attribute')) {
      risks.push('Set-Cookie missing Secure attribute');
    }
    if (!/samesite=/i.test(cookieVal) && !risks.includes('Set-Cookie missing SameSite attribute')) {
      risks.push('Set-Cookie missing SameSite attribute');
    }
  }

  return {
    ok: true,
    healthy: missing.length === 0 && risks.length === 0,
    missing,
    risks,
  };
}

function isWithinAllowedTriageRoots(resolvedPath, allowedRoots) {
  const isWin = process.platform === 'win32';
  const target = isWin ? path.resolve(resolvedPath).toLowerCase() : path.resolve(resolvedPath);
  return allowedRoots.some((root) => {
    if (!root) return false;
    const base = isWin ? path.resolve(root).toLowerCase() : path.resolve(root);
    return target === base || target.startsWith(base + path.sep);
  });
}

export function runBlueTeamTriage({
  kind,
  filePath = '',
  bytesBase64 = '',
  text = '',
  manifestType = 'package.json',
  headers = null,
  config = null,
  expectedMagic = null,
  arcHome,
  allowedRoots = null,
} = {}) {
  const roots = Array.isArray(allowedRoots) && allowedRoots.length > 0
    ? allowedRoots
    : [process.cwd(), resolveArcHome(arcHome), os.tmpdir()];
  switch (kind) {
    case 'pe_elf_headers': {
      let buf = null;
      if (typeof bytesBase64 === 'string' && bytesBase64.trim()) {
        buf = Buffer.from(bytesBase64.trim(), 'base64');
      } else if (typeof filePath === 'string' && filePath.trim()) {
        try {
          const resolved = path.resolve(filePath.trim());
          if (!isWithinAllowedTriageRoots(resolved, roots)) {
            return { ok: false, error: 'binary filePath is outside allowed workspace, ARC_HOME, and temp roots' };
          }
          const fd = fs.openSync(resolved, 'r');
          try {
            const tmp = Buffer.alloc(65_536);
            const n = fs.readSync(fd, tmp, 0, tmp.length, 0);
            buf = tmp.subarray(0, n);
          } finally {
            fs.closeSync(fd);
          }
        } catch (err) {
          return { ok: false, error: `failed to read binary file: ${err?.message || String(err)}` };
        }
      } else {
        return { ok: false, error: 'pe_elf_headers requires filePath or bytesBase64' };
      }
      return inspectBinarySecurityHeaders(buf);
    }
    case 'macho_ipa_triage': {
      let buf = null;
      if (typeof bytesBase64 === 'string' && bytesBase64.trim()) {
        buf = Buffer.from(bytesBase64.trim(), 'base64');
      } else if (typeof filePath === 'string' && filePath.trim()) {
        try {
          const resolved = path.resolve(filePath.trim());
          if (!isWithinAllowedTriageRoots(resolved, roots)) {
            return { ok: false, error: 'IPA/Mach-O filePath is outside allowed workspace, ARC_HOME, and temp roots' };
          }
          const st = fs.statSync(resolved);
          if (!st.isFile() || st.size > MAX_IPA_BYTES) {
            return { ok: false, error: `IPA/Mach-O file must be a regular file <= ${MAX_IPA_BYTES} bytes` };
          }
          buf = fs.readFileSync(resolved);
        } catch (err) {
          return { ok: false, error: `failed to read IPA/Mach-O file: ${err?.message || String(err)}` };
        }
      } else {
        return { ok: false, error: 'macho_ipa_triage requires filePath or bytesBase64' };
      }
      return inspectIpaBundleReadOnly(buf);
    }
    case 'tlv_crc16_audit': {
      if (typeof bytesBase64 !== 'string' || !bytesBase64.trim()) {
        return { ok: false, error: 'tlv_crc16_audit requires bytesBase64' };
      }
      return verifyTlvCrc16Packet(Buffer.from(bytesBase64.trim(), 'base64'), { expectedMagic });
    }
    case 'web_fuzz_config_audit': {
      let parsedCfg = config;
      if (!parsedCfg && typeof text === 'string' && text.trim()) {
        try {
          parsedCfg = JSON.parse(text);
        } catch (err) {
          return { ok: false, error: `invalid JSON fuzz config: ${err.message}` };
        }
      }
      return validateWebFuzzSafetyConfig(parsedCfg || {}, { arcHome });
    }
    case 'ioc_secret_triage': {
      const iocs = extractIOCs(String(text || ''));
      return {
        ok: true,
        redactedCount: Number(iocs.secrets_redacted || 0) + Number(iocs.pans_masked || 0),
        cleanText: iocs.sanitized_text ?? '',
        iocs,
      };
    }
    case 'dep_manifest_audit': {
      let raw = text;
      let mType = manifestType;
      if ((!raw || !raw.trim()) && typeof filePath === 'string' && filePath.trim()) {
        try {
          const resolved = path.resolve(filePath.trim());
          if (!isWithinAllowedTriageRoots(resolved, roots)) {
            return { ok: false, error: 'manifest filePath is outside allowed workspace, ARC_HOME, and temp roots' };
          }
          const st = fs.statSync(resolved);
          if (!st.isFile()) {
            return { ok: false, error: 'manifest filePath is not a regular file' };
          }
          if (st.size > MAX_MANIFEST_BYTES) {
            return { ok: false, error: `manifest file exceeds ${MAX_MANIFEST_BYTES} byte safety cap` };
          }
          raw = fs.readFileSync(resolved, 'utf8');
          mType = path.basename(resolved);
        } catch (err) {
          return { ok: false, error: `failed to read manifest file: ${err?.message || String(err)}` };
        }
      }
      return auditDependencyManifest({ manifestType: mType, content: raw });
    }
    case 'http_headers_audit':
      return auditHttpSecurityHeaders(headers || {});
    case 'archive_quarantine_audit': {
      if (typeof bytesBase64 === 'string' && bytesBase64.trim()) {
        return auditArchiveStream(Buffer.from(bytesBase64.trim(), 'base64'));
      }
      if (typeof filePath === 'string' && filePath.trim()) {
        const archiveRoots = Array.isArray(allowedRoots) && allowedRoots.length > 0
          ? allowedRoots
          : [...roots, path.join(os.homedir(), 'Downloads')];
        const resolved = path.resolve(filePath.trim());
        if (!isWithinAllowedTriageRoots(resolved, archiveRoots)) {
          return { ok: false, error: 'archive filePath is outside allowed workspace, Downloads, ARC_HOME, and temp roots' };
        }
        return auditArchiveStream(resolved);
      }
      return { ok: false, error: 'archive_quarantine_audit requires filePath or bytesBase64' };
    }
    case 'offsec_guard': {
      let parsedCfg = config;
      if (!parsedCfg && typeof text === 'string' && text.trim()) {
        try {
          parsedCfg = JSON.parse(text);
        } catch (err) {
          return { ok: false, error: `invalid JSON offsec_guard config: ${err.message}` };
        }
      }
      return evaluateOffsecGuard(parsedCfg || {}, { arcHome });
    }
    default:
      return {
        ok: false,
        error: `unsupported blue triage kind '${String(kind || '')}' (expected pe_elf_headers | macho_ipa_triage | tlv_crc16_audit | web_fuzz_config_audit | ioc_secret_triage | dep_manifest_audit | http_headers_audit | archive_quarantine_audit | offsec_guard)`,
      };
  }
}

export function verifyRedteamEvidenceLedger({ arcHome, requireExisting = false } = {}) {
  const homeDir = resolveArcHome(arcHome);
  const targets = [
    { label: 'redteamEvidence', file: path.join(homeDir, 'redteam', 'evidence', 'index.jsonl') },
    { label: 'redroomLedger', file: path.join(homeDir, 'redroom', 'ledger.jsonl') },
  ];
  const ledgers = {};
  let allClean = true;
  let existingCount = 0;

  for (const t of targets) {
    if (!fs.existsSync(t.file)) {
      const ok = !requireExisting;
      if (!ok) allClean = false;
      ledgers[t.label] = { exists: false, status: 'uninitialized', entries: 0, parseErrors: 0, secretLeaks: 0, ok };
      continue;
    }
    existingCount += 1;
    const st = fs.statSync(t.file);
    if (!st.isFile() || st.size > MAX_LEDGER_BYTES) {
      allClean = false;
      ledgers[t.label] = {
        exists: true,
        entries: 0,
        parseErrors: 1,
        secretLeaks: 0,
        error: `ledger exceeds ${MAX_LEDGER_BYTES} byte safety cap or is not a regular file`,
        ok: false,
      };
      continue;
    }
    const raw = fs.readFileSync(t.file, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    let parseErrors = 0;
    let secretLeaks = 0;
    for (const line of lines) {
      try {
        JSON.parse(line);
      } catch {
        parseErrors += 1;
      }
      const red = shieldRedact(line);
      if (red.removed.length > 0) {
        secretLeaks += red.removed.length;
      }
    }
    const ok = parseErrors === 0 && secretLeaks === 0;
    if (!ok) allClean = false;
    ledgers[t.label] = {
      exists: true,
      entries: lines.length,
      parseErrors,
      secretLeaks,
      ok,
    };
  }

  return { ok: allClean, initialized: existingCount > 0, ledgers };
}

export function registerRedteamTools(toolsSvc, opts = {}) {
  if (!toolsSvc || typeof toolsSvc.register !== 'function') return;

  toolsSvc.register({
    name: 'redroom_status',
    description: 'Inspect Red Room loopback door health (127.0.0.1:7425), arc-mode authorization state, OFFSITE.DARK reference, Dark Web Informer IOC feed state, Antigravity CLI availability, and evidence ledger cleanliness.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    execute: () => getRedroomWorkflowStatus({ arcHome: opts.arcHome, fetchImpl: opts.fetchImpl }),
  });

  toolsSvc.register({
    name: 'redroom_classify_shield',
    description: 'Classify a security or dual-use prompt by domain (cyber|bio|other) and risk (0..3), scrub R007 secrets and 6+4 PANs, and sign an RR1 envelope.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        response: { type: 'string' },
        model: { type: 'string' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    execute: (args) => classifyAndShieldPrompt(args),
  });

  toolsSvc.register({
    name: 'redteam_catalog',
    description: 'List the canonical 35-tool redteam and defensive catalog: 22 curated OFFSITE.DARK Market & Archives entries (https://www.offsitedark.com/tools, snapshot 22.XII.2026: cli, python, app, remote Docker, web feeds, platform) plus 13 ArXloit RedRoom archives, with live install state and arc-mode execution gates.',
    parameters: {
      type: 'object',
      properties: {
        group: {
          type: 'string',
          description: 'Optional OFFSITE.DARK group filter: recon, web, packets, identity, exploit, crack, reverse, forensics, scanner, source, redroom-archive.',
        },
        band: { type: 'string', description: 'Alias of group filter.' },
        tier: { type: 'string', enum: ['read', 'passive', 'active', 'licensed'] },
        catalog: { type: 'string', enum: ['all', 'offsite-dark', 'arxloit-redroom'] },
      },
      additionalProperties: false,
    },
    execute: (args = {}) => getRedteamCatalog({ ...args, arcHome: opts.arcHome }),
  });

  toolsSvc.register({
    name: 'redteam_ioc_feed',
    description: 'Query Dark Web Informer IOC Feed & Threat Intelligence (https://darkwebinformer.com/ioc-feed/, live public RSS https://darkwebinformer.com/rss/, CSPRNG single-use 120s X-Nonce + X-API-Key REST endpoints /api/ioc/lookup, /api/ioc/history, /api/check_compromise, /api/stix/export_iocs.json) alongside OFFSITE.DARK CVE.now and CISA KEV feeds with R007 and 6+4 PAN scrubbing.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'dwi_rss', 'dwi_api', 'ioc_lookup', 'check_compromise', 'cve_now', 'cisa_kev', 'correlate'],
        },
        indicator: { type: 'string', description: 'Hash (MD5/SHA-1/SHA-256), IPv4/IPv6, domain, URL (defanged accepted), email, or CVE ID.' },
        query: { type: 'string', description: 'Keyword, actor name, vendor, or CVE filter.' },
        domain: { type: 'string', description: 'Target domain for check_compromise.' },
        org: { type: 'string', description: 'Target organization for check_compromise.' },
        endpoint: { type: 'string', description: 'Allowlisted DWI API path when action is dwi_api (e.g. /api/ioc/lookup, /api/ioc/history, /api/get_recent, /api/key/status).' },
        params: { type: 'object', additionalProperties: true },
        limit: { type: 'integer' },
      },
      additionalProperties: false,
    },
    execute: (args = {}) => queryThreatIntelAndIocFeed(args, { arcHome: opts.arcHome, fetchImpl: opts.fetchImpl }),
  });

  toolsSvc.register({
    name: 'redteam_trust_boundary_gate',
    description: 'Validate cybersecurity findings against the cybersec.report/1 trust-boundary contract (6 concrete boundary fields + smallest_fix on confirmed; zero severity + missing_fact + validation_plan on needs_validation; zero severity + rejection_reason on rejected; fail-closed R007 + 6+4 PAN check).',
    parameters: {
      type: 'object',
      properties: {
        findings: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
        },
        failOnUnredactedSecrets: { type: 'boolean' },
      },
      required: ['findings'],
      additionalProperties: false,
    },
    execute: (args) => validateTrustBoundaryReport(args),
  });

  toolsSvc.register({
    name: 'redteam_blue_triage',
    description: 'Run read-only defensive triage: streaming archive quarantine audit, OffSec scope/loop guard, PE/ELF/Mach-O binary mitigation headers, iOS .ipa bundle security & Info.plist ATS inspection, fail-closed TLV CRC-16-CCITT frame verification, non-executing ffuf web fuzz config safety audit, IOC & R007 secret triage, dependency manifest audit, or HTTP security header audit.',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: [
            'pe_elf_headers',
            'macho_ipa_triage',
            'tlv_crc16_audit',
            'web_fuzz_config_audit',
            'ioc_secret_triage',
            'dep_manifest_audit',
            'http_headers_audit',
            'archive_quarantine_audit',
            'offsec_guard',
          ],
        },
        filePath: { type: 'string' },
        bytesBase64: { type: 'string' },
        text: { type: 'string' },
        manifestType: { type: 'string' },
        headers: { type: 'object', additionalProperties: true },
        config: { type: 'object', additionalProperties: true },
        expectedMagic: { type: 'integer' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    execute: (args) => runBlueTeamTriage({ ...args, arcHome: opts.arcHome }),
  });

  toolsSvc.register({
    name: 'redteam_evidence_verify',
    description: 'Verify ~/.arc/redteam/evidence/index.jsonl and ~/.arc/redroom/ledger.jsonl structure and R007/PAN cleanliness.',
    parameters: {
      type: 'object',
      properties: {
        requireExisting: { type: 'boolean', description: 'When true, fail closed if evidence ledger files are absent.' },
      },
      additionalProperties: false,
    },
    execute: (args = {}) => verifyRedteamEvidenceLedger({ arcHome: opts.arcHome, requireExisting: args.requireExisting === true }),
  });
}
