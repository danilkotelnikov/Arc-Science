// redroom/lib/classify.mjs (R4 migration): the shared filter is the one contract. This file re-exports it.
// domainOfModel stays here: it reads a model name, not a prompt, so it is not part of the filter contract.
import * as shared from './filter.mjs';

export const classify = shared.classify;
export const hasCard = shared.hasCard;
export const buildCard = shared.buildCard;

export function domainOfModel(model) {
  const m = String(model || '').toLowerCase();
  if (m.includes('claude') || m.includes('gpt-oss')) return 'claude';
  if (m.includes('gemini') || m.includes('argon') || m.includes('carbon') || m.includes('hydrogen') || m.includes('neon')) return 'gemini';
  return 'other';
}
