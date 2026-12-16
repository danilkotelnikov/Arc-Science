# Arc Harness native workspace

Clean-room Rust workspace for Arc Harness. DeepSeek Harness, Electron, Node.js and the Go gateway are not required at runtime.

## Crates

- `arc-validators`, `arc-hoh-core`, `arc-cli`: validation, HoH decision/ledger core, and the `arc` CLI.
- `arc-kit-mcp`: stdio JSON-RPC server, memory policy, Library, Shelf, OS credentials, and TOFU deploy state tools.
- `arc-gateway-rs`: loopback proxy with HTTP/HTTPS upstreams, guards, retries, Cammut failover, signatures, and settings endpoints.
- `arc-runtime`: Crew leases/budgets, benchmark runner, adapter registry, ACP skeleton, and journaled updater.
- `arc-ui`: loopback UI shell with six Console views, warm palette, Mermaid SVG, and Molecullage gates.

## Build and verify

```powershell
cargo test --manifest-path native/Cargo.toml --locked
node tools/rust-dist.mjs --release
node tools/rust-dist.mjs --manifest-check
node --test test/rust-rebuild-plan.test.mjs test/rust-workspace.test.mjs
```

Release manifests report `dsh_dependency: false`. CI runs the workspace on Windows, Linux, and macOS targets without the Go gateway job.
