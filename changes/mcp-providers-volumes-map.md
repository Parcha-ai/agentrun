---
packages: @parcha/agentrun-serve
kind: breaking
---
The MCP tool `computers_providers` takes `volumes` as `computers_start` does, a map of named volumes by path (`{"/data": "my-cache"}`), so one set of needs ranks the providers and starts the computer: a map with a volume lists only the providers that keep named volumes, an empty one lists them all. A client that sent `volumes: true` sends the map it gives `computers_start` instead; `true` is now refused (`wrong_type`). `GET /v2/computers/providers?volumes=true` is unchanged.
