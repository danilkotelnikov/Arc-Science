// redroom/lib/shield.mjs: fail-closed wrapper over the shared Red Room filter contract.
// REDROOM_NO_REDACT is permanently removed so `redact: true` cannot be bypassed via environment or caller options.
import * as shared from './filter.mjs';

export const redact = (text) => shared.redactDetailed(text);
export const redactContent = shared.redactContent;
export const luhnValid = shared.luhnValid;
export const maskPAN64 = shared.maskPAN64;
export const lexShield = shared.lexShield;
export const split = shared.split;
export const hasCard = shared.hasCard;
export const verifyCard = shared.verifyCard;
export const buildCard = shared.buildCard;

export function shield(messages, opts = {}) {
  return shared.shield(messages, { ...opts, redact: true });
}
