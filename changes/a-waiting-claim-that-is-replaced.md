---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer, @parcha/agentrun
kind: fix
---
When a runner that is waiting for a run's paused sandbox is itself replaced, the next runner takes over the wait and gets the same sandbox back, instead of starting a new one. The same holds once a runner that was already resuming the sandbox is gone.
