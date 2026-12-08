---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
The MCP endpoint (`POST /v2/mcp`) has five computer tools behind `AGENTRUN_MCP_COMPUTERS=1`, off by default: `computers_providers` ranks the providers that can give a sandbox, desktop or phone here (Settings → Computers' ready ones, by measured boot time, round trip and price), `computers_start` holds one through an inline run with `hold: true` and falls back to the next pick when one is at capacity, `computers_call` sends it a protocol call (an `exec.run` that names no `timeoutMs` gets 120000), `computers_list` shows the ones still held and `computers_release` lets one go, waits for its run to end and answers that run's status (`run_status`, `cancelled` for a computer `computers_start` held). With the flag on, every token holder gets computers on the server's provider accounts. `@parcha/agentrun-computer` exports `routeComputer` and `ROUTE_TABLE`.
