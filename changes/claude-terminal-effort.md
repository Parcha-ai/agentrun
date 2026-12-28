---
packages: @parcha/agentrun
kind: fix
---
The footer of the `agentrun claude` terminal names the run's effort, for a new run and for one joined with `--run`; it read `medium` whatever the effort was.
