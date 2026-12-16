# arc-runtime

Clean-room Rust runtime crate (`arc-runtime` v0.7.0) for the Arc Harness.

## Limits (R4a)
- **Included:** Crew scheduler and file leases, cross-family verdict checks, subagent token budget enforcement, sandbox profile inspection and command validation, headless benchmark runner (`--self-test`), minimal ACP JSON-RPC stdio skeleton, and model adapter routing registry.
- **Deferred:** Live provider HTTP streaming, OS kernel sandbox enforcement (Landlock/seccomp/Seatbelt/Job Objects at runtime), and full Zed/JetBrains ACP protocol methods remain for later milestones.