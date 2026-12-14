---
packages: @parcha/agentrun-serve
kind: feature
---
MCP clients that declare the Tasks extension can follow a slow `computers_start` with `tasks/get`. The result gives the computer that came up or a tool error. All twelve `computers_*` tools now declare an `outputSchema` for their structured results.
