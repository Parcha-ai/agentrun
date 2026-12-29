---
packages: @parcha/agentrun-serve
kind: feature
---
A server token can add saved MCP servers to one pane with `mcp_grants` on `POST /v2/agents/{agent_id}/runs`.
The agent's grants win on each server it already names. Per-run credentials still go in `mcp_auth`.
Check `features.run_mcp_grants` before sending the field. Other callers get 403, and a non-pane start or
an invalid grant gets 422. A new start cannot join a live pane when either start adds servers (409).
