---
packages: @parcha/agentrun-harness-claude
kind: fix
---
The Claude CLI never runs a skill's own commands on the host. A skill's inline `` !`command` `` and a command hook in its front matter would each run in the CLI's own process, outside the session's tools, and a model that edits its run's skills could write either.
- Every session starts the CLI with the `disableSkillShellExecution` and `disableAllHooks` settings. An inline command is replaced with `[shell command execution disabled by policy]` when the skill loads; before, the pinned CLI refused it at its Bash permission check, which failed the whole load. No command hook runs. The adapter's own hooks (its SDK callbacks) run as before.
- The CLI is handed each `SKILL.md` with a front matter of its `name` and `description` alone, then its body as written. Every other key (`hooks`, `allowed-tools`, `model`, `context` and the rest) is dropped. The skill's other files are handed over unchanged. The description is read with a strict YAML parse: core schema, no tags, no aliases, no duplicate keys, at most 64 KiB. A front matter that does not parse cleanly, or whose `name` and `description` are not both strings, gives an empty description; the original front matter never reaches the CLI.
