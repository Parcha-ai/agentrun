---
packages: @parcha/agentrun-serve
kind: fix
---
Groundwork for several servers on one store. One server still serves at a time. Changes that one server ordered in its own memory are now ordered in the store: saves and deletes of an MCP server, a trigger's removal or move to another agent, a file's bytes on the uploads disk, a sealed model login, the steps of one Composio project, and the scout agent of suggestions. A change that waits over 30 seconds for another server's is refused with 503 `unavailable`, nothing changed.
- The first runs of one inline agent, started on two servers at once, prepare under one agent id, so each run's files are where its agent looks for them.
