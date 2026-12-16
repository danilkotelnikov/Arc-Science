# Arc Donut fork

Arc Harness embeds the [Donut Browser](https://github.com/donutbrowser/donutbrowser) fork through the submodule at `native/arc-donut`.

- Fork: https://github.com/danilkotelnikov/donutbrowser
- Licence: AGPL-3.0 (preserve source, notices and corresponding-source access when distributing)
- Upstream: `donutbrowser/donutbrowser` v0.38.0 line

## Local integration changes

The Arc fork adds `ARC_DONUT_LOCAL_AUTOMATION=1` as a local automation entitlement override in `src-tauri/src/cloud_auth.rs`. It lets an Arc Harness-launched local profile use the profile run/CDP path without a cloud subscription. Upstream entitlement checks remain for cloud sync and hosted services.

The Archer Rust client talks to the embedded fork over its loopback REST API at `127.0.0.1:10108`, using the Arc Donut API token from Donut's settings. Browser profiles are separated into `personal`, `a2api`, and ephemeral `research` classes.

## Build

Build the upstream Tauri application from this submodule after applying its normal Node/frontend setup. The bundled executable must be shipped with the AGPL licence and source offer. Archer launches only this fork rather than any external Chrome or Edge installation.

Arc build notes (Windows):
- The fork pins `sysinfo = 0.38` and adjusts its API calls so it builds with Rust 1.93.
- `winfsp-sys` needs `libclang.dll`; set `LIBCLANG_PATH` to the directory containing it before `cargo build`.
- Frontend build uses `pnpm` (available through Corepack).

## A2API profile

1. Start Arc Harness with the bundled Arc Donut executable and `ARC_DONUT_LOCAL_AUTOMATION=1`.
2. Create/select the persistent `a2api` profile.
3. Sign in as the designated Google account inside the Arc Donut window.
4. Import the resulting session through A2API's supported credential import path.
5. Verify Carbon and Neon; all other A2API accounts stay removed.
