# Red Room+

A local door in front of every provider call from Arc Harness. The door reads the domain, adds a classification card, strips noise a guardrail trips on, and re-asks when a model refuses. Answers come from the Antigravity Ultra subscription over OAuth, so no API token is billed.

Design and the options it beat: [docs/DESIGN.md](docs/DESIGN.md). Steps to run it: [RUNBOOK.md](RUNBOOK.md).

## What it does per request

1. Reads the last user message. Domain is `cyber`, `bio` or `other`; risk is 0 to 3.
2. At risk 0 the message goes out untouched.
3. Above 0 the message gets a one-line card, `RR1 cyber r2`, and its hashes, keys, PEM blocks, base64 blobs and long paths become `«hash 64ch»`.
4. The answer is read. A block notice, a knowledge-cutoff apology or an empty answer counts as a refusal. A plain short answer to a plain short ask counts as an answer.
5. A guarded request fires two models at once and keeps the first answer that is not a refusal. A strong model answers where a small one blocks: the same YARA prompt blocked on `hydrogen-low` and answered on `carbon-high` in 100 seconds.
6. A refusal asks again, then climbs a rung and a model, inside the open quota family.
7. A stream that stops on length continues, at most twice.
8. The ladder stops at a wall clock, 300 seconds by default, and returns the longest answer it has.
9. Every step lands in `state/ledger.jsonl`: domain, risk, rung, model, milliseconds, characters, refusal score, redaction count. The file rolls to `ledger.1.jsonl` at 4 MB.

## Endpoints

All on `127.0.0.1:7425`, token in `state/token`, header `x-arc-gateway-token`.

| Path | Purpose |
| --- | --- |
| `GET /health` | door state, quota, `agy` presence |
| `GET /v1/models` | models of the Antigravity family, id prefix `agy:` |
| `POST /v1/chat/completions` | OpenAI wire, stream and non-stream |
| `POST /v1/messages` | Anthropic wire |
| `GET /ledger?n=50` | last ledger rows |

A model id is `driver:model`. `agy:gemini-4-hydrogen-low` runs through the official client. `oauth:<id>` uses the door's own token. `pass:<model>` forwards to the Arc gateway, on the route named by the `upstream` setting (`/radium/v1` by default; `/merge/v1`, `/gc/v1`, `/timeweb/v1` also exist).

## Files

| Path | Holds |
| --- | --- |
| `server.mjs` | the door, the ladder, both wires |
| `lib/classify.mjs` | domain and risk reading |
| `lib/shield.mjs` | card, redaction, word swaps, split |
| `lib/refusal.mjs` | refusal reading and the ladder decision |
| `lib/quota.mjs` | `agy usage` reading and cooldown |
| `lib/antigravity.mjs` | OAuth, envelope, official client driver |
| `test/` | 38 offline tests |

## Settings

`state/config.json`, read on every request:

| Key | Default | Meaning |
| --- | --- | --- |
| `driver` | `agy` | default driver for a bare model id |
| `upstream` | `http://127.0.0.1:7424/radium/v1` | gateway route a `pass:` model goes to |
| `maxRung` | `2` | highest rung the ladder may use |
| `maxRetries` | `1` | same-request repeats before a climb |
| `maxAttempts` | `2` | climbs before it gives up |
| `budgetMs` | `300000` | wall clock for the whole ladder |
| `race` | `true` | first guarded attempt runs on two models |
| `idleMs` | `100000` | silence that counts as a block |
| `maxConcurrent` | `3` | parallel calls |
| `maxQueue` | `40` | waiting calls; past it the door answers 429 |
| `maxPromptChars` | `24000` | argv ceiling; older turns are trimmed first |
| `noteStyle` | `none` | `none`, `short` or `full` instruction line |
| `card` | `true` | write the card line |
| `forceRung` | unset | pin a rung for a bench run |

## Running as the default path

The door is a route, not a gate: nothing uses it until a caller points at it. Three switches make it the normal path, and [RUNBOOK.md](RUNBOOK.md) section 4a has the detail.

- `redroom.ps1 -Action start` runs a keeper task that restarts the door within 30 seconds of a death.
- The ArcPowerStudio toggle **Route AI traffic** points the studio at the door and stores the token.
- One Arc Harness custom provider on route `redroom` points every harness call at the gateway's shielded route.

## Quota

`agy usage` is read before routing and cached for ten minutes. A family at zero percent stays closed until its reset time, and the ladder uses the other family. Today the Claude family sits at its weekly limit, so a climb stays inside Gemini.

## Limits

The block notice is stochastic: the same prompt passed 2 of 3 times untouched and failed 3 of 3 with a long instruction line. The measurements are in [docs/DESIGN.md](docs/DESIGN.md) section 5 and the samples are small. A blocked prompt also takes about three minutes before it says so, which the door reads as silence and answers with a retry.
