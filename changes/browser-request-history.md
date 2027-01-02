---
packages: @parcha/agentrun-computer
kind: fix
---
Kernel, Browserbase, local Chrome and Archil Browser each remember up to 4,096 successful browser create requests per provider instance, evicting the oldest first.
