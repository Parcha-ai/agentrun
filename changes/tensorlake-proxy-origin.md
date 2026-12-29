---
packages: @parcha/agentrun-computer
kind: fix
---
Tensorlake now requires an HTTPS sandbox proxy on `tensorlake.ai` or one of its subdomains. An invalid proxy address is refused before the provider sends a request to it.
