---
packages: @parcha/agentrun-serve
kind: feature
---
`GET /v2/capabilities` on a server that serves others (API-only, or with a public URL) no longer names the server's variables to a caller who can't write its secrets. `secrets` keeps `handoff` alone: its `names`, `condition` and `limit` (which name the variables and the host's setup) are left out, and are now optional in the schema. A caller with no owner session and no bearer the server takes also reads `switches` as `{}` and `features.mcp_client.composio_key_envs` as `[]`. A caller with a bearer, such as an API-only server's backend, still reads both, because its MCP and Composio saves depend on them. The owner, and anyone on a server that serves no one else, reads everything as before.
