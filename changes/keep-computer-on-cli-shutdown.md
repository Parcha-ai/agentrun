---
packages: @parcha/agentrun-serve
kind: fix
---
When a command-line agent receives a stop signal as its runner shuts down, the next runner can resume on the same computer with its background programs still running.
