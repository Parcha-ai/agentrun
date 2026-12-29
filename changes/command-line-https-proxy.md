---
packages: @parcha/agentrun
kind: fix
---
`agentrun` commands and terminals reach an https server through `HTTPS_PROXY` (or `https_proxy`), so they work on a machine whose only way out is a proxy.
This machine's own names, what `NO_PROXY` names and plain http servers are reached directly; `HTTP_PROXY` is not read.
A server that can't be reached says when it goes through the proxy, and an untrusted certificate names `NODE_USE_SYSTEM_CA=1`.
