# Changelog

All notable changes to Arc Harness are listed here. The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/). Starting with `0.6.0`, every Arc Harness package, plugin, pure-Rust binary, Electron shell archive, and release bundle shares one canonical version defined in `VERSION` and enforced by `scripts/version-sync.mjs`.

## [Unreleased]

## [1.0.0] - 2026-12-28

Released on `28.XII.2026` as the standalone zero-DSH, zero-Node pure-Rust build supporting six first-class model families (`Astra`, `Muse`, `Laser Blue`, `Hinoki`, `Kimi`, `Ergo`).

### Added

- **Six first-class models and council runner (`plugins/arc-hoh`, `plugins/arc-core`, `lib/model-catalog.mjs`, `native/arc-hoh-core`, `native/arc-runtime`, `tools/council-six.mjs`)**: adds canonical families `fortytwo` (`Laser Blue`) and `hinoki` (`Hinoki`) alongside `Astra` (`openai`), `Muse` (`meta`), `Kimi` (`moonshot`), and `Ergo` (`amazon`); adds single-pass gateway prefix stripping (`fortytwo/`, `hinoki/`, `aq/`, `astorias/`, `lyber/`, `tee/`) with explicit duplicate-prefix rejection (`boundless/boundless/...`, `a2api/a2api/...`); adds `Provider::{Fortytwo, Hinoki, Boundless, Obscurify}` in `adapters.rs`; and adds the R007-safe six-model council runner (`tools/council-six.mjs --dry-run` / `--run`).
- **Calibrated 3-family ML decision/memory models and `COS`/`MASH` distillation (`plugins/arc-hoh/lib/decision-models.js`, `trained-gate-weights.json`, `rsi.js`, `native/arc-hoh-core/src/decision.rs`)**: integrates `ResMLP-Gate`, `ConvAttention-Intent`, and `SplineGBDT-MemoryEvo` (`140,073` B, `R009` non-escalation flags enforced in JS and Rust), `fixateOnFly`, `evolveMemoryCycle` quarantine, `compactDegradedContext`, `fenceReminderByEpoch`, and typed `COS`/`MASH` to `cammut.sim/1` episode distillation (`distillCosMashSimCard` and `distill_cos_mash_sim_card`).
- **Runtime deepening (`0.8.2` to `0.8.5`), collaborative workspace (`0.9.0`), and standalone CLI (`1.0.0`)**: wires live `roam_relay` HTTP handlers inside `arc-gateway-rs`, binds `SessionWorkerSupervisor` and `TerminalKeeper` to live child streams (`CREATE_NO_WINDOW`) with Node duals in `plugins/arc-core/lib/roam-stack.js`, enforces `CodeModeBroker` budgets in `mcp_dispatch.rs`, adds `run_pace_benchmark` (`native/arc-runtime/src/bench.rs`, `arXiv:2611.17610`), wires `StartupCover`, `ReviewBatcher`, and deterministic pure-Rust `render_roam_pairing_card` SVG/URI pairing cards into `native/arc-ui`, adds `pace-bench`, `relay-selftest`, and `offsec-preflight` to `arc-cli`, and adds `test/zero-node-standalone.test.mjs`.
- **Bilingual EN/RU prose, typography, calque, and contradiction gates (`plugins/arc-core/lib/{prose-gate,prose-voice}.js`, `native/arc-validators/src/prose_gate.rs`, `arc-harness/tools/quality_gate.mjs`)**: adds Cyrillic `OVERCLAIM` parity, null-result and subordinate procedural guards, `checkBilingualNarrative` (prose `U+2014` rejection with GOST `U+2013` range/structural allowances, EN/RU antithesis, refused words from `shared/lexicon`, Russian inanimate-instrumental passives, repetitive participial tails, `narrator` calques, mixed-script and language-switch detection ignoring Cyrillic cwd paths), and `checkNarrativeContradictions` (raw failure evidence, count mismatches, and structured adjudication envelopes).
- **ARTEX V0.6.5 OffSec platform rework (`plugins/arc-offsec/lib/artex-stack.js`, `plugins/arc-core/lib/artex-policy.js`)**: replaces the guard-era ARTEX identity with an autonomous red-team execution plane. It stream-inspects the V0.6.5 bundle without extracting binaries, verifies the Linux binary SHA-256, catalogs 29 tools, 48 operational skills, 8 domain skill families, 428 skill docs, 14365 nuclei files and 3 SQLite corpora, builds scope-gated campaign plans with the gate on and Docker workers, builds reviewed Linux/Docker deployment plans, and points the OpenAI-compatible ARTEX LLM profile at the loopback RedRoom door. The old archive quarantine and scope guard logic now lives in neutral `plugins/arc-redroom/lib/offsec-guard.mjs` with `archive_quarantine_audit` and `offsec_guard` triage kinds.
- **Integrated OffSec stack (`plugins/arc-offsec`)**: routes RedRoom, ArXloit Core, Strix, ARTEX V0.6.5 and Decepticon behind `offsec_status`, `offsec_route`, `offsec_preflight`, `offsec_library`, and `offsec_strix_plan`, with `artex_status`, `artex_inventory`, `artex_plan`, and `artex_deploy_plan` for the ARTEX plane, fail-closed arc-mode and scope preflight, a headless Strix launcher through the RedRoom door (`bin/strix-redroom.mjs`), and a read-only `intel/library` manifest that excludes vault and inbox zones.
- **OffSec policy wiring (`plugins/arc-core`)**: `policy-routing.js`, `workflow.js`, `artex-policy.js`, and `main-system-prompt.md` name the `offsec_*` and `artex_*` tools and the OffSec planes inside the OffSec domain scope.
- **Enterprise doctor checks `D-CAMPAIGN-07` and `D-RELEASE-08` (`tools/doctor.mjs`, `native/arc-cli`)**: expands `tools/doctor.mjs` from `22` to `24` checks covering OffSec scope/classifier, 3-family ML weights, bilingual prose/contradiction gates, archive truncation guard, six-model routing, `0.8.1` inventory reconciliation, dual Roam parity, `PACE`, `cammut.sim/1`, pairing, and `1.0.0` version sync.

### Fixed

- **OffSec Windows/Cyrillic path scope and Docker Sandbox classifier (`plugins/arc-offsec/lib/offsec-scope.js`, `arc-harness/surfaces/sandboxes/sbx-swarm.mjs`)**: distinguishes typed `LocalPath` from `NetworkResource` so Cyrillic Windows paths pass preflight while drive letters never parse as hostnames; downgrades exit-0 credit-exhausted, auth-failure, unrecognized-model, unknown-agent, `apt`-lock, missing-mount, expand-marker, and placeholder-stub outputs from false-green G1 verification; omits `docker/inference` kit by default; and catches empty target directories (zero files, zero dirs).
- **Session archive silent truncation (`wizard/telegram.mjs`)**: raises `DEFAULT_MAX_ARCHIVE_OUTPUT_BYTES` to `256 MiB` (`268,435,456` bytes) and throws explicit `ARCHIVE_LIMIT_EXCEEDED` (`status: 413`) on overflow so multi-frame Zstd transcripts retain all turns.
- **Inventory and target matrix reconciliation (`0.8.1`, `wizard/server.mjs`)**: keeps `riscv64gc-unknown-linux-gnu` and `x86_64-apple-darwin` tagged `tier: 'source-only'`, exports `RELEASE_TARGETS` for the 5 official release CI triples, exposes `releaseTargets` in `/api/status`, and reconciles `11` built-in plugins and `10` updater binary entries.
- **HoH contract budget (`plugins/arc-hoh/lib/contract.js`)**: trims `CONTRACT` below `560` words while retaining all required tokens and resolving the pre-existing `hoh.test.mjs:840` assertion.

## Limits

- External Windows Authenticode and Apple notarization signing certificates await operator CI secrets (`unsigned_awaiting_ci_certs`).
- Out-of-process scientific engines (Python, Chromium, Blender, ChimeraX) remain external MCP toolpacks gated by R009 consent.

## [0.8.0] - 2026-12-21

### Added

- **Pure-Rust streaming gateway and keeper (`native/arc-gateway-rs`)**: replaces the retired Go gateway with true chunk-by-chunk live `text/event-stream` SSE pass-through, incremental `thought_signature` capture, 240 s reasoning timeouts, 64 MiB response caps, and a `run` keeper mode (`127.0.0.1:7423`) supervising `serve` (`127.0.0.1:7424`).
- **Pure-Rust MIT computer-use and Donut browser daemons (`native/archer`)**: Windows capture protection, pointer and Unicode input, clipboard, GDI screen capture, default-deny capture policy, Deixis-0.8B grounding client, JSON-RPC server, and pure-Rust MIT `donut-browser-daemon` and `donutbrowser` binaries replacing the retired external AGPL `native/arc-donut` submodule.
- **Phase 8 agentic SOTA verification upgrades (`plugins/arc-hoh`, `native/arc-hoh-core`, `native/arc-runtime`)**:
  - `hoh_research` receipt ledger and `hoh_freeze` research-coverage precondition (`research-gate.js`).
  - 10-family canonical model inference (`inferKnownFamily`) and `T3` cross-family pairing for `muse-wonder-full-1.0` (`/muse`) and `gpt-6.3-astra` (`/gpt`).
  - PACE directional equal-compute parity and operator attention-tax gate (`evaluateComputeParity`, `arXiv:2611.17610`, `arXiv:2612.13801`).
  - Leakage-aware finite-sample conformal calibration (`conformalPredictionBand`, `arXiv:2612.27189`).
  - Five-level monotone taint lattice adding `untrusted_subagent` (`SecMAS`, `arXiv:2611.17883`).
  - `FileLeaseTable` writable-role guard (`lead`, `builder`, `lean-prover`, `integrator`), OS-consistent path normalization, TTL lease expiration, and `releaseAllForAgent` orphan crash recovery (`ACAP`, `arXiv:2611.31205`).
  - Validated 13-state `TASK_TRANSITIONS` and transitive multi-hop `depends_on` retraction detection plus `arXiv`/`PMID`/`DOI` identifier support in `claims.js`.
- **Enterprise `arc doctor` audit (`tools/doctor.mjs`, `native/arc-cli`)**: deterministic four-axis health check verifying single-directory zero-legacy layout, Roadmap Phases 0 to 8, frontend accessibility and Visual Floor rules, and backend streaming, security, and live gateway invariants.
- **Automated research (`plugins/arc-web-crawler`)**: concurrent search/fetch hook (`arc.research.v1`), persistent research scheduler, and queue worker with bounded retries.
- **RedRoom-scoped security tool records (`plugins/arc-arxloit`)**: thirteen tools moved into ArXloit data with non-empty verified archives and `arxloit_security_tools`.
- **General-purpose workflow slash commands (`plugins/arc-core`, `native/arc-runtime`)**: `/muse`, `/gpt`, `/goal`, `/plan`, `/grill-me`, `/boost`, `/learn`, and `/workflow` plus flag shortcuts with `16x16` inline SVG icons and pure non-mutating `validateFlags`.

### Fixed

- **UI rendering and Browser-OAuth**: release highlights render as safe Markdown; Memory table-cards use Roman-month dates; Browser-OAuth sign-in for Muse Code, Google AI Ultra, A2API, and Cammut is wired across the right console, model switcher, and `Settings -> Connections`; `[P60]` privacy scrub keeps default account labels email-free.
- **Updater and release bundler (`plugins/arc-core/lib/updater.js`, `tools/release-bundle.mjs`, `tools/install.mjs`)**: includes all ten built-in plugins (`arc-a2api` added) and stages/installs all nine pure-Rust binaries plus the `arc-gateway` keeper alias across `ArcGateway/`, `<appDir>/bin/`, and `~/.arc/bin/`.
- **GitHub Actions CI and PR screening (`.github/workflows/`)**: upgrades retired `macos-14` runner to `macos-15`, sets up Python 3.12 for crawler tests, excludes lockfiles and generated fixture data from Macroscope diff billing, and adds `.github/workflows/release.yml`.

### Removed

- Consolidated repository into `ArcHarnessApp` and removed legacy Go `native/arc-gateway/`, external AGPL `native/arc-donut/` submodule, `.gitmodules`, and unused prototype scripts (`tools/arc-native.mjs`, `tools/plan-gates.mjs`, `tools/cammut-cyber-setup.mjs`, `tools/model-names.mjs`, `tools/arcmail/`).

## [0.7.0] - 2026-12-09

### Added

- **RedRoom local guardrail door (`plugins/arc-redroom`)**: loopback OpenAI and Anthropic wire door on `127.0.0.1:7425` with domain and risk classification, `R007` hash and secret shielding, 1M-context quota family selection, and refusal ladder continuation storing runtime state under `~/.arc/redroom`.
- **ArXloit Core defensive lookup and redaction (`plugins/arc-arxloit`)**: embedded ITU-T E.164 dial-plan and BIN datasets with fail-closed `R007` credential scrubbing, strict `6+4` Luhn PAN masking, `arxloit_lookup`, and `arxloit_ioc_extract` host tools.
- **Arc Crawler BioArt, confined downloads, and standalone MCP (`plugins/arc-web-crawler`)**: adds `py/download_engine.py`, `web_download`, `bioart_entry`, and `mcp/server.mjs` with manual hop-by-hop SSRF validation and signed Python runtime discovery on Windows.
- **Settings rewrite and Cammut memory bridge (`plugins/arc-core`, `plugins/arc-hoh`)**: rewritten Memory, Connections, and Add-ons Settings pages (`S065` to `S066`), direct Cammut Hindsight `memory_retain` and `memory_recall` host-tool bridging, and `mcp__cammut__cammut_call` HoH contract wiring.
- **Google API key header on Vertex gateway routes (`native/arc-gateway`)**: a `vertex` route with `keyRef` sends `X-Goog-Api-Key`, strips placeholder `Authorization` headers, and fails closed (`502`) when the named key is absent.

### Fixed

- **Windows runtime and installer path detection (`plugins/arc-web-crawler/lib/runner.js`, `tools/install.mjs`)**: executes crawler modules directly through signed Python runtimes without unsigned binary extraction and auto-detects `%LOCALAPPDATA%\Programs\Arc Harness\resources` with host executable verification.
- **Worktree `.git` handling in `scripts/privacy-scan.mjs`**: skips `.git` both as a directory and as a linked git-worktree pointer file.

## [0.6.1] - 2026-11-21

### Added

- **Updates for an installed copy (`plugins/arc-core/lib/updater.js`, Updates panel in `plugins/arc-core/ui/panel.js`; #32)**: reads the latest plain `x.y.z` GitHub release and downloads the kit zip and `SHA256SUMS.txt`. It checks the zip, every plugin file and both programs. It then swaps the seven plugins (in `~/.arc/local-plugins` and each profile's `node_modules` copy) and the two programs, with one backup. A failed check after the swap rolls back by itself. Modes are `off`, `notify` (default) and `auto`; a manual check, update and roll back work in every mode.
- **Per-file digests in `RELEASE-MANIFEST.json` (`tools/release-bundle.mjs`)**: a `files` map with the SHA-256 of every file under `plugins/` and `bin/`. The release bundler now calls the system `tar.exe` on Windows, so a GNU tar earlier in `PATH` cannot break the zip step.
- **Cammut console tab (`plugins/arc-core`)**: a Cammut connector in the C2 console with Servers, Tools, Observer and Parts. It adds and removes Cammut servers in the gateway (`cammut.upstreams`, per-server key names, no key values), runs Hindsight tools with confirm classes (read, write, delete), and browses memory read-only. Routes: `api/arc-core/cammut/state` and `api/arc-core/cammut/action` (POST only, loopback Host and Origin).
- **Built-in memory store (`memory-policy.js`)**: `persistFile` for the policy store and `createEmbeddedMemoryServer`, a small store behind the Hindsight tool names retain, recall, list_memories and list_tags. The Tools tab runs them when its source is the built-in store, so retain there saves a note that the Observer then shows.
- **Hot-swappable parts (`components.js`)**: parts load on first use, swap while the app runs after a self-test, and roll back when the new copy fails.
- **Gateway (`native/arc-gateway`)**: `cammut.upstreams` and `cammut.auth` (server address to key name) can be saved through `POST /api/config` with the token. An added server never receives the owner's `authFile` header. The answers that need no token (`GET /api/config`, `/health`) and every address error show an address without user name, password or query; an address saved with them by an older build keeps its stored form, also when a save posts its plain form back. The default local server always keeps the owner's `authFile`, also after a remove and a new add.
- **Console navigation and Settings sections (`plugins/arc-core/ui/panel.js`; #33, #38)**: tabbed top controls, plain status rows, and Settings sections for Memory, Connectors, Keys and Add-ons. The console reloads on window focus, and a slow state answer never overwrites a newer one.
- **Labelled sentence sets for the prose gate (#34)**: the fitted, held-out and blind sets that the gate is measured on.

### Fixed

The fixes below answer an independent review of the update feature (#41, #42). Each got a failing test first.

- **A failed update leaves the earlier backup in place (`plugins/arc-core/lib/updater.js`)**: before a swap, the backup of the update before it moves to `updates/backup-prev` and `<program>.arc-backup-prev`. A swap that fails puts it back, so Roll back keeps working; a swap that lands drops it. A step that never ran can no longer pull an older program back in.
- **A new copy that stays locked no longer blocks the rollback (`updater.js`)**: the old folder or program returns first, and the unfinished `.arc-new` copy is cleared afterwards. A copy that is still held stays until the next update removes it, and the add-on list skips it.
- **The test switch checks the folders it uses (`updater.js`)**: a folder name of only spaces counts as not given.
- **A refusal no longer hides the restart prompt (`plugins/arc-core/ui/panel.js`)**: the Updates view shows an action's refusal only while the update state is the one the user acted on, and drops it for good once that state changes.
- **A set-aside backup stops counting before anything else is cleared (`updater.js`)**: its journal is deleted first wherever it is dropped, and Roll back keeps its own journal while an older one cannot be deleted. One Roll back goes one step.
- **The add-on list skips the unfinished copy of a held update (`plugins/arc-core/lib/console.js`)**.
- **The pull request screen has no comment command (`.github/workflows/pr-screen.yml`; #42)**: it returns its comment, and a workflow step posts it, so `gh pr comment --body-file` cannot post a file. The checkout keeps no token, and `Grep` cannot read `/proc`.

### Reviewed and left unchanged

- **Update actions without a token**: the review asked for a token on the update routes. A measurement on the running desktop app showed that its only local port answers 401 without the app's own sign-in token and 403 to every request that names an origin, so no code changed. A signed-in web window was not measured.

## [0.6.0] - 2026-11-19

### Added

- **Independent unified versioning (`VERSION`, `scripts/version-sync.mjs`)**: locks root `package.json`, all seven Arc plugins, `native/arc-gateway`, `native/arc-validators`, `CITATION.cff`, `README.md`, Electron shell `package.json` inside `app.asar` (`tools/build.mjs` patch 18, AppId `com.arc-science.arc-harness`), and Windows installer metadata to Arc Harness `0.6.0`.
- **Release bundle builder (`tools/release-bundle.mjs`)**: compiles native Go and Rust binaries, stages all seven plugins and build tools, generates `RELEASE-MANIFEST.json` and `SHA256SUMS.txt`, and archives `Arc-Harness-Kit-0.6.0-win-x64.zip`.
- **Open-source web crawler and CAPTCHA verifier (`plugins/arc-web-crawler`)**: registers native `ctx.web` search and fetch providers (`arc-crawler`) plus `web_analyze` and `web_crawl` tools with Markdown renderers and native web presentation cards, powered by Scrapling, `curl_cffi` TLS impersonation with per-hop SSRF redirect validation, Patchright Chromium stealth browser escalation with automatic Cloudflare Turnstile verification, Trafilatura, DDGS, and PyMuPDF.
- **Write-once 1M Library index (`plugins/arc-core/lib/library-index.js`)**: SHA-256 deduplicated catalog builder and warm reader with zero cold body reads, write-time supersession linking, and 2-fold out-of-fold Platt widening calibration.
- **Interactive desktop panels (`arc-core`, `arc-hoh`, `arc-molecullage`)**: owner notes, verdict buttons, pinned atlas sources, 5-gate figure checker, draft-preserving prose controls, and composer prompt insertion across C2 Console, Trace, and Molecullage tabs.
- **Calibrated public science benchmark (`tools/science-bench.mjs`)**: headless cross-family MCQ evaluation with per-family USD spend reservations, 2-fold Platt Brier skill score, and self-test suite.
- **Theme-aware README visuals (`docs/images/architecture-{light,dark}.svg`, `verification-{light,dark}.svg`)**: enterprise architecture and verification pipeline diagrams rendered in the C2 paper/dark palette.

### Changed

- **Native Go gateway (`native/arc-gateway`)**: added Vertex AI streaming `thought_signature` and `reasoning_content` translation, gzip request compression, SSE keepalive heartbeats, per-route default reasoning effort, 5-attempt jittered 429/409/503 retry with deferred pre-header heartbeat, and `rate_limit_exceeded` normalization so transient Vertex 429 bursts retry cleanly, avoiding terminal quota aborts.
- **Build and CI hygiene**: added `brandtext/` and `theme/` to `tools/check-spawns.mjs`, added `arc-web-crawler` to `brandtext/lean-profile.json` and `brandtext/upstream-manifest.json`, and removed remaining legacy vendor wording from `install.cmd`.

## [0.5.0] - 2026-11-10

### Added

- `plugins/arc-mermaid` `0.2.0`: deterministic Mermaid diagram engine for `flowchart`, `stateDiagram`, and `sequenceDiagram` blocks in chat, with layered layout, Diagram/Source toggle, SVG and PNG export, and Molecullage layout and colour-vision gate checks (64 tests).
- Google Gemini and Vertex AI `thought_signature` continuity (`tools/build.mjs` patch `15b`): captures `extra_content.google.thought_signature` on streamed tool calls and replays it in `convertMessages`, with a `"skip_thought_signature_validator"` fallback on unsigned historical turns.
- Choreographed startup intro and immediate window reveal (`tools/build.mjs` patch `15c` and `plugins/arc-theme` `0.6.0`): shows `mainWindow` as soon as the boot page loads and runs a 5-stage, 7.4-second AS cube wireframe-to-solid turn and character clip-mask animation with `Skip intro` (`Esc`, `Space`, or `Enter`) and `window.arcPlayIntro()` replay.
- `brandtext/lean-profile.json` and `tools/lean-profile.mjs`: automatically activate installed optional Arc plugins (`arc-core`, `arc-mode`, `arc-molecullage`, `arc-mermaid`) alongside `arc-theme` and `arc-hoh`.
- `brandtext/upstream-manifest.json`: registers all six built-in Arc plugins (`arc-core`, `arc-hoh`, `arc-mermaid`, `arc-mode`, `arc-molecullage`, `arc-theme`) in the Phase 6 vendored bundler and `THIRD_PARTY_NOTICES` generator.

### Changed

- `plugins/arc-theme` `0.6.0`: sets `will-change: transform` on menu motion rules and adds `24px` backdrop blur (`--dsw-menu-backdrop-filter`) with opaque surface fills so menus blur the page behind them; adds runtime `COPY` Settings label normalization.
- `plugins/arc-mode` `0.2.0`: refines Settings copy for open and private benchmark sections (`Open benchmark results`, `Missing`, `Loading…`).
- `plugins/arc-hoh` bumped to `0.4.0`, `plugins/arc-core` bumped to `0.2.0`, and `native/arc-validators` bumped to `0.5.0`.
- `.github/workflows/ci.yml`: runs the complete `npm test` suite across all six plugins, build kit, benchmark self-tests, and native transition tests, followed by `cargo test` on `native/arc-validators` and `privacy-scan.mjs`.
- `README.md` and `wiki/` pages rewritten to document all six plugins, the C2 console, Rust validators, installer tools, and release `0.5.0`; desktop screenshots framed with dual-contrast mats so every image passes `ghfit.py` across GitHub Light, Dark, and Dimmed themes.

### Removed

- Purged November 4 debug-progress narrative and failed-run screenshots (`task-run.png`, `task-memory.png`, `task-approval.png`), retired Built-in plugins screenshot (`light-settings-plugins.png`), and stale white-background November 4 raster schematics (`roadmap.png`, `arc-build.png`, `request-flow.png`, `hoh-cycle.png`).
- Pruned 5 merged temporary worktrees, 8 merged local feature branches, and all 14 stale remote feature branches on `origin` so `origin/main` is the sole remote branch.

## [0.4.0] - 2026-11-09

### Added

- Unified C2 console UI (`plugins/arc-core/ui/panel.js` and `lib/console.js`): joins Research, Memory, Molecullage, and Prose workspaces with Servers, Keys, Apps, and Audit panels, three-pane Research session view, 30-day consent dialog, and local prose rule detector.
- Phase 6 Arc Native and Rust transition slices `N0` to `N9` (`lib/native/` and `native/arc-validators`): pinned upstream manifest diffing, runtime package-manager guards, vendored plugin license audit, loopback `127.0.0.1` Cammut gateway, settings-only profile pruner, and Cordis module-table generator. Includes the zero-dependency Rust crate (`sha256`, `arc_rules`, `arc_scan`, `arc_hook`, `vector_assets`, `seal_guard`, `grants_net`).
- Intuition Router and decision checkpoints (`plugins/arc-hoh/lib/intuition.js`): `DEC-xxxx` schema validation, 13-state task graph checkpoint/resume, and Brier-calibrated routing.
- `tools/bench-runner.mjs`: deterministic headless benchmark harness with self-test suite.

## [0.3.0] - 2026-11-08

### Added

- `plugins/arc-core` `0.1.0`: shared Arc Kit MCP server (`shelf.search`, `claim.record`, `gate.check`, `toolpack.load`, `memory.retain`, `memory.recall`), five-label memory policy, Shelf reference search, Workshop signal router, and TOFU SSH memory deployment (`lib/deploy.js`).
- `plugins/arc-molecullage` `0.1.0`: Molecullage workspace backed by the 231-source library, eight-domain software atlas, and five-gate anti-overplating check.
- `plugins/arc-mode` `0.1.0`: Advanced settings page with the Arc Harness mode switch, installed hooks and skills inventory, and measured benchmark tables.
- `tools/package.mjs` and `installer/arc-harness.iss`: Windows installer staging (`Arc Harness.exe`) and Inno Setup definition.
- `tools/measure-start.mjs`: startup latency and memory baseline runner.

### Changed

- `plugins/arc-theme` `0.5.0`: provides three themes (`Arc Harness`, `Black and white`, `Radium`) with Geist typography and a Theme selector in General settings.
- Unified all plugin titles to Sentence case with space delimiters.
- `plugins/arc-hoh`: `hoh_gate` accepts frozen candidate hashes with or without a leading `sha256:` prefix.

### Removed

- Switched off the Built-in plugins settings screen in `tools/build.mjs` patch 14; built-in plugins stay active in the host.
- Retired separate Molecules and BioArt workspace plans in favor of `arc-molecullage`.

## [0.2.0] - 2026-11-06

### Added

- Phase 3 verification modules in `plugins/arc-hoh`: held-out patch replay gate (`lib/replay.js`), Bayesian hypothesis tree (`lib/tree.js`), claim graph (`lib/claims.js`), Dawid-Skene source reliability (`lib/reliability.js`), and branch budget allocator (`lib/budget.js`).
- Pull request review workflows (`.github/workflows/claude.yml` and `pr-screen.yml`) with fork refusal, trusted-comment filtering, and bounded fix rounds.

## [0.1.0] - 2026-11-05

### Added

- Clean-room internal rename (`@arc-harness/arc-*`, `arc/`, `~/.arc`, `ARC_HOME`), reversible data-home migration, workflow clips in `media/`, `test/desktop-journey.mjs`, `test/header.test.mjs`, wiki pages, `CITATION.cff`, and SHA-pinned GitHub Actions CI.
