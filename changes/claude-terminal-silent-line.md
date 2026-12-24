---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude` and `agentrun codex` now notice a connection that died without a word (a laptop that slept, a network that changed) and reconnect, instead of showing a stale screen until a message times out.
