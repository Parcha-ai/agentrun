---
packages: @parcha/agentrun-serve
kind: fix
---
A message to a worker that runs on Codex or Claude Code is read at the worker's next step, after the commands it is running, as on Pi. A worker that can ask its person still reads it once its turn ends.
