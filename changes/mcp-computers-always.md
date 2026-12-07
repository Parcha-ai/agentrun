---
packages: @parcha/agentrun-serve
kind: breaking
---
`AGENTRUN_MCP_COMPUTERS` is gone: the MCP endpoint always lists its computer tools, so any token holder can start computers on the providers whose keys this server has; a server whose token holders must not spend those accounts saves no provider keys.
