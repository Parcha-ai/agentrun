---
packages: @parcha/agentrun-serve
kind: fix
---
A run's file count, made as the run ends, no longer holds the runner's other runs: it is made in a worker thread. A file the worker could not check fails the count, and the run's files stay withheld as after any count that failed.
