---
packages: @parcha/agentrun-serve
kind: fix
---
When another runner takes over a run held open between turns, Claude Code, Codex and Pi clients have 30 seconds to reconnect before the run completes.
