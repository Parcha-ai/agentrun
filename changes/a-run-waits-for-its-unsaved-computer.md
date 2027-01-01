---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
A save that fails when a run rests is on the run's record, as at its end. A run whose earlier computer still holds unsaved files waits for it.
