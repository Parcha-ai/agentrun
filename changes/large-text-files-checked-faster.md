---
packages: @parcha/agentrun-serve
kind: fix
---
Large text files are checked faster before they are saved. A very large file may still not be saved, and the run's end says so.
