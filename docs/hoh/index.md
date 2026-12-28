# HoH rebuild index

This index tracks the clean-room Rust rebuild specification, completed workspace slices, and verification commands for Arc Harness `1.0.0` (`28.XII.2026`).

## Specification links

- Master architecture plan: `docs/rust-rebuild/PLAN.md`
- Reader overview: `wiki/Clean-room-Rust-rebuild.md`
- Roadmap reference: `wiki/Roadmap.md` and `docs/ROADMAP.md`
- Plan validation suite: `test/rust-rebuild-plan.test.mjs`
- Zero-Node standalone suite: `test/zero-node-standalone.test.mjs`
- Ergo campaign replay suite: `test/ergo-campaign-replay.test.mjs`
- Enterprise doctor suite: `tools/doctor.mjs` (`24/24`) and `native/arc-cli/src/main.rs` (`D-CAMPAIGN-07`, `D-RELEASE-1_0`)

## Loop slices

| Slice | Status | Scope | Primary artifacts |
|---|---|---|---|
| `R0` | Built | Clean-room Rust rebuild specification, roadmap mapping, and plan validation tests | `docs/rust-rebuild/PLAN.md`, `docs/hoh/index.md`, `wiki/Clean-room-Rust-rebuild.md`, `test/rust-rebuild-plan.test.mjs` |
| `R1` | Built | Cargo workspace root, `arc-validators` (including EN/RU prose and contradiction checks), `arc-hoh-core` (Change Tree `P1` to `P10`, duplicate-safe `decide_gate`, multi-family routing including `Fortytwo` and `Hinoki`, 3-family ML inference, `UntrustedSubagent` taint, leakage-free conformal quantiles, PACE compute parity), and `arc-cli` (`arc doctor`, `pace-bench`, `relay-selftest`, `offsec-preflight`) | `native/Cargo.toml`, `native/arc-validators/`, `native/arc-hoh-core/`, `native/arc-cli/`, `tools/rust-dist.mjs` |
| `R2` | Built | `arc-kit-mcp` stdio JSON-RPC server (`version` CLI support), `prose.check`, `claim.record`, bounded 4,096-entry LRU consent tokens, five-label memory policy with fail-closed `R007` and `6+4` PAN redaction, `gate.check`, write-once Library and Shelf search, OS credential store tools, and TOFU deploy state tools | `native/arc-kit-mcp/` |
| `R3` | Built | `arc-gateway-rs` loopback proxy (`serve` on `127.0.0.1:7424` and `run` keeper on `127.0.0.1:7423`), `.gateway-token` authentication on `GET`/`POST /api/config`, `/cammut/*`, live `/roam/relay/*`, and proxy routes, live SSE (`text/event-stream`) chunk streaming without full-body buffering, 240 s upstream reasoning timeout, 64 MiB response cap, Anthropic four-mark cache, `thought_signature` continuity, and Vertex OAuth token wiring | `native/arc-gateway-rs/` |
| `R4` | Built | `arc-runtime` persisted session engine, live HTTP/HTTPS SSE provider adapters (`Muse Code`, `GPT-6.3 Astra`, `Fortytwo`, `Hinoki`, `Boundless`, `Obscurify`, `A2API`, `Google AI Ultra`, `Cammut`), Browser-OAuth registry, `run_pace_benchmark`, loopback-guarded chunked/SSE MCP dispatch with `CodeModeBroker` budgets, 19 SVG-icon slash commands, TTL-expiring writable-role `FileLeaseTable` with orphan recovery, downgrade-safe journaled updater, and ACP stdio server | `native/arc-runtime/`, `native/archer/` |
| `R5` | Built | `arc-ui` zero-DSH loopback and desktop shell: Paper (`#faf9f6`) and Dark (`#171614`) warm palette guard, five Console views (`Research`, `Memory`, `Figures`, `Prose`, `Status`) with Cammut controls moved to `Settings -> Connections` and `Settings -> Memory`, standalone `Releases`, `StartupCover`, `ReviewBatcher`, `render_roam_pairing_card`, 7.4 s skippable intro, deterministic Mermaid SVG layout, Molecullage five-gate panel, and sandboxed terminal runner | `native/arc-ui/` |
| `R6` | Built | Single-directory repository layout (`ArcHarnessApp`), legacy Go gateway and AGPL submodule removed, nine pure-Rust release binaries plus `arc-gateway` keeper alias, `11` built-in plugins, five official release target triples (`RELEASE_TARGETS`), automated GitHub Release workflow, and zero-DSH release manifest (`dsh_dependency: false`) | `tools/rust-dist.mjs`, `tools/release-bundle.mjs`, `wizard/server.mjs`, `.github/workflows/` |
| `R7` | Built | Phase 9 Pi Roam capability acquisitions (`roam.rs`, `roam_search.rs`, `roam_relay.rs`, `roam_surface.rs`, dual-surface `roam-stack.js`, `wizard/roam-relay.mjs`), `D-ROADMAP-06` doctor checks, and `0.8.1` to `1.0.0` runtime hardening | `native/arc-runtime/src/roam.rs`, `native/arc-kit-mcp/src/roam_search.rs`, `native/arc-gateway-rs/src/roam_relay.rs`, `native/arc-ui/src/roam_surface.rs`, `plugins/arc-core/lib/roam-stack.js`, `wizard/roam-relay.mjs`, `docs/ROADMAP.md` |
| `R8` | Built | Campaign `D-20261228-02` `1.0.0` release: six first-class models (`Astra`, `Muse`, `Laser Blue`, `Hinoki`, `Kimi`, `Ergo`), R007-safe `tools/council-six.mjs`, `COS`/`MASH` to `cammut.sim/1` distillation, calibrated 3-family ML decision/memory weights, OffSec Windows Cyrillic path preflight and semantic Docker Sandbox classifier, `256 MiB` bounded archive decoder, bilingual EN/RU prose and contradiction gates, `D-CAMPAIGN-07`, `D-RELEASE-08`, and zero-Node standalone verification | `tools/council-six.mjs`, `plugins/arc-hoh/lib/{contract,rsi,gates,intuition,decision-models}.js`, `plugins/arc-offsec/lib/offsec-scope.js`, `wizard/telegram.mjs`, `test/zero-node-standalone.test.mjs`, `test/ergo-campaign-replay.test.mjs` |

## Verification commands

- `npm test`
- `npm run doctor`
- `cargo test --manifest-path native/Cargo.toml --workspace --locked`
- `node --test test/zero-node-standalone.test.mjs`
- `node --test test/ergo-campaign-replay.test.mjs`
- `node tools/council-six.mjs --dry-run`
- `node tools/rust-dist.mjs --release`
- `node tools/rust-dist.mjs --manifest-check`
- `node tools/prose-gate.mjs check docs/rust-rebuild/PLAN.md docs/hoh/index.md wiki/Clean-room-Rust-rebuild.md`
- `node scripts/check-syntax.mjs`
- `node scripts/version-sync.mjs --check`
- `node scripts/privacy-scan.mjs`

## Limits

- External Windows Authenticode and Apple notarization signing certificates await operator CI secrets (`unsigned_awaiting_ci_certs`).
- Out-of-process scientific engines (Python, Chromium, Blender, ChimeraX) remain external MCP toolpacks gated by R009 consent.
- Deploy tools plan and track state deterministically; live remote SSH socket execution remains gated on operator credentials outside unit tests.
