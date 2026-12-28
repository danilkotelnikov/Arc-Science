# Arc Harness Roadmap

Canonical repository roadmap synchronized with [`wiki/Roadmap.md`](../wiki/Roadmap.md) at version `1.0.0` (`28.XII.2026`) and audited automatically by `npm run doctor` and `arc doctor`.

## Phase matrix (`1.0.0`)

| Phase | Deliverable | Modules | Automated gate |
|---|---|---|---|
| Phase 0 | Loopback Rust gateway (`127.0.0.1:7424`), `run` keeper (`127.0.0.1:7423`), live SSE streaming, 240 s reasoning timeout, `thought_signature` store, and 7.4 s skippable intro | `native/arc-gateway-rs/`, `plugins/arc-theme/` | `cargo test -p arc-gateway-rs` |
| Phase 1 | Single-directory layout, Trace sidebar, reversible `~/.arc` home, journaled rollback updater across 11 plugins and 10 updater binary entries (9 workspace binaries plus `arc-gateway` keeper alias), unified `VERSION` | `plugins/arc-core/lib/updater.js`, `native/arc-runtime/src/updater.rs` | `scripts/version-sync.mjs --check` |
| Phase 1b | Five-view C2 Console (`Research`, `Memory`, `Figures`, `Prose`, `Status`), standalone `Releases`, and `Settings` Browser-OAuth (`Muse Code`, `Google AI Ultra`, `A2API`, `Cammut`) | `plugins/arc-core/ui/`, `native/arc-ui/` | `cargo test -p arc-ui` |
| Phase 2 | Five-label memory policy, fail-closed `R007` and `6+4` PAN redaction, write-once SHA-256 1M Library index, supersession linking, TOFU SSH deploy state | `plugins/arc-core/lib/library-index.js`, `native/arc-kit-mcp/` | `cargo test -p arc-kit-mcp` |
| Phase 3 | HoH `propose`/`freeze`/`gate`/`verify`/`decide`/`research`, Change Tree `P1` to `P10`, Bayesian tree, transitive `depends_on` claim graph, Dawid-Skene, 13-state task transitions | `plugins/arc-hoh/lib/`, `native/arc-hoh-core/` | `cargo test -p arc-hoh-core` |
| Phase 4 | Eleven built-in plugins (`arc-core`, `arc-hoh`, `arc-a2api`, `arc-web-crawler`, `arc-arxloit`, `arc-redroom`, `arc-offsec`, `arc-molecullage`, `arc-mermaid`, `arc-theme`, `arc-mode`) and bilingual EN/RU prose and contradiction gate | `plugins/arc-*/`, `native/arc-validators/` | `npm test` |
| Phase 5 | Startup timing baseline, headless calibrated cross-family science benchmark, and `PACE` equal-compute trajectory benchmark (`arXiv:2611.17610`) | `tools/measure-start.mjs`, `tools/bench-runner.mjs`, `tools/science-bench.mjs`, `native/arc-runtime/src/bench.rs` | `test/science-bench.test.mjs`, `arc pace-bench --json` |
| Phase 6 | Eight pure-Rust MIT crates including `archer` (`donut-browser-daemon` and `donutbrowser`), five official release target triples (`tier: 'release'`, with RISC-V and Intel macOS tagged `tier: 'source-only'` in Companion Wizard), and GitHub Release bundler | `native/`, `tools/rust-dist.mjs`, `tools/release-bundle.mjs`, `wizard/server.mjs` | `tools/rust-dist.mjs --manifest-check` |
| Phase 7 | Lean 4 `v4.34.1` proofs (`ArcValidators.lean`, `ArcCheckers.lean`), banned-axiom checker, and eight Crew role contracts | `lean/`, `tools/lean-gate.mjs`, `plugins/arc-hoh/roles/` | `plugins/arc-hoh/test/formal.test.mjs` |
| Phase 8 | Nov-Dec 2026 agentic SOTA upgrades: PACE compute-parity meter, leakage-free conformal bands, `untrusted_subagent` taint lattice, TTL writable-role file leases, `/muse` and `/gpt` `T3` routing, Archer Skydive native computer use, Arc Donut pure-Rust CDP browser engine, 22 OFFSITE.DARK tools + 13 ArXloit archives + Dark Web Informer IOC feed, ARTEX V0.6.5 OffSec platform integration, always-on zero-guess Policy dispatch, primary scientific delivery/gates, and `arc doctor` | `native/archer/src/{skydive,cdp,mcp}.rs`, `plugins/arc-redroom/lib/{redteam-stack,offsec-guard}.mjs`, `plugins/arc-offsec/lib/{offsec-stack,artex-stack}.js`, `plugins/arc-core/lib/{policy-routing,artex-policy,science-stack}.js`, `native/arc-cli/`, `tools/doctor.mjs` | `npm run doctor` |
| Phase 9 | Pi Roam capability acquisition (`28.XII.2026`): bounded Code Mode broker, nested `PlacesAuthority`, dual-surface `SessionWorkerSupervisor`, redacted `TerminalKeeper`, generation-pinned `PluginApplyEngine`, redacted BM25/FTS5 session search and sanitized handoff, cookie-free HMAC-authenticated `RoamRelayState` live HTTP routing, `StartupCover`, `ReviewBatcher`, QR/token pairing card, sandboxed `WidgetHost`, and `HarnessDocsCatalog` | `native/arc-runtime/src/roam.rs`, `native/arc-kit-mcp/src/roam_search.rs`, `native/arc-gateway-rs/src/roam_relay.rs`, `native/arc-ui/src/roam_surface.rs`, `plugins/arc-core/lib/roam-stack.js`, `wizard/roam-relay.mjs` | `cargo test --workspace --locked`, `roam-stack.test.mjs`, `wizard.test.mjs`, `D-ROADMAP-06` |
| Phase 10 | Arc Harness `1.0.0` six-model standalone release (`28.XII.2026`): first-class support for `Astra`, `Muse`, `Laser Blue`, `Hinoki`, `Kimi`, and `Ergo`; `0.8.1` inventory reconciliation (`11` plugins, `10` updater binary entries, `5` official release targets); calibrated 3-family ML decision/memory models (`ResMLP-Gate`, `ConvAttention-Intent`, `SplineGBDT-MemoryEvo`); typed `COS`/`MASH` to `cammut.sim/1` distillation; semantic Docker Sandbox outcome classification and Windows Cyrillic path scope preflight; `256 MiB` bounded archive decoder (`ARCHIVE_LIMIT_EXCEEDED`); bilingual EN/RU prose and contradiction gates; and zero-Node standalone CLI/MCP verification | `plugins/arc-hoh/lib/{contract,rsi,gates,intuition,decision-models}.js`, `plugins/arc-offsec/lib/offsec-scope.js`, `plugins/arc-core/lib/{prose-gate,prose-voice,memory-policy,session-policy}.js`, `native/arc-cli/src/main.rs`, `native/arc-runtime/src/adapters.rs`, `tools/council-six.mjs`, `test/zero-node-standalone.test.mjs`, `test/ergo-campaign-replay.test.mjs` | `D-CAMPAIGN-07`, `D-RELEASE-08`, `zero-node-standalone.test.mjs`, `ergo-campaign-replay.test.mjs` |

## Six first-class models (`1.0.0`)

Arc Harness `1.0.0` integrates six canonical model families across JS and pure-Rust routing, HoH cross-family attestation, `ModelFamily` enum enforcement, and the R007-safe `tools/council-six.mjs` council runner:

| Model | Canonical family | Default route prefix / adapter | Primary role |
|---|---|---|---|
| `Astra` | `openai` | `openai/gpt-6.3-astra` (`obscurify` / `boundless` / `astra-agents.mjs`) | HoH formal gates, `PACE`, `COS`/`MASH` verification |
| `Muse` | `meta` | `muse-wonder-full-1.0` (`muse-agents.mjs` / `/v1/responses`) | Deep synthesis, science, and cross-family review |
| `Laser Blue` | `fortytwo` | `fortytwo/laser-blue` (`Provider::Fortytwo`) | Deep reasoning, systems engineering, and Rust/JS parity audits |
| `Hinoki` | `hinoki` | `hinoki/hinoki-offensive` / `aq/hinoki-ho1` (`Provider::Hinoki`) | Security and trust-boundary auditing |
| `Kimi` | `moonshot` | `boundless/moonshotai/kimi-k3.1-pro` (`Provider::Boundless`) | Memory evolution, compaction, and subagent routing |
| `Ergo` | `amazon` | `boundless/amazon/ergo` / `boundless/ergo-cyber` (`Provider::Boundless`) | OffSec scope preflight, Docker Sandbox classification, and replay |

## Verified recent agentic literature (`Oct-Dec 2026`)

| Identifier | Focus | Mechanism integrated in Arc Harness `1.0.0` |
|---|---|---|
| `arXiv:2612.27189` | Conformal prediction under calibration data leakage across 48 checkpoints | `conformalPredictionBand` and `conformal_quantile` strip `train`/`fine_tune`/leaked splits before finite-sample quantile calculation |
| `arXiv:2612.13801` | Eight-harness efficiency audit on 230 tasks (token, attention, efficiency) | `evaluateComputeParity` caps operator attention turns and enforces quality non-inferiority per token |
| `arXiv:2612.10899` | Flexible multi-stage tool harness invocation (`Mathes`) | Dynamic MCP toolpack dispatch in `arc-runtime` and `arc-kit-mcp` outside rigid single-pass pipelines |
| `arXiv:2612.03504` | Executable coordination scripts (`COS`) | Deterministic scriptable gates (`tools/doctor.mjs`, `hoh_decide`, `arc-cli`) and `distillCosMashSimCard` transcript capture |
| `arXiv:2612.02442` | Minimal shell, agent-owned memory, and budget meter (`Freehand`) | `enforceSubagentCall` per-call `maxTokens` accounting paired with agent-managed Cammut Hindsight notes |
| `arXiv:2612.00604` | Continual learning under organizational rule drift (`CLEA`) | Write-time Jaccard supersession in `library-index.js` and stale-note invalidation on rule updates |
| `arXiv:2611.38998` | Node, edge, and graph multi-agent harness optimization (`MASH`) | Node-level role caps, edge-level taint joins, graph-level 13-state `TASK_TRANSITIONS` validation, and `cammut.sim/1` distillation |
| `arXiv:2611.33098` | Frontier-lead delegation of bounded easy subtasks (`Delegent`) | `STAGE0_ROLE_TABLE` tier routing (`T0` to `T3`) reserving frontier `T3` routes for formal and cross-family checks |
| `arXiv:2611.31205` | Asynchronous persistent group agents and conflict resolution (`ACAP`) | `FileLeaseTable` writable-role guard, TTL expiry, `sweepExpired`, and `releaseAllForAgent` crash recovery |
| `arXiv:2611.21056` | Evaluation-free structural mechanism integration (`Elite`) | Deterministic static and unit-level acceptance gates avoiding redundant benchmark overfitting loops |
| `arXiv:2611.20218` | Organizational engineering across 101 repositories and 26 roles (`SWE-CoWork`) | Explicit eight-role Crew contracts plus integrator-only commit enforcement (`assertIntegratorCommit`) |
| `arXiv:2611.18856` | Self-Improvement Memory (`SIM`) across model and benchmark shifts | Cammut `cammut.sim/1` episode distillation (`C = I * V >= 0.60`, discard `< 0.30`, buffer `[0.30, 0.60)`) and HoH gate carry-over |
| `arXiv:2611.17883` | Response manipulation attacks and secure aggregation (`ReMA`, `SecMAS`) | `untrusted_subagent` (`UntrustedSubagent`) taint level requiring cross-family verification before exit |
| `arXiv:2611.17610` | Parity-Aware Compute Evaluation across multi-agent claims (`PACE`) | Directional equal-compute parity gate (`fail_compute_parity`) and deterministic `run_pace_benchmark` (`arc pace-bench --json`) |
| `arXiv:2611.17440` | Action-level analysis of 143,209 coding-agent trajectories | `MAX_CYCLES = 3` anti-thrashing HoH cycle cap and `hoh_research` non-repeating probe credit rules |
| `arXiv:2611.15754` | Co-optimizing multi-agent interaction protocols (`MultiLoop`) | Paired builder/checker routing (`pairBuilderAndChecker`) jointly minimizing total pair cost across canonical families |
| `arXiv:2611.14009` | Pre-training-aligned file-native memory operations (`CAMP-II`) | Hash-chained JSONL file ledgers (`ledger.jsonl`, `research/*.jsonl`) and plain Markdown role/skill files |
| `arXiv:2611.11455` | Neighbor-file vulnerability propagation in coding agents | Single-directory compaction in `ArcHarnessApp` omitting retired Go, AGPL, and dead script trees |
| `arXiv:2610.34577` | Separating deterministic verification from LLM self-grading | `decideGate` binds exact SHA-256 command digests and frozen candidate hashes before cross-family sign-off |
| `arXiv:2608.24898` | MCP-driven accessibility tree standardization for screen-reader and desktop agents (`MCP-ARIA`) | `native/archer/src/{desktop,skydive,mcp}.rs` maps Win32 and DOM controls to locale-invariant ARIA roles with snapshot-scoped tokens |
| `arXiv:2605.21470` | Agent JIT compilation for latency-optimizing multi-step web and UI planning | `SkydiveEngine::act` and `DonutBrowserEngine::act` execute multi-step plans and local hash/text waits in one Rust call |

## Roam capability acquisition

Nine mechanisms acquired from Earendil Pi Roam (`https://github.com/earendil-works/pi`, MIT license) with dual Rust and Node coverage across `1.0.0`:

| Capability | Surface | Rust module | Node module | Core invariant |
|---|---|---|---|---|
| Bounded Code Mode broker | Dual (Rust + Node) | `native/arc-runtime/src/roam.rs` (`CodeModeBroker`) | `plugins/arc-core/lib/roam-stack.js` (`createCodeModeBroker`) | Lazy `api(namespace)` discovery, step/byte/taint budgets enforced in `mcp_dispatch.rs`, terminal `ReturnVar` stop, monotone taint `0..=4`, `redact_text`, SHA-256 receipts, VM-realm bootstrap blocking host `.constructor` escapes |
| Nested Places authority | Dual (Rust + Node) | `native/arc-runtime/src/roam.rs` (`PlacesAuthority`) | `plugins/arc-core/lib/roam-stack.js` (`createPlacesAuthority`) | `Global -> Workspace -> Project -> Session` hierarchy, cycle rejection, private leaf blocks ancestor grants at depth 0, uniform `denied` error, timed elevation, unconditional `kept_stays` lock on `device_policy` |
| Worker supervision | Dual (Rust + Node) | `native/arc-runtime/src/roam.rs` (`SessionWorkerSupervisor`) | `plugins/arc-core/lib/roam-stack.js` (`createSessionWorkerSupervisor`) | Isolated child-process supervision (`CREATE_NO_WINDOW`), state-gated retries, crash to terminal receipt, explicit stop, idle hibernation |
| Terminal keeper | Dual (Rust + Node) | `native/arc-runtime/src/roam.rs` (`TerminalKeeper`) | `plugins/arc-core/lib/roam-stack.js` (`createTerminalKeeper`) | 16 KiB per-chunk cap, cross-chunk seam redaction, gap flag, `PlacesAuthority` read-checked `reconnect_authorized` |
| Generation-pinned plugin apply | Dual (Rust + Node) | `native/arc-runtime/src/roam.rs` (`PluginApplyEngine`) | `plugins/arc-core/lib/roam-stack.js` (`createPluginApplyEngine`) | Monotonic unique generation ids, pinned session lookup, rollback refusal on health failure, `restart_needed_files` reporting |
| Derived redacted search and handoff | Dual (Rust + Node) | `native/arc-kit-mcp/src/roam_search.rs` (`DerivedSessionIndex`) | `plugins/arc-core/lib/roam-stack.js` (`createSessionSearchIndex`) | Normalized allowlist of indexable kinds, pre-index redaction, transactional `rebuild`, optional `session_id` scoping; sanitized handoff carries zero permissions or elevations |
| Harness docs catalog | Dual (Rust + Node) | `native/arc-kit-mcp/src/roam_search.rs` (`HarnessDocsCatalog`) | `plugins/arc-core/lib/roam-stack.js` (`createHarnessDocsCatalog`) | Outline listing plus single-section read over `roam.docs_list` and `roam.docs_read` |
| Cookie-free HMAC relay | Dual (Rust + Node) | `native/arc-gateway-rs/src/roam_relay.rs` (`RoamRelayState`) | `wizard/roam-relay.mjs` | Live HTTP routes in `arc-gateway-rs`, RFC 2104 HMAC-SHA256 `PipeKeyProof`, SHA-256-keyed tokens bound to principal and workspace, offline and invite revocation, `GET`-safe invite preview, default-private port forwards blocking `7423`, `7424`, and `7430` |
| Startup cover, review batcher, widget host, pairing card | Dual (Rust + Node) | `native/arc-ui/src/{roam_surface,views,server}.rs` | `plugins/arc-core/lib/roam-stack.js` | `hello_generation` gating with `inert` state and 8000 ms fallback, `ReviewBatcher` rejecting stale `base_revision` with content-bound SHA-256, deterministic pure-Rust `render_roam_pairing_card` SVG/URI pairing card, hash-salted sandbox origins and `default-src 'none'` CSP |

## Rejected upstream patterns

Patterns inspected in Pi Roam and excluded from Arc Harness:

- Identity and guest cookies described in `radius-sharing.md`. Arc Harness enforces cookie-free channel-bound bearer tokens with offline revocation.
- External SaaS relay dependencies, persistent plaintext search copies of private reasoning or credentials, and unbounded code-mode execution.
- Auto-granted host elevation, silent permission transfer across session handoffs, and public-by-default port forwarding.
- Duplicate UI shells, external container orchestrators, and unpinned live plugin hot-patching.

## Full-scale milestone plan

Executed through campaign `D-20261228-02` on `28.XII.2026`:

- `0.8.1` Reconciliation and parity hardening: Reconciled 9 workspace binaries against 10 updater binary entries (`arc-gateway` alias), 11 built-in plugin directories (including `arc-offsec`), and 5 official release CI triples (`tier: 'release'`, with RISC-V and Intel macOS labeled `tier: 'source-only'` in Companion Wizard `RELEASE_TARGETS`). Verified `D-ROADMAP-06` and `D-CAMPAIGN-07`.
- `0.8.2` to `0.8.5` Runtime deepening: Wired `roam_relay` HTTP routes inside `arc-gateway-rs`, connected `SessionWorkerSupervisor` and `TerminalKeeper` to live child streams (with Node duals in `roam-stack.js`), surfaced `StartupCover` and `ReviewBatcher` inside `arc-ui` view state, and enforced `CodeModeBroker` budgets in `mcp_dispatch.rs`.
- `0.9.0` Collaborative workspace release: Shipped deterministic `run_pace_benchmark` (`arc pace-bench --json`, `arXiv:2611.17610`), typed `COS`/`MASH` to `cammut.sim/1` episode distillation (`distillCosMashSimCard` and `distill_cos_mash_sim_card`), and pure-Rust QR/token relay pairing cards (`render_roam_pairing_card`).
- `1.0.0` Pure-Rust standalone release: Delivered zero-DSH, zero-Node standalone executables (`arc`, `archer`, and workspace crates) verified by `test/zero-node-standalone.test.mjs`, `arc doctor` (`D-CAMPAIGN-07`, `D-RELEASE-1_0`), `tools/doctor.mjs` (`D-RELEASE-08`, `24/24`), six first-class models (`Astra`, `Muse`, `Laser Blue`, `Hinoki`, `Kimi`, `Ergo`), bilingual EN/RU prose and contradiction gates, and locked reproducible builds across all five official release targets.

## Limits

- External Windows Authenticode and Apple notarization signing certificates await operator CI secrets (`unsigned_awaiting_ci_certs`).
- Out-of-process scientific engines (Python, Chromium, Blender, ChimeraX) remain external MCP toolpacks gated by R009 consent.
- Live remote SSH deployment execution and paid third-party model probes require operator credentials outside unit tests.
