# arc-kit-mcp

Arc Kit MCP server for the Rust workspace. It speaks JSON-RPC 2.0 over newline-delimited stdio with protocol version 2024-11-05.

## Tools

- `prose.check` lints inline `text` or a UTF-8 file under the server workspace root at `path`, using `arc_validators::arc_rules::lint_prose(..., true)` and returning `{ ok, count, findings: [{ line, rule, detail }] }`.
- `claim.record` records `{ text, evidence_level, source }` in process memory and returns `{ ok: true, id, count }`. The evidence level is one of `measured`, `published`, `simulated`, `architecture`, or `target`.
- `consent.issue` issues an in-memory token `arc1.<unix_expiry>.<64-hex>` for `tool` with optional `ttl_days` and returns `{ ok: true, token, expires_at }`.
- `consent.verify` checks `token` against the expected `tool` and current time, returning `{ valid, expired, tool }`.
- `memory.retain` stores a structured note with five-label validation, R007 secret scanning, near-twin Jaccard supersession, and optional redaction.
- `memory.recall` returns active notes filtered by query terms, note type, and tags. The `include_inactive` flag shows superseded, retracted, and draft notes.
- `gate.check` evaluates a candidate hash, check results, prose error counts, and optional prose texts with the strict Rust prose rules.
- `library.index` stores write-once reference cards keyed by SHA-256 and id.
- `library.search` ranks matching cards with optional tag filtering and returns `{ ok, count, hits }`.
- `library.get` returns one indexed card with its full text by id.
- `library.stats` reports card counts and index limits.
- `shelf.search` searches the four built-in Shelf packs with license-aware full-text caching. The crate tests include a 20-question Recall@5 benchmark.
- `credential.set`, `credential.get`, and `credential.delete` use the native OS credential store: Windows Credential Manager, Linux Secret Service, or macOS Keychain.
- `deploy.plan`, `deploy.run`, and `deploy.rollback` validate TOFU host fingerprints, R007 password handling, loopback bindings, and deployment state.

## Limits

- Recorded claims, notes, consent tokens, and Library cards live in process memory and disappear when the process exits.
- Consent tokens are random in-memory identifiers. They carry no signing secret and stay on one server process.
- The server accepts one JSON-RPC object per line. Batch arrays receive error code -32600.
- `prose.check` confines file paths to the configured workspace root, rejects network shares and non-regular files, and caps reads at 1 MiB.
- `library.index` caps batches at 1000 cards and card text at 262144 bytes.
- `library.index` keeps a 64 MiB aggregate card budget in process memory.
- `library.search` and `shelf.search` cap queries at 2048 characters and result counts at 50.
- The Library uses an in-memory SHA-256/id index and substring scoring.
- Persistent CSR BM25 catalog files belong to a later persistence slice.
- Credential backends require the platform command tools (`powershell` CredWrite/CredRead on Windows, `secret-tool` on Linux, `security` on macOS).
- Credential names use ASCII [A-Za-z0-9_.-] and start with a letter or digit. Secret values are capped at 2560 bytes.
- Deployment tools plan and track state. Live SSH transport remains a later transport slice.
