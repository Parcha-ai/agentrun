---
packages: @parcha/agentrun-serve
kind: fix
---
MCP reads and Composio listings now share a route module. Each server keeps its saved MCP metadata in a separate catalog, with no change in behaviour.
