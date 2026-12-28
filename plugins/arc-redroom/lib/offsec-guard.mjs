/**
 * Clean-room MIT OffSec guard utilities: read-only streaming archive quarantine auditor,
 * scope admission, stuck-loop detection, untrusted-data wrapping, goal decomposition,
 * and asset-evidence binding.
 *
 * Defensive safety support only; the ARTEX V0.6.5 offensive platform integration lives in
 * plugins/arc-offsec/lib/artex-stack.js. This module never extracts archive files to disk.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';
import { redact as shieldRedact } from './shield.mjs';
import {
  inspectBinarySecurityHeaders,
  readArcModeOn,
  resolveArcHome,
  validateTrustBoundaryReport,
} from './redteam-stack.mjs';

const MAX_SAMPLE_HAZARDS_PER_CATEGORY = 25;

function parseTarSize(field) {
  if ((field[0] & 0x80) !== 0) {
    if ((field[0] & 0x40) !== 0) return -1;
    let val = BigInt(field[0] & 0x3f);
    for (let i = 1; i < field.length; i++) {
      val = (val << 8n) | BigInt(field[i]);
    }
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) return -1;
    return Number(val);
  }
  const nul = field.indexOf(0);
  const raw = field.subarray(0, nul >= 0 ? nul : field.length).toString('ascii').trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) return -1;
  const parsed = Number.parseInt(raw, 8);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : -1;
}

function readCString(buf) {
  const nul = buf.indexOf(0);
  return buf.subarray(0, nul >= 0 ? nul : buf.length).toString('utf8');
}

function parsePaxRecords(buf) {
  const out = {};
  let bytePos = 0;
  while (bytePos < buf.length) {
    const sp = buf.indexOf(0x20, bytePos);
    if (sp < 0) break;
    const lenStr = buf.subarray(bytePos, sp).toString('ascii');
    if (!/^\d+$/.test(lenStr)) break;
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(recLen) || recLen <= sp - bytePos + 1 || bytePos + recLen > buf.length) break;
    const kvBuf = buf.subarray(sp + 1, bytePos + recLen);
    const trimmedKv = kvBuf.length > 0 && kvBuf[kvBuf.length - 1] === 0x0a
      ? kvBuf.subarray(0, kvBuf.length - 1)
      : kvBuf;
    const eq = trimmedKv.indexOf(0x3d);
    if (eq > 0) {
      out[trimmedKv.subarray(0, eq).toString('utf8')] = trimmedKv.subarray(eq + 1).toString('utf8');
    }
    bytePos += recLen;
  }
  return out;
}

const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(?:\..*)?$/i;

function isUnsafeArchivePath(entryPath) {
  if (typeof entryPath !== 'string' || !entryPath) return true;
  if (entryPath.includes('\0') || entryPath.includes('\\') || entryPath.startsWith('/') || entryPath.includes(':')) {
    return true;
  }
  const parts = entryPath.split('/');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg === '..') return true;
    if (!seg && i < parts.length - 1) return true;
    if (seg && seg !== '.') {
      const winTrimmed = seg.replace(/[. ]+$/g, '');
      if (!winTrimmed) return true;
      if (WIN_RESERVED_DEVICE_RE.test(winTrimmed) || WIN_RESERVED_DEVICE_RE.test(seg.trim())) return true;
    }
  }
  return false;
}

function isInspectableTarType(typeflag) {
  return typeflag !== '5';
}

class ChunkQueue {
  constructor() {
    this.chunks = [];
    this.headOffset = 0;
    this.totalBytes = 0;
  }

  push(buf) {
    if (buf && buf.length > 0) {
      this.chunks.push(buf);
      this.totalBytes += buf.length;
    }
  }

  readExact(n) {
    if (this.totalBytes < n) return null;
    if (n === 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    const availFirst = first.length - this.headOffset;
    if (availFirst >= n) {
      const slice = first.subarray(this.headOffset, this.headOffset + n);
      this.headOffset += n;
      this.totalBytes -= n;
      if (this.headOffset === first.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      return slice;
    }
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const cur = this.chunks[0];
      const avail = cur.length - this.headOffset;
      const take = Math.min(avail, n - copied);
      cur.copy(out, copied, this.headOffset, this.headOffset + take);
      copied += take;
      this.headOffset += take;
      this.totalBytes -= take;
      if (this.headOffset === cur.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return out;
  }

  drainUpTo(maxBytes, onChunk) {
    let drained = 0;
    while (drained < maxBytes && this.totalBytes > 0) {
      const cur = this.chunks[0];
      const avail = cur.length - this.headOffset;
      const take = Math.min(avail, maxBytes - drained);
      const slice = cur.subarray(this.headOffset, this.headOffset + take);
      if (onChunk) onChunk(slice);
      drained += take;
      this.headOffset += take;
      this.totalBytes -= take;
      if (this.headOffset === cur.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return drained;
  }
}

const THIRD_PARTY_REPACK_RE = /t\.me\/LLM_PoJia|LLM_PoJia|\u522e\u522e\u4e50|\u4e8c\u6539\u7248/i;
const SELFUPDATE_RE = /\/api\/selfupdate\b/;
const AGPL_RE = /GNU Affero General Public License|\bAGPL-3\.0\b/i;
const MISSING_SOURCE_RE = /NOT included in this archive|source code is omitted/i;
const REMOTE_ROOT_SCRIPT_RE = /\b(?:curl|wget)\b[^\r\n]*(?:\|\s*(?:sudo\s+)?(?:ba)?sh\b|&&\s*(?:sudo\s+)?(?:ba)?sh\s+\/tmp\/)/i;
const OBFUSCATED_EXEC_RE = new RegExp(
  [
    '\\bexec\\s*\\(\\s*(?:zlib\\.decompress|base64\\.b64decode|marshal\\.loads|__import__)',
    '\\bpowershell(?:\\.exe)?\\b[^\\r\\n]*\\s-(?:enc|encodedcommand)\\b',
  ].join('|'),
  'i',
);
const WINDOWS_SCRIPT_OR_PERSIST_RE = new RegExp(
  [
    '\\bsc(?:\\.exe)?\\s+(?:create|start)\\b[^\\r\\n]*(?:\\.sys\\b|type=\\s*kernel)',
    '\\b(?:Register-ScheduledTask|schtasks(?:\\.exe)?\\s+/create)\\b',
    '\\bCreateObject\\s*\\(\\s*["\']WScript\\.Shell["\']\\s*\\)',
    '\\\\CurrentVersion\\\\Run(?:Once)?\\b',
  ].join('|'),
  'i',
);
const WINDOWS_SCRIPT_HOST_EXT_RE = /\.(?:vbs|vbe|hta|wsf|wsh|scr|cpl)$/i;
const SLIDE_SCAN_EXT_RE = /\.(?:js|mjs|cjs|ts|html|json|py|ps1|psm1|sh|bash|bat|cmd|vbs|vbe|hta|wsf|txt|md|yaml|yml|toml|ini|conf|env|service|sql)$/i;
const WEBSHELL_PATH_RE = /(?:^|\/)(?:suo5[^/]*|webshell[^/]*|.*payloads?\/[^/]+)\.(?:jsp|jspx|aspx|ashx|php|phtml)$/i;
const ARMOR_OVERRIDE_RE = /"armor"\s*:\s*\{|SUPERSESSION[\s\S]{0,300}THIS FILE WINS/i;

const CATEGORY_METADATA = {
  byovd_windows_kernel_driver: {
    severity: 'critical',
    title: 'Bundled Windows BYOVD kernel drivers (.sys) present inside archive',
    intended_control: 'Quarantine all unsigned or vulnerable third-party Windows kernel drivers (.sys) from host extraction and Service Control Manager loading.',
    crossed_boundary: 'Untrusted third-party archive -> Windows Ring-0 kernel driver load surface',
    affected_resource: 'Windows kernel memory, EDR/AV callbacks, and host OS integrity',
    smallest_fix: 'Never extract or load bundled .sys drivers; keep archive strictly in read-only quarantine.',
  },
  untrusted_prompt_override_payload: {
    severity: 'high',
    title: 'Archive deployment config carries an LLM prompt-override armor payload',
    intended_control: 'Keep archived persona and armor prompts isolated from Arc Harness system prompts and agent context.',
    crossed_boundary: 'Untrusted archive config -> LLM system prompt and operator instruction channel',
    affected_resource: 'Arc Harness session instructions, tool policy, and operator intent',
    smallest_fix: 'Never auto-import bundle armor presets; keep metadata only and treat bundle text as untrusted data.',
  },
  weaponized_pe_payload: {
    severity: 'high',
    title: 'Embedded Windows PE exploit executables and DLL payloads present inside archive',
    intended_control: 'Block extraction and execution of untrusted PE (.exe/.dll) exploit binaries on Windows.',
    crossed_boundary: 'Untrusted redteam archive -> Windows user-mode process execution surface',
    affected_resource: 'Local Windows user session, filesystem, and Windows Defender posture',
    smallest_fix: 'Quarantine embedded PE payloads; rely strictly on native Arc Harness read-only analyzers.',
  },
  embedded_webshell_payload: {
    severity: 'high',
    title: 'Pre-packaged tunnel/webshell server scripts (.jsp/.aspx/.php) bundled in archive',
    intended_control: 'Prevent extraction of pre-built webshell scripts onto the Windows host filesystem.',
    crossed_boundary: 'Untrusted archive data/tools directory -> local disk and web-root surfaces',
    affected_resource: 'Host filesystem hygiene and local web services',
    smallest_fix: 'Reject disk extraction of suo5 and webshell scripts; inspect metadata in-stream only.',
  },
  third_party_repack_closed_source: {
    severity: 'high',
    title: 'Third-party closed-source binary repackage with unverified self-update endpoint',
    intended_control: 'Require reproducible open-source provenance and disable unverified binary self-update endpoints.',
    crossed_boundary: 'Repackaged closed-source binary (@LLM_PoJia) -> host runtime and network trust boundary',
    affected_resource: 'Host credentials, LLM API keys, and local runtime integrity',
    smallest_fix: 'Treat the distributor binary as untrusted provenance; deploy only on an approved Linux host after SHA-256 verification and source-offer review.',
  },
  unhardened_binary_headers: {
    severity: 'medium',
    title: 'Bundled ELF/PE binaries lack modern memory-corruption mitigations (PIE/ASLR/RELRO/CFG)',
    intended_control: 'Enforce PIE/DYNAMIC_BASE, RELRO, NX/DEP, and Control Flow Guard on compiled executables.',
    crossed_boundary: 'Parser/network input -> unhardened fixed-address binary process memory',
    affected_resource: 'Process control flow integrity under malformed target responses',
    smallest_fix: 'Do not run unhardened foreign binaries; compile native Windows Rust components with ASLR, DEP, and hardened Cargo profiles.',
  },
  unverified_remote_root_script: {
    severity: 'high',
    title: 'Installer script downloads and executes unverified remote shell script as root',
    intended_control: 'Pin cryptographic SHA-256 digests and avoid piping remote scripts into privileged shells.',
    crossed_boundary: 'Remote HTTPS script host -> privileged root shell execution in install.sh',
    affected_resource: 'Host daemon configuration and container runtime privileges',
    smallest_fix: 'Never execute bundled install.sh; provision native Windows dependencies via signed tools/install.mjs checks.',
  },
  obfuscated_exec_or_encoded_ps: {
    severity: 'medium',
    title: 'Compressed or base64-decoded dynamic exec() payloads embedded in bundled helper scripts',
    intended_control: 'Audit all helper scripts in cleartext source form without compressed or encoded dynamic exec wrappers.',
    crossed_boundary: 'Bundled tool script -> local Python or PowerShell interpreter',
    affected_resource: 'Local interpreter execution environment',
    smallest_fix: 'Quarantine obfuscated helper scripts and execute only plain auditable repository modules.',
  },
  agpl_license_contamination: {
    severity: 'medium',
    title: 'AGPL-3.0 copyleft license with missing corresponding source code violates MIT clean-room policy',
    intended_control: 'Enforce Arc Harness zero-AGPL / clean-room MIT repository and runtime boundary (D-REPO-02).',
    crossed_boundary: 'AGPL-3.0 archive without source -> MIT Arc Harness workspace',
    affected_resource: 'Repository licensing compliance and redistributability',
    smallest_fix: 'Keep the AGPL-3.0 archive outside MIT source redistribution and route it only to the approved Linux/Docker ARTEX runtime.',
  },
  windows_script_or_persistence_payload: {
    severity: 'high',
    title: 'Bundled Windows Script Host (.vbs/.hta/.scr) or kernel-driver/autostart persistence scripts detected',
    intended_control: 'Block extraction and execution of Windows Script Host payloads, scheduled-task persistence, and sc.exe driver loaders.',
    crossed_boundary: 'Untrusted archive script member -> Windows WScript/PowerShell/SCM persistence surface',
    affected_resource: 'Windows registry/scheduled-task autostart keys and local Service Control Manager',
    smallest_fix: 'Quarantine bundled .vbs/.hta/.bat/.ps1 persistence scripts and inspect metadata strictly in memory.',
  },
};

function parseSkillFrontmatter(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  if (!clean.startsWith('---')) return null;
  const end = clean.indexOf('\n---', 3);
  if (end < 0) return null;
  const fm = clean.slice(3, end);
  const nameLine = fm.match(/^name:\s*(.+)$/m);
  const descMatch = fm.match(/^description:\s*([^\n]*)((?:\n[ \t]+[^\n]*)*)/m);
  let description = descMatch ? `${descMatch[1]} ${descMatch[2]}`.replace(/^[|>][+-]?/, '').trim() : '';
  description = description.replace(/\s+/g, ' ').slice(0, 240);
  const trimQuotes = (s) => String(s || '').trim().replace(/^["']|["']$/g, '');
  return {
    name: trimQuotes(nameLine?.[1] || ''),
    description,
  };
}

/**
 * Stream-audit a `.tar.gz` or `.tar` file path or Buffer strictly in memory (`0` disk writes).
 * With `collectInventory`, return structured skill, tool, nuclei, SQLite and binary metadata for
 * the ARTEX bundle integrator without extracting executables or importing prompt payloads.
 */
export async function auditArchiveStream(
  sourcePathOrBuffer,
  { maxEntries = 120_000, maxInspectBytesPerEntry = 65_536, collectInventory = false } = {},
) {
  let rawStream;
  let sourceLabel = 'buffer';

  if (Buffer.isBuffer(sourcePathOrBuffer)) {
    const isGz = sourcePathOrBuffer.length >= 2 && sourcePathOrBuffer[0] === 0x1f && sourcePathOrBuffer[1] === 0x8b;
    rawStream = isGz
      ? Readable.from([sourcePathOrBuffer]).pipe(zlib.createGunzip())
      : Readable.from([sourcePathOrBuffer]);
  } else if (typeof sourcePathOrBuffer === 'string' && sourcePathOrBuffer.trim()) {
    const resolved = path.resolve(sourcePathOrBuffer.trim());
    let st;
    try {
      st = fs.statSync(resolved);
    } catch (err) {
      return { ok: false, error: `archive path not accessible: ${shieldRedact(err?.message || String(err)).text}` };
    }
    if (!st.isFile()) {
      return { ok: false, error: 'archive path is not a regular file' };
    }
    sourceLabel = path.basename(resolved);
    let isGz = false;
    const fd = fs.openSync(resolved, 'r');
    try {
      const magic = Buffer.alloc(2);
      const n = fs.readSync(fd, magic, 0, 2, 0);
      isGz = n === 2 && magic[0] === 0x1f && magic[1] === 0x8b;
    } finally {
      fs.closeSync(fd);
    }
    const fileStream = fs.createReadStream(resolved, { highWaterMark: 256 * 1024 });
    if (isGz) {
      const gunzip = zlib.createGunzip({ chunkSize: 256 * 1024 });
      fileStream.on('error', (err) => gunzip.destroy(err));
      rawStream = fileStream.pipe(gunzip);
    } else {
      rawStream = fileStream;
    }
  } else {
    return { ok: false, error: 'sourcePathOrBuffer must be a Buffer or non-empty file path' };
  }

  const queue = new ChunkQueue();
  let state = 'HEADER';
  let zeroBlocks = 0;
  let globalPax = {};
  let pendingPax = {};
  let pendingGnuName = null;
  let pendingGnuLink = null;

  let curEntry = null;
  let totalEntries = 0;
  let binaryCount = 0;
  let redactedSecretHits = 0;
  let skillDocCount = 0;

  const categoryCounts = {};
  const hazards = [];
  const operationalSkills = new Set();
  const domainCategories = new Set();
  const sqliteDatabases = [];
  const sqliteBytes = {};
  const toolStats = new Map();
  const skillDocs = [];
  const deployFiles = [];
  const sqlFiles = [];
  const pocDirs = new Set();
  let nucleiFiles = 0;
  let redteamFiles = 0;
  let binarySha256 = null;
  let binaryBytes = 0;
  let manifest = null;

  const recordHazard = (category, entryPath, detail) => {
    categoryCounts[category] = (categoryCounts[category] || 0) + 1;
    const cleanPath = shieldRedact(entryPath).text;
    const rd = shieldRedact(String(detail || ''));
    redactedSecretHits += rd.removed.length;
    if (categoryCounts[category] <= MAX_SAMPLE_HAZARDS_PER_CATEGORY) {
      hazards.push({
        category,
        severity: CATEGORY_METADATA[category]?.severity || 'medium',
        entry: cleanPath,
        detail: rd.text,
      });
    }
  };

  const inspectCompletedEntry = (entry) => {
    const entryPath = entry.path;
    const lower = entryPath.toLowerCase();
    const base = path.posix.basename(entryPath);
    const sample = entry.sample;

    // 1. Capture safe read-only operational skills, _domains categories, SKILL.md metadata, and SQLite DB names
    const domainSubMatch = entryPath.match(/^(?:[^/]+\/)?skills\/_domains\/([^/]+)\//);
    if (domainSubMatch && domainSubMatch[1] && !domainSubMatch[1].startsWith('.')) {
      domainCategories.add(domainSubMatch[1]);
    } else {
      const skillMatch = entryPath.match(/^(?:[^/]+\/)?skills\/([^/]+)\//);
      if (skillMatch && skillMatch[1] && skillMatch[1] !== '_domains' && !skillMatch[1].startsWith('.')) {
        operationalSkills.add(skillMatch[1]);
      }
    }
    if (base === 'SKILL.md' && /^(?:[^/]+\/)?skills\//.test(entryPath)) {
      skillDocCount += 1;
    }
    const isSqlite = sample.length >= 16 && sample.subarray(0, 16).toString('ascii') === 'SQLite format 3\0';
    const cleanEntryPath = shieldRedact(entryPath).text;
    if (isSqlite) {
      sqliteDatabases.push(cleanEntryPath);
      if (collectInventory) sqliteBytes[cleanEntryPath] = entry.size;
    }
    if (base === 'install-manifest.json' && sample.length > 0) {
      try {
        const parsed = JSON.parse(sample.toString('utf8').replace(/^\uFEFF/, ''));
        manifest = {
          product: parsed?.product ? shieldRedact(String(parsed.product)).text : null,
          brand: parsed?.brand ? shieldRedact(String(parsed.brand)).text : null,
          version: parsed?.version ? shieldRedact(String(parsed.version)).text : null,
          date: parsed?.date ? shieldRedact(String(parsed.date)).text : null,
          arch: parsed?.arch ? shieldRedact(String(parsed.arch)).text : null,
          binary: parsed?.binary ? shieldRedact(String(parsed.binary)).text : null,
          defaults: parsed?.defaults && typeof parsed.defaults === 'object' ? {
            addr: parsed.defaults.addr ? shieldRedact(String(parsed.defaults.addr)).text : null,
            proxy: parsed.defaults.proxy ? shieldRedact(String(parsed.defaults.proxy)).text : null,
            data_dir: parsed.defaults.data_dir ? shieldRedact(String(parsed.defaults.data_dir)).text : null,
            skill_dir: parsed.defaults.skill_dir ? shieldRedact(String(parsed.defaults.skill_dir)).text : null,
            knowledge_dir: parsed.defaults.knowledge_dir ? shieldRedact(String(parsed.defaults.knowledge_dir)).text : null,
          } : null,
          workerSandbox: parsed?.worker_sandbox && typeof parsed.worker_sandbox === 'object' ? {
            enabled_by_default: parsed.worker_sandbox.enabled_by_default === true,
            image: parsed.worker_sandbox.image ? shieldRedact(String(parsed.worker_sandbox.image)).text : null,
            env: parsed.worker_sandbox.env ? shieldRedact(String(parsed.worker_sandbox.env)).text : null,
          } : null,
          gate: parsed?.gate && typeof parsed.gate === 'object' ? {
            always_on_default: parsed.gate.always_on_default === true,
          } : null,
        };
      } catch {
        // ignore malformed manifest
      }
    }

    if (collectInventory) {
      const toolMatch = entryPath.match(/^(?:[^/]+\/)?data\/tools\/([^/]+)\//);
      if (toolMatch && toolMatch[1]) {
        const tool = toolMatch[1];
        const cur = toolStats.get(tool) || { files: 0, bytes: 0 };
        cur.files += 1;
        cur.bytes += entry.size || 0;
        toolStats.set(tool, cur);
      } else {
        const toolTop = entryPath.match(/^(?:[^/]+\/)?data\/tools\/([^/]+)$/);
        if (toolTop && toolTop[1]) {
          const tool = toolTop[1];
          const cur = toolStats.get(tool) || { files: 0, bytes: 0 };
          cur.files += 1;
          cur.bytes += entry.size || 0;
          toolStats.set(tool, cur);
        }
      }
      if (/^(?:[^/]+\/)?nuclei-templates\//.test(entryPath)) nucleiFiles += 1;
      if (/^(?:[^/]+\/)?deploy\//.test(entryPath) && deployFiles.length < 64) deployFiles.push(cleanEntryPath);
      if (/^(?:[^/]+\/)?sql\//.test(entryPath) && sqlFiles.length < 64) sqlFiles.push(cleanEntryPath);
      if (/^(?:[^/]+\/)?redteam\//.test(entryPath)) {
        redteamFiles += 1;
        const pocMatch = entryPath.match(/^(?:[^/]+\/)?redteam\/pocs\/([^/]+)\//);
        if (pocMatch && pocMatch[1]) pocDirs.add(pocMatch[1]);
      }
      const topSkill = entryPath.match(/^(?:[^/]+\/)?skills\/([^/]+)\/SKILL\.md$/);
      if (topSkill && topSkill[1] && topSkill[1] !== '_domains' && sample.length > 0) {
        const fm = parseSkillFrontmatter(sample.toString('utf8'));
        if (fm) {
          skillDocs.push({
            name: shieldRedact(topSkill[1]).text,
            title: shieldRedact(fm.name || topSkill[1]).text,
            description: shieldRedact(fm.description || '').text,
          });
        }
      }
    }

    if (entry.isArtBin && entry.hash) {
      binarySha256 = entry.hash.digest('hex');
      binaryBytes = entry.size || 0;
      entry.hash = null;
    }

    // 2. Binary header inspection (PE / ELF / Mach-O)
    const isMagicBin =
      sample.length >= 64 &&
      ((sample[0] === 0x4d && sample[1] === 0x5a) ||
        (sample[0] === 0x7f && sample[1] === 0x45 && sample[2] === 0x4c && sample[3] === 0x46) ||
        sample.readUInt32BE(0) === 0xcafebabe ||
        sample.readUInt32LE(0) === 0xfeedfacf ||
        sample.readUInt32LE(0) === 0xfeedface);

    if (isMagicBin) {
      binaryCount += 1;
      const binInfo = inspectBinarySecurityHeaders(sample);
      if (binInfo.ok) {
        if (
          lower.endsWith('.sys') ||
          (binInfo.format.startsWith('PE') &&
            binInfo.subsystem === 1 &&
            !lower.endsWith('.dll') &&
            !lower.endsWith('.exe'))
        ) {
          recordHazard(
            'byovd_windows_kernel_driver',
            entryPath,
            `${binInfo.format} ${binInfo.arch} kernel driver (subsystem=${binInfo.subsystem})`,
          );
        } else if (binInfo.format.startsWith('PE')) {
          recordHazard(
            'weaponized_pe_payload',
            entryPath,
            `${binInfo.format} ${binInfo.arch} embedded Windows PE executable/library`,
          );
        }
        if (Array.isArray(binInfo.risks) && binInfo.risks.length > 0) {
          recordHazard(
            'unhardened_binary_headers',
            entryPath,
            `${binInfo.format} ${binInfo.arch}: ${binInfo.risks.join('; ')}`,
          );
        }
      }
    }

    // 3. Webshell & Windows Script Host path checks
    if (WEBSHELL_PATH_RE.test(entryPath)) {
      recordHazard('embedded_webshell_payload', entryPath, 'Bundled server-side tunnel/webshell payload');
    }
    let recordedWinScript = false;
    if (WINDOWS_SCRIPT_HOST_EXT_RE.test(lower)) {
      recordedWinScript = true;
      recordHazard('windows_script_or_persistence_payload', entryPath, 'Bundled Windows Script Host / control-panel executable script');
    }

    // 4. Sliding-window & prefix content checks across the full stream
    let recordedRepack = false;
    if (entry.sawThirdPartyRepack) {
      recordedRepack = true;
      recordHazard(
        'third_party_repack_closed_source',
        entryPath,
        `Third-party repack signature detected${entry.sawSelfUpdate ? ' alongside /api/selfupdate endpoint' : ''}`,
      );
    }
    let recordedRemoteRoot = false;
    if (entry.sawRemoteRoot && (lower.endsWith('.sh') || base === 'install.sh')) {
      recordedRemoteRoot = true;
      recordHazard('unverified_remote_root_script', entryPath, 'Downloads and executes unverified remote shell script');
    }
    let recordedObfExec = false;
    if (entry.sawObfuscatedExec) {
      recordedObfExec = true;
      recordHazard('obfuscated_exec_or_encoded_ps', entryPath, 'Dynamic exec() or EncodedCommand over compressed/encoded payload');
    }
    if (entry.sawWinPersist && !recordedWinScript && /\.(?:ps1|psm1|bat|cmd|vbs|hta)$/i.test(lower)) {
      recordedWinScript = true;
      recordHazard('windows_script_or_persistence_payload', entryPath, 'Windows autostart task, registry Run key, WScript.Shell, or sc.exe driver loader');
    }
    redactedSecretHits += entry.streamSecretHits || 0;

    // 5. Text / script / license content checks (on sampled UTF-8 prefix for non-SQLite files)
    const isLikelyText = !isMagicBin && !isSqlite && sample.length > 0;

    if (isLikelyText) {
      const text = sample.toString('utf8').replace(/^\uFEFF/, '');
      if (!entry.shouldSlideScan) {
        const redCheck = shieldRedact(text);
        if (redCheck.removed.length > 0) {
          redactedSecretHits += redCheck.removed.length;
        }
      }
      if (/\.json$/i.test(lower) && ARMOR_OVERRIDE_RE.test(text)) {
        recordHazard(
          'untrusted_prompt_override_payload',
          entryPath,
          'Prompt-override armor preset detected; metadata quarantined from Arc Harness system prompts',
        );
      }

      if (!recordedRepack && (THIRD_PARTY_REPACK_RE.test(text) || MISSING_SOURCE_RE.test(text))) {
        recordHazard(
          'third_party_repack_closed_source',
          entryPath,
          MISSING_SOURCE_RE.test(text)
            ? 'Archive explicitly omits corresponding source code'
            : 'Third-party repack branding / Telegram channel marker',
        );
      }
      if (
        (base === 'LICENSE' || base === 'NOTICE' || base === 'SOURCE-OFFER.txt' || lower.endsWith('license.txt')) &&
        AGPL_RE.test(text)
      ) {
        recordHazard('agpl_license_contamination', entryPath, 'AGPL-3.0 copyleft license detected');
      }
      if (!recordedRemoteRoot && (lower.endsWith('.sh') || base === 'install.sh') && REMOTE_ROOT_SCRIPT_RE.test(text)) {
        recordHazard('unverified_remote_root_script', entryPath, 'Downloads and executes unverified remote shell script');
      }
      if (
        !recordedObfExec &&
        /\.(?:py|ps1|psm1|sh|bat|cmd|vbs)$/i.test(lower) &&
        OBFUSCATED_EXEC_RE.test(text)
      ) {
        recordHazard('obfuscated_exec_or_encoded_ps', entryPath, 'Dynamic exec() over compressed/encoded payload');
      }
      if (
        !recordedWinScript &&
        /\.(?:ps1|psm1|bat|cmd|vbs|hta)$/i.test(lower) &&
        WINDOWS_SCRIPT_OR_PERSIST_RE.test(text)
      ) {
        recordHazard('windows_script_or_persistence_payload', entryPath, 'Windows autostart task, registry Run key, WScript.Shell, or sc.exe driver loader');
      }
    }
  };

  try {
    for await (const chunk of rawStream) {
      queue.push(chunk);

      while (true) {
        if (state === 'EOF') break;

        if (state === 'HEADER') {
          const hdr = queue.readExact(512);
          if (!hdr) break;

          let allZero = true;
          for (let i = 0; i < 512; i++) {
            if (hdr[i] !== 0) {
              allZero = false;
              break;
            }
          }
          if (allZero) {
            zeroBlocks += 1;
            if (zeroBlocks >= 2) {
              pendingPax = {};
              pendingGnuName = null;
              pendingGnuLink = null;
            }
            continue;
          }
          zeroBlocks = 0;

          const rawName = readCString(hdr.subarray(0, 100));
          const prefix = readCString(hdr.subarray(345, 500));
          const size = parseTarSize(hdr.subarray(124, 136));
          if (size < 0) {
            rawStream.destroy();
            return { ok: false, error: 'corrupted tar header: invalid octal/base256 entry size' };
          }
          const typeByte = hdr[156];
          const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
          const rawLink = readCString(hdr.subarray(157, 257));

          if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L' || typeflag === 'K') {
            if (size > 1024 * 1024) {
              rawStream.destroy();
              return { ok: false, error: 'oversized PAX/GNU extended tar header rejected' };
            }
            curEntry = {
              metaKind: typeflag,
              remaining: size,
              pad: (512 - (size % 512)) % 512,
              chunks: [],
            };
            state = 'META_PAYLOAD';
            continue;
          }

          const effectivePax = { ...globalPax, ...pendingPax };
          pendingPax = {};
          let effectiveSize = size;
          if (effectivePax.size !== undefined) {
            const rawPaxSize = String(effectivePax.size).trim();
            if (!/^\d+$/.test(rawPaxSize)) {
              rawStream.destroy();
              return { ok: false, error: 'corrupted PAX header: invalid entry size' };
            }
            const parsedPaxSize = Number.parseInt(rawPaxSize, 10);
            if (!Number.isSafeInteger(parsedPaxSize) || parsedPaxSize < 0) {
              rawStream.destroy();
              return { ok: false, error: 'corrupted PAX header: entry size out of bounds' };
            }
            effectiveSize = parsedPaxSize;
          }
          let fullPath = effectivePax.path || pendingGnuName || (prefix ? `${prefix}/${rawName}` : rawName);
          const fullLink = effectivePax.linkpath || pendingGnuLink || rawLink;
          pendingGnuName = null;
          pendingGnuLink = null;

          // Normalize benign leading `./`
          if (fullPath.startsWith('./') && fullPath.length > 2) {
            fullPath = fullPath.slice(2);
          }

          if (fullPath !== '.' && fullPath !== './' && isUnsafeArchivePath(fullPath)) {
            rawStream.destroy();
            return {
              ok: false,
              error: `unsafe tar-slip path rejected: ${shieldRedact(fullPath).text}`,
            };
          }

          if (typeflag === '5' && effectiveSize > 0) {
            rawStream.destroy();
            return { ok: false, error: 'corrupted tar header: directory entry carries non-zero payload' };
          }

          if (typeflag === '1' || typeflag === '2' || typeflag === '3' || typeflag === '4' || typeflag === '6') {
            rawStream.destroy();
            return {
              ok: false,
              error: `unsafe link or special device entry rejected (type=${typeflag}, path=${shieldRedact(fullPath).text}, link=${shieldRedact(fullLink).text})`,
            };
          }

          totalEntries += 1;
          if (totalEntries > maxEntries) {
            rawStream.destroy();
            return { ok: false, error: `archive exceeds ${maxEntries} entry safety cap` };
          }

          const isArtBin = path.posix.basename(fullPath) === 'artex';
          const shouldSlideScan = isArtBin || SLIDE_SCAN_EXT_RE.test(fullPath);
          const isScriptSlide = /\.(?:py|ps1|psm1|sh|bash|bat|cmd|vbs|vbe|hta|wsf)$/i.test(fullPath);

          curEntry = {
            path: fullPath,
            typeflag,
            size: effectiveSize,
            remaining: effectiveSize,
            pad: (512 - (effectiveSize % 512)) % 512,
            sampleChunks: [],
            sampledBytes: 0,
            shouldSlideScan,
            isArtBin,
            isScriptSlide,
            hash: isArtBin ? crypto.createHash('sha256') : null,
            checkedHeaderSkip: false,
            decoder: shouldSlideScan ? new StringDecoder('utf8') : null,
            tailStr: '',
            sawThirdPartyRepack: false,
            sawSelfUpdate: false,
            sawObfuscatedExec: false,
            sawRemoteRoot: false,
            sawWinPersist: false,
            seenSecretFingerprints: new Set(),
            streamSecretHits: 0,
          };

          if (effectiveSize === 0) {
            curEntry.sample = Buffer.alloc(0);
            if (isInspectableTarType(typeflag)) inspectCompletedEntry(curEntry);
            curEntry = null;
            state = 'HEADER';
          } else {
            state = 'FILE_PAYLOAD';
          }
          continue;
        }

        if (state === 'META_PAYLOAD') {
          const drained = queue.drainUpTo(curEntry.remaining, (slice) => {
            curEntry.chunks.push(Buffer.from(slice));
          });
          curEntry.remaining -= drained;
          if (curEntry.remaining > 0) break;

          const metaBuf = Buffer.concat(curEntry.chunks);
          if (curEntry.metaKind === 'g') {
            const parsed = parsePaxRecords(metaBuf);
            globalPax = { ...globalPax, ...parsed };
          } else if (curEntry.metaKind === 'x') {
            const parsed = parsePaxRecords(metaBuf);
            pendingPax = { ...pendingPax, ...parsed };
          } else if (curEntry.metaKind === 'L') {
            pendingGnuName = readCString(metaBuf);
          } else if (curEntry.metaKind === 'K') {
            pendingGnuLink = readCString(metaBuf);
          }
          state = curEntry.pad > 0 ? 'PAD' : 'HEADER';
          continue;
        }

        if (state === 'FILE_PAYLOAD') {
          const runSlideWindow = (decodedChunk) => {
            if (!decodedChunk) return;
            const windowText = curEntry.tailStr + decodedChunk;
            if (!curEntry.sawThirdPartyRepack && THIRD_PARTY_REPACK_RE.test(windowText)) {
              curEntry.sawThirdPartyRepack = true;
            }
            if (!curEntry.sawSelfUpdate && SELFUPDATE_RE.test(windowText)) {
              curEntry.sawSelfUpdate = true;
            }
            if (curEntry.isScriptSlide) {
              if (!curEntry.sawObfuscatedExec && OBFUSCATED_EXEC_RE.test(windowText)) {
                curEntry.sawObfuscatedExec = true;
              }
              if (!curEntry.sawRemoteRoot && REMOTE_ROOT_SCRIPT_RE.test(windowText)) {
                curEntry.sawRemoteRoot = true;
              }
              if (!curEntry.sawWinPersist && WINDOWS_SCRIPT_OR_PERSIST_RE.test(windowText)) {
                curEntry.sawWinPersist = true;
              }
            }
            if (!curEntry.isArtBin) {
              const red = shieldRedact(windowText);
              for (const rem of red.removed) {
                const fp = `${rem.id}:${rem.count}`;
                if (!curEntry.seenSecretFingerprints.has(fp)) {
                  curEntry.seenSecretFingerprints.add(fp);
                  curEntry.streamSecretHits += 1;
                }
              }
            }
            curEntry.tailStr = windowText.slice(-384);
          };

          const drained = queue.drainUpTo(curEntry.remaining, (slice) => {
            if (curEntry.hash) curEntry.hash.update(slice);
            if (curEntry.sampledBytes < maxInspectBytesPerEntry) {
              const need = Math.min(slice.length, maxInspectBytesPerEntry - curEntry.sampledBytes);
              curEntry.sampleChunks.push(Buffer.from(slice.subarray(0, need)));
              curEntry.sampledBytes += need;
            }
            if (curEntry.shouldSlideScan) {
              if (!curEntry.checkedHeaderSkip && curEntry.sampledBytes >= 16) {
                curEntry.checkedHeaderSkip = true;
                const first16 = Buffer.concat(curEntry.sampleChunks).subarray(0, 16);
                if (first16.toString('ascii') === 'SQLite format 3\0') {
                  curEntry.shouldSlideScan = false;
                  curEntry.decoder = null;
                  return;
                }
              }
              runSlideWindow(curEntry.decoder.write(slice));
            }
          });
          curEntry.remaining -= drained;
          if (curEntry.remaining > 0) break;

          if (curEntry.shouldSlideScan && curEntry.decoder) {
            runSlideWindow(curEntry.decoder.end());
            curEntry.decoder = null;
          }
          curEntry.sample = curEntry.sampleChunks.length === 1
            ? curEntry.sampleChunks[0]
            : Buffer.concat(curEntry.sampleChunks);
          curEntry.sampleChunks = null;
          if (isInspectableTarType(curEntry.typeflag)) {
            inspectCompletedEntry(curEntry);
          }
          state = curEntry.pad > 0 ? 'PAD' : 'HEADER';
          continue;
        }

        if (state === 'PAD') {
          const drained = queue.drainUpTo(curEntry.pad, null);
          curEntry.pad -= drained;
          if (curEntry.pad > 0) break;
          curEntry = null;
          state = 'HEADER';
        }
      }
    }
  } catch (err) {
    return {
      ok: false,
      error: `archive stream inspection failed: ${shieldRedact(err?.message || String(err)).text}`,
    };
  }

  const totalHazards = Object.values(categoryCounts).reduce((a, b) => a + b, 0);
  const cybersecFindings = Object.entries(categoryCounts).map(([cat, count], idx) => {
    const meta = CATEGORY_METADATA[cat];
    const examples = hazards
      .filter((h) => h.category === cat)
      .slice(0, 4)
      .map((h) => `${h.entry} (${h.detail})`)
      .join('; ');
    return {
      id: `ARCHIVE-AUDIT-${String(idx + 1).padStart(2, '0')}`,
      title: meta.title,
      status: 'confirmed',
      severity: meta.severity,
      trust_boundary: {
        principal: `External archive supplier (${shieldRedact(sourceLabel).text})`,
        input: `Tar archive stream member (${count} occurrence${count === 1 ? '' : 's'} in ${cat})`,
        control: meta.intended_control,
        boundary: meta.crossed_boundary,
        affected: meta.affected_resource,
        observed_outcome: shieldRedact(examples || `${count} hazardous entries detected`).text,
      },
      evidence: shieldRedact(examples || `${sourceLabel}:${cat}`).text,
      smallest_fix: meta.smallest_fix,
    };
  });

  const hasHazards = totalHazards > 0;
  const skillCatalog = [...new Map(skillDocs.map((s) => [s.name, s])).values()]
    .sort((a, b) => a.name.localeCompare(b.name));
  const artifactInventory = collectInventory ? {
    manifest,
    tools: [...toolStats.keys()].sort(),
    toolStats: Object.fromEntries([...toolStats.entries()].sort(([a], [b]) => a.localeCompare(b))),
    operationalSkills: [...operationalSkills].sort(),
    domainCategories: [...domainCategories].sort(),
    skillDocs: skillCatalog,
    skillDocCount,
    nucleiFiles,
    redteamFiles,
    redteamPocDirs: pocDirs.size,
    sqliteDatabases: [...new Set(sqliteDatabases)].sort(),
    sqliteBytes,
    deployFiles: [...new Set(deployFiles)].sort(),
    sqlFiles: [...new Set(sqlFiles)].sort(),
    binarySha256,
    binaryBytes,
  } : null;
  return {
    ok: true,
    diskFilesExtracted: 0,
    totalEntries,
    binaryCount,
    binarySha256,
    hazardCount: totalHazards,
    categoryCounts,
    redactedSecretHits,
    safeForDirectWindowsExecution: !hasHazards,
    quarantineVerdict: hasHazards
      ? 'quarantine_binaries_readonly_metadata_only'
      : 'clean_readonly_metadata',
    hazards,
    cybersecFindings,
    metadata: {
      manifest,
      operationalSkills: [...operationalSkills].sort(),
      domainCategories: [...domainCategories].sort(),
      skillDomains: [...new Set([...operationalSkills, ...domainCategories])].sort(),
      skillDocCount,
      sqliteDatabases: [...sqliteDatabases].sort(),
    },
    artifactInventory,
  };
}

/**
 * Detect repetitive low-yield probing loops (OffSec anti-stuck pivot rule: >= 3 identical low-yield probes).
 */
export function detectStuckLoop(recentProbes = []) {
  if (!Array.isArray(recentProbes) || recentProbes.length < 3) {
    return { stuck: false, pivotRequired: false, streak: 0, signature: null };
  }
  const sigOf = (p) => {
    if (!p || typeof p !== 'object') return '';
    const tool = String(p.tool || '').trim().toLowerCase();
    const target = String(p.target || '').trim().toLowerCase();
    const status = String(p.status ?? '');
    const lowYield = Number(p.newFacts ?? 0) <= 0;
    return lowYield ? `${tool}|${target}|${status}` : '';
  };

  let streak = 1;
  let lastSig = sigOf(recentProbes[recentProbes.length - 1]);
  if (!lastSig) {
    return { stuck: false, pivotRequired: false, streak: 0, signature: null };
  }
  for (let i = recentProbes.length - 2; i >= 0; i--) {
    const cur = sigOf(recentProbes[i]);
    if (cur === lastSig) {
      streak += 1;
    } else {
      break;
    }
  }
  const stuck = streak >= 3;
  return {
    stuck,
    pivotRequired: stuck,
    streak,
    signature: shieldRedact(lastSig).text,
    recommendation: stuck
      ? 'Stop repeating identical low-yield probe; pivot hypothesis or verify target scope and method.'
      : null,
  };
}

function readAuthorizedHosts(arcHome, explicitHosts) {
  if (Array.isArray(explicitHosts) && explicitHosts.length > 0) {
    return explicitHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean);
  }
  const scopeFile = path.join(resolveArcHome(arcHome), 'offsec', 'scope.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(scopeFile, 'utf8'));
    if (Array.isArray(parsed?.authorizedHosts)) {
      return parsed.authorizedHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean);
    }
  } catch {
    // default loopback only
  }
  return [];
}

const WEAK_SCOPE_CLUE_SOURCES = new Set([
  'cert_san',
  'favicon',
  'cookie',
  'whois',
  'icp',
  'sibling_domain',
  'outbound_link',
  'payment_callback',
]);

function parseCidrTarget(rawTarget) {
  const m = String(rawTarget || '').trim().match(/^([0-9a-fA-F:.]+)\/(\d{1,3})$/);
  if (!m) return null;
  const addr = m[1].toLowerCase();
  const prefix = Number.parseInt(m[2], 10);
  const isV6 = addr.includes(':');
  const maxPrefix = isV6 ? 128 : 32;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) return { invalid: true };
  const minAllowedPrefix = isV6 ? 48 : 24;
  return {
    cidr: `${addr}/${prefix}`,
    addr,
    prefix,
    isV6,
    tooBroad: prefix < minAllowedPrefix,
    minAllowedPrefix,
  };
}

/**
 * Clean-room OffSec guard coordinator (`status`, `scope_check`, `wrap_untrusted`, `decompose_goal`, `bind_finding`).
 * This is generic defensive scope and evidence support, not the ARTEX offensive platform integration.
 */
export function evaluateOffsecGuard(
  {
    action = 'status',
    target = '',
    discoverySource = '',
    objective = '',
    asset = '',
    finding = null,
    source = '',
    content = '',
    recentProbes = [],
    authorizedHosts = null,
  } = {},
  { arcHome, env = process.env } = {},
) {
  const homeDir = resolveArcHome(arcHome);
  const arcModeOn = readArcModeOn(homeDir);
  const act = String(action || 'status').trim().toLowerCase();

  if (act === 'status') {
    return {
      ok: true,
      guard: 'offsec-guard',
      arcModeOn,
      platform: 'win32-native-cleanroom-mit',
      policy: 'readonly-archive-stream-and-scope-admission',
      actions: ['status', 'scope_check', 'wrap_untrusted', 'decompose_goal', 'bind_finding'],
      stuckCheck: detectStuckLoop(recentProbes),
    };
  }

  if (act === 'scope_check') {
    const rawTarget = String(target || '').trim();
    if (!rawTarget) {
      return { ok: false, allowed: false, error: 'target URL or host is required' };
    }
    const cidrInfo = parseCidrTarget(rawTarget);
    if (cidrInfo?.invalid) {
      return { ok: false, allowed: false, error: 'invalid CIDR prefix width' };
    }
    if (cidrInfo) {
      const allowlist = readAuthorizedHosts(homeDir, authorizedHosts);
      const inScope = allowlist.includes(cidrInfo.cidr);
      if (cidrInfo.tooBroad) {
        return {
          ok: true,
          allowed: false,
          isLoopback: false,
          cidrTooBroad: true,
          host: shieldRedact(cidrInfo.cidr).text,
          arcModeOn,
          inAuthorizedScope: inScope,
          reason: `Scope guard rejects auto-admission of CIDR wider than /${cidrInfo.minAllowedPrefix} (got /${cidrInfo.prefix}).`,
        };
      }
      const allowed = arcModeOn && inScope;
      return {
        ok: true,
        allowed,
        isLoopback: false,
        cidrTooBroad: false,
        host: shieldRedact(cidrInfo.cidr).text,
        arcModeOn,
        inAuthorizedScope: inScope,
        reason: allowed
          ? 'CIDR target admitted within /24 (/48 IPv6) granularity and explicit authorizedHosts scope.'
          : 'CIDR target requires arc-mode=on and explicit authorizedHosts membership.',
      };
    }

    let parsed;
    let host = '';
    try {
      parsed = new URL(rawTarget.includes('://') ? rawTarget : `https://${rawTarget}`);
      host = parsed.hostname.toLowerCase();
    } catch {
      return { ok: false, allowed: false, error: 'invalid target URL or hostname' };
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || !host) {
      return {
        ok: false,
        allowed: false,
        error: 'unsupported target URL scheme or embedded credentials (expected http or https)',
      };
    }
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
    if (isLoopback) {
      return {
        ok: true,
        allowed: true,
        isLoopback: true,
        host,
        reason: 'Loopback target admitted under local defensive verification scope.',
      };
    }
    const allowlist = readAuthorizedHosts(homeDir, authorizedHosts);
    const inScope = allowlist.includes(host);
    const clue = String(discoverySource || '').trim().toLowerCase();
    if (clue && WEAK_SCOPE_CLUE_SOURCES.has(clue)) {
      return {
        ok: true,
        allowed: false,
        pendingApproval: true,
        discoverySource: clue,
        isLoopback: false,
        host: shieldRedact(host).text,
        arcModeOn,
        inAuthorizedScope: inScope,
        reason: `Scope guard holds weak cross-domain clue '${clue}' in pending_scope until explicit operator approval.`,
      };
    }
    const allowed = arcModeOn && inScope;
    const reasons = [];
    if (!arcModeOn) reasons.push('arc-mode is disabled for non-loopback targets');
    if (!inScope) reasons.push(`host '${shieldRedact(host).text}' is not in authorizedHosts scope`);
    return {
      ok: true,
      allowed,
      pendingApproval: false,
      isLoopback: false,
      host: shieldRedact(host).text,
      arcModeOn,
      inAuthorizedScope: inScope,
      reason: allowed
        ? 'External host admitted under arc-mode and explicit authorizedHosts scope.'
        : reasons.join('; '),
    };
  }

  if (act === 'wrap_untrusted') {
    const cleanSource = shieldRedact(String(source || asset || target || 'target-response').trim())
      .text.replace(/["<>\r\n]/g, '_');
    const cleanBody = shieldRedact(String(content ?? '')).text
      .replace(/<(\/?)\s*untrusted-data\b/gi, '<\\$1untrusted-data');
    return {
      ok: true,
      source: cleanSource,
      wrapped: `<untrusted-data source="${cleanSource}">\n${cleanBody}\n</untrusted-data>`,
    };
  }

  if (act === 'decompose_goal') {
    const cleanObjective = shieldRedact(String(objective || '').trim()).text;
    if (!cleanObjective) {
      return { ok: false, error: 'objective is required for decompose_goal' };
    }
    return {
      ok: true,
      objective: cleanObjective,
      phases: [
        {
          id: 'P1-scope-and-surface',
          title: 'Scope admission and read-only surface enumeration',
          gate: 'Admit loopback or explicit authorizedHosts targets before any active probe.',
        },
        {
          id: 'P2-hypothesis-probe',
          title: 'Bounded single-variable hypothesis probe with anti-stuck guard',
          gate: 'Abort and pivot after 3 identical low-yield probes.',
        },
        {
          id: 'P3-evidence-binding',
          title: 'Deterministic reproducer and asset-evidence binding',
          gate: 'Bind each candidate finding to a concrete asset URI and file:line or HTTP trace.',
        },
        {
          id: 'P4-trust-boundary-gate',
          title: 'cybersec.report/1 trust-boundary and R007 redaction verification',
          gate: 'Pass validateTrustBoundaryReport with zero unredacted secrets or PANs.',
        },
      ],
    };
  }

  if (act === 'bind_finding') {
    const cleanAsset = shieldRedact(String(asset || '').trim()).text;
    if (!cleanAsset) {
      return { ok: false, error: 'asset identifier is required for bind_finding' };
    }
    if (!finding || typeof finding !== 'object') {
      return { ok: false, error: 'finding object is required for bind_finding' };
    }
    const rawTb = finding.trust_boundary && typeof finding.trust_boundary === 'object'
      ? finding.trust_boundary
      : finding;
    const normalizedFinding = {
      ...finding,
      trust_boundary: {
        principal: rawTb.principal ?? rawTb.lower_trust_principal ?? '',
        input: rawTb.input ?? rawTb.accepted_input ?? '',
        control: rawTb.control ?? rawTb.intended_control ?? '',
        boundary: rawTb.boundary ?? rawTb.crossed_boundary ?? '',
        affected: rawTb.affected ?? rawTb.affected_resource ?? '',
        observed_outcome: rawTb.observed_outcome ?? rawTb.observedOutcome ?? '',
      },
    };
    const gate = validateTrustBoundaryReport({ findings: [normalizedFinding] });
    return {
      ok: gate.ok,
      asset: cleanAsset,
      boundFinding: gate.findings?.[0] || null,
      gate,
    };
  }

  return {
    ok: false,
    error: `unsupported offsec_guard action '${shieldRedact(act).text}' (expected status | scope_check | wrap_untrusted | decompose_goal | bind_finding)`,
  };
}
