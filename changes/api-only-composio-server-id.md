---
packages: @parcha/agentrun-serve
kind: feature
---
An API-only server now answers `GET /settings/mcp-servers/{name}/composio-id` with the saved Composio server ID, or null for another MCP source. A host can compare the saved server's auth configuration with a connected account before binding it to a run. The response contains no server URL or credential.
