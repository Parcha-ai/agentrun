---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-dsl
kind: fix
---
Operator Jev decisions and MCP result checks can retry when another call temporarily holds the available budget. A workflow decision refused with `operator_jev_ceiling` is unsent and books $0 against the run cap. For an MCP result check the tool has already run, so retry only reads. Provider spend recorded in the run journal draws on that provider’s allowance once, leaving the remaining shared budget available for decisions.
