---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: fix
---
An `agentrun claude` terminal opened on a run after an answer was stopped with Esc shows what had been written of it, with "Interrupted" under it. A terminal that saw the stop itself draws nothing twice when it reconnects.
