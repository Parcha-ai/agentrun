---
packages: @parcha/agentrun-serve
kind: fix
---
The AgentRun image now checks for its account helper before accepting work by default. Restore a missing `agentrun-runas` or reinstall the image. Local installations and runners explicitly set to `AGENTRUN_RUN_USER=same` keep their existing behavior.
