---
packages: @parcha/agentrun-serve
kind: fix
---
With several servers on one store, a server that finds a trigger's firing in another server's hand looks at it again after the first wait.
