---
packages: @parcha/agentrun-serve
kind: fix
---
A terminal joined to a run (`agentrun claude`, `agentrun codex`, `agentrun pi`) no longer says the run's cap stopped a request when the run stopped for another reason, such as a computer that could not start. It says "The run stopped before this request was sent."
