---
packages: @parcha/agentrun-serve
kind: feature
---
An API-only server with panes enabled now accepts WebSocket upgrades to `/v2/runs/{id}/attach/{cli}` with a server token and `AgentRun-Workspace`. On every connection, including a reconnect, it returns the same 403 for a missing run, a run outside that workspace or a different pane CLI, without waking the pane.
Before forwarding each upgrade, the backend must check that the person may attach to this run and reject read-only keys. Check for HTTP 101 on success. The session's handshake passes through unchanged and does not echo `AgentRun-Workspace`.
