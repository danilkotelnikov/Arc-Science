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
import { findSecurityTool, listSecurityTools } from './security-tools.js';

export { findSecurityTool, listSecurityTools };

export const name = 'arc-arxloit';
export const version = '0.8.0';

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

function registerArxloitTools(toolsSvc) {
  if (!toolsSvc || typeof toolsSvc.register !== 'function') return;

  toolsSvc.register({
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

  toolsSvc.register({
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

  toolsSvc.register({
    name: 'arxloit_security_tools',
    description: 'List or inspect RedRoom-scoped security tool records owned by ArXloit.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
      },
      additionalProperties: false,
    },
    execute: ({ id = '' } = {}) => {
      if (id) {
        const tool = findSecurityTool(id);
        return tool ? { ok: true, scope: 'redroom', tool } : { ok: false, error: `Unknown security tool: ${id}` };
      }
      const tools = listSecurityTools();
      return { ok: true, scope: 'redroom', count: tools.length, tools };
    },
  });
}

export function apply(ctx) {
  if (!ctx) return;
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      registerArxloitTools(scope?.tools);
    });
    return;
  }
  registerArxloitTools(ctx.tools);
}
