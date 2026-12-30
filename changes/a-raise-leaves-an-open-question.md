---
packages: @parcha/agentrun-serve
kind: fix
---
A pi run whose first request its cap refused, once raised, goes on as any other run: it takes the answer to its question, a further raise beside or before that answer, later messages and its own wakes. Raising the cap while the run waits changes the cap alone.
