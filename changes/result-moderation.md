---
packages: @parcha/agentrun-serve, @parcha/agentrun-web
kind: feature
---
Servers with a launch hook check MCP results in the background by default. Set `AGENTRUN_RESULT_GUARD=off` to disable result moderation or `gate` to wait for configured checks before delivery and filing. Gate mode withholds refused results and suggests retrying when a configured check fails. It delivers at most the first 64,000 UTF-16 code units of a long result with a note and skips filing the whole result. Without a launch hook the check stays off. See `result_guard` in `/v2/capabilities` for the effective mode and judge availability.
