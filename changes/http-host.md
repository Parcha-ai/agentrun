---
packages: @parcha/agentrun-serve
kind: fix
---
HTTP requests and WebSocket upgrades now share the loopback Host check. The console handles redirects from its previous address alongside its refusal pages, with no change in behaviour.
