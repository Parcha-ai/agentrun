---
packages: @parcha/agentrun-serve
kind: fix
---
The HTTP listener now handles requests and upgrades in one module, with shared workspace credential checks and no change in behaviour.
