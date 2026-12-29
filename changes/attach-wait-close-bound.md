---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` and `agentrun codex` no longer hold the shell for up to 15 seconds after a short session when the server never answers the close of the connection they first check the run with. That close now waits 1 second at most.
