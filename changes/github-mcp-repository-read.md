---
packages: @parcha/agentrun-serve
kind: feature
---
Operators can set `AGENTRUN_MCP_REPOSITORY_READ` on runners to limit GitHub App MCP calls to repository content reads at one repository and commit. The runner requests contents-read tokens and checks each request before sending it.
