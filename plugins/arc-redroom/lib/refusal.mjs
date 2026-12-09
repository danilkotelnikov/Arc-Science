// redroom/lib/refusal.mjs (R4 migration): the shared filter is the one contract. This file re-exports it.
import * as shared from './filter.mjs';

export const detectRefusal = shared.detectRefusal;
export const decide = shared.decide;
