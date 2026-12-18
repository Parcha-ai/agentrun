---
packages: @parcha/agentrun-serve
kind: feature
---
A server's wildcard grant, `mcp:<server>/*`, leaves out a tool whose input the agent's harness would drop or retype, as it leaves out a meta tool, and pins the rest. An earlier server refused the whole wildcard over one such tool. The tool left out could not run on that harness, and a grant of it by name is still refused. A run whose pin holds such a tool (pinned before the harness refused it) is refused at its start until the agent is saved again. `capabilities.features.mcp_client.server_grant_leaves_out_retyped` says the server does this. A wildcard also judges a meta tool at the server's saved address, so a meta tool of one host is left out there.
