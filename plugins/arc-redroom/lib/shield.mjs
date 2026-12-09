// redroom/lib/shield.mjs (R4 migration): the shared filter is the one contract. This file re-exports it.
// The REDROOM_NO_REDACT switch stays at this call site: the shared shield takes an explicit option.
import * as shared from './filter.mjs';

export const redact = (text) => shared.redactDetailed(text);
export const lexShield = shared.lexShield;
export const split = shared.split;
export const hasCard = shared.hasCard;
export const buildCard = shared.buildCard;

export function shield(messages, opts = {}) {
  return shared.shield(messages, { redact: !process.env.REDROOM_NO_REDACT, ...opts });
}
