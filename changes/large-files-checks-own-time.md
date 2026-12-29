---
packages: @parcha/agentrun-serve
kind: fix
---
When many files over 1 MiB are written at once, each one's check for values the runner keeps secret has its whole time from when it starts. Before, its wait behind the others counted too. The wait has a limit of its own, 15 minutes. A check that is late or fails still refuses its file.
