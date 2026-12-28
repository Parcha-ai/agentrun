---
packages: @parcha/agentrun
kind: fix
---
The connection a terminal opens to its run (`agentrun codex`, `agentrun claude`, `agentrun pi` and the others) names the CLI in its `User-Agent`, as the CLI's other requests do.
