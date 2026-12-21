// Build a complete provider route from an id a person pasted.
//   lib/model-probe.mjs holds the row rules, lib/model-probe-run.mjs makes the calls; test/model-autosetup.test.mjs
//   proves the assembling rules without a network.
//
// The Models form asks for a model id and nothing else. Everything the route needs beyond it — the protocol, the token
// field, the compat switches, the output ceiling, the input modalities, the reasoning levels — is either stated by the
// endpoint or measured by the probe. This module joins those facts into the block the profile takes, so a person never
// edits YAML by hand and never gets a row that promises a channel its endpoint does not carry.

import { prettyName } from './model-autofetch.mjs';
import { capacities, setupRow } from './model-probe.mjs';

/** The protocol every route is given unless the probe showed the endpoint answers another one. */
const DEFAULT_API = 'openai-completions';

/**
 * The compat switches a measured route needs.
 *
 * The switches exist because a route that claims one thing and does another breaks a turn. Each is written only from a
 * measurement: `maxTokensField` from the field the endpoint accepted, `supportsReasoningEffort` from whether an effort
 * field produced reasoning, and the cache switch from whether the route took a cache marker. A route that answered the
 * OpenAI shape is left with the adapter's own detection, which is right for it.
 * @param facts - the measured facts.
 * @returns the compat block, possibly empty.
 */
export function compatFor(facts) {
  const compat = {};
  if (facts?.tokenField === 'max_tokens') compat.maxTokensField = 'max_tokens';
  else if (facts?.tokenField === 'max_completion_tokens') compat.maxTokensField = 'max_completion_tokens';
  if (facts?.reasoning === true) {
    // an effort field only helps when the route carries it onward, which the probe checked
    compat.supportsReasoningEffort = Object.keys(facts.efforts ?? {}).length > 0;
  } else if (facts?.reasoning === false) {
    compat.supportsReasoningEffort = false;
  }
  // a gateway that rewrites the request rarely keeps the OpenAI store flag or the developer role
  compat.supportsStore = false;
  compat.supportsDeveloperRole = false;
  return compat;
}

/**
 * The wire spellings a reasoning model's levels take on this route.
 *
 * The probe reports which levels produced reasoning text. A route that answers `low` and `high` but whose catalogue
 * offers `medium` too gets only what was measured, because an unmeasured level is a guess.
 * @param facts - the measured facts.
 * @returns the level map, or `undefined` when the model does not reason.
 */
export function effortsFor(facts) {
  if (facts?.reasoning !== true) return undefined;
  const levels = facts.efforts ?? {};
  const map = {};
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
    if (levels[level] === true) map[level] = level;
  }
  if (Object.keys(map).length === 0) return undefined;
  return { off: null, ...map };
}

/**
 * One provider route, from the facts measured for one model.
 *
 * A route holds the words a person reads (a display name), the protocol, the address and the credential reference, and
 * the model rows under it. A route built here carries one row: the id that was pasted.
 * @param request - the route facts.
 * @returns the route block for the profile.
 */
export function routeFor(request) {
  const facts = request.facts;
  const row = setupRow({ ...facts, name: request.name ?? prettyName(facts.id) });
  const efforts = effortsFor(facts);
  if (efforts !== undefined) row.reasoningEfforts = efforts;
  // a non-reasoning model keeps the `false` that setupRow wrote, which is the field that stops the thinking box
  const route = {
    displayName: request.displayName,
    apiKeyEnv: request.apiKeyEnv,
    api: request.api ?? DEFAULT_API,
    baseURL: request.baseURL,
    compat: compatFor(facts),
    models: [row]
  };
  if (request.payload !== undefined) route.payload = request.payload;
  return route;
}

/**
 * The capacities one row should carry, reported so the person sees the ceiling before saving.
 * @param facts - the measured facts.
 * @param listed - the context window the endpoint listed, when it did.
 * @returns the window and the ceiling.
 */
export function reportedCapacities(facts, listed) {
  return capacities(facts, listed);
}

/**
 * A short report of what the probe measured, one line per fact, for the person to read before saving.
 * @param facts - the measured facts.
 * @returns the lines.
 */
export function describe(facts) {
  const lines = [];
  const room = capacities(facts);
  if (room.contextWindow !== undefined) lines.push(`context window: ${room.contextWindow}`);
  if (room.maxTokens !== undefined) lines.push(`output ceiling: ${room.maxTokens}`);
  if (facts.input === undefined) {
    // the row keeps the profile default, and the person is told so rather than shown a capability nobody measured
    lines.push('input: not measured, so the row keeps the profile default');
  } else {
    lines.push(`input: ${facts.input.join(', ')}`);
  }
  if (facts.reasoning === true) {
    const levels = Object.keys(effortsFor(facts) ?? {}).filter((level) => level !== 'off');
    lines.push(levels.length > 0 ? `reasoning: yes, levels ${levels.join(', ')}` : 'reasoning: yes, no level switch');
  } else if (facts.reasoning === false) {
    lines.push('reasoning: none, the endpoint returned no reasoning text');
  } else {
    lines.push('reasoning: not measured');
  }
  if (facts.tools === true) lines.push('tool calls: yes, structured');
  else if (facts.tools === false) lines.push('tool calls: none, the model writes the call as prose');
  else lines.push('tool calls: not measured, so the route claims nothing either way');
  if (facts.tokenField !== undefined) lines.push(`token field: ${facts.tokenField}`);
  return lines;
}