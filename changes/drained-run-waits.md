---
packages: @parcha/agentrun-serve
kind: fix
---
A run handed back during a drain now waits for another build only while a runner of that build still takes new runs.
