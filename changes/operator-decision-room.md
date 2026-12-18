---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
Operator Jev decisions and MCP result checks can retry when another call temporarily holds the available budget. The tool has already run, so retry only reads. Provider spend recorded in the run journal draws on that provider’s allowance once, leaving the remaining shared budget available for decisions.
