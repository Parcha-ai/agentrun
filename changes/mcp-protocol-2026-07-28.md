---
packages: @parcha/agentrun-serve
kind: feature
---
The MCP endpoint (`POST /v2/mcp`) speaks protocol revision 2026-07-28 beside 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05. A 2026-07-28 client needs no `initialize`: each request names its version and capabilities in its `_meta`, its `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers are checked against its body (`400` `HeaderMismatch`, -32020), `server/discover` answers the versions, the capabilities (with an empty `extensions`) and the instructions, `server/discover` and `tools/list` carry `ttlMs` and `cacheScope`, and every result is `resultType` `complete` with this server's `serverInfo` in its `_meta`. `whoami` and `runs_files` now declare an `outputSchema`. A protocol version the endpoint does not speak, in the header or the body, is now `400` `UnsupportedProtocolVersion` (-32022) with `data.supported` listing those it does, in place of `-32600`. Older clients are answered as before.
