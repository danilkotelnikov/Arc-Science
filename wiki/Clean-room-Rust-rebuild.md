# Clean-room Rust rebuild

Arc Harness `0.8.0` ships an eight-crate clean-room Rust workspace licensed under MIT. The native workspace removes every dependency on DeepSeek Harness (DSH), `pristine/app.asar`, Electron, bundled Node.js, `pnpm`, Cordis, the retired Go `arc-gateway`, and the retired external AGPL `arc-donut` submodule.

## Precompiled native binaries

Release builds compile nine pure-Rust executables (`arc`, `arc-validators`, `arc-runtime`, `arc-ui`, `arc-gateway-rs`, `arc-kit-mcp`, `archer`, `donut-browser-daemon`, and `donutbrowser`) across five target triples:

- `x86_64-pc-windows-msvc` (Windows x64)
- `aarch64-pc-windows-msvc` (Windows ARM64)
- `x86_64-unknown-linux-musl` (Linux x64)
- `aarch64-unknown-linux-musl` (Linux ARM64)
- `aarch64-apple-darwin` (macOS Apple Silicon ARM64 on `macos-15`)

Every binary uses pure-Rust TLS (`rustls`), reproducible `--locked` builds, `SHA256SUMS.txt` and `RELEASE-MANIFEST.json` verification digests, and a downgrade-safe two-generation journaled rollback updater.

## Crate map

| Crate | Responsibility |
|---|---|
| `arc-validators` | Zero-dependency SHA-256, two-band prose gate, ASD-STE100, fail-closed `R007` and `6+4` PAN redaction, privacy/hue/brand scan, hook guard, SVG bounds, seal guard, and network grants paired with `lean/ArcValidators.lean`. |
| `arc-hoh-core` | Hash-chained SHA-256 ledger, duplicate-safe `decide_gate`, 524,288-state Change Tree `P1` to `P10`, 10-family model routing, `UntrustedSubagent` taint lattice, leakage-aware conformal quantiles (`arXiv:2612.27189`), and PACE equal-compute parity checks (`arXiv:2611.17610`). |
| `arc-kit-mcp` | Shared Arc Kit JSON-RPC 2.0 MCP server (Depths 0 to 3), five-label memory policy, write-once 1M Library index, Shelf search, R009 30-day consent tokens, OS credential stores, and TOFU SSH deploy state. |
| `arc-gateway-rs` | Loopback HTTP and live SSE proxy (`serve` on `127.0.0.1:7424`, `run` keeper on `127.0.0.1:7423`) with DNS-rebinding guards, `GET`/`POST /api/config`, 240 s reasoning timeout, Anthropic four-mark cache injection, incremental `thought_signature` capture, jittered 429/503 retries, and Cammut failover. |
| `arc-runtime` / `arc-cli` | Standalone `arc` binary (including `arc doctor`), streaming model adapters (`Muse Code`, `GPT-6.3 Astra`, `A2API`, `Google AI Ultra`, `Cammut`), 19 SVG-icon slash commands, TTL-expiring writable-role `FileLeaseTable` with orphan recovery (`arXiv:2611.31205`), loopback chunked/SSE MCP dispatch, and ACP stdio server. |
| `arc-ui` / `archer` | Native Rust loopback/desktop shell with five Console views (`Research`, `Memory`, `Figures`, `Prose`, `Status`), standalone `Releases`, Cammut connection settings, `#faf9f6` Paper and `#171614` Dark palettes, 7.4 s AS cube intro, deterministic Mermaid SVG, Molecullage five-gate studio, default-deny computer-use grounding, and pure-Rust MIT `donut-browser-daemon` and `donutbrowser`. |

Full specifications and verification commands live in `docs/rust-rebuild/PLAN.md`, `docs/hoh/index.md`, and `docs/ROADMAP.md`.

## Limits

- Slices `R0` through `R6` and Phase 8 agentic verification checks are built and tested across all eight crates (`dsh_dependency: false`).
- Heavy external tools (Python, Chromium, Blender, ChimeraX) stay out-of-process as MCP toolpacks under R009 consent.
- Windows Authenticode and macOS notarization signing require operator-supplied certificates in CI secrets.
