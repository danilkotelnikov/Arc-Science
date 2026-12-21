# Arc Harness Roadmap

Canonical repository roadmap synchronized with [`wiki/Roadmap.md`](../wiki/Roadmap.md) at version `0.8.0` (`21.XII.2026`) and audited automatically by `npm run doctor` and `arc doctor`.

## Phase matrix (`0.8.0`)

| Phase | Deliverable | Modules | Automated gate |
|---|---|---|---|
| Phase 0 | Loopback Rust gateway (`127.0.0.1:7424`), `run` keeper (`127.0.0.1:7423`), live SSE streaming, 240 s reasoning timeout, `thought_signature` store, and 7.4 s skippable intro | `native/arc-gateway-rs/`, `plugins/arc-theme/` | `cargo test -p arc-gateway-rs` |
| Phase 1 | Single-directory layout, Trace sidebar, reversible `~/.arc` home, journaled rollback updater across 10 plugins and 10 binaries, unified `VERSION` | `plugins/arc-core/lib/updater.js`, `native/arc-runtime/src/updater.rs` | `scripts/version-sync.mjs --check` |
| Phase 1b | Five-view C2 Console (`Research`, `Memory`, `Figures`, `Prose`, `Status`), standalone `Releases`, and `Settings` Browser-OAuth (`Muse Code`, `Google AI Ultra`, `A2API`, `Cammut`) | `plugins/arc-core/ui/`, `native/arc-ui/` | `cargo test -p arc-ui` |
| Phase 2 | Five-label memory policy, fail-closed `R007` and `6+4` PAN redaction, write-once SHA-256 1M Library index, supersession linking, TOFU SSH deploy state | `plugins/arc-core/lib/library-index.js`, `native/arc-kit-mcp/` | `cargo test -p arc-kit-mcp` |
| Phase 3 | HoH `propose`/`freeze`/`gate`/`verify`/`decide`/`research`, Change Tree `P1` to `P10`, Bayesian tree, transitive `depends_on` claim graph, Dawid-Skene, 13-state task transitions | `plugins/arc-hoh/lib/`, `native/arc-hoh-core/` | `cargo test -p arc-hoh-core` |
| Phase 4 | Ten built-in plugins (`arc-core`, `arc-hoh`, `arc-a2api`, `arc-web-crawler`, `arc-arxloit`, `arc-redroom`, `arc-molecullage`, `arc-mermaid`, `arc-theme`, `arc-mode`) and two-band prose gate | `plugins/arc-*/`, `native/arc-validators/` | `npm test` |
| Phase 5 | Startup timing baseline and headless calibrated cross-family science benchmark | `tools/measure-start.mjs`, `tools/bench-runner.mjs`, `tools/science-bench.mjs` | `test/science-bench.test.mjs` |
| Phase 6 | Eight pure-Rust MIT crates including `archer` (`donut-browser-daemon` and `donutbrowser`), five-target CI matrix, Companion Wizard, and GitHub Release bundler | `native/`, `tools/rust-dist.mjs`, `tools/release-bundle.mjs` | `tools/rust-dist.mjs --manifest-check` |
| Phase 7 | Lean 4 `v4.34.1` proofs (`ArcValidators.lean`, `ArcCheckers.lean`), banned-axiom checker, and eight Crew role contracts | `lean/`, `tools/lean-gate.mjs`, `plugins/arc-hoh/roles/` | `plugins/arc-hoh/test/formal.test.mjs` |
| Phase 8 | Nov-Dec 2026 agentic SOTA upgrades: PACE compute-parity meter, leakage-free conformal bands, `untrusted_subagent` taint lattice, TTL writable-role file leases, `/muse` and `/gpt` `T3` routing, and `arc doctor` | `plugins/arc-hoh/lib/{budget,intuition}.js`, `native/arc-cli/`, `tools/doctor.mjs` | `npm run doctor` |

## Verified recent agentic literature (`Oct-Dec 2026`)

| Identifier | Focus | Mechanism integrated in Arc Harness `0.8.0` |
|---|---|---|
| `arXiv:2612.27189` | Conformal prediction under calibration data leakage across 48 checkpoints | `conformalPredictionBand` and `conformal_quantile` strip `train`/`fine_tune`/leaked splits before finite-sample quantile calculation |
| `arXiv:2612.13801` | Eight-harness efficiency audit on 230 tasks (token, attention, leverage) | `evaluateComputeParity` caps operator attention turns and enforces quality non-inferiority per token |
| `arXiv:2612.10899` | Flexible multi-stage tool harness invocation (`Mathes`) | Dynamic MCP toolpack dispatch in `arc-runtime` and `arc-kit-mcp` outside rigid single-pass pipelines |
| `arXiv:2612.03504` | Executable coordination scripts (`COS`) | Deterministic scriptable gates (`tools/doctor.mjs`, `hoh_decide`, `arc-cli`) with inspectable control flow |
| `arXiv:2612.02442` | Minimal shell, agent-owned memory, and budget meter (`Freehand`) | `enforceSubagentCall` per-call `maxTokens` accounting paired with agent-managed Cammut Hindsight notes |
| `arXiv:2612.00604` | Continual learning under organizational rule drift (`CLEA`) | Write-time Jaccard supersession in `library-index.js` and stale-note invalidation on rule updates |
| `arXiv:2611.38998` | Node, edge, and graph multi-agent harness optimization (`MASH`) | Node-level role caps, edge-level taint joins, and graph-level 13-state `TASK_TRANSITIONS` validation |
| `arXiv:2611.33098` | Frontier-lead delegation of bounded easy subtasks (`Delegent`) | `STAGE0_ROLE_TABLE` tier routing (`T0` to `T3`) reserving frontier `T3` routes for formal and cross-family checks |
| `arXiv:2611.31205` | Asynchronous persistent group agents and conflict resolution (`ACAP`) | `FileLeaseTable` writable-role guard, TTL expiry, `sweepExpired`, and `releaseAllForAgent` crash recovery |
| `arXiv:2611.21056` | Evaluation-free structural mechanism integration (`Elite`) | Deterministic static and unit-level acceptance gates avoiding redundant benchmark overfitting loops |
| `arXiv:2611.20218` | Organizational engineering across 101 repositories and 26 roles (`SWE-CoWork`) | Explicit eight-role Crew contracts plus integrator-only commit enforcement (`assertIntegratorCommit`) |
| `arXiv:2611.18856` | Self-Improvement Memory (`SIM`) across model and benchmark shifts | Cammut `cammut.sim/1` episode distillation (`C = I * V >= 0.60`) and HoH gate carry-over retention |
| `arXiv:2611.17883` | Response manipulation attacks and secure aggregation (`ReMA`, `SecMAS`) | `untrusted_subagent` (`UntrustedSubagent`) taint level requiring cross-family verification before exit |
| `arXiv:2611.17610` | Parity-Aware Compute Evaluation across multi-agent claims (`PACE`) | Directional equal-compute parity gate rejecting wasteful multi-agent fan-out (`fail_compute_parity`) |
| `arXiv:2611.17440` | Action-level analysis of 143,209 coding-agent trajectories | `MAX_CYCLES = 3` anti-thrashing HoH cycle cap and `hoh_research` non-repeating probe credit rules |
| `arXiv:2611.15754` | Co-optimizing multi-agent interaction protocols (`MultiLoop`) | Paired builder/checker routing (`pairBuilderAndChecker`) jointly minimizing total pair cost across 10 families |
| `arXiv:2611.14009` | Pre-training-aligned file-native memory operations (`CAMP-II`) | Hash-chained JSONL file ledgers (`ledger.jsonl`, `research/*.jsonl`) and plain Markdown role/skill files |
| `arXiv:2611.11455` | Neighbor-file vulnerability propagation in coding agents | Single-directory compaction in `ArcHarnessApp` omitting retired Go, AGPL, and dead script trees |
| `arXiv:2610.34577` | Separating deterministic verification from LLM self-grading | `decideGate` binds exact SHA-256 command digests and frozen candidate hashes before cross-family sign-off |
