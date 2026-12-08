---
packages: @parcha/agentrun
kind: fix
---
An attached `agentrun claude`, `agentrun agy`, `agentrun pi` or `agentrun codex` no longer leaves its pane when the server is redeployed. While a terminal waits to attach again, a 502 or 504 on the run's read (the gateway in front of a server that is restarting) is waited for, as a server it cannot reach is, instead of ending the attach with "GET /runs/<id>: http_502". The first attach, before the terminal opens, still fails on it.
