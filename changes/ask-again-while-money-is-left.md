---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A model request the gateway refuses at a cost equal to the key's budget is now asked again whenever the run itself has spent less than that budget, not only up to half of it. The last ask comes about 65 seconds after the refusal. A run whose budget is really used up, and whose refusal names that equality, takes about 65 seconds more to end; no model request is booked in that time, but the run's computer stays up and its time is billed as usual.
