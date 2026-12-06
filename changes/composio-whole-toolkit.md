---
packages: @parcha/agentrun-serve
kind: fix
---
A Composio server can now hold every action of a toolkit as large as GitHub's: one save takes up to 2000 actions, and a saved MCP server's tool snapshot up to 2000 tools and 4 MiB. The old limits were 500 actions and 1 MiB. GitHub lists 1,332 actions at its latest version, and Composio makes one MCP server of all of them and lists it in one page. Under the old limits a GitHub server held only 500, so a picked action outside those 500 could not run.
- Capabilities announce the save limit as `features.mcp_client.composio_max_tools`, so a caller never sends more than the server takes. A server that leaves the field out takes 500.
