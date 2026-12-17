---
packages: @parcha/agentrun-serve
kind: fix
---
Shared servers now check filesystem support before opening a Codex, Claude Code or agy pane. Use a runner with a compatible kernel and matching `agentrun-jail`. Owner-only servers retain their local fallback.
