---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
When a run's hosted computer is still starting a minute after it was asked for, the run asks for one other computer and works on that one, and the first is deleted.
