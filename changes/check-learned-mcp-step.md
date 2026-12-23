---
packages: @parcha/agentrun-serve
kind: fix
---
The runner now checks that each MCP call using a learned workflow's approval matches a step in the selected workflow. A direct denial takes precedence. Maps over lists available only from earlier results cannot inherit that approval.
