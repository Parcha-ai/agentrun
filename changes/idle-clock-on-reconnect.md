---
packages: @parcha/agentrun-serve
kind: fix
---
Automatic terminal reconnects and runner replacements no longer restart a held run's ten-minute idle timer. Attaching deliberately still resets it.
