---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
A webhook thread's event at a run a person stopped is skipped in words, counts as no failure of its trigger, and leaves the run stopped until that person writes to it.
