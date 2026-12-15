# arc-gateway-rs

Clean-room Rust loopback HTTP gateway for Arc Harness (R3a, R3b1, R3b2a, R3b2b).

## Limits

R3a covers the loopback HTTP/1.1 proxy server, `gateway.json` and `.credentials.yaml` loading, `Host` and `Origin` guards, upstream auth header injection, and Anthropic prompt cache breakpoint injection (up to 4 breakpoints).

R3b1 adds Rustls HTTPS upstream transport with webpki roots and a bounded retry policy module for 429/503/529 statuses and transport connection retries.

R3b2a adds Gemini thought-signature store and capture modules, Vertex OAuth token refresh module, and the `/settings`, `/ui`, and `/api/config` settings read endpoints.

R3b2b wires response-status retries, Cammut failover on `/cammut` routes, server-level thought-signature inject/capture, and Vertex OAuth token authentication when no route key is present.

Upstream responses are buffered before relay, so SSE chunks arrive after the upstream finishes. The Cammut governor slimming pass and POST save on `/api/config` remain future gateway polish.