---
packages: @parcha/agentrun-serve
kind: fix
---
A command whose lost computer has not ended yet waits a little for it, and longer each time, before it answers that it did not run. Where the computer ends meanwhile, the command runs in the new one. After five minutes the answer tells the agent not to keep trying.
