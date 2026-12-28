# Archer and Arc Donut

Pure-Rust native computer-use engine and isolated Chrome DevTools Protocol browser engine for Arc Harness.

## Modules

- Skydive Win32 engine: harvests visible window and child-control ARIA trees, captures off-screen single-window bitmaps via PrintWindow, computes 64-bit FNV-1a canonical tree hashes, enforces per-process concurrency lanes, halts on operator cursor takeover or atomic emergency stop, and runs multi-step compiled UI plans in one call (arXiv:2605.21470, arXiv:2608.24898).
- Donut CDP engine and daemon: clean-room MIT pure-Rust loopback RFC 6455 WebSocket client on port 10108 with zero unsafe code, zero legacy runtime bindings, and zero AGPL dependencies, managing warm per-profile Edge and Chrome tabs with semantic DOM snapshots and single-call multi-step execution. Profile `tor` routes SOCKS5 through local Tor and disables Chromium HTTPS-First so `http://` onion pages stay on HTTP.
- Stdio MCP server: newline-delimited JSON-RPC 2.0 server speaking protocol 2024-11-05 and exposing nine computer-use and browser tools with automatic browser cleanup on input close.
- Policy and redaction gate: persisted default-deny permissions, out-of-band operator admin-token verification, sensitive-window exclusion, fail-closed R007 secret redaction, and six-plus-four Luhn payment-card masking.
- Local vision grounding: HTTP client for the local Deixis sub-billion grounding server integrated with coordinate verification and click fallback.
- Crawler planner and security archives: private-host-safe Arc Crawler job planner alongside the thirteen-archive ArXloit RedRoom manifest verifier.

```text
MCP tools (archer mcp):
  archer_status    archer_run      archer_stop
  archer_windows   archer_observe  archer_act
  donut_profiles   donut_run       donut_observe  donut_act  donut_close
  donut_storage_state
  aliases: skydive_windows, skydive_observe, skydive_act
```

## Commands

```powershell
cargo run --manifest-path native/Cargo.toml -p archer -- status
cargo run --manifest-path native/Cargo.toml -p archer -- mcp
cargo run --manifest-path native/Cargo.toml -p archer --bin donut-browser-daemon -- status
```
