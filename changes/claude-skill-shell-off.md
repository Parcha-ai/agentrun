---
packages: @parcha/agentrun-harness-claude
kind: fix
---
The Claude CLI never runs a skill's inline shell: every session starts it with the `disableSkillShellExecution` setting, so an inline `` !`command` `` in a skill's body, which the CLI would run in its own process on the host rather than through the session's tools, is replaced with a placeholder when the skill loads. Before, the pinned CLI put such a command to its Bash permission check, which refused it and failed the whole load; now the skill loads, with `[shell command execution disabled by policy]` where the command was.
