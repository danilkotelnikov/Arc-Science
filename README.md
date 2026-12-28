<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/header-still.svg">
    <img src="docs/images/header.svg" width="100%" alt="Arc Harness">
  </picture>
</p>

<p align="center">Predict the future with the flow of your thoughts</p>

<p align="center">We build AI-driven computational biology and chemistry around an environment-gated harness that keeps results verifiable and reliable.</p>

<p align="center">
  <a href="../../releases/tag/v0.8.0"><img alt="Release 0.8.0" src="https://img.shields.io/badge/release-1.0.0-54453c?style=flat-square"></a>
  <a href="../../actions/workflows/ci.yml"><img alt="Checks" src="https://img.shields.io/badge/checks-Node%2024%20%2B%20Rust-54453c?style=flat-square"></a>
  <a href="#plugins"><img alt="Plugins: 10" src="https://img.shields.io/badge/plugins-10%20built--in-54453c?style=flat-square"></a>
  <a href="LICENSE"><img alt="Licence: MIT" src="https://img.shields.io/badge/licence-MIT-54453c?style=flat-square"></a>
  <a href="#quick-start"><img alt="Platform: Windows" src="https://img.shields.io/badge/platform-Windows%20x64-54453c?style=flat-square"></a>
  <a href="SECURITY.md"><img alt="Security policy" src="https://img.shields.io/badge/security-policy-54453c?style=flat-square"></a>
  <a href="CHANGELOG.md"><img alt="Changelog" src="https://img.shields.io/badge/changelog-0.8.0-54453c?style=flat-square"></a>
  <a href="CITATION.cff"><img alt="Citation" src="https://img.shields.io/badge/cite-CITATION.cff-54453c?style=flat-square"></a>
</p>

<p align="center">
  <a href="#overview">Overview</a> &nbsp;&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;&nbsp;
  <a href="#core-systems">Core systems</a> &nbsp;&nbsp;
  <a href="#plugins">Plugins</a> &nbsp;&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;&nbsp;
  <a href="#verification">Verification</a> &nbsp;&nbsp;
  <a href="#interface">Interface</a> &nbsp;&nbsp;
  <a href="#roadmap">Roadmap</a> &nbsp;&nbsp;
  <a href="wiki/Home.md">Wiki</a>
</p>

---

## Overview

Arc Harness checks scientific claims one at a time, and the model that built a claim never signs it. Models read and edit workspace files, run shell commands under explicit permission modes, retrieve web documents, and query shared memory. Every non-trivial change passes through an independent verification gate run by a separate model family or deterministic validator.

This repository ships the **Arc Harness 0.8.0** build kit and pure-Rust native workspace in a single directory. It contains ten built-in plugins, the unified C2 console, the 1M Library memory index, the tiered web crawler, the pure-Rust streaming loopback proxy (`native/arc-gateway-rs`), the MIT computer-use and Donut browser daemons (`native/archer`), the A2API gateway, headless benchmark runners, the enterprise doctor CLI, and Windows release packaging tools. Every package, plugin, Rust crate, Electron archive, and release bundle shares one canonical version in [VERSION](VERSION), enforced in CI by [`scripts/version-sync.mjs`](scripts/version-sync.mjs).

<table>
  <tr>
    <td width="50%"><img src="docs/images/light-home.png" alt="Arc Harness Home in light paper mode"></td>
    <td width="50%"><img src="docs/images/dark-session.png" alt="Arc Harness live session in warm dark mode"></td>
  </tr>
  <tr>
    <td><strong>Paper workbench (Light).</strong> Cream #faf9f6 canvas, Geist typography, ink controls, and zero vendor telemetry.</td>
    <td><strong>Live session (Dark).</strong> Warm #171614 surface, streaming reasoning, and side-by-side workspace tools.</td>
  </tr>
</table>

## Architecture

Arc Harness separates interactive session work, provider credentials, web retrieval, shared memory, and deterministic verification into explicit local boundaries. Model API keys stay behind the pure-Rust loopback gateway on 127.0.0.1:7424 and never enter workspace files.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/architecture-light.svg">
    <img src="docs/images/architecture-light.svg" width="100%" alt="Arc Harness 0.8.0 system architecture">
  </picture>
</p>

- **Desktop shell and eleven plugins**: arc-core, arc-hoh, arc-a2api, arc-web-crawler, arc-arxloit, arc-redroom, arc-offsec, arc-molecullage, arc-mermaid, arc-theme, and arc-mode mount over Cordis with unified 0.8.0 versioning and zero external marketplace calls.
- **Pure-Rust streaming gateway (`native/arc-gateway-rs`)**: a single native background binary (serving HTTP on 127.0.0.1:7424 with a keeper on 127.0.0.1:7423) handling configured LLM routes, `/api/config`, and `/cammut/mcp`. It streams `text/event-stream` responses chunk by chunk with a 240 s reasoning timeout, captures and injects Gemini and Vertex thought-signature tokens, applies Anthropic four-mark prompt caching, and retries transient HTTP 429 and 503 responses with jittered backoff.
- **Eight-crate pure-Rust workspace (`native/`)**: `native/arc-validators`, `native/arc-hoh-core`, `native/arc-cli`, `native/arc-kit-mcp`, `native/arc-gateway-rs`, `native/arc-runtime`, `native/arc-ui`, and `native/archer` compile with `--locked` reproducibility and pure-Rust rustls TLS.

## Core systems

### Independent verification

`plugins/arc-hoh` implements Harness-of-Harness and Harness² verification cycles directly inside the desktop host. A builder agent records its hypothesis, untouched boundary, acceptance checks, and edge probes (hoh_propose), hashes the candidate files (hoh_freeze), and hands verification to an independent reviewer of another model family (hoh_gate). Every event appends to a SHA-256 hash-chained ledger inspected live in the Trace sidebar tab.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/verification-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/verification-light.svg">
    <img src="docs/images/verification-light.svg" width="100%" alt="Arc Harness independent verification loop">
  </picture>
</p>

<p align="center">
  <img src="media/gates.gif" width="84%" alt="Verification gate chain preview">
</p>

Alongside the accept gate and research precondition (hoh_research), arc-hoh includes held-out patch replay gates (`lib/replay.js`), Bayesian hypothesis trees and validated 13-state task graphs (`lib/tree.js`), transitive claim dependency graphs (`lib/claims.js`), Dawid-Skene source reliability (`lib/reliability.js`), TTL-expiring writable-role file leases and PACE equal-compute parity meters (`lib/budget.js`), and a leakage-aware conformal and two-fold Platt Intuition Router (`lib/intuition.js`) supporting 10 model families including Muse Wonder Full (`/muse`) and GPT-6.3 Astra (`/gpt`).

### Unified console and memory index

`plugins/arc-core` combines Research, Memory, Figures, Prose, and Releases views with Servers, Keys, Apps, Audit, 30-day consent grants, and seven MCP tools (shelf_search, claim_record, gate_check, toolpack_load, memory_retain, memory_recall, prose_check).

Its write-once **1M Library reader** (`lib/library-index.js`) deduplicates notes by SHA-256 without re-tokenizing and serves warm queries with zero cold raw-body reads. It links stale notes via write-time supersession while preserving explicit date pins, and calibrates widening thresholds with 2-fold out-of-fold Platt scaling.

<p align="center">
  <img src="media/ranking.gif" width="84%" alt="Memory rank fusion and supersession preview">
</p>

### Tiered web crawler and CAPTCHA verifier

`plugins/arc-web-crawler` provides Arc Harness's native web search and web fetch provider alongside document analysis and bounded crawl tools with clean Markdown rendering:

| Stage | Engine | Behaviour |
|---|---|---|
| **Search** | ddgs + optional SearXNG + stealth HTML fallback | Keyless metasearch returning deduplicated, structured sources. |
| **Tier 1 fetch** | curl_cffi Chrome TLS impersonation | Fast HTTP retrieval with manual bounded redirects validating every hop against loopback, private, and link-local SSRF targets; direct PDF text extraction via PyMuPDF. |
| **Tier 2 stealth** | Scrapling StealthyFetcher on Patchright Chromium | Automatic escalation on HTTP 403/429/503, WAF blocks, JS-only SPAs, and Cloudflare Managed/Turnstile challenges with per-host cookie caching. |
| **Tier 3 verifier** | Structured challenge classifier + optional visible browser | Classifies Cloudflare Turnstile, Akamai, AWS WAF, DataDome, PerimeterX, reCAPTCHA, and hCaptcha without false positives on normal pages; supports opt-in visible verification and clean Markdown extraction via Trafilatura and BeautifulSoup. |

### Molecullage studio and chat diagrams

`plugins/arc-molecullage` connects a scientific asset library, a multi-domain software atlas, an interactive five-gate anti-overplating checker, and a 3D molecular and Blender figure workflow inside the right sidebar. `plugins/arc-mermaid` renders flowchart, stateDiagram, and sequenceDiagram code blocks deterministically in chat with SVG and PNG export gated by Molecullage layout and colour-vision checks.

## Plugins

Every built-in plugin ships at unified Arc Harness version **0.8.0**:

| Plugin | Version | Role |
|---|---|---|
| [`plugins/arc-hoh`](plugins/arc-hoh/README.md) | 0.8.0 | Propose, freeze, and accept gate, held-out replay gate, hypothesis tree, claim graph, Dawid-Skene reliability, branch budgets, Intuition Router, and interactive Trace tab. |
| [`plugins/arc-core`](plugins/arc-core/README.md) | 0.8.0 | C2 unified console, Memory table-cards, standalone Releases, write-once SHA-256 1M Library index, seven MCP tools, 30-day consent dialog, Shelf search, Workshop toolpacks, TOFU SSH memory deployment, and workflow slash commands. |
| [`plugins/arc-a2api`](plugins/arc-a2api/README.md) | 0.8.0 | Local A2API Gemini App quota bridge with multi-account store, cookie import, OpenAI-compatible gateway, and Carbon/Neon/Hydrogen model routes. |
| [`plugins/arc-web-crawler`](plugins/arc-web-crawler/README.md) | 0.8.0 | Open-source keyless web search, tiered stealth TLS/Patchright fetcher, CAPTCHA verifier, PDF/Markdown analyzer, bounded crawler, and Archer research hook/worker. |
| [`plugins/arc-arxloit`](plugins/arc-arxloit/README.md) | 0.8.0 | Defensive lookup and redaction core, R007 scrubbing, strict PAN/phone masking, IOC extraction, and thirteen RedRoom-scoped security tool records with embedded archives. |
| [`plugins/arc-redroom`](plugins/arc-redroom/README.md) | 0.8.0 | Local guardrail door with domain/risk classification, secret shielding, quota routing, and refusal ladder continuation on a loopback port. |
| [`plugins/arc-offsec`](plugins/arc-offsec/README.md) | 0.8.0 | Integrated OffSec router over six planes: RedRoom, ArXloit, Strix, ARTEX V0.6.5, Decepticon and Docker Sandboxes, with fail-closed arc-mode and scope preflight, ARTEX bundle inventory, campaign and deployment plans, Strix through the RedRoom door, skills, policy and intel library manifest. |
| [`plugins/arc-molecullage`](plugins/arc-molecullage/README.md) | 0.8.0 | Interactive Molecullage studio with atlas filtering, pinned sources, five-gate figure check runner, and 3D structure/Blender pipeline controls. |
| [`plugins/arc-mermaid`](plugins/arc-mermaid/README.md) | 0.8.0 | Deterministic Mermaid SVG/PNG renderer in chat code blocks gated by Molecullage layout, contrast, and colour-vision checks. |
| [`plugins/arc-theme`](plugins/arc-theme/README.md) | 0.8.0 | Paper, Dark, Black and white, and Radium themes, Geist fonts, menu blur, Settings copy map, and skippable intro. |
| [`plugins/arc-mode`](plugins/arc-mode/README.md) | 0.8.0 | Advanced settings page with Arc Harness mode toggle and live rules/hooks/skills inventory. |

## Quick start

### Requirements

- Windows 10 or 11 (64-bit) and Node.js 22.19 or newer
- An installed copy of the base 0.2.1-rc.5 Electron shell in `pristine/` (see [Credit](#credit))
- Optional: Rust 1.85+ cargo (`native/`), Python 3.11+ with scrapling, trafilatura, ddgs, and pymupdf (`plugins/arc-web-crawler`)

### Install from release bundle

Download **Arc-Harness-Kit-0.8.0-win-x64.zip** and **SHA256SUMS.txt** from [GitHub Releases](../../releases/tag/v0.8.0), verify the archive digest, extract the kit, and run the build and install steps below. The release bundle includes all precompiled pure-Rust binaries under `bin/` (arc.exe, arc-gateway.exe, arc-gateway-rs.exe, arc-validators.exe, arc-runtime.exe, arc-ui.exe, arc-kit-mcp.exe, archer.exe, donut-browser-daemon.exe, and donutbrowser.exe) alongside all eleven 0.8.0 plugins.

### Update an installed copy

The **Updates** panel reads the latest GitHub release, compares it with the installed version, and replaces all eleven plugins alongside the installed native binaries under `ArcGateway/` and `~/.arc/bin/`. Modes are off, notify (default), and auto; manual check, update, and rollback remain available at any time. The updater checks the kit zip against SHA256SUMS.txt and every extracted file against RELEASE-MANIFEST.json before swapping files, retaining the previous files for one rollback. The checksum file comes from the release assets and verifies download completeness. The updater preserves `build/app.asar` and user data in `~/.arc`. Details: [wiki, Install](wiki/Install.md#update-plugins-and-programs).

### Build from source

```powershell
# 1. Verify syntax, unified 0.8.0 versioning, unit suites, and enterprise doctor gate
npm test
cargo test --manifest-path native/Cargo.toml --workspace --locked
npm run doctor

# 2. Stage pure-Rust release binaries and build the Arc Harness 0.8.0 archive
npm run rust:release
node tools/build.mjs
npm run test:archive

# 3. Close Arc Harness and install in place (or run install.cmd rollback to undo)
.\install.cmd

# 4. Enable the lean core and installed Arc plugins across profiles
node tools/lean-profile.mjs apply

# 5. Optional: build the self-contained release bundle or Inno Setup installer
npm run release:bundle
node tools/package.mjs --rcedit path\to\rcedit-x64.exe --iscc path\to\ISCC.exe
```

Set ARC_RESOURCES or ARC_APP_DIR if your base installation lives outside the default user directory, and ARC_HOME to override `~/.arc`.

## Verification

Every pull request runs SHA-pinned GitHub Actions workflows across Node 24, the five-target pure-Rust matrix, the enterprise doctor gate, prose checks, and spawn/privacy audits.

| Suite | Scope | Command |
|---|---|---|
| **Core Node and plugin suite** | Syntax, version sync, icon/header SVG checks, all 10 plugins, wizard, native transition, workflows, science bench, privacy self-test | `npm test` |
| **Pure-Rust workspace** | All eight crates (`native/arc-validators`, `native/arc-hoh-core`, `native/arc-cli`, `native/arc-kit-mcp`, `native/arc-gateway-rs`, `native/arc-runtime`, `native/arc-ui`, `native/archer`) | `cargo test --manifest-path native/Cargo.toml --workspace --locked` |
| **Enterprise doctor gate** | Roadmap Phase 0 to 8 parity, single-directory hygiene, frontend a11y and Visual Floor, backend streaming and security invariants | `npm run doctor` |
| **Windowless spawn audit** | Verifies windowsHide and Windows CREATE_NO_WINDOW across `lib/`, `plugins/`, `scripts/`, `tools/`, `wizard/`, and Rust crates | `node tools/check-spawns.mjs` |
| **Archive integrity** | Manifest hashes, brand rules, independent scan, positive control | `npm run test:archive` |
| **Headless UI crawl** | Three-phase screen verification (first run, dark, light) | `node test/ui-crawl.mjs --lean` |
| **Calibrated science bench** | Cross-family headless MCQ benchmark with per-family USD spend reservations and 2-fold OOF Platt Brier score | `node tools/science-bench.mjs --self-test` |
| **Network isolation trace** | Static and live check confirming zero vendor telemetry or unintended hosts | `node test/no-deepseek-net.mjs --live` |

## Interface

Captures from the desktop build across light paper mode, warm dark mode, workspace panels, and Settings:

<table>
  <tr>
    <td width="50%"><img src="docs/images/light-session.png" alt="Session in light mode"></td>
    <td width="50%"><img src="docs/images/task-panels.png" alt="Workspace side panels"></td>
  </tr>
  <tr>
    <td><strong>Session transcript (Light).</strong> Structured tool cards, Markdown rendering, and Geist ink controls.</td>
    <td><strong>Side panels.</strong> Workspace files, terminal, Trace ledger, C2 Console, and Molecullage beside the chat.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/dark-home.png" alt="Home screen in dark mode"></td>
    <td width="50%"><img src="docs/images/light-settings-models.png" alt="Models configuration in Settings"></td>
  </tr>
  <tr>
    <td><strong>Home (Dark).</strong> Warm #171614 palette selectable alongside Light and System.</td>
    <td><strong>Models.</strong> Connect Muse Code, Google AI Ultra, A2API, Anthropic, OpenAI, and Vertex AI routes.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/light-settings-general.png" alt="General settings"></td>
    <td width="50%"><img src="media/intro-poster.png" alt="Startup cube intro"></td>
  </tr>
  <tr>
    <td><strong>General settings.</strong> Theme selector, appearance controls, and 0.8.0 version row.</td>
    <td><strong>Startup sequence.</strong> Immediate window reveal with skippable 7.4 s AS cube intro.</td>
  </tr>
</table>

Five additional workflow recordings live in [`media/`](media/README.md): [`media/gates.gif`](media/gates.gif), [`media/ranking.gif`](media/ranking.gif), [`media/better.mp4`](media/better.mp4), [`media/student.mp4`](media/student.mp4), and [`media/context.mp4`](media/context.mp4).

## Roadmap

Full phase proofs and recent agentic literature syntheses live in [`wiki/Roadmap.md`](wiki/Roadmap.md) and [`docs/ROADMAP.md`](docs/ROADMAP.md).

| Phase | Scope | Status in 0.8.0 | Verification |
|---|---|---|
| **0. Working basics** | Pure-Rust gateway (`native/arc-gateway-rs` serve and keeper modes), live SSE streaming, 240 s reasoning timeout, thought-signature store, 5x 429/503 retry, skippable intro. | Shipped | `test/build-check.mjs` |
| **1. Lean workbench** | Single-directory layout, Trace sidebar tab, reversible `~/.arc` home, 10-plugin + 10-binary rollback updater, unified VERSION (0.8.0). | Shipped | `scripts/version-sync.mjs`, `plugins/arc-core/test/updater.test.mjs` |
| **1b. Interactive C2 console** | Five Console views (Research, Memory, Figures, Prose, Status), standalone Releases, and Settings Browser-OAuth (Muse Code, Google AI Ultra, A2API, Cammut). | Shipped | `plugins/arc-core/test/ui-panel.test.mjs` |
| **2. Memory and 1M index** | Five-label policy, fail-closed R007 and 6+4 PAN redaction, SHA-256 write-once 1M Library reader, supersession linking, Platt router. | Shipped | `plugins/arc-core/test/library-index.test.mjs` |
| **3. Verification engine** | `hoh_propose`/`freeze`/`gate`/`verify`/`decide`/`research`, 10-family cross-family isolation, 524,288-state Change Tree, transitive claim graph, 13-state task transitions. | Shipped | `plugins/arc-hoh/test/hoh.test.mjs` |
| **4. Studios and open web** | Molecullage studio, Mermaid diagram engine, A2API quota bridge, tiered web crawler, ArXloit Core, RedRoom guardrail door, two-band prose gate. | Shipped | `plugins/arc-web-crawler/test/crawler.test.mjs` |
| **5. Benchmark proof** | Startup baseline (`tools/measure-start.mjs`), `tools/bench-runner.mjs`, and calibrated cross-family `tools/science-bench.mjs`. | Shipped | `test/science-bench.test.mjs` |
| **6. Pure-Rust workspace** | Eight pure-Rust MIT crates (nine binaries), five-target CI matrix (macos-15), Companion Wizard, GitHub Release workflow. | Shipped | `test/rust-workspace.test.mjs` |
| **7. Formal kernel & Crew** | Lean 4 v4.34.1 specifications (`lean/ArcValidators.lean`, `lean/ArcCheckers.lean`), banned-axiom gate, eight Crew roles, integrator commit guard. | Shipped | `plugins/arc-hoh/test/formal.test.mjs` |
| **8. Agentic SOTA (Nov-Dec 2026)** | PACE equal-compute parity, leakage-free conformal bands, untrusted-subagent taint lattice, TTL writable-role file leases, `/muse` + `/gpt` T3 routing, enterprise doctor (`tools/doctor.mjs`). | Shipped | `test/doctor.test.mjs` |

## Governance and security

| Resource | Purpose |
|---|---|
| [Changelog](CHANGELOG.md) | Release history from 0.1.0 through 0.8.0 |
| [Security policy](SECURITY.md) | Private vulnerability reporting and threat boundaries |
| [Contributing](CONTRIBUTING.md) | Patch rules, spawn audit, and pre-push checks |
| [Code of conduct](CODE_OF_CONDUCT.md) | Community standards |
| [Citation](CITATION.cff) | Machine-readable citation metadata for 0.8.0 |
| [Wiki](wiki/Home.md) | Architecture notes, model routing, Cammut setup, and troubleshooting |

## Limits

- Automated live desktop checks and installer packaging target Windows x64; Companion Wizard supports cross-target Rust builds.
- User data lives in `~/.arc` (override with ARC_HOME). First install copies legacy data while keeping the original directory intact for rollback.
- Internal CSS variable prefixes and third-party model identifiers remain unchanged for runtime compatibility.
- The pure-Rust gateway (127.0.0.1:7424, keeper 127.0.0.1:7423) and Cammut server run as separate local processes.

## Citation

If you use Arc Harness in research or software engineering work, cite [CITATION.cff](CITATION.cff):

```bibtex
@software{arc_harness_2026,
  title   = {Arc Harness: a desktop AI harness that never grades its own work},
  author  = {{Danil Kotelnikov}},
  version = {0.8.0},
  year    = {2026},
  url     = {https://github.com/danilkotelnikov/Arc-Science},
  license = {MIT}
}
```

## Credit

Arc Harness builds on [DeepSeek Harness](NOTICE.md) 0.2.1-rc.5 under the MIT License. Arc Harness is an independent open-source project with its own versioning (0.8.0) and operates independently of the upstream publisher.

Code in this repository is licensed under MIT ([LICENSE](LICENSE)). Geist and Geist Mono are licensed under the SIL Open Font License 1.1 ([`THIRD_PARTY_LICENSES/`](THIRD_PARTY_LICENSES/)). The AS cube emblem is excluded from the MIT grant, as noted in [NOTICE.md](NOTICE.md).
