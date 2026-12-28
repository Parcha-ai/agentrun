---
packages: @parcha/agentrun
kind: fix
---
Leaving `agentrun claude`, or its run ending while the terminal is open, no longer shows Claude Code's `claude --cloud session_…` hint, which cannot reach the run. The command to attach again is the CLI's own.
