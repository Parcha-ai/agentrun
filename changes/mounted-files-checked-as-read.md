---
packages: @parcha/agentrun
kind: fix
---
Files of runs on a mounted folder are checked for held values as they are read, in later turns and in runs started with an earlier run's files too.
