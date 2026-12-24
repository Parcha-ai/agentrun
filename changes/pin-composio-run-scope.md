---
packages: @parcha/agentrun-serve
kind: fix
---
New per-run Composio bindings stay with the run's workspace and saved Composio server, even when a launch is copied. Existing accounts need no reconnection.
