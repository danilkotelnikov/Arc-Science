# Clean-room Rust rebuild

This specification defines the full Rust implementation of Arc Harness `1.0.0` (`28.XII.2026`) under the MIT license. The design eliminates every dependency on DeepSeek Harness (DSH) across the native workspace, retiring `pristine/app.asar`, binary patching, Electron, bundled Node.js, `pnpm`, Cordis, the retired Go `arc-gateway`, and the retired external `arc-donut` submodule. Release builds ship pure Rust source code alongside precompiled native binaries for five official release targets across Windows, Linux, and macOS (x64 and ARM64).

## Scope and provenance

Arc Harness compiles as a standalone workspace with zero reliance on `pristine/app.asar` or Go toolchains in the native runtime.

Every Rust crate follows strict clean-room rules:

- Specifications derive from first-party MIT contracts in this repository: `wiki/Roadmap.md`, `docs/ROADMAP.md`, `lean/ArcValidators.lean`, `lean/ArcCheckers.lean`, `plugins/arc-*` behavioral suites, and Change Tree `P1` to `P10` properties.
- Builders work from these written contracts and black-box behavioral tests.
- No Rust crate reads, decompiles, or translates `pristine/app.asar` or any upstream DSH bundle.
- All eight crates carry the MIT license and pass `scripts/privacy-scan.mjs`, `tools/prose-gate.mjs`, `npm run doctor`, and `cargo test --locked`.

## Target platforms

Release artifacts ship as precompiled native binaries across five official release target triples (`tier: 'release'`, exported as `RELEASE_TARGETS` in `wizard/server.mjs`), while `riscv64gc-unknown-linux-gnu` and `x86_64-apple-darwin` remain labeled `tier: 'source-only'`:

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
- The native updater (`arc-runtime::updater` and `arc-core/lib/updater.js`) enforces semantic version ordering, downgrade protection, and two-generation journaled rollback across `11` built-in plugins and `10` updater binary entries (`9` workspace binaries plus `arc-gateway` keeper alias).

## Crate architecture

The Cargo workspace under `native/` organizes Arc Harness into eight pure-Rust MIT crates producing nine workspace binaries.

### `arc-validators`

Zero-dependency Rust crate paired with `lean/ArcValidators.lean`. It implements SHA-256 hashing, the two-band EN/RU prose gate (`check_bilingual_narrative`, `check_narrative_contradictions`, `check_overclaims_ru`), ASD-STE100 checks, fail-closed `R007` secret and `6+4` Luhn PAN redaction, privacy/hue/brand scans, hook guards, SVG bounds checks, seal guards, and network grant validation.

### `arc-hoh-core`

Deterministic Harness-of-Harness and Change Tree engine paired with `lean/ArcCheckers.lean`. It implements:

- Hash-chained SHA-256 ledger and duplicate-safe `decide_gate` acceptance verification.
- Change Tree `summarize` and `decide` functions verified across all 524,288 finite states for `P1` to `P10` (`P7` Progress).
- Canonical `ModelFamily` inference including `Amazon` (`Ergo`), `Meta` (`Muse`), `OpenAi` (`Astra`), `Moonshot` (`Kimi`), `Fortytwo` (`Laser Blue`), `Hinoki` (`Hinoki`), `Nvidia`, `MiniMax`, `Orca`, `Google`, `Anthropic`, `DeepSeek`, `Zhipu`, `Mistral`, `Qwen`, and `Xai`, with repeated-prefix rejection and `Other` self-pairing blocks.
- Calibrated 3-family ML decision/memory inference (`ResMLP-Gate`, `ConvAttention-Intent`, `SplineGBDT-MemoryEvo`) and typed `COS`/`MASH` to `cammut.sim/1` distillation (`distill_cos_mash_sim_card`).
- Five-level monotone taint lattice (`Clean`, `ToolOutput`, `UntrustedSubagent`, `UntrustedWeb`, `SecretRisk`), leakage-aware finite-sample conformal quantiles (`arXiv:2612.27189`), and PACE equal-compute parity checks (`arXiv:2611.17610`).

### `arc-kit-mcp`

Shared Arc Kit JSON-RPC 2.0 MCP server for Depths 0 to 3 over stdio and loopback HTTP. It implements the five-label memory policy, secret rejection, Jaccard supersession, write-once SHA-256 1M Library index, Shelf search, `claim.record`, `gate.check`, `prose.check`, 30-day R009 consent tokens, OS credential stores, and TOFU SSH deployment state tools.

### `arc-gateway-rs`

Cross-platform Rust loopback HTTP and live SSE proxy (`serve` on `127.0.0.1:7424` and `run` keeper on `127.0.0.1:7423`). It implements Host and Origin DNS-rebinding guards, `.gateway-token` authentication on `GET`/`POST /api/config`, `/cammut/*`, live `/roam/relay/*` routes, and proxy routes, chunk-by-chunk live `text/event-stream` pass-through with incremental `thought_signature` line capture, 240 s reasoning timeouts, 64 MiB response caps, Anthropic four-mark prompt caching, jittered 429/503 retries, Vertex OAuth token refresh, and Cammut failover.

### `arc-runtime` and `arc-cli`

Standalone `arc` CLI (`version`, `targets`, `check-sha256`, `check-candidate`, `check-prose`, `selftest`, `doctor`, `pace-bench --json`, `relay-selftest`, `offsec-preflight`) and execution runtime. `arc-runtime` provides live streaming model adapters (`Muse Code`, `GPT-6.3 Astra`, `Fortytwo` Laser Blue, `Hinoki`, `Boundless`, `Obscurify`, `A2API`, `Google AI Ultra`, `Cammut`), Browser-OAuth state, loopback-guarded chunked/SSE MCP dispatch with `CodeModeBroker` budgets, deterministic `run_pace_benchmark` (`bench.rs`), 19 SVG-icon slash commands, TTL-expiring writable-role `FileLeaseTable` with orphan crash recovery (`arXiv:2611.31205`), ACP stdio server, and Windows `CREATE_NO_WINDOW` sandboxing.

### `arc-ui` and `archer`

`arc-ui` provides the clean-room Rust desktop shell, `#faf9f6` Paper and `#171614` Dark palettes, Geist typography, 7.4 s skippable AS cube intro, deterministic Mermaid SVG layout, Molecullage five-gate studio, five Console views (`Research`, `Memory`, `Figures`, `Prose`, `Status`), standalone `Releases`, `StartupCover`, `ReviewBatcher`, pure-Rust `render_roam_pairing_card` SVG/URI pairing cards, and Cammut connection settings under `Settings -> Connections` and `Settings -> Memory`. `archer` provides default-deny Windows computer-use grounding plus the pure-Rust MIT `donut-browser-daemon` and `donutbrowser` binaries.

## Roadmap alignment

| Roadmap phase | Scope | Rust crate | Verification check |
|---|---|---|---|
| Phase 0 | Loopback gateway, `run` keeper, live SSE streaming, `thought_signature` replay, 7.4 s AS cube intro | `arc-gateway-rs`, `arc-ui` | `cargo test -p arc-gateway-rs` |
| Phase 1 | Single-directory layout, Trace view, downgrade-safe two-generation rollback updater | `arc-runtime`, `arc-cli` | `cargo test -p arc-cli` |
| Phase 1b | Five-view C2 Console (`Research`, `Memory`, `Figures`, `Prose`, `Status`), `Releases`, and Cammut `Settings` | `arc-ui`, `arc-kit-mcp` | `cargo test -p arc-ui` |
| Phase 2 | Five-label memory policy, Jaccard supersede, Cammut failover, TOFU SSH deploy state | `arc-kit-mcp`, `arc-gateway-rs` | `cargo test -p arc-kit-mcp` |
| Phase 3 | HoH ledger, Change Tree `P1` to `P10`, claim graph, multi-family VOI router | `arc-hoh-core` | `cargo test -p arc-hoh-core` |
| Phase 4 | Arc Kit Depths 0 to 3, Shelf, R009 consent, Molecullage, Mermaid, bilingual EN/RU Prose Gate | `arc-kit-mcp`, `arc-validators`, `arc-ui` | `cargo test -p arc-validators` |
| Phase 5 | Startup timing, headless calibrated science benchmark, and `PACE` equal-compute benchmark | `arc-runtime`, `arc-cli` | `cargo test -p arc-runtime`, `arc pace-bench --json` |
| Phase 6 | Nine precompiled binaries across 5 official release targets, MIT `archer` Donut daemon, zero-DSH manifest | Workspace CI, `archer` | `node tools/rust-dist.mjs --manifest-check` |
| Phase 7 | Lean 4 `v4.34.1` kernel proofs (`ArcValidators.lean`, `ArcCheckers.lean`) and Crew lease safety | `arc-validators`, `arc-hoh-core`, `arc-runtime` | `node tools/lean-gate.mjs` |
| Phase 8 | PACE compute parity, leakage-free conformal bands, `UntrustedSubagent` taint, TTL lease recovery, `arc doctor` | `arc-hoh-core`, `arc-runtime`, `arc-cli` | `arc doctor` and `npm run doctor` |
| Phase 9 | Pi Roam acquisitions (`roam.rs`, `roam_search.rs`, `roam_relay.rs`, `roam_surface.rs`) wired live | `arc-runtime`, `arc-kit-mcp`, `arc-gateway-rs`, `arc-ui` | `cargo test --workspace --locked` and `D-ROADMAP-06` |
| Phase 10 | `1.0.0` six-model standalone release (`Astra`, `Muse`, `Laser Blue`, `Hinoki`, `Kimi`, `Ergo`), `COS`/`MASH` -> `cammut.sim/1`, zero-Node smoke suite | All 8 crates, `tools/council-six.mjs` | `D-CAMPAIGN-07`, `D-RELEASE-08`, `test/zero-node-standalone.test.mjs` |

## Phase 9 module additions

- `native/arc-runtime/src/roam.rs`: `NamespaceCatalog`, `CodeModeBroker` (enforced across `mcp_dispatch.rs`), `PlacesAuthority` (`Global -> Workspace -> Project -> Session`, no-existence-oracle `Err("denied")`, timed elevation, `DevicePolicy` `kept_stays` lock), `SessionWorkerSupervisor`, `TerminalKeeper`, and `PluginApplyEngine` bound to live child streams (`CREATE_NO_WINDOW`) with Node duals in `plugins/arc-core/lib/roam-stack.js`.
- `native/arc-kit-mcp/src/roam_search.rs`: `DerivedSessionIndex` (pure-Rust BM25 with pre-index redaction excluding credentials and `thought_signature`), `build_sanitized_handoff`, and `HarnessDocsCatalog` exposed through `roam.search`, `roam.handoff`, `roam.docs_list`, and `roam.docs_read`.
- `native/arc-gateway-rs/src/roam_relay.rs`: RFC 2104 HMAC-SHA256 `PipeKeyProof` with replay rejection, live HTTP route handlers in `arc-gateway-rs`, versioned `RoamRelayState` snapshots, cookie-free channel-bound bearer tokens with offline revocation, `GET`-safe invite previews, and default-private `ScopedPortForward` blocking `7423`, `7424`, and `7430`.
- `native/arc-ui/src/roam_surface.rs`: `StartupCover` with generation gating and 8000 ms fallback, `ReviewBatcher` with `base_revision` conflict rejection and SHA-256 digest, `render_roam_pairing_card` SVG/URI pairing card, and `WidgetHost` enforcing strict CSP and redacted error telemetry.

## Transition to 1.0.0

- `0.8.1`: Reconciled workspace binary counts (`9` workspace binaries, `10` updater entries including `arc-gateway`), built-in plugin counts (`11` directories including `arc-offsec`), and official release target matrix (`5` CI triples tagged `tier: 'release'`, with RISC-V and Intel macOS labeled `tier: 'source-only'` in Companion Wizard `RELEASE_TARGETS`).
- `0.8.2` to `0.8.5`: Wired `roam_relay` handlers into live HTTP dispatch, connected worker supervision and terminal reconnection to live child process streams, surfaced `StartupCover` and `ReviewBatcher` inside `arc-ui` view state, and enforced `CodeModeBroker` budgets in `mcp_dispatch.rs`.
- `0.9.0`: Shipped `run_pace_benchmark` (`arc pace-bench --json`), typed `COS`/`MASH` to `cammut.sim/1` distillation (`distillCosMashSimCard` and `distill_cos_mash_sim_card`), and pure-Rust QR/token relay pairing cards (`render_roam_pairing_card`).
- `1.0.0`: Delivered the standalone zero-DSH, zero-Node pure-Rust runtime across all five official release targets with six first-class models (`Astra`, `Muse`, `Laser Blue`, `Hinoki`, `Kimi`, `Ergo`), `test/zero-node-standalone.test.mjs`, `arc doctor` (`D-CAMPAIGN-07`, `D-RELEASE-1_0`), and `tools/doctor.mjs` (`D-RELEASE-08`, `24/24`).

## Limits

- External Windows Authenticode and Apple notarization signing certificates await operator CI secrets (`unsigned_awaiting_ci_certs`).
- External scientific engines (Python, Chromium, Blender, ChimeraX) remain out-of-process MCP toolpacks gated by R009 consent.
- Slices `R0` through `R7`, Phase 8 agentic mechanisms, Phase 9 Pi Roam acquisitions, and Phase 10 `1.0.0` standalone deliverables compile and pass locked workspace tests across all eight pure-Rust crates.
