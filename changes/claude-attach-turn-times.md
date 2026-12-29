---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun, @parcha/agentrun-serve
kind: fix
---
Show real thinking and turn durations in Claude Code when attached to a hosted run: pass each transcript line's timestamp through history so joined history shows real thinking durations instead of 1s, and report live turn `duration_ms` from when the turn began for the user when that wait is longer than the model's own time.
