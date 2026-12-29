---
packages: @parcha/agentrun-serve
kind: feature
---
`definition.tools` takes a whole MCP server as one grant, `mcp:<server>/*`. The save pins every tool the saved server lists that a grant can carry, as it pins a tool granted by name; a meta tool, a tool whose `x-mcp-header` cannot be sent and a malformed resource operation are left out instead of refusing the save. A run offers and gates the pinned tools as `mcp:<server>/<tool>`, and a learned workflow may call them. A backend that grants a large toolkit whole now sends one name instead of one per action. `capabilities.features.mcp_client.server_grant` says the server takes it; an earlier server refuses the wildcard.
