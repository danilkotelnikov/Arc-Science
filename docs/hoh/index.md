# HoH rebuild index

This index tracks the clean-room Rust rebuild specification, completed workspace slices, and verification commands for Arc Harness `0.8.0`.

## Specification links

- Master architecture plan: `docs/rust-rebuild/PLAN.md`
- Reader overview: `wiki/Clean-room-Rust-rebuild.md`
- Roadmap reference: `wiki/Roadmap.md` and `docs/ROADMAP.md`
- Plan validation suite: `test/rust-rebuild-plan.test.mjs`
- Enterprise doctor suite: `tools/doctor.mjs` and `native/arc-cli/src/main.rs`

## Loop slices

| Slice | Status | Scope | Primary artifacts |
|---|---|---|---|
| `R0` | Built | Clean-room Rust rebuild specification, roadmap mapping, and plan validation tests | `docs/rust-rebuild/PLAN.md`, `docs/hoh/index.md`, `wiki/Clean-room-Rust-rebuild.md`, `test/rust-rebuild-plan.test.mjs` |
| `R1` | Built | Cargo workspace root, `arc-validators`, `arc-hoh-core` (Change Tree `P1` to `P10`, duplicate-safe `decide_gate`, 10-family routing, `UntrustedSubagent` taint, leakage-free conformal quantiles, PACE compute parity), and `arc-cli` (`arc doctor`) | `native/Cargo.toml`, `native/arc-validators/`, `native/arc-hoh-core/`, `native/arc-cli/`, `tools/rust-dist.mjs` |
| `R2` | Built | `arc-kit-mcp` stdio JSON-RPC server (`version` CLI support), `prose.check`, `claim.record`, bounded 4,096-entry LRU consent tokens, five-label memory policy with fail-closed `R007` and `6+4` PAN redaction, `gate.check`, write-once Library and Shelf search, OS credential store tools, and TOFU deploy state tools | `native/arc-kit-mcp/` |
| `R3` | Built | `arc-gateway-rs` loopback proxy (`serve` on `127.0.0.1:7424` and `run` keeper on `127.0.0.1:7423`), `.gateway-token` authentication on `GET`/`POST /api/config`, `/cammut/*`, and proxy routes, live SSE (`text/event-stream`) chunk streaming without full-body buffering, 240 s upstream reasoning timeout, 64 MiB response cap, Anthropic four-mark cache, `thought_signature` continuity, and Vertex OAuth token wiring | `native/arc-gateway-rs/` |
| `R4` | Built | `arc-runtime` persisted session engine, live HTTP/HTTPS SSE provider adapters (`Muse Code` `/v1/responses` at `xhigh`/`max`, `GPT-6.3 Astra`, `A2API`, `Google AI Ultra`, `Cammut`), Browser-OAuth registry, loopback-guarded chunked/SSE MCP dispatch, 19 SVG-icon slash commands, TTL-expiring writable-role `FileLeaseTable` with orphan recovery, downgrade-safe journaled updater, and ACP stdio server | `native/arc-runtime/`, `native/archer/` |
| `R5` | Built | `arc-ui` zero-DSH loopback and desktop shell: Paper (`#faf9f6`) and Dark (`#171614`) warm palette guard, five Console views (`Research`, `Memory`, `Figures`, `Prose`, `Status`) with Cammut controls moved to `Settings -> Connections` and `Settings -> Memory`, standalone `Releases`, 7.4 s skippable intro, deterministic Mermaid SVG layout, Molecullage five-gate panel, and sandboxed terminal runner | `native/arc-ui/` |
| `R6` | Built | Single-directory repository layout (`ArcHarnessApp`), legacy Go gateway and AGPL submodule removed, nine pure-Rust release binaries plus `arc-gateway` keeper alias, five-target CI matrix (`macos-15`), automated GitHub Release workflow, and zero-DSH release manifest (`dsh_dependency: false`) | `tools/rust-dist.mjs`, `tools/release-bundle.mjs`, `.github/workflows/` |

## Verification commands

- `npm test`
- `npm run doctor`
- `cargo test --manifest-path native/Cargo.toml --workspace --locked`
- `node tools/rust-dist.mjs --release`
- `node tools/rust-dist.mjs --manifest-check`
- `node tools/prose-gate.mjs check docs/rust-rebuild/PLAN.md docs/hoh/index.md wiki/Clean-room-Rust-rebuild.md`
- `node scripts/check-syntax.mjs`
- `node scripts/version-sync.mjs --check`
- `node scripts/privacy-scan.mjs`

## Limits

- Slices `R0` through `R6` are built and verified across the pure-Rust Cargo workspace with zero DSH or Go runtime dependencies.
- Deploy tools plan and track state deterministically; live remote SSH socket execution remains gated on operator credentials outside unit tests.
- External code-signing certificates (Windows Authenticode and Apple notarization) remain operator-supplied CI secrets.
