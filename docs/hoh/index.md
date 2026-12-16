# HoH rebuild index

This index tracks the clean-room Rust rebuild specification, active loop slices, and verification commands for Arc Harness.

## Specification links

- Master architecture plan: `docs/rust-rebuild/PLAN.md`
- Reader overview: `wiki/Clean-room-Rust-rebuild.md`
- Roadmap reference: `wiki/Roadmap.md`
- Plan validation suite: `test/rust-rebuild-plan.test.mjs`

## Loop slices

| Slice | Status | Scope | Primary artifacts |
|---|---|---|---|
| `R0` | Built | Clean-room Rust rebuild specification and plan test suite | `docs/rust-rebuild/PLAN.md`, `docs/hoh/index.md`, `wiki/Clean-room-Rust-rebuild.md`, `test/rust-rebuild-plan.test.mjs` |
| `R1` | Built | Cargo workspace root, `arc-validators`, `arc-hoh-core`, `arc-cli`, and locked release staging | `native/Cargo.toml`, `native/arc-validators/`, `native/arc-hoh-core/`, `native/arc-cli/`, `tools/rust-dist.mjs` |
| `R2` | Built | `arc-kit-mcp` stdio JSON-RPC server, `prose.check`, `claim.record`, consent tokens (R2a), memory policy plus `gate.check` (R2b1), write-once Library plus Shelf search (R2b2a), OS credential store tools, and TOFU deploy plan/state tools (R2b2b) | `native/arc-kit-mcp/` |
| `R3` | Built | `arc-gateway-rs` loopback proxy: config and credentials loading, Host/Origin/path guards, auth header injection, Anthropic 4-breakpoint cache, `/health`, HTTP/HTTPS upstream proxying with Rustls certificate verification, retry policy and 429/503/529 response retries, Cammut failover route, thought-signature store/inject/capture, Vertex OAuth token wiring, and `/settings`/`/api/config` read endpoints; buffered responses, Cammut governor slimming, and `/api/config` POST save remain future polish | `native/arc-gateway-rs/` |
| `R4` | Partial | `arc-runtime` R4a: Crew roles and exclusive file leases, cross-family verdict checks, subagent token budget enforcement, sandbox profile/command validation, headless benchmark runner, model adapter routing registry, and ACP JSON-RPC stdio skeleton; live provider streaming, kernel sandbox enforcement, and full ACP methods remain R4b | `native/arc-runtime/` |
| `R5` | Partial | `arc-ui` R5a loopback shell: Paper/Dark warm palette guard, six Console views, 7.4 s skippable intro, sessions/main/Trace/Files/Terminal panes, deterministic Mermaid SVG layout, Molecullage five-gate panel, and `/api/status`/`/api/mermaid` endpoints; native desktop WebView/wgpu shell, live terminal and backend wiring remain R5b | `native/arc-ui/` |
| `R6` | Built | Five-target Rust CI matrix (Windows x64/ARM, Linux x64/ARM, macOS ARM), two-generation journaled rollback updater, Go gateway job removed, and zero-DSH release manifest (`dsh_dependency: false`); code signing secrets and live cross-target artifact publishing remain future polish | Release matrix and updater |

## Verification commands

- `cargo test --manifest-path native/Cargo.toml --locked`
- `node --test test/rust-rebuild-plan.test.mjs test/rust-workspace.test.mjs`
- `node tools/rust-dist.mjs --release`
- `node tools/rust-dist.mjs --manifest-check`
- `node tools/prose-gate.mjs check docs/rust-rebuild/PLAN.md docs/hoh/index.md wiki/Clean-room-Rust-rebuild.md`
- `node scripts/check-syntax.mjs`
- `node scripts/version-sync.mjs --check`
- `node scripts/privacy-scan.mjs`

## Limits

- Slices `R0`, `R1`, `R2`, and `R3` are built and integrated. R4a adds `arc-runtime`; R5a adds the `arc-ui` loopback shell; R6 adds the five-target CI matrix, journaled updater, and DSH retirement (Go gateway job removed). `R4b` and `R5b` are not yet frozen.
- Deploy tools plan and track state; live SSH transport remains outside R2b2b.
- Gateway responses are buffered before relay; streaming pass-through, Cammut governor slimming, and `/api/config` POST save remain future gateway polish.
- The release helper stages the host target; the CI matrix builds the five targets, while code signing secrets and artifact publishing remain future release polish.
