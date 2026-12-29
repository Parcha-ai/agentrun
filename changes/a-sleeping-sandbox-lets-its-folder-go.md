---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A sandbox that is deleted while it sleeps lets its folder go first. It runs again for that alone, for at most 30 seconds: the run's programs in it are ended first, and it is then deleted whatever came of it.
