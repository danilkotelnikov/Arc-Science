// Measure what one model id on one endpoint can actually do.
//   test/model-autosetup.test.mjs proves the rules; lib/model-probe-run.mjs runs them against a live endpoint.
//
// A gateway lists an id and little else. CrowLLM, for example, answers /v1/models with an id, an owner and a hint that
// the route speaks OpenAI, and publishes no models.json at all. A model row built from that listing guesses its input
// modalities, its output ceiling and whether it reasons, and every guess that is too generous breaks a turn later:
// an image the model cannot read is attached and then refused, and a thinking level the route cannot send leaves the
// turn with no answer and no tool call.
//
// These functions ask the endpoint instead. Each probe is one cheap call whose answer is a fact, not an inference.
// A probe that fails to get a usable answer returns `undefined`, and the caller writes no field: absent stays absent,
// which is the only honest value for a capability nobody measured.

import zlib from 'node:zlib';

/** The reasoning channels an OpenAI-compatible endpoint may stream or return. */
export const REASONING_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_text'];

/**
 * The smallest answer that still proves a channel exists. A model that reasons answers this with thinking when it can.
 * The wording asks for the working, so a thinking model spends tokens thinking rather than skipping the channel.
 */
export const REASONING_PROMPT = 'What is 17*23? Think it through step by step, then state the answer.';

/** A one-word answer, used where the probe needs a short completion and nothing else. */
export const TERSE_PROMPT = 'Reply with the single word: ready';

/** A tool every model understands, so a refusal is about the channel and not about the tool. */
export const PROBE_TOOL = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get the current weather for a city.',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
  }
};

/** The tool prompt names the tool, so a model that has the channel calls it rather than describing it. */
export const TOOL_PROMPT = 'What is the weather in Paris? Call the get_weather tool with city Paris.';

/** The colours a probe image is filled with, as the byte triple a PNG carries. */
export const COLOUR_RGB = Object.freeze({
  red: [255, 0, 0],
  green: [0, 160, 0]
});

/** CRC-32, the checksum every PNG chunk ends with. */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

/** @param {Buffer} bytes - the chunk body. @returns the CRC-32 of it. */
function crc32(bytes) {
  let c = -1;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** One PNG chunk: length, type, body, checksum. */
function chunk(type, body) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), body]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(typed), 0);
  return Buffer.concat([head, typed, sum]);
}

/**
 * A solid-colour PNG, built here so the probe carries no hand-written base64 that could be a broken picture.
 * A correct answer to it proves the model read the pixels; a wrong one proves it did not.
 * @param colour - a key of {@link COLOUR_RGB}.
 * @param size - the width and height in pixels.
 * @returns the PNG as a base64 string.
 */
export function colourPng(colour, size = 64) {
  const rgb = COLOUR_RGB[colour];
  if (rgb === undefined) throw new Error(`no probe colour named "${colour}"`);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: truecolour
  // every row is a filter byte followed by the pixels, and each row is identical
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3)]);
  for (let x = 0; x < size; x += 1) {
    row[1 + x * 3] = rgb[0];
    row[2 + x * 3] = rgb[1];
    row[3 + x * 3] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
  return png.toString('base64');
}

/** The colour words a reader may answer with, so a right answer is told from a near one. */
const COLOUR_WORDS = { red: ['red'], green: ['green'] };

/**
 * Read the text of one completion answer, whether it arrived as a string or as a list of parts.
 * @param content - the `message.content` of a completion, or the joined stream deltas.
 * @returns the text.
 */
export function answerText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
    .join('');
}

/**
 * The reasoning text of one completion answer, from the first channel that carries any.
 * A model that reasons returns one of {@link REASONING_FIELDS}; the order is the one the OpenAI-completions adapter
 * reads, so a fact measured here describes what that adapter will show.
 * @param message - the `choices[0].message`, or the merged stream deltas.
 * @returns the reasoning text, or an empty string when the answer reasoned nothing.
 */
export function reasoningText(message) {
  if (typeof message !== 'object' || message === null) return '';
  for (const field of REASONING_FIELDS) {
    const value = message[field];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return '';
}

/**
 * Whether an answer read the image it was given. A model without an image channel answers from the words alone, so its
 * answer names the wrong colour or no colour; that is the same outcome as refusing the request, and both mean the row
 * must not claim `image`.
 * @param text - the answer.
 * @param colour - the colour the image actually is, a key of {@link COLOUR_RGB}.
 * @returns `true` when the answer names that colour.
 */
export function readColour(text, colour) {
  const words = COLOUR_WORDS[colour];
  if (words === undefined) return false;
  const answer = String(text).toLowerCase();
  return words.some((word) => new RegExp(`\\b${word}\\b`).test(answer));
}

/**
 * The effort levels to offer for a model that was measured to reason.
 *
 * Only a level the endpoint accepted is offered. A route that answers an unknown `reasoning_effort` with an error pins
 * the ceiling; one that ignores it accepts any spelling and teaches nothing, so a level is offered only when the
 * measured reasoning text grows between two levels. `off` is always offered: it sends no effort field at all, which
 * every route accepts.
 * @param measured - the levels the endpoint answered, and whether its reasoning text grew.
 * @returns the level-to-wire map for the profile row.
 */
export function effortMap(measured) {
  const map = { off: null };
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
    if (measured?.[level] !== true) continue;
    map[level] = level === 'max' ? 'max' : level;
  }
  return map;
}

/**
 * The output ceiling to declare for a model, from the largest cap the endpoint accepted.
 *
 * A ceiling is what the model may emit, not what the caller asks for, so the value is reported as measured and never
 * raised to match a sibling row. An endpoint that accepts an enormous cap teaches nothing about the model behind it,
 * so the ceiling stays at the largest cap that was actually answered with a completion.
 * @param accepted - the caps the endpoint answered, largest last.
 * @param fallbackCeiling - the ceiling to report when no cap was accepted.
 * @returns the ceiling, or `undefined` when nothing was measured.
 */
export function outputCeiling(accepted, fallbackCeiling) {
  const caps = Array.isArray(accepted) ? accepted.filter((cap) => Number.isInteger(cap) && cap > 0) : [];
  if (caps.length > 0) return Math.max(...caps);
  return Number.isInteger(fallbackCeiling) && fallbackCeiling > 0 ? fallbackCeiling : undefined;
}

/**
 * The request caps an "all capabilities, biggest window" setup writes for a measured model.
 *
 * The context window comes from the listing when the route states one, because no completion reports it. The output
 * ceiling is the largest cap the route actually answered. A ceiling nobody measured stays absent: filling it with the
 * context window would be a guess, and a route that refuses `max_tokens` above its real ceiling fails every turn.
 * @param facts - the gathered measurements.
 * @param listed - the context window the listing stated, when it did.
 * @returns the two capacities.
 */
export function capacities(facts, listed) {
  const contextWindow = Number.isInteger(listed) && listed > 0 ? listed : facts?.contextWindow;
  const measured = outputCeiling(facts?.acceptedCaps, facts?.maxTokens);
  const room = {};
  if (Number.isInteger(contextWindow) && contextWindow > 0) room.contextWindow = contextWindow;
  if (measured !== undefined) {
    room.maxTokens = Number.isInteger(contextWindow) && contextWindow > 0 ? Math.min(measured, contextWindow) : measured;
  }
  return room;
}

/**
 * Whether a listing states a fact the probe should keep. A probe costs a call, so a fact the endpoint already stated is
 * reused and the call is skipped.
 * @param value - the stated value.
 * @returns `true` when the value is usable.
 */
export function stated(value) {
  return value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0);
}

/**
 * Join the measured facts of one model into the row the Models form adopts.
 *
 * Every field is written only when it was measured or stated. The row never carries `reasoningEfforts` for a model
 * whose reasoning channel came back empty, because that field is what makes the app offer thinking levels and wrap the
 * answer in a thinking block: offering it there is the defect this probe exists to prevent.
 * @param facts - the gathered measurements.
 * @returns the row.
 */
export function setupRow(facts) {
  const row = { id: facts.id };
  if (stated(facts.name)) row.name = facts.name;
  const room = capacities(facts);
  if (room.contextWindow !== undefined) row.contextWindow = room.contextWindow;
  if (room.maxTokens !== undefined) row.maxTokens = room.maxTokens;
  if (Array.isArray(facts.input) && facts.input.length > 0) row.input = [...facts.input];
  if (facts.reasoning === true) {
    const efforts = effortMap(facts.efforts);
    if (Object.keys(efforts).length > 1) row.reasoningEfforts = efforts;
  } else if (facts.reasoning === false) {
    // the endpoint answered with no reasoning text, so the row claims no thinking channel at all
    row.reasoningEfforts = false;
  }
  // `tools` stays off the row: the installed profile schema has no tool switch, and the app sends its tool list to
  // every model. A route without the channel answers in prose, which the app shows as text. The measurement is kept
  // in the report so the person sees it before saving.
  return row;
}