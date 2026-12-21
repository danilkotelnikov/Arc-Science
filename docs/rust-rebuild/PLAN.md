# Clean-room Rust rebuild

This specification defines the full Rust implementation of Arc Harness `0.8.0` under the MIT license. The design eliminates every dependency on DeepSeek Harness (DSH) across the native workspace, retiring `pristine/app.asar`, binary patching, Electron, bundled Node.js, `pnpm`, Cordis, the retired Go `arc-gateway`, and the retired external `arc-donut` submodule. Release builds ship pure Rust source code alongside precompiled native binaries for Windows, Linux, and macOS (x64 and ARM64).

## Scope and provenance

Arc Harness compiles as a standalone workspace with zero reliance on `pristine/app.asar` or Go toolchains in the native runtime.

Every Rust crate follows strict clean-room rules:

- Specifications derive from first-party MIT contracts in this repository: `wiki/Roadmap.md`, `docs/ROADMAP.md`, `lean/ArcValidators.lean`, `lean/ArcCheckers.lean`, `plugins/arc-*` behavioral suites, and Change Tree `P1` to `P10` properties.
- Builders work from these written contracts and black-box behavioral tests.
- No Rust crate reads, decompiles, or translates `pristine/app.asar` or any upstream DSH bundle.
- All eight crates carry the MIT license and pass `scripts/privacy-scan.mjs`, `tools/prose-gate.mjs`, `npm run doctor`, and `cargo test --locked`.

## Target platforms

Release artifacts ship as precompiled native binaries across five target triples covering Windows, Linux, and macOS (x64 and ARM64):

| Target triple | Platform | Binary profile |
|---|---|---|
| `x86_64-pc-windows-msvc` | Windows x64 | Native MSVC executables, `Arc-Harness-Kit` bundle, and installer |
| `aarch64-pc-windows-msvc` | Windows ARM64 | Native MSVC ARM64 executables |
| `x86_64-unknown-linux-musl` | Linux x64 | Static MUSL CLI, gateway, and daemon binaries |
| `aarch64-unknown-linux-musl` | Linux ARM64 | Static MUSL ARM64 server and workstation binaries |
| `aarch64-apple-darwin` | macOS Apple Silicon ARM64 | Native ARM64 desktop and CLI bundle (`macos-15` runner) |

Build and release invariants:

- Network transport uses pure-Rust TLS (`rustls`) with zero OpenSSL C dependency.
- Every release build runs with `cargo build --release --locked` for reproducible dependency resolution.
- Each release publishes `SHA256SUMS.txt` and `RELEASE-MANIFEST.json` carrying SHA-256 digests for all staged binaries and plugins.
- The native updater (`arc-runtime::updater` and `arc-core/lib/updater.js`) enforces semantic version ordering, downgrade protection, and two-generation journaled rollback.

## Crate architecture

The Cargo workspace under `native/` organizes Arc Harness into eight pure-Rust MIT crates producing nine workspace binaries.

### `arc-validators`

Zero-dependency Rust crate paired with `lean/ArcValidators.lean`. It implements SHA-256 hashing, the two-band prose gate, ASD-STE100 checks, fail-closed `R007` secret and `6+4` Luhn PAN redaction, privacy/hue/brand scans, hook guards, SVG bounds checks, seal guards, and network grant validation.

### `arc-hoh-core`

Deterministic Harness-of-Harness and Change Tree engine paired with `lean/ArcCheckers.lean`. It implements:

- Hash-chained SHA-256 ledger and duplicate-safe `decide_gate` acceptance verification.
- Change Tree `summarize` and `decide` functions verified across all 524,288 finite states for `P1` to `P10` (`P7` Progress).
- Ten-family `ModelFamily` canonical inference (`Google`, `Anthropic`, `OpenAi`, `Meta`, `DeepSeek`, `Zhipu`, `Mistral`, `Qwen`, `Xai`, `Moonshot`) blocking `Other` self-pairing.
- Five-level monotone taint lattice (`Clean`, `ToolOutput`, `UntrustedSubagent`, `UntrustedWeb`, `SecretRisk`), leakage-aware finite-sample conformal quantiles (`arXiv:2612.27189`), and PACE equal-compute parity checks (`arXiv:2611.17610`).

### `arc-kit-mcp`

Shared Arc Kit JSON-RPC 2.0 MCP server for Depths 0 to 3 over stdio and loopback HTTP. It implements the five-label memory policy, secret rejection, Jaccard supersession, write-once SHA-256 1M Library index, Shelf search, `claim.record`, `gate.check`, `prose.check`, 30-day R009 consent tokens, OS credential stores, and TOFU SSH deployment state tools.

### `arc-gateway-rs`

Cross-platform Rust loopback HTTP and live SSE proxy (`serve` on `127.0.0.1:7424` and `run` keeper on `127.0.0.1:7423`). It implements Host and Origin DNS-rebinding guards, `.gateway-token` authentication on `GET`/`POST /api/config`, `/cammut/*`, and proxy routes, chunk-by-chunk live `text/event-stream` pass-through with incremental `thought_signature` line capture, 240 s reasoning timeouts, 64 MiB response caps, Anthropic four-mark prompt caching, jittered 429/503 retries, Vertex OAuth token refresh, and Cammut failover.

### `arc-runtime` and `arc-cli`

Standalone `arc` CLI (`version`, `targets`, `check-sha256`, `check-candidate`, `check-prose`, `selftest`, `doctor`) and execution runtime. `arc-runtime` provides live streaming model adapters (`Muse Code`, `GPT-6.3 Astra`, `A2API`, `Google AI Ultra`, `Cammut`), Browser-OAuth state, loopback-guarded chunked/SSE MCP dispatch, 19 SVG-icon slash commands, TTL-expiring writable-role `FileLeaseTable` with orphan crash recovery (`arXiv:2611.31205`), ACP stdio server, and Windows `CREATE_NO_WINDOW` sandboxing.

### `arc-ui` and `archer`

`arc-ui` provides the clean-room Rust desktop shell, `#faf9f6` Paper and `#171614` Dark palettes, Geist typography, 7.4 s skippable AS cube intro, deterministic Mermaid SVG layout, Molecullage five-gate studio, five Console views (`Research`, `Memory`, `Figures`, `Prose`, `Status`), standalone `Releases`, and Cammut connection settings under `Settings -> Connections` and `Settings -> Memory`. `archer` provides default-deny Windows computer-use grounding plus the pure-Rust MIT `donut-browser-daemon` and `donutbrowser` binaries.

## Roadmap alignment

| Roadmap phase | Scope | Rust crate | Verification check |
|---|---|---|---|
| Phase 0 | Loopback gateway, `run` keeper, live SSE streaming, `thought_signature` replay, 7.4 s AS cube intro | `arc-gateway-rs`, `arc-ui` | `cargo test -p arc-gateway-rs` |
| Phase 1 | Single-directory layout, Trace view, downgrade-safe two-generation rollback updater | `arc-runtime`, `arc-cli` | `cargo test -p arc-cli` |
| Phase 1b | Five-view C2 Console (`Research`, `Memory`, `Figures`, `Prose`, `Status`), `Releases`, and Cammut `Settings` | `arc-ui`, `arc-kit-mcp` | `cargo test -p arc-ui` |
| Phase 2 | Five-label memory policy, Jaccard supersede, Cammut failover, TOFU SSH deploy state | `arc-kit-mcp`, `arc-gateway-rs` | `cargo test -p arc-kit-mcp` |
| Phase 3 | HoH ledger, Change Tree `P1` to `P10`, claim graph, 10-family VOI router | `arc-hoh-core` | `cargo test -p arc-hoh-core` |
| Phase 4 | Arc Kit Depths 0 to 3, Shelf, R009 consent, Molecullage, Mermaid, two-band Prose Gate | `arc-kit-mcp`, `arc-validators`, `arc-ui` | `cargo test -p arc-validators` |
| Phase 5 | Startup timing and headless calibrated science benchmark runners | `arc-runtime`, `arc-cli` | `cargo test -p arc-runtime` |
| Phase 6 | Nine precompiled binaries across Win/ARM/Linux/macOS, MIT `archer` Donut daemon, zero-DSH manifest | Workspace CI, `archer` | `node tools/rust-dist.mjs --manifest-check` |
| Phase 7 | Lean 4 `v4.34.1` kernel proofs (`ArcValidators.lean`, `ArcCheckers.lean`) and Crew lease safety | `arc-validators`, `arc-hoh-core`, `arc-runtime` | `node tools/lean-gate.mjs` |
| Phase 8 | PACE compute parity, leakage-free conformal bands, `UntrustedSubagent` taint, TTL lease recovery, `arc doctor` | `arc-hoh-core`, `arc-runtime`, `arc-cli` | `arc doctor` and `npm run doctor` |

## Limits

- Slices `R0` through `R6` and Phase 8 agentic mechanisms compile and pass locked workspace tests across all eight pure-Rust crates.
- External scientific engines (Python, Chromium, Blender, ChimeraX) remain out-of-process MCP toolpacks gated by R009 consent.
- Multi-OS binary code signing (Windows Authenticode and macOS notarization) awaits operator signing certificates in GitHub Actions secrets.
