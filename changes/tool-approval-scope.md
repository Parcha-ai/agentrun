---
packages: @parcha/agentrun-serve
kind: breaking
---
Workspace runs now derive their per-run Composio user from the workspace and local user id. Reconnect workspace accounts under `agentrun.ws.<digest>`, where the digest is the lowercase SHA-256 hex of the UTF-8 bytes of `JSON.stringify([workspace, composio_user_id])`. Keep sending the local id and refresh existing bindings. Unscoped runs keep their original ids outside the reserved `agentrun.ws.` namespace.
A learned workflow approval covers each listed MCP step once for that workflow revision. A root map over the workflow input can list each item separately. Other maps, loops, additional attempts and calls under older cards need individual approval.
