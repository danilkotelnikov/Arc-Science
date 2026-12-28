# Clean-room Rust rebuild

Arc Harness `1.0.0` (`28.XII.2026`) ships an eight-crate clean-room Rust workspace licensed under MIT. The native workspace removes every dependency on DeepSeek Harness (DSH), `pristine/app.asar`, Electron, bundled Node.js, `pnpm`, Cordis, the retired Go `arc-gateway`, and the retired external AGPL `arc-donut` submodule, and supports six first-class model families (`Astra`, `Muse`, `Laser Blue`, `Hinoki`, `Kimi`, `Ergo`).

## Precompiled native binaries

Release builds compile nine pure-Rust executables (`arc`, `arc-validators`, `arc-runtime`, `arc-ui`, `arc-gateway-rs`, `arc-kit-mcp`, `archer`, `donut-browser-daemon`, and `donutbrowser`) across five official release target triples (`RELEASE_TARGETS`; RISC-V and Intel macOS stay tagged `tier: 'source-only'` in Companion Wizard):

- `x86_64-pc-windows-msvc` (Windows x64)
- `aarch64-pc-windows-msvc` (Windows ARM64)
- `x86_64-unknown-linux-musl` (Linux x64)
- `aarch64-unknown-linux-musl` (Linux ARM64)
- `aarch64-apple-darwin` (macOS Apple Silicon ARM64 on `macos-15`)

Every binary uses pure-Rust TLS (`rustls`), reproducible `--locked` builds, `SHA256SUMS.txt` and `RELEASE-MANIFEST.json` verification digests, and a downgrade-safe two-generation journaled rollback updater across `11` built-in plugins and `10` updater binary entries (`9` workspace binaries plus `arc-gateway` alias).

## Crate map

| Crate | Responsibility |
|---|---|
| `arc-validators` | Zero-dependency SHA-256, bilingual EN/RU prose and contradiction gate (`check_bilingual_narrative`, `check_narrative_contradictions`, `check_overclaims_ru`), ASD-STE100, fail-closed `R007` and `6+4` PAN redaction, privacy/hue/brand scan, hook guard, SVG bounds, seal guard, and network grants paired with `lean/ArcValidators.lean`. |
| `arc-hoh-core` | Hash-chained SHA-256 ledger, duplicate-safe `decide_gate`, 524,288-state Change Tree `P1` to `P10`, multi-family routing (`Astra`, `Muse`, `Laser Blue`/`Fortytwo`, `Hinoki`, `Kimi`, `Ergo`, `Nvidia`, `MiniMax`, `Orca`), calibrated 3-family ML inference (`ResMLP-Gate`, `ConvAttention-Intent`, `SplineGBDT-MemoryEvo`), `COS`/`MASH` to `cammut.sim/1` distillation, `UntrustedSubagent` taint lattice, leakage-aware conformal quantiles (`arXiv:2612.27189`), and PACE equal-compute parity checks (`arXiv:2611.17610`). |
| `arc-kit-mcp` | Shared Arc Kit JSON-RPC 2.0 MCP server (Depths 0 to 3), five-label memory policy, write-once 1M Library index, Shelf search, R009 30-day consent tokens, OS credential stores, TOFU SSH deploy state, and Phase 9 `roam_search.rs` redacted BM25 search, sanitized handoff, and docs catalog. |
| `arc-gateway-rs` | Loopback HTTP and live SSE proxy (`serve` on `127.0.0.1:7424`, `run` keeper on `127.0.0.1:7423`) with DNS-rebinding guards, `GET`/`POST /api/config`, live `/roam/relay/*` HTTP dispatch, 240 s reasoning timeout, Anthropic four-mark cache injection, incremental `thought_signature` capture, jittered 429/503 retries, and Cammut failover. |
| `arc-runtime` / `arc-cli` | Standalone `arc` binary (`arc doctor` with `D-CAMPAIGN-07` and `D-RELEASE-1_0`, `pace-bench --json`, `relay-selftest`, `offsec-preflight`), streaming model adapters (`Muse Code`, `GPT-6.3 Astra`, `Fortytwo`, `Hinoki`, `Boundless`, `Obscurify`, `A2API`, `Google AI Ultra`, `Cammut`), `run_pace_benchmark`, 19 SVG-icon slash commands, TTL-expiring writable-role `FileLeaseTable` with orphan recovery (`arXiv:2611.31205`), Phase 9 `roam.rs` Code Mode broker (`mcp_dispatch.rs` budgets), `PlacesAuthority`, dual-surface worker supervision, terminal keeper, rollback plugin apply, and ACP stdio server. |
| `arc-ui` / `archer` | Native Rust loopback/desktop shell with five Console views (`Research`, `Memory`, `Figures`, `Prose`, `Status`), standalone `Releases`, Cammut connection settings, `#faf9f6` Paper and `#171614` Dark palettes, 7.4 s AS cube intro, deterministic Mermaid SVG, Molecullage five-gate studio, Phase 9 `roam_surface.rs` startup cover, review batcher, `render_roam_pairing_card` SVG/URI pairing card, sandboxed widget host, default-deny computer-use grounding, and pure-Rust MIT `donut-browser-daemon` and `donutbrowser`. |

Full specifications and verification commands live in `docs/rust-rebuild/PLAN.md`, `docs/hoh/index.md`, and `docs/ROADMAP.md`.

## Limits

- External Windows Authenticode and macOS notarization signing certificates await operator CI secrets (`unsigned_awaiting_ci_certs`).
- Heavy external scientific tools (Python, Chromium, Blender, ChimeraX) remain out-of-process MCP toolpacks under R009 consent.
- Slices `R0` through `R7`, Phase 8 agentic verification checks, Phase 9 Pi Roam acquisitions, and Phase 10 `1.0.0` zero-Node standalone deliverables are built and tested across all eight crates (`dsh_dependency: false`).
