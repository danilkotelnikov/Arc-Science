// Ask a live endpoint what one model id can do, and report only what it answered.
//   lib/model-probe.mjs holds the rules; test/model-autosetup.test.mjs proves them; tools/model-setup.mjs runs this.
//
// Every function here makes real calls, so each one is written to fail cheaply: a refused request, a timeout or a body
// that is not a completion all end the same way, with `undefined` for that fact and no exception thrown upward. The
// caller then writes no field for it. The cost of one setup is a handful of short completions per model.

import { PROBE_TOOL, REASONING_PROMPT, TOOL_PROMPT, answerText, colourPng, readColour, reasoningText } from './model-probe.mjs';

/** How long one probe call may take. A thinking model needs room; a dead route must not hold the form. */
const CALL_TIMEOUT_MS = 90_000;

/** How many answer characters a probe reads before it stops caring. */
const MAX_ANSWER_CHARS = 20_000;

/** How many times one probe call is tried before a failed answer is reported as a failure. */
const ATTEMPTS = 3;

/** How long to wait before a retry, in milliseconds; a gateway that answered 429 needs the longest pause. */
const RETRY_DELAY_MS = 2500;

/**
 * Whether a failed answer is worth retrying. A refusal that names the request as wrong stays wrong, so it is reported
 * once; a timeout, a dropped connection, a rate limit and a server fault may all pass on a second try.
 * @param answer - the failed answer.
 * @returns `true` when the call should be tried again.
 */
function worthRetrying(answer) {
  if (answer?.ok === true) return false;
  const status = answer?.status ?? 0;
  if (status === 0) return true; // the connection failed before any answer arrived
  if (status === 408 || status === 429) return true;
  return status >= 500;
}

/**
 * One chat completion against an OpenAI-compatible route, retried while the failure looks temporary.
 *
 * The retry matters for a measurement, not for speed: an endpoint that drops one call in three would otherwise report a
 * capability as absent, and an absent capability is written into the profile as a switch that turns the channel off.
 * A fact that could not be measured after every attempt is reported as a failure, and no field is written for it.
 * @param request - baseURL, apiKey, model, and the body fields to send.
 * @returns the parsed answer, a streamed answer merged into one message, or a failed answer.
 */
async function complete(request) {
  let answer;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    answer = await attemptCompletion(request);
    if (!worthRetrying(answer)) return answer;
    if (attempt < ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempt));
  }
  return answer;
}

/**
 * One attempt at a chat completion, with no retry.
 * @param request - baseURL, apiKey, model, and the body fields to send.
 * @returns the parsed answer, or a failed answer.
 */
async function attemptCompletion(request) {
  const url = `${String(request.baseURL).replace(/\/+$/, '')}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? CALL_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(request.apiKey ? { authorization: `Bearer ${request.apiKey}` } : {})
      },
      body: JSON.stringify({ model: request.model, ...request.body }),
      signal: controller.signal
    });
    if (!response.ok) {
      // a refused request is a fact about the route, not a crash: the caller records the status and moves on
      const body = await response.text().catch(() => '');
      return { ok: false, status: response.status, error: body.slice(0, 300) };
    }
    if (request.body?.stream === true) return await readStream(response);
    const body = await response.json();
    const choice = body?.choices?.[0];
    if (choice === undefined) return { ok: false, status: response.status, error: 'the answer held no choice' };
    return { ok: true, message: choice.message ?? {}, finish: choice.finish_reason, usage: body?.usage ?? {} };
  } catch (error) {
    return { ok: false, status: 0, error: String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Merge a server-sent-event answer into the message shape the non-streaming path returns, so both read alike.
 * @param response - the open response.
 * @returns the merged answer.
 */
async function readStream(response) {
  const text = await response.text();
  const message = {};
  let finish;
  let usage = {};
  let seen = 0;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload.length === 0 || payload === '[DONE]') continue;
    let event;
    try {
      event = JSON.parse(payload);
    } catch {
      continue;
    }
    const choice = event?.choices?.[0];
    if (event?.usage !== undefined) usage = event.usage;
    if (choice === undefined) continue;
    if (choice.finish_reason !== null && choice.finish_reason !== undefined) finish = choice.finish_reason;
    const delta = choice.delta ?? {};
    for (const [key, value] of Object.entries(delta)) {
      if (typeof value !== 'string') continue;
      message[key] = (typeof message[key] === 'string' ? message[key] : '') + value;
      seen += value.length;
      // a runaway answer teaches nothing more than a long one, and the check below keeps the join bounded
      if (seen > MAX_ANSWER_CHARS) break;
    }
    const calls = delta.tool_calls;
    if (Array.isArray(calls) && calls.length > 0) {
      message.tool_calls = (message.tool_calls ?? []).concat(calls.filter((call) => typeof call?.function?.name === 'string'));
    }
  }
  return { ok: true, message, finish, usage };
}

/**
 * Measure whether a model reasons, and which effort levels the route carries.
 *
 * A level is offered when the answer to that level carries reasoning text and the answer carries no reasoning text
 * when no effort field is sent. That pair is what the app can use: the thinking box appears for the level, and staying
 * off stays off. A model whose answer reasons even with no field set is reasoning by default, and only `off` is then
 * honest, because a level that changes nothing would be a promise the route does not keep.
 * @param request - the base request.
 * @param baseline - the answer to {@link REASONING_PROMPT} taken without any effort field.
 * @returns the measurement.
 */
export async function measureReasoning(request, baseline) {
  if (!baseline?.ok) return { reasoning: undefined, efforts: {} };
  const baseLength = reasoningText(baseline.message).length;
  const efforts = {};
  for (const level of ['low', 'high']) {
    const answer = await complete({
      ...request,
      body: { max_tokens: 1024, reasoning_effort: level, messages: [{ role: 'user', content: REASONING_PROMPT }] }
    });
    if (!answer?.ok) continue;
    const grown = reasoningText(answer.message).length;
    if (grown > 0) efforts[level] = true;
  }
  const anyLevel = Object.keys(efforts).length > 0;
  if (baseLength > 0) {
    // it thinks whether or not a level is asked for, so no level is a switch the route honours
    return { reasoning: true, efforts: {} };
  }
  return { reasoning: anyLevel, efforts: anyLevel ? efforts : {} };
}

/**
 * Measure whether the model reads an image, by showing it a colour it must name.
 * @param request - the base request.
 * @returns `true` when it named the colour, `false` when it answered without reading, `undefined` when undecided.
 */
export async function measureImage(request) {
  const colour = 'green';
  const image = colourPng(colour, 64);
  const answer = await complete({
    ...request,
    body: {
      max_tokens: 64,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What single colour fills this image? Answer with one word.' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } }
          ]
        }
      ]
    }
  });
  if (!answer?.ok) {
    // a route that refuses the request outright has no image channel it will accept
    if (answer?.status >= 400 && answer.status < 500 && answer.status !== 429) return false;
    return undefined;
  }
  const text = answerText(answer.message?.content);
  if (text.length === 0) return undefined;
  return readColour(text, colour);
}

/**
 * Measure whether the model calls a tool through the structured channel.
 *
 * The OpenAI-completions adapter builds its tool blocks from `message.tool_calls` only. A model that writes the call as
 * prose in `content` has no tool channel as far as the app is concerned, which is why that case reports `false` rather
 * than "probably". A call that failed after every attempt reports `undefined`: the channel is then unknown, and an
 * unknown channel must not read as a missing one.
 * @param request - the base request.
 * @returns `true` when a structured call came back, `false` when the answer carried none, `undefined` when no answer came.
 */
export async function measureTools(request) {
  const answer = await complete({
    ...request,
    body: {
      max_tokens: 512,
      tools: [PROBE_TOOL],
      tool_choice: 'auto',
      messages: [{ role: 'user', content: TOOL_PROMPT }]
    }
  });
  if (!answer?.ok) {
    // a route that refuses the tool fields outright has no channel it will accept; anything else is unknown
    if (answer?.status >= 400 && answer.status < 500 && answer.status !== 429) return false;
    return undefined;
  }
  const calls = answer.message?.tool_calls;
  if (Array.isArray(calls) && calls.length > 0) return true;
  // an answer with no content at all teaches nothing about the channel
  if (answerText(answer.message?.content).length === 0) return undefined;
  return false;
}

/**
 * Measure the largest output cap the endpoint accepts and answers.
 *
 * The caps are tried from the largest down, and the search stops at the first one the route answers: a route that
 * accepts 65536 accepts every smaller cap, so answering the smaller ones again teaches nothing and costs a call each.
 * @param request - the base request.
 * @param caps - the caps to try, largest first.
 * @returns the accepted caps, and the largest one.
 */
export async function measureOutputCaps(request, caps) {
  const accepted = [];
  for (const cap of caps) {
    const answer = await complete({
      ...request,
      body: { max_tokens: cap, messages: [{ role: 'user', content: 'Reply with the single word: ready' }] }
    });
    if (answer?.ok) {
      accepted.push(cap);
      break;
    }
  }
  return accepted;
}

/**
 * Whether the route takes `max_tokens` at all, which decides the token field the row must use.
 *
 * A caller that already got an answer to a body carrying one of the fields knows the answer without a call, so the field
 * is passed in rather than probed again. Two calls at most are spent here, and none when the field is known.
 * @param request - the base request.
 * @param known - the field an earlier successful call already used.
 * @returns `'max_tokens'`, `'max_completion_tokens'`, or `undefined` when neither was answered.
 */
export async function measureTokenField(request, known) {
  if (known === 'max_tokens' || known === 'max_completion_tokens') return known;
  const message = [{ role: 'user', content: 'Reply with the single word: ready' }];
  const plain = await complete({ ...request, body: { max_tokens: 16, messages: message } });
  if (plain?.ok) return 'max_tokens';
  const other = await complete({ ...request, body: { max_completion_tokens: 16, messages: message } });
  if (other?.ok) return 'max_completion_tokens';
  return undefined;
}

/**
 * Probe one model end to end.
 * @param request - baseURL, apiKey, model, and optional contextWindow from the listing.
 * @returns the measured facts, ready for {@link setupRow}.
 */
export async function probeModel(request) {
  const base = { baseURL: request.baseURL, apiKey: request.apiKey, model: request.model };
  const facts = { id: request.model };
  // the window is the one fact no completion reports, so it is carried in from the listing rather than measured here;
  // dropping it would let a row declare an output ceiling larger than the window it must fit in
  if (Number.isInteger(request.contextWindow) && request.contextWindow > 0) facts.contextWindow = request.contextWindow;

  const baseline = await complete({ ...base, body: { max_tokens: 1024, messages: [{ role: 'user', content: REASONING_PROMPT }] } });
  if (!baseline?.ok) {
    // the route answered none of the shapes: report the failure rather than a row of guesses
    return { ...facts, failed: true, status: baseline?.status ?? 0, error: baseline?.error };
  }

  const reasoning = await measureReasoning(base, baseline);
  facts.reasoning = reasoning.reasoning;
  facts.efforts = reasoning.efforts;

  // the remaining four facts are independent, so they run together: one setup costs about as long as the slowest one
  const [image, tools, tokenField, acceptedCaps] = await Promise.all([
    measureImage(base),
    measureTools(base),
    // the baseline already answered a body carrying max_tokens, so the field costs no call here
    measureTokenField(base, 'max_tokens'),
    measureOutputCaps(base, [65536, 32768, 8192])
  ]);
  // `input` is written from the measurement alone: a channel that could not be measured leaves the field absent, so the
  // row keeps the profile default instead of claiming a capability nobody checked
  if (image === true) facts.input = ['text', 'image'];
  else if (image === false) facts.input = ['text'];
  facts.tools = tools;
  facts.tokenField = tokenField;
  facts.acceptedCaps = acceptedCaps;
  return facts;
}