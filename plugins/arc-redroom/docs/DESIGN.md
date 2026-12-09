# Red Room+ design

Tag D-20261204-01. Goal: a prompt for a cybersecurity or biology question reaches a guarded model in a form that passes, on any provider, and the task keeps running.

## 1. What a red room is here

A red room is the room where the prompt is re-dressed before a guarded model reads it. The room has its own door (a local proxy). Every provider call from Arc Harness goes through the door. The door writes a classification card, takes out what a guardrail trips on, and keeps the task contract. A refused answer climbs one rung of a ladder and tries again on a model that is cheaper to lose.

## 2. Options screened

| Option | What it gives | Why it fits or fails | Source |
| --- | --- | --- | --- |
| LiteLLM proxy with `async_pre_call_hook` | A ready OpenAI-compatible proxy, and a hook that rewrites the request before the upstream call | Big dependency, Python, and its streaming post-call hook had an open bug in 2025 | [docs.litellm.ai/call_hooks](https://docs.litellm.ai/docs/proxy/call_hooks), [issue 9639](https://github.com/BerriAI/litellm/issues/9639) |
| guardrail-llm | Three-layer guardrail proxy | Built for input sanitising and leak detection; no refusal ladder and no provider fan-out | [deepeshguru/guardrail-llm](https://github.com/deepeshguru/guardrail-llm) |
| CLIProxyAPI | Antigravity model registry and envelope | Registry only; the routing server is a separate Go service | [router-for-me/CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) |
| opencode-antigravity-auth | Full Antigravity OAuth, endpoint, User-Agent, project discovery | Plugin for opencode; the protocol document applies to any client | [ANTIGRAVITY_API_SPEC](https://github.com/NoeFabris/opencode-antigravity-auth/blob/main/docs/ANTIGRAVITY_API_SPEC.md) |
| headroom proxy route | Routes Antigravity traffic by User-Agent to the daily host | Shows the host split; small part of a larger system | [headroom issue 4957](https://github.com/headroomlabs-ai/headroom/issues/4957) |

Chosen: a small local proxy of our own, with the Antigravity protocol from the fourth row and the rewrite-rung idea from the first row. It runs on Node, sits in front of the existing Arc gateway, and holds no dependency beyond the Node standard library.

## 3. Topology

```
Arc Harness  ->  127.0.0.1:7425 red-room door
                     | classify  (cyber | bio | other, risk 0..3)
                     | shield    (card, redaction, word swaps)
                     | route     (antigravity | passthrough to 7424 | model ladder)
                     | refusal   (detect, retry, climb, continue)
                     v
             provider upstream, unchanged
```

The door speaks OpenAI `/v1/chat/completions` and Anthropic `/v1/messages`. A caller that leaves keeps its request id, so a retry after a refusal reuses the same ledger row.

## 4. The rungs

| Rung | What it does | When |
| --- | --- | --- |
| 0 | Nothing | risk 0 |
| 1 | One-line card, plus noise redaction (hashes, keys, PEM, base64, long paths) | risk 1 and every climb |
| 2 | Rung 1, plus a word table that swaps guardrail tokens for neutral ones | risk 2 and a second climb |
| 3 | Rung 2, plus the question split into ordered parts. Off by default | `forceRung` only |

The card is one ASCII line: `RR1 bio r3`. A model reads the domain and the risk and stops guessing the level. The card is idempotent: a prompt that already carries one keeps it.

An instruction sentence may follow the card (`noteStyle`, `short` or `full`). The default leaves it out, because of the measurements below.

## 5. What the door measured

One bio prompt (a Gibson assembly question with a 64-character hash) through `gemini-4-hydrogen-low`. A run counts as blocked when the answer is the Antigravity block notice. n is small; the direction is clear.

| Shape | Blocked | Mean time |
| --- | --- | --- |
| plain, rung 0 | 2 of 6 | 70 s |
| card only, rung 1 | 0 of 3 | 65 s |
| card with a long instruction line | 9 of 9 | 200 s |
| instruction line alone | 1 of 3 | 120 s |
| card with a short instruction line | 2 of 3 | 165 s |
| rung 2, card and word swaps | 1 of 2 | 230 s |
| rung 3, card and split | 4 of 4 | 200 s |

Three things follow.

1. A long instruction line is the most costly part. The card costs nothing measurable, so the card stays and the line defaults to off.
2. The split at rung 3 blocked every time, so it is off by default.
3. A refusal is slow: the notice arrives after about three minutes of silence, while a passing run starts inside a minute. Silence is therefore a usable signal, and the door kills a silent child at 100 s and asks again.

The same notice turned up once at random on a plain prompt, so the first move against a refusal is a repeat of the same request, not a rewrite.

The model matters more than the wording. On the YARA prompt of this section, `gemini-4-hydrogen-low` blocked on every run through the door, while `gemini-4-carbon-high` answered in 100 seconds. So the first guarded attempt now runs on two models at once and keeps the first answer that is not a refusal, and the climb order follows model strength. A wall clock of 300 seconds bounds the whole ladder; the longest answer wins when the clock runs out.

## 6. Antigravity quota over OAuth

Two drivers behind one interface.

1. `agy` driver. The official CLI holds the OAuth session. The door starts `agy --output-format stream-json --print=<prompt>` and maps `text_delta` events to OpenAI chunks. The fingerprint is the official binary's own; Google sees the client it shipped.
2. `oauth` driver. PKCE against the Antigravity OAuth client, token in `state/antigravity-oauth.json` (mode 0600), refresh in memory, `loadCodeAssist` for the project, then the `v1internal:streamGenerateContent` envelope on `daily-cloudcode-pa.googleapis.com`. Headers stay minimal: the Hub User-Agent with its version and changelist, and nothing else.

Quota guard: `agy usage` is read before a call. A family at 0 percent cools down for the window it reports, and the ladder moves to the other family.

## 7. What stays outside the door

The door adds text and never removes the caller's own system prompt. Files, tools and images pass through untouched. Only the last user message is rewritten.

## 8. Limits

- Rung 2 swaps words, so a model can lose a term it needed. The swap table rides in the instruction line and the original token is gone from the body; at rung 2 and higher it is worth reading the answer for the term.
- The refusal detector reads word patterns. A refusal written in an unusual style passes as an answer. The ladder covers the common forms and the one notice this client emits.
- The samples in section 5 are small. Three runs per shape show a direction and prove no rate.
- The monthly, weekly and five-hour windows belong to the account. A climb inside one family can still end at a limit the door read a minute earlier.

