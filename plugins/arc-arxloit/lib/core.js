/**
 * ArXloit Core — zero-dependency defensive redaction, 6+4 Luhn/BIN lookup,
 * ITU-T E.164 dial-plan validation, and defanged IOC extraction.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');

let cached = null;

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function loadDatasets() {
  if (cached) return cached;
  const dpRaw = zlib.gunzipSync(fs.readFileSync(path.join(DATA_DIR, 'dialplans.json.gz')));
  const binRaw = zlib.gunzipSync(fs.readFileSync(path.join(DATA_DIR, 'bin.tsv.gz')));

  const plans = JSON.parse(dpRaw.toString('utf8'));
  plans.sort((a, b) => (b.dial.length - a.dial.length) || a.iso.localeCompare(b.iso));
  const plansByISO = new Map();
  for (const p of plans) {
    plansByISO.set(String(p.iso).toUpperCase(), p);
  }

  const bins = [];
  const binsByPref = new Map();
  let maxBinLen = 6;
  for (const rawLine of binRaw.toString('utf8').split(/\r?\n/)) {
    const ln = rawLine.trim();
    if (!ln || ln.startsWith('#')) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 5) continue;
    const bin = parts[0].trim();
    if (bin.length < 4 || !/^\d+$/.test(bin)) continue;
    if (bin.length > maxBinLen) maxBinLen = bin.length;
    const rec = {
      bin,
      brand: (parts[1] || '').trim(),
      kind: (parts[2] || '').trim(),
      bank: (parts[3] || '').trim(),
      country: (parts[4] || '').trim(),
      currency: (parts[5] || '').trim(),
    };
    bins.push(rec);
    if (!binsByPref.has(bin)) binsByPref.set(bin, rec);
  }

  cached = {
    plans,
    plansByISO,
    bins,
    binsByPref,
    maxBinLen,
    stats: {
      dialplans_count: plans.length,
      bins_count: bins.length,
      dialplans_sha256: sha256Hex(dpRaw),
      bins_sha256: sha256Hex(binRaw),
    },
  };
  return cached;
}

export function luhnValid(digits) {
  if (typeof digits !== 'string' || digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits)) {
    return false;
  }
  if (/^0+$/.test(digits)) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export function maskPAN64(digits) {
  const clean = String(digits).replace(/\D+/g, '');
  if (clean.length < 12) return '[REDACTED:PAN]';
  return clean.slice(0, 6) + '*'.repeat(clean.length - 10) + clean.slice(-4);
}

const SECRET_RES = [
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\bAQAAANCMnd8BFdERjHoAwE[A-Za-z0-9+/=_-]{16,}/g,
  /\b((?:Set-)?Cookie[ \t]*:[ \t]*)[^\r\n]+/gi,
  /\b(__Secure-1PSID(?:TS|CC)?|__Secure-3PSID|SAPISID|HSID|SSID|APISID|SID|OSID|cf_clearance|sessionid|connect\.sid)[ \t]*=[ \t]*[^;\s"']+/gi,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:cmt_[0-9a-f]{16,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/gi,
  /\b[\w.-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|apikey|private[_-]?key|credential)[\w.-]*[ \t]*[:=][ \t]*(?:"[^\s"']{4,}"|'[^\s"']{4,}'|[^\s"']{4,})/gi,
];

const PAN_CANDIDATE_RE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;

export function redactAndMask(input) {
  if (Array.isArray(input)) {
    let secretsRedacted = 0;
    let pansMasked = 0;
    const content = input.map((part) => {
      if (typeof part === 'string') {
        const r = redactAndMask(part);
        secretsRedacted += r.secretsRedacted;
        pansMasked += r.pansMasked;
        return r.text;
      }
      if (!part || typeof part !== 'object') return part;
      const clone = { ...part };
      if (typeof clone.text === 'string') {
        const r = redactAndMask(clone.text);
        clone.text = r.text;
        secretsRedacted += r.secretsRedacted;
        pansMasked += r.pansMasked;
      }
      if (typeof clone.content === 'string') {
        const r = redactAndMask(clone.content);
        clone.content = r.text;
        secretsRedacted += r.secretsRedacted;
        pansMasked += r.pansMasked;
      } else if (Array.isArray(clone.content)) {
        const r = redactAndMask(clone.content);
        clone.content = r.content;
        secretsRedacted += r.secretsRedacted;
        pansMasked += r.pansMasked;
      }
      if (typeof clone.input === 'string') {
        const r = redactAndMask(clone.input);
        clone.input = r.text;
        secretsRedacted += r.secretsRedacted;
        pansMasked += r.pansMasked;
      }
      if (clone.function && typeof clone.function === 'object' && typeof clone.function.arguments === 'string') {
        const r = redactAndMask(clone.function.arguments);
        clone.function = { ...clone.function, arguments: r.text };
        secretsRedacted += r.secretsRedacted;
        pansMasked += r.pansMasked;
      }
      return clone;
    });
    return { text: '', content, secretsRedacted, pansMasked };
  }

  let text = String(input ?? '');
  let secretsRedacted = 0;
  let pansMasked = 0;

  for (const re of SECRET_RES) {
    text = text.replace(re, () => {
      secretsRedacted++;
      return '[REDACTED:R007]';
    });
  }

  text = text.replace(PAN_CANDIDATE_RE, (match) => {
    const digits = match.replace(/\D+/g, '');
    if (!luhnValid(digits)) return match;
    pansMasked++;
    return maskPAN64(digits);
  });

  return { text, secretsRedacted, pansMasked };
}

export function lookupBin(raw) {
  const digits = String(raw ?? '').replace(/\D+/g, '');
  if (digits.length < 6) {
    throw new Error('BIN or card prefix requires at least 6 digits');
  }
  const db = loadDatasets();
  let match = null;
  for (let len = Math.min(digits.length, db.maxBinLen); len >= 4; len--) {
    const rec = db.binsByPref.get(digits.slice(0, len));
    if (rec) {
      match = rec;
      break;
    }
  }
  return {
    query_masked: digits.length >= 12 ? maskPAN64(digits) : digits.slice(0, 6),
    luhn_valid: digits.length >= 12 ? luhnValid(digits) : null,
    found: Boolean(match),
    record: match,
  };
}

export function lookupPhone(raw) {
  const digits = String(raw ?? '').replace(/[^\d+]/g, '');
  const norm = digits.startsWith('+') ? digits.slice(1) : digits.replace(/^00/, '');
  if (!/^\d{6,15}$/.test(norm)) {
    throw new Error('E.164 phone number must contain 6 to 15 digits');
  }
  const db = loadDatasets();
  for (const p of db.plans) {
    const dial = String(p.dial).replace(/^\+/, '');
    if (norm.startsWith(dial)) {
      const nsn = norm.slice(dial.length);
      const validLength = nsn.length >= p.minNsn && nsn.length <= p.maxNsn;
      return {
        e164: '+' + norm,
        found: true,
        valid_length: validLength,
        nsn_length: nsn.length,
        country: p,
      };
    }
  }
  return { e164: '+' + norm, found: false, valid_length: false, country: null };
}

export function lookupDialPlan(query) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('ISO country code or +dial prefix is required');
  const db = loadDatasets();
  const byIso = db.plansByISO.get(q.toUpperCase());
  if (byIso) return { found: true, plan: byIso };
  const dial = q.replace(/^\+/, '');
  const byDial = db.plans.find((p) => String(p.dial).replace(/^\+/, '') === dial);
  return { found: Boolean(byDial), plan: byDial || null };
}

export function extractIOCs(raw) {
  const { text, secretsRedacted, pansMasked } = redactAndMask(raw);
  const cves = [...new Set((text.match(/\bCVE-\d{4}-\d{4,7}\b/gi) || []).map((s) => s.toUpperCase()))].sort();
  const sha256 = [...new Set((text.match(/\b[a-fA-F0-9]{64}\b/g) || []).map((s) => s.toLowerCase()))].sort();
  const urls = [...new Set((text.match(/\bhttps?:\/\/[^\s"'<>)\]]+/gi) || []).map((u) => u.replace(/^http/i, 'hxxp')))].sort();
  const ipv4 = [...new Set(text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) || [])]
    .filter((ip) => ip.split('.').every((o) => Number(o) >= 0 && Number(o) <= 255))
    .sort();
  return {
    sanitized_text: text,
    secrets_redacted: secretsRedacted,
    pans_masked: pansMasked,
    cves,
    sha256,
    defanged_urls: urls,
    ipv4,
  };
}

export function getStats() {
  return loadDatasets().stats;
}
