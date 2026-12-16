# Archer

Native Arc Harness computer-use utility, inspired by the behavior of OpenAI Skydive and designed to stay useful with the vision model disabled.

## What is implemented

- `policy`: default-deny permissions, explicit capture approval, sensitive-window exclusion, secret redaction, action bounds and stale-frame rejection.
- `vision`: Deixis-0.8B-Q6_K as the fast primary grounding model (about 630 MB), GUI-Actor-2B as optional fallback; confidence/absence/staleness validation.
- `vision_client`: local OpenAI-compatible vision endpoint client (defaults to `http://127.0.0.1:8081/v1/chat/completions`, override with `ARCHER_VISION_URL` and `ARCHER_VISION_MODEL`); builds BMP/PNG/JPEG data-URL requests and validates strict JSON grounding answers.
- `browser`: loopback client for the embedded Arc Donut fork REST API (`127.0.0.1:10108`) with profile listing and profile run.
- `research`: Arc Crawler hook helpers with URL normalization, private-host rejection, deduplication, query expansion, and crawl payload shaping.
- `toolpacks`: reads the ArXloit-owned RedRoom-scoped security tool manifest with archive presence checks.
- `server`: JSON-RPC-like local command dispatcher used by UI and IPC adapters.
- `desktop`: Windows screen geometry, foreground-window query, capture exclusion (`SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`), pointer move/click, Unicode text input, Unicode clipboard read/write, and GDI screen capture to BMP; available as `desktop.*` server commands, with capture denied on sensitive foreground windows.
- `vision.locate`: guarded screen capture followed by grounded target selection through the configured local vision endpoint; returns strict coordinates, confidence, and bounds.

## Run

```powershell
cargo run --manifest-path native/Cargo.toml -p archer -- status
cargo run --manifest-path native/Cargo.toml -p archer -- server
```

## Automated Arc Crawler research hook

Run concurrent research batches through the existing Arc Crawler engine:

```powershell
'{"schema":"arc.research.v1","queries":["rust async"],"urls":["https://example.com"],"max_results":8,"concurrency":4}' |
  node plugins/arc-web-crawler/lib/archer-research-hook.mjs
```

The hook returns structured `arc.research.v1` results with search sources, fetched Markdown, deduplicated URLs, error records, and runtime metadata. Private and local URLs are rejected. The Rust `research` module exposes the same planning and crawler payload contract for Archer's server.

Drain the persistent scheduler queue into the crawler automatically:

```powershell
node plugins/arc-web-crawler/lib/archer-research-runner.mjs --watch
```

`--queue <file>` selects another queue file; `--once` (default) processes ready jobs and exits. Failed jobs retry with exponential backoff up to their `maxAttempts`.

## Limits

- Shared-memory capture and the full Archer panel live in a later Archer slice.
- The thirteen security tool archives live in `plugins/arc-arxloit/data/security-tools/archives` under RedRoom scope; Exploitarium was replaced with a verified archive.
- The Arc Donut fork is a submodule at `native/arc-donut`. Its AGPL-3.0 boundary and Wayfern/distribution terms must be preserved.
- Vision inference is represented by the registry and validation layer here; model weights and llama.cpp runtime wiring follow in the next slice.
