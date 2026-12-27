---
packages: @parcha/agentrun-serve
kind: fix
---
A run's file count made again after its end no longer gives up when the end is saved at the same moment: it tries again, so the run's files can be read.
