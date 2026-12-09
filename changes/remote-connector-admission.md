---
packages: @parcha/agentrun-serve
kind: fix
---

Concurrent remote requests now share one capacity check and insert per connector, keeping the active command limit at 32.
