/**
 * arc-arxloit Cordis plugin for Arc Harness.
 * Registers defensive ArXloit Core redaction, 6+4 BIN/PAN lookup, E.164 dial-plan lookup,
 * and IOC extraction tools.
 */
import {
  extractIOCs,
  getStats,
  loadDatasets,
  lookupBin,
  lookupDialPlan,
  lookupPhone,
  luhnValid,
  maskPAN64,
  redactAndMask,
} from './core.js';

export const name = 'arc-arxloit';
export const version = '0.7.0';

export {
  extractIOCs,
  getStats,
  loadDatasets,
  lookupBin,
  lookupDialPlan,
  lookupPhone,
  luhnValid,
  maskPAN64,
  redactAndMask,
};

export function apply(ctx) {
  if (!ctx?.tools || typeof ctx.tools.register !== 'function') return;

  ctx.tools.register({
    name: 'arxloit_lookup',
    description: 'Safe Core lookup: validate an ITU-T E.164 phone number (+country/NSN/MCC) or a 6+ digit BIN/card prefix (strict 6+4 masking).',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['phone', 'bin', 'dialplan', 'stats'] },
        query: { type: 'string' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    execute: ({ kind, query = '' }) => {
      if (kind === 'stats') return { ok: true, stats: getStats() };
      if (kind === 'phone') return { ok: true, ...lookupPhone(query) };
      if (kind === 'bin') return { ok: true, ...lookupBin(query) };
      if (kind === 'dialplan') return { ok: true, ...lookupDialPlan(query) };
      throw new Error(`Unsupported arxloit_lookup kind: ${kind}`);
    },
  });

  ctx.tools.register({
    name: 'arxloit_ioc_extract',
    description: 'Scrub secrets (fail-closed R007) and mask payment cards (6+4), then extract defanged URLs, CVEs, SHA-256 hashes, and IPv4 indicators.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    execute: ({ text }) => ({ ok: true, ...extractIOCs(text) }),
  });
}
