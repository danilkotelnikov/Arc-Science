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
- `--source-dir <dir>` (build from a trusted local checkout instead of git clone)
- `--repo-url <https-url>` (override the default Arc-Science repository)
- `--public-url <url>` (base URL encoded in QR codes, useful behind an HTTPS tunnel)
- `--allow-remote-install` (allow paired devices to start builds; default local host only)

## Telegram Mini App

Host the `public/` folder (or the whole wizard with a reverse proxy) at any HTTPS URL and set that URL in BotFather. Open the HTTPS wizard URL with the offline bundle link from the desktop QR to load sessions, or use an HTTPS tunnel/reverse proxy for live sync. The wizard does not require Telegram SDK features and works in a normal phone browser too.

## Bundle

Build an install archive:

```powershell
node wizard/build-bundle.mjs
```

Output is written under `build/Arc-Harness-Wizard-0.7.0.zip` with `SHA256SUMS.txt`.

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
