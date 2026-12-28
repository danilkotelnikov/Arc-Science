# Arc Harness Wizard

A local-first setup and session-cache wizard for Arc Harness with the same warm Paper/Dark look as the native UI. It works on Windows and Linux as a self-contained Node.js bundle, and the same page can be hosted as a Telegram Mini App or phone browser app.

## Features

- **Native build wizard**: detects OS and architecture, fetches the Arc Harness source, and compiles the Rust workspace with `cargo build --release --locked`. Targets include Windows x64/ARM64, Linux x64/ARM64 (musl), Linux RISC-V 64, and macOS.
- **Local sessions**: reads session metadata from your local `~/.arc/sessions` folder and shows it in the UI.
- **QR pairing**: generates a compressed **offline session bundle** QR and a **live sync pairing** QR. The offline bundle can be opened in Telegram or any phone browser without a persistent connection.
- **Local cache and later sync**: sessions and notes are cached in browser `localStorage`; notes sync to the local host when the pairing token is valid. Importing a new bundle link updates the cache later without requiring a live connection.
- **Safe and reliable**: loopback-only server by default, validated commands without a shell, host/origin checks, CSP headers, pairing token TTL, input limits, atomic sync file writes, and no external packages or CDNs.

## Requirements

- Node.js 20 or newer
- Git and Rust/Cargo for native builds (`rustup target add <triple>` is used for cross targets)
- Cross builds may need a target linker/toolchain, especially RISC-V.

## Run

```powershell
# Windows
.\start.ps1 --lan

# Linux
./start.sh --lan
```

Open `http://127.0.0.1:7430` (or the printed LAN address). Use `--lan` to bind on the local network for phone pairing.

Options:

- `--port <n>` (default 7430)
- `--lan` (bind `0.0.0.0`; default `127.0.0.1`)
- `--home <dir>` (Arc data folder; default `ARC_HOME` or `~/.arc`)
- `--source-dir <dir>` (build directly from a trusted local checkout)
- `--repo-url <https-url>` (override the default Arc-Science repository)
- `--public-url <url>` (base URL encoded in QR codes, useful behind an HTTPS tunnel)
- `--allow-remote-install` (allow paired devices to start builds; default local host only)

## Telegram Mini App & Remote Sync

Arc Harness Wizard includes a full Mobile Telegram Mini App (`Telegram / Remote` tab) and Bot API bridge (`wizard/telegram.mjs`):

- **Official `WebAppData` HMAC-SHA256 authentication** (`POST /api/telegram/auth`) with `auth_date` freshness check, fail-closed `allowedUserIds` host allowlist, Telegram Web `frame-ancestors` support (`https://web.telegram.org`, `https://*.telegram.org`), and zero-CDN `#tgWebAppData` extraction across Telegram iOS, Android, Desktop, and Web.
- **Reverse-proxy & loopback CSRF isolation**: requests carrying tunnel/proxy forwarding headers (`X-Forwarded-*`, `Forwarded`, `CF-Connecting-IP`, `X-Real-IP`) or non-loopback `Host` headers never inherit local loopback trust; loopback `POST` mutations enforce `Content-Type: application/json` and loopback `Origin` checks.
- **Telegram Bot webhook & optional long-polling** (`POST /api/telegram/webhook` verified with constant-time `X-Telegram-Bot-Api-Secret-Token`, or `--telegram-poll`) supporting `/start`, `/menu`, `/status`, `/goal`, `/boost`, `/artex`, `/sessions`, `/session <id>`, `/sync`, and `/prompt`.
- **Bidirectional workspace synchronization & session transcripts** (`GET /api/remote/state`, `GET /api/remote/session/:id`, `POST /api/remote/sync` with per-home mutex serialization and optional `ifMatchRevision` `409` CAS check, `POST /api/remote/command`) syncing Cordis and `arc-runtime` sessions, device notes, locked `/goal` contracts, `/boost` cross-family max-effort escalation, the ARTEX V0.6.5 OffSec platform flag (`--artex` on by default, `--no-artex`), and the HoH ledger tail with fail-closed R007 and `6+4` PAN redaction.

## Bundle

Build an install archive:

```powershell
node wizard/build-bundle.mjs
```

Output is written under `build/Arc-Harness-Wizard-1.0.0.zip` with `SHA256SUMS.txt`.

## Safety notes

- The server binds to `127.0.0.1` unless `--lan` is passed.
- QR pairing tokens are random, expire after 24 hours, and can be revoked from the Phone tab.
- The installer only runs allowlisted argument arrays with `spawn`, never a shell.
- Sessions are summarized as id, project basename, timestamps, and size; full session transcripts and secrets are not sent.
- Browser data stays in local storage; nothing is uploaded to a cloud service.

## Limits

- Live sync over Microsoft Edge/Chrome from an HTTPS Telegram page to an HTTP LAN address may be blocked as mixed content; use the offline bundle QR or an HTTPS tunnel.
- Telegram WebApp SDK is loaded optionally only inside Telegram; the UI works without it.
- Native desktop WebView/wgpu shell, live terminal, and full ACP protocol are later Arc Harness slices and are not part of this wizard bundle.
