# Arc Mode

Adds the Advanced page to Settings, with the Arc Harness mode switch and the list of what the mode contains.

## Purpose

Arc Mode lets you turn the written rules on or off in this app. It shows what is installed, so the mode can be checked on one page.

## Policy

- The switch is off by default, and a missing or broken state file reads as off.
- While the switch is on, `shared/rules/common.md` goes into every system prompt of this app.
- The hooks and skills in the list run in Claude Code. The plugin reads their list and never writes their settings.
- The page shows no benchmark results and no estimated gain.

## Data

| File | Use |
|---|---|
| `~/.arc/arc-mode/mode.json` | Holds the switch. The plugin reads and writes it. |
| `~/.claude/settings.json` | Read only. Only hook names, events and home-relative paths leave the host. |
| `~/.claude/skills` | Read only. Gives the skill names. |
| `~/arc-harness/shared/rules/common.md` | Read only. Gives the written rules. |

`ARC_HOME`, `CLAUDE_CONFIG_DIR` and `ARC_HARNESS` move these folders.

## Failure behaviour

A file that cannot be read gives an empty list. A failed save shows an error, and the switch keeps its old position.
