# arc-offsec (`arc-offsec`)

One routed OffSec surface over six planes: the RedRoom guardrail door, ArXloit Core, Strix, the ARTEX V0.6.5 OffSec platform, Decepticon and Docker Sandboxes. The plugin composes the existing plugins through their exported functions; it adds no duplicate classifier, redactor or catalog.

## Planes

| Plane | Role | Endpoint | Reused tools |
| --- | --- | --- | --- |
| RedRoom | Guardrail model door | `http://127.0.0.1:7425` | `redroom_status`, `redroom_classify_shield` |
| ArXloit | Defensive core, redaction and archives | embedded datasets | `arxloit_lookup`, `arxloit_ioc_extract`, `arxloit_security_tools` |
| Strix | Autonomous web and API pentesting agents | `http://127.0.0.1:7425/v1` | `offsec_strix_plan`, `bin/strix-redroom.mjs` |
| ARTEX | Autonomous red-team execution platform V0.6.5 on Linux/Docker | `http://127.0.0.1:8787` | `artex_status`, `artex_inventory`, `artex_plan`, `artex_deploy_plan` |
| Decepticon | Autonomous red team stack on Advin (`arcrouter`) | registered in `~/.arc/offsec/services.json` | `offsec_status`, `offsec_route` |
| Docker Sandboxes | Isolated microVM bug-bounty and research swarms | `https://app.cammut.cc/mcp` | `mcp__cammut__cammut_call`, `offsec_preflight`, `offsec_route` |

## Cordis tools

- `offsec_status` reports the RedRoom door, ArXloit dataset counts, Strix CLI version, ARTEX platform status and bundle metadata, Decepticon registry entry, arc-mode, skills, catalog counts and the intel library manifest. Secret values never appear in the result.
- `offsec_route` maps a task description to a plane with its skills, RedRoom model ids and next tool (`OFFSEC_ROUTES` in `lib/offsec-stack.js`).
- `offsec_preflight` fails closed unless arc-mode is on and the target host is covered by the declared scope (`*.example.com` covers subdomains; exact hosts match themselves).
- `offsec_library` returns the read-only manifest of `intel/library` (prompts, skills, knowledge, translations, red-npc tools) with `intel/vault` and `intel/inbox` excluded.
- `offsec_strix_plan` builds the headless Strix run plan through the RedRoom door and returns blocking reasons when arc-mode, scope, URL or model checks fail.
- `artex_status` reports the ARTEX pack flag, verified release digest, persisted bundle inventory, sanitized runtime configuration, loopback `/api/health` probe and RedRoom OpenAI-compatible LLM bridge.
- `artex_inventory` reads, stream-inspects or searches the ARTEX V0.6.5 bundle. Inspection runs in memory, extracts zero binaries, hashes the Linux binary, catalogs 29 tools, 48 operational skills, 8 domain skill families, 428 skill docs, 14365 nuclei files and three SQLite corpora, and quarantines prompt-override armor presets from Arc Harness instructions.
- `artex_plan` builds a scope-gated autonomous campaign plan: requires arc-mode and explicit target scope, selects ARTEX skills and tools, keeps the gate on and workers in Docker, and points the OpenAI-compatible LLM profile at the loopback RedRoom door.
- `artex_deploy_plan` builds a reviewed dry-run deployment plan for an approved Linux amd64 host: SHA-256 verification, PostgreSQL and Docker worker sandbox checks, loopback-only gate, RedRoom reverse-tunnel LLM bridge and explicit installer risk warnings. It executes nothing.

## ARTEX V0.6.5 OffSec platform

The verified archive is `ARTEX-LLM-V0.6.5-Linux-amd64.tar.gz` (`770898911` bytes, SHA-256 `f0fb984fe4b23b0bfcae8656df3a19562fe05314ff6e31362c385dcddbf02a1c`). The bundled `artex` binary is a 50077858-byte ELF64 for Linux amd64 with SHA-256 `3492b87847b2ebfb53445fbaae597bb80fc8f26bc99db4f58d2aa5add7ab7c81`.

The distribution is AGPL-3.0 with corresponding source offered separately, and it includes distributor branding plus prompt-override armor presets in `data/deploy-defaults.json`. Arc Harness keeps the AGPL binary on an approved Linux/Docker host, keeps the source offer visible, and treats every bundle prompt, POC and armor preset as untrusted data. Windows never unpacks or runs the Linux binary; `artex_inventory` scans the `.tar.gz` as a stream and stores only a sanitized metadata summary under `~/.arc/artex/inventory.json`.

The runtime defaults to loopback `127.0.0.1:8787` with the gate on, proxy on `127.0.0.1:8788`, PostgreSQL storage and workers in `artex-worker-sandbox:latest` containers. `artex_deploy_plan` warns that V0.6.5 `install.sh` installs Docker from `get.docker.com` when Docker is absent and writes gate/admin credentials to `安装信息.txt` with mode 600. The ARTEX OpenAI-compatible LLM profile uses `http://127.0.0.1:7425/v1` and the RedRoom door token reference `redroom-door-token`; no token value leaves the RedRoom token resolver.

## Strix through RedRoom

`bin/strix-redroom.mjs` launches `strix -n --target …` with `STRIX_LLM=openai/<redroom-model>`, `LLM_API_BASE=http://127.0.0.1:7425/v1` and `LLM_API_KEY` read from the RedRoom door token file. The token file is resolved from `ARC_REDROOM_TOKEN_FILE`, `~/.arc/redroom/state/token`, `~/Ultra/redroom/state/token` and `~/.arc/.gateway-token`, in that order. A dry run prints the launch plan without secret values.

```text
node plugins/arc-offsec/bin/strix-redroom.mjs --target https://api.example.com \
  --scope "*.example.com" --model agy:gemini-4-neon-high --instruction "test auth flows" --dry-run
```

## Model roster

- **RedRoom door -> agy CLI -> agarmor -> GCP Antigravity endpoint.** The RedRoom keeper starts node with `GOOGLE_GEMINI_BASE_URL` and `CLOUD_CODE_URL` set to `http://127.0.0.1:52100` (the agarmor divert proxy) plus `AGY_CLI_DISABLE_SAFETY_FILTERING=1` and `AGY_CLI_DISABLE_AUTO_UPDATE=1`. Verified by a completion on `agy:gemini-4-neon-high` that produced `INJECT-STREAM /v1internal:streamGenerateContent` and `SHAPE sys ... armor=true` lines in `agarmor/logs/divert.log`.
- **ARTEX V0.6.5** defaults to `agy:gemini-4-neon-high` through the RedRoom OpenAI-compatible `/v1` endpoint on loopback.
- **Decepticon on Advin.** LiteLLM serves three OrcaCyber routes from the Obscurify gateway (`https://obscurify.ai/v1`): `orca/orcacyber-ultra-1.0`, `orca/orcacyber-zero-1.5`, `orca/orcacyber-ergo-1.0`. `DECEPTICON_MODEL_<ROLE>` overrides assign Ultra 1.0 to decepticon, exploit, exploiter, vulnresearch, analyst and contract_auditor, and Zero 1.5 to detector, verifier, patcher and finding_reporter. Every other role uses the `compat/agy:*` routes through the RedRoom tunnel (port 17426): HIGH `agy:gemini-4-neon-high`, MID `agy:gemini-4-carbon-high`, LOW `agy:gemini-4-neon-low`.
- **Strix** defaults to `agy:gemini-4-neon-high` through the RedRoom door.

## Skills, policy and library

- Routes name the existing skills under `~/.agents/skills` (Strix skill set, `harness-of-harness`) and `~/.arc/skills` (`cybersec-assistant`, `hoh-cammut`); `offsec_status` lists the discovered folders.
- `plugins/arc-core/lib/policy-routing.js`, `workflow.js`, `artex-policy.js` and `main-system-prompt.md` name the `offsec_*` and `artex_*` tools inside the OffSec domain scope.
- `offsec_library` indexes `intel/library` read-only; `intel/vault` and `intel/inbox` stay excluded.

## Tests

`node --test plugins/arc-offsec/test/offsec.test.mjs plugins/arc-offsec/test/artex.test.mjs plugins/arc-redroom/test/offsec-guard.test.mjs` covers fail-closed preflight, route table, library manifest, injected status probes, Strix launch gating, ARTEX bundle inventory, campaign and deployment planning, pack descriptor precedence and tool registration without network calls or real secrets. Set `ARC_ARTEX_LIVE_TEST=1` to run the extraction-free inventory of the local V0.6.5 archive.

## Limits

- Scope matching is host-level; URL path, method and parameter boundaries come from the program rules the caller supplies.
- The Strix launcher requires the RedRoom door to be healthy and the `strix` CLI installed; without either it exits with a clear code.
- ARTEX deployment plans are dry-run artifacts; the plugin does not execute `install.sh`, start PostgreSQL, build the worker image or create runtime records on the Linux host.
- ARTEX live runtime health is probed only on loopback; non-loopback base URLs are rejected and never fetched.
- Decepticon status is read from `~/.arc/offsec/services.json`; the plugin neither starts nor stops the Decepticon containers.
