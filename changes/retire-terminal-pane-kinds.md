---
packages: repo
kind: breaking
---
Breaking change. The `pi`, `claude` (Claude Code) and `agy` pane kinds, their attach routes and their CLI commands have been removed. Stop any live panes of these kinds before upgrading. Use regular runs for these harnesses. For a Codex pane, use `agentrun codex` or set `pane` to `codex`.
