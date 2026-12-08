---
packages: @parcha/agentrun
kind: fix
---
`agentrun pi`, `agentrun claude` and `agentrun agy` exit once you leave, even when the server is slow to answer the WebSocket's close. Node's WebSocket waits for that answer with no limit, and its socket kept the process running. On a deployed server, `agentrun pi` printed how to attach again and then did not exit for more than 20 seconds. Once the TUI is gone, the command now gives the process one second to end on its own, then exits with its code.
