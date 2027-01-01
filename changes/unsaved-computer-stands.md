---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A computer on a shared disk whose last save fails is not deleted: it stays up until its deadline, the agent is told that files in it are not saved, no second computer starts on the same folder, and the next delete saves first.
