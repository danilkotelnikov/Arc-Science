# Red Room+

A local loopback door sits in front of provider calls from Arc Harness while registering the unified thirty-five-tool redteam and defensive cybersecurity workflow stack on the Cordis host. The door reads the prompt domain, attaches a signed classification card, strips high-entropy tokens that trip upstream filters, and retries across fallback rungs when a model refuses. Answers arrive through the Antigravity Ultra OAuth subscription without per-token API billing.

The ARTEX V0.6.5 OffSec platform integration lives in `plugins/arc-offsec/lib/artex-stack.js`; RedRoom keeps only neutral archive quarantine and OffSec scope guards. Design notes live in [docs/DESIGN.md](docs/DESIGN.md). Operational steps live in [RUNBOOK.md](RUNBOOK.md).

## Request Flow

1. The classifier reads the latest user turn, assigns the cyber, bio, or other domain, and scores risk from 0 to 3.
2. Risk 0 requests pass forward untouched.
3. Guarded requests above risk 0 receive an HMAC-signed RR1 header card while hashes, keys, PEM blocks, base64 payloads, payment cards, and long local paths are scrubbed.
4. The response detector treats block notices, knowledge-cutoff apologies, and empty replies as refusals while accepting concise direct answers to short prompts.
5. Guarded calls race two models in parallel and keep the first valid technical answer; in measured runs, a YARA rule prompt that blocked on the smallest tier succeeded on the higher tier within 100 seconds.
6. Subsequent refusals retry once and then climb one rung inside the active quota family.
7. Length-truncated streams resume automatically up to two times.
8. The escalation ladder halts at a 300-second wall-clock budget and returns the longest valid partial answer collected so far.
9. Every attempt appends domain, risk, rung, model, elapsed milliseconds, character count, refusal score, and redaction count to the JSONL ledger with automatic 4 MB rotation.

## Endpoints and Cordis Tools

```text
Loopback HTTP door (127.0.0.1:7425, header x-arc-gateway-token):
  GET  /health               door health, quota state, and agy binary presence
  GET  /v1/models            Antigravity model catalog with agy: prefix
  POST /v1/chat/completions  OpenAI-compatible streaming and non-streaming wire
  POST /v1/messages          Anthropic-compatible messages wire
  GET  /ledger?n=50          recent JSONL ledger rows

Model prefixes:
  agy:<model>    official Antigravity client driver
  oauth:<id>     local OAuth token driver
  pass:<model>   passthrough to Arc gateway upstream (/radium/v1 default)

Cordis cybersecurity tools (lib/redteam-stack.mjs):
  redroom_status               door health, arc-mode state, and ledger cleanliness
  redroom_classify_shield      domain/risk classification, R007/PAN scrub, RR1 envelope
  redteam_catalog              22 OFFSITE.DARK host probes + 13 ArXloit RedRoom archives
  redteam_ioc_feed             Dark Web Informer RSS/API, CVE.now, CISA KEV, and IOC correlation
  redteam_trust_boundary_gate  6-field cybersec.report/1 contract and zero-severity gate
  redteam_blue_triage          streaming archive quarantine, OffSec scope guard, PE32+/ELF64 headers, IOCs, manifests, and HTTP headers
  redteam_evidence_verify      JSONL structure and R007/PAN leak verification
```

## Source Layout

```text
server.mjs               loopback HTTP door, escalation ladder, OpenAI and Anthropic wires
lib/classify.mjs         domain and risk classification
lib/shield.mjs           RR1 HMAC card, secret redaction, and prompt splitting
lib/refusal.mjs          refusal scoring and rung escalation policy
lib/quota.mjs            quota inspection and family cooldown tracking
lib/antigravity.mjs      OAuth refresh and Antigravity CLI driver
lib/redteam-stack.mjs    35-tool catalog, DWI IOC feed, trust-boundary gate, and blue-team triage
lib/offsec-guard.mjs     neutral streaming archive quarantine, scope admission, stuck-loop pivot, and finding binding
test/                    offline unit suites covering shield, ladder, and triage gates
```

## Configuration

```text
state/config.json (reloaded per request):
  driver          "agy"                              default driver for bare model IDs
  upstream        "http://127.0.0.1:7424/radium/v1"  gateway route for pass: models
  maxRung         2                                  highest escalation rung allowed
  maxRetries      1                                  same-rung retries before climbing
  maxAttempts     2                                  total rung climbs before halting
  budgetMs        300000                             wall-clock budget in milliseconds
  race            true                               parallel two-model first guarded try
  idleMs          100000                             stream silence threshold in ms
  maxConcurrent   3                                  parallel active upstream requests
  maxQueue        40                                 queued requests before HTTP 429
  maxPromptChars  24000                              character ceiling with old-turn trim
  noteStyle       "none"                             none, short, or full framing line
  card            true                               prepend signed RR1 classification card
  forceRung       unset                              optional fixed rung for benchmarks
```

## Default Routing

The door operates as an opt-in route: traffic reaches it once a caller selects its endpoint. Three independent switches wire it into daily sessions, as detailed in [RUNBOOK.md](RUNBOOK.md) section 4a.

- The PowerShell service wrapper starts a background keeper that restarts the door within 30 seconds after an unexpected exit.
- The studio routing toggle points interactive chats at port 7425 and provisions the local bearer token.
- Adding a custom provider on the shielded gateway route directs harness calls through the door automatically.

## Quota and Operational Limits

Quota readings run prior to model selection and stay cached for ten minutes. Exhausted model families remain paused until their scheduled reset timestamp while the ladder routes across the open family.

Upstream refusal triggers remain stochastic across repeated runs: identical prompts passed two out of three unframed trials and tripped three out of three trials under verbose instruction preambles, as measured in [docs/DESIGN.md](docs/DESIGN.md) section 5. Silent upstream stalls typically surface near the three-minute mark, so the idle timer cuts silent streams at 100 seconds and dispatches a fresh retry.
