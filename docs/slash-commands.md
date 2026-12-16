# Arc Harness workflow slash commands

Version: 0.8.0-alpha.1.

Arc Harness keeps one policy layer for every model and every harness adapter. The policy is parsed before a task enters the model loop and is attached to the task as a structured instruction. Persistent flags are also injected into later system prompts.

## Command surface

| Command | Purpose | Syntax |
| --- | --- | --- |
| `/workflow` | Parse flags, persist them, or send a task with the effective policy | `/workflow [--flags] [task]` |
| `/persistent` | Persist the selected flags for later messages | `/persistent [task]` |
| `/swarm` | Use builder, reviewer, and QA roles over one evidence ledger; pre-QA is mandatory | `/swarm [task]` |
| `/preqa` | Require deterministic checks and an independent review before delivery | `/preqa [task]` |
| `/plan` | Write a short executable plan first, then execute step by step with measured checks | `/plan [task]` |
| `/free` | Run an approved plan without redundant routine confirmation; safety boundaries stay active | `/free [task]` |
| `/defsec` | Defensive security scope: hardening, detection, audit, safe verification | `/defsec [task]` |
| `/offsec` | Authorized offensive security scope within explicit target boundaries | `/offsec [task]` |
| `/science` | Scientific scope: hypotheses, controls, sources, measurements, uncertainty, limits | `/science [task]` |

Run `/workflow clear` to clear persistent flags. Run `/workflow --persist --flags` to store flags without sending a task. A shortcut without task text stores that flag persistently; a shortcut with task text sends the task immediately with the flag.

## Flags

- `--persistent`: store the selected flags in `~/.arc/workflow/state.json`; later messages receive the same policy in the system prompt.
- `--swarm`: multi-agent workflow. Assign explicit builder, reviewer, and QA roles; share one evidence ledger; keep one writer per file; the independent reviewer checks the builder result.
- `--preqa`: mandatory pre-QA gate. Run tests or deterministic checks before delivery, use a different model family for independent review where available, and report a skipped check as unmet.
- `--plan`: write a short executable plan before acting, then execute it step by step; every step needs a measurable check.
- `--free`: execute the approved plan freely without asking for redundant confirmation on routine steps. Safety boundaries, scope, budgets, and pre-QA stay active.
- `--defsec`: defensive security scope.
- `--offsec`: authorized offensive security scope. State the target boundary, validation steps, and safe rollback.
- `--science`: scientific workflow with hypotheses, controls, sources, measurements, uncertainty, and honest limits.

`--no-persistent`, `--no-swarm`, `--no-preqa`, `--no-plan`, `--no-free`, `--no-defsec`, `--no-offsec`, and `--no-science` clear one boolean flag. `persist` is accepted as an alias of `persistent`.

## Conflict rules

1. `--defsec`, `--offsec`, and `--science` are mutually exclusive in one command. Supplying more than one returns an error and changes nothing.
2. `--swarm` implies `--preqa`. Supplying `--no-preqa` with `--swarm` is an error.
3. `--plan` and `--free` are compatible: the plan is written first, then executed under the free-execution policy.
4. Unknown flags return an error before any task is sent.
5. Persistent flags merge into a later task, while flags on the task override the persistent value for that message only. A task that conflicts with persistent scope returns an error instead of silently mixing scopes.
6. `--free` does not disable pre-QA, safety rules, target scope, or budget limits.
7. Attachments and command text follow the normal slash-command attachment rules; flags are parsed only before the task text. Use `--` to stop flag parsing when the task itself begins with `--`.

## Examples

```text
/workflow --persistent --swarm --preqa --plan --defsec Audit the local service endpoints
/workflow --plan --science --free Reproduce the figure 3 ablation and propose acceptance checks
/workflow --offsec --swarm Validate the authorized authentication flow within the stated scope
/workflow --persistent --plan --free
/workflow clear
```

The effective flag list is attached to the task and, for persistent mode, is rendered into the system prompt under `arc-workflow:policy`. The same policy is intended to be enforced by the harness, not merely suggested to the model: the deterministic queue, capture, scope, and review layers remain authoritative.

## Design basis

The command taxonomy follows the common patterns in Codex CLI, Google Antigravity, Claude Code, Gemini CLI, OpenHands, Aider, Cline, Roo Code, OpenCode, Continue, Goose, and Decepticon: leading command syntax, orthogonal policy slots, atomic conflict rejection, persistent versus one-message scope, mandatory verification under multi-agent work, and explicit domain scope for security and science. The Arc Harness implementation keeps the runtime policy text explicit and testable in `plugins/arc-core/lib/workflow.js`.
