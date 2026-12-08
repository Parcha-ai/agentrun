---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` now exits once its terminal is gone (Ctrl-], the run's end or Claude Code's own end), even when the server never answers the WebSocket's close. Before, on a deployed server it could print how to attach again and then sit for 20 s or more. `agentrun pi` and `agentrun agy` already had this fix; `agentrun claude` carried its own copy of the command and missed it. That copy is gone: `agentrun claude` is now a spec over the same terminal-UI pane command as `agentrun agy`, with every flag, help line and message unchanged.
